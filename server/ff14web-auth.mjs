import http from "http";
import https from "https";
import { createHash } from "crypto";
import { ApiError, invalid } from "./errors.mjs";
import { normalizeFF14WebOrigin } from "./auth-config.mjs";

const digest = value => createHash("sha256").update(value).digest("hex");
const validHash = value => typeof value === "string" && value.length === 64 && /^[a-f0-9]{64}$/.test(value);
const unavailable = () => new ApiError(503, "shared_auth_unavailable", "统一账号认证暂时不可用，请稍后重试；本机记录已保留。");

function sharedCredentials(body) {
  if (!body || typeof body.username !== "string" || typeof body.password !== "string") invalid("请输入 FF14WEB 账号和密码。");
  const account = body.username.trim(), password = body.password;
  if (!account || account.length > 100 || !password || password.length > 256) invalid("FF14WEB 账号需为 1～100 位，密码需为 1～256 位。");
  const twoFactorCode = body.twoFactorCode === undefined ? "" : body.twoFactorCode;
  if (typeof twoFactorCode !== "string" || (twoFactorCode !== "" && (twoFactorCode.length !== 6 || !/^[0-9]{6}$/.test(twoFactorCode)))) invalid("二次验证码需为 6 位数字。");
  return { account, password, twoFactorCode, rememberMe: false };
}

// Do not follow redirects, forward browser headers, accept upstream cookies, or
// return upstream error bodies: any of them could disclose another site's token.
export function requestFF14WebLogin(origin, values, { timeout = 7000, limit = 65536 } = {}) {
  const url = new URL("/api/v1/auth/login", normalizeFF14WebOrigin(origin));
  const payload = Buffer.from(JSON.stringify(values));
  return new Promise((resolve, reject) => {
    let settled = false, response, timer;
    const finish = (error, value) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (error) { if (response) response.destroy(); request.destroy(); reject(error); }
      else resolve(value);
    };
    const request = (url.protocol === "https:" ? https : http).request(url, {
      method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json", "Content-Length": payload.length, "Accept-Encoding": "identity", "User-Agent": "Collector-Shared-Auth/1" },
    }, incoming => {
      response = incoming;
      const status = incoming.statusCode;
      if (status >= 300 && status < 400) { finish(unavailable()); return; }
      if (!/^application\/json(?:;|$)/i.test(incoming.headers["content-type"] || "") || Number(incoming.headers["content-length"]) > limit || (incoming.headers["content-encoding"] && incoming.headers["content-encoding"] !== "identity")) { finish(unavailable()); return; }
      const chunks = []; let length = 0;
      incoming.on("data", chunk => { length += chunk.length; if (length > limit) finish(unavailable()); else chunks.push(chunk); });
      incoming.on("error", () => finish(unavailable()));
      incoming.on("aborted", () => finish(unavailable()));
      incoming.on("end", () => {
        if (settled) return;
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { finish(unavailable()); return; }
        if (!body || typeof body !== "object" || Array.isArray(body)) { finish(unavailable()); return; }
        if (status === 401 && body.code === "TWO_FACTOR_REQUIRED") { finish(new ApiError(401, "two_factor_required", "请输入正确的 FF14WEB 二次验证码。")); return; }
        if ([400, 401, 403].includes(status)) { finish(new ApiError(status === 403 ? 403 : 401, "invalid_credentials", status === 403 ? "该 FF14WEB 账号已停用或不允许登录。" : "FF14WEB 账号或密码不正确。")); return; }
        if (status === 429) { finish(new ApiError(429, "rate_limited", "统一账号尝试次数过多，请稍后重试。")); return; }
        if (status !== 200 || !body.user || typeof body.user.id !== "string" || !body.user.id || body.user.id.length > 64 || typeof body.token !== "string" || body.token.length !== 48 || !/^[a-f0-9]{48}$/.test(body.token)) { finish(unavailable()); return; }
        // Retain only the subject and a one-way reference. Passwords, user
        // details and any unexpected refreshToken never leave this function.
        finish(null, { subject: body.user.id, upstreamTokenHash: digest(body.token) });
      });
    });
    request.on("error", () => finish(unavailable()));
    timer = setTimeout(() => finish(unavailable()), timeout);
    if (timer.unref) timer.unref();
    request.end(payload);
  });
}

export async function createFF14WebAuth({ store, config, clock = Date.now } = {}) {
  const origin = normalizeFF14WebOrigin(config.origin);
  const providerHash = digest("ff14web:" + origin);
  if (store.kind !== "mysql" || !store.tablePrefix) throw new Error("FF14WEB shared authentication requires an isolated MySQL table prefix.");
  const query = async (sql, values = []) => {
    try { return (await store.pool.execute({ sql, timeout: 5000 }, values))[0]; }
    catch { throw unavailable(); }
  };
  // This is deliberately SELECT-only. Importing FF14WEB's user-store or entry
  // point would run CREATE/ALTER or start a second business server.
  try {
    await query("SELECT id, username, status FROM users WHERE 1=0");
    await query("SELECT token, user_id, expires_at FROM auth_sessions WHERE 1=0");
  } catch { throw new Error("FF14WEB shared authentication requires existing users/auth_sessions in the same DB_NAME and SELECT access to their identity/session columns; no FF14WEB schema was created or modified."); }
  const lookup = async (subject, tokenHash) => {
    if (typeof subject !== "string" || !subject || subject.length > 64 || !validHash(tokenHash)) return null;
    const rows = await query("SELECT u.id AS subject, u.username, u.status, s.expires_at FROM auth_sessions s JOIN users u ON u.id=s.user_id AND BINARY u.id=BINARY s.user_id WHERE s.user_id=? AND BINARY s.user_id=BINARY ? AND SHA2(s.token, 256)=? LIMIT 1", [subject, subject, tokenHash]);
    const row = rows[0];
    const expiry = row && row.expires_at instanceof Date ? row.expires_at.getTime() : NaN;
    if (!row || row.status !== "active" || row.subject !== subject || typeof row.username !== "string" || !row.username || Array.from(row.username).length > 100 || !Number.isSafeInteger(expiry) || expiry <= clock()) return null;
    return { subject, username: row.username, expiresAt: expiry };
  };
  return {
    publicConfig: { mode: "ff14web", name: "FF14WEB 统一账号", origin },
    async authenticate(body) {
      const reference = await requestFF14WebLogin(origin, sharedCredentials(body));
      const identity = await lookup(reference.subject, reference.upstreamTokenHash);
      if (!identity) throw new ApiError(401, "invalid_shared_session", "原站登录会话无效或已失效，请重新登录。");
      const user = await store.ensureExternalUser({ providerHash, subject: identity.subject, username: identity.username });
      return { user, external: { providerHash, subject: identity.subject, upstreamTokenHash: reference.upstreamTokenHash, upstreamExpiresAt: identity.expiresAt } };
    },
    async validate(session) {
      const binding = session.external;
      if (!binding || binding.providerHash !== providerHash || !validHash(binding.upstreamTokenHash) || !Number.isSafeInteger(binding.upstreamExpiresAt) || binding.upstreamExpiresAt <= clock()) return null;
      const mappings = await query("SELECT user_id FROM " + store.table("external_accounts") + " WHERE provider_hash=? AND subject=? LIMIT 1", [providerHash, binding.subject]);
      if (!mappings[0] || mappings[0].user_id !== session.userId) return null;
      return lookup(binding.subject, binding.upstreamTokenHash);
    },
  };
}
