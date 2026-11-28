import test from "./support/test.mjs";
import { strict as assert } from "assert";
import http from "http";
import { createHash, randomBytes } from "crypto";
import { fileURLToPath } from "url";
import { normalizeFF14WebOrigin, readAuthConfig, validateAuthDeployment } from "../server/auth-config.mjs";
import { createFF14WebAuth, requestFF14WebLogin } from "../server/ff14web-auth.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const digest = value => createHash("sha256").update(value).digest("hex");
const copy = value => JSON.parse(JSON.stringify(value));
// Deliberately synthetic markers. Never load .env or import FF14WEB's entry point.
const password = "synthetic-shared-password-2026";
const secret = "synthetic-totp-secret-do-not-copy";
const refresh = "rt_synthetic-refresh-do-not-copy";
const rawToken = "a".repeat(48);
const loginValues = { account: "统一测试", password, twoFactorCode: "123456", rememberMe: false };
const leaks = [password, secret, refresh, rawToken];
function noSecrets(value, values = leaks) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const value of values) assert.equal(text.includes(value), false, "An upstream secret escaped the adapter boundary.");
}
async function expectError(work, status, code) {
  let caught;
  try { await work(); } catch (error) { caught = error; }
  assert.ok(caught, "Expected the operation to fail closed.");
  assert.equal(caught.status, status);
  assert.equal(caught.code, code);
  noSecrets(String(caught.stack) + JSON.stringify(caught));
  return caught;
}
function send(res, status, body, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...headers });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}
async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
async function stub(t, handler) {
  const sockets = new Set(), timers = new Set(), failures = [];
  const server = http.createServer((req, res) => {
    Promise.resolve().then(() => handler(req, res, timers)).catch(error => {
      failures.push(error);
      if (!res.headersSent) send(res, 500, { error: "synthetic stub failure" });
      else res.destroy();
    });
  });
  server.on("connection", socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); });
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    for (const timer of timers) { clearTimeout(timer); clearInterval(timer); }
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    assert.equal(failures.length, 0, "The synthetic upstream handler failed.");
  };
  t.after(close);
  return { origin: "http://127.0.0.1:" + server.address().port, close };
}
function mockStore({ identity, mapping = "collector-user" } = {}) {
  const state = { identity: identity === undefined ? { subject: "ff-subject", username: "统", status: "active", expires_at: new Date("2030-01-01T00:00:00Z") } : identity, mapping, calls: [], ensured: [], unavailable: false };
  const store = {
    kind: "mysql", tablePrefix: "collector_test_",
    table(name) { assert.equal(name, "external_accounts"); return identifier("collector_test_external_accounts"); },
    pool: { async execute(query, values) {
      const sql = typeof query === "string" ? query : query.sql;
      state.calls.push({ sql, values });
      assert.match(sql, /^SELECT\s/i, "Shared authentication may only SELECT upstream identity/session data.");
      if (state.unavailable) throw new Error(secret);
      if (/WHERE 1=0/.test(sql)) return [[]];
      if (/external_accounts/.test(sql)) return [state.mapping ? [{ user_id: state.mapping }] : []];
      assert.match(sql, /FROM auth_sessions s JOIN users u/);
      assert.match(sql, /SHA2\(s\.token, 256\)=\?/);
      assert.equal(values[0], values[1]);
      return [state.identity && values[0] === state.identity.subject && values[2] === digest(rawToken) ? [state.identity] : []];
    } },
    async ensureExternalUser(identity) {
      state.ensured.push(identity);
      return { id: "collector-user", username: identity.username, isGuest: false, authProvider: "ff14web" };
    },
  };
  return { store, state };
}
function boundSession(origin, overrides = {}) {
  return { userId: "collector-user", external: { providerHash: digest("ff14web:" + origin), subject: "ff-subject", upstreamTokenHash: digest(rawToken), upstreamExpiresAt: Date.parse("2030-01-01T00:00:00Z"), ...overrides } };
}

test("shared-auth config validates exact origins and safe deployment", async t => {
  assert.deepEqual(readAuthConfig({ env: {} }), { mode: "local" });
  assert.deepEqual(readAuthConfig({ env: { AUTH_MODE: "local", FF14WEB_ORIGIN: "invalid" } }), { mode: "local" });
  for (const origin of ["https://ff14web.example", "https://FF14WEB.example:443/"]) {
    const config = readAuthConfig({ env: { AUTH_MODE: "ff14web", FF14WEB_ORIGIN: origin } });
    assert.equal(config.origin, "https://ff14web.example");
    assert.equal(config.providerHash, digest("ff14web:https://ff14web.example"));
  }
  for (const origin of ["http://localhost:3000", "http://127.0.0.1:3000", "http://[::1]:3000"]) assert.equal(normalizeFF14WebOrigin(origin), origin);
  for (const origin of [undefined, "", "ff14web.example", "https://user:pass@ff14web.example", "https://ff14web.example/path", "https://ff14web.example?x=1", "https://ff14web.example#x", " https://ff14web.example", "https://ff14web.example ", "http://ff14web.example", "http://localhost.evil.example", "file:///tmp/login", "javascript:alert(1)"]) {
    assert.throws(() => normalizeFF14WebOrigin(origin));
  }
  for (const mode of ["", "FF14WEB", "oauth", " local", "ff14web "]) assert.throws(() => readAuthConfig({ env: { AUTH_MODE: mode } }));
  assert.throws(() => readAuthConfig({ env: { AUTH_MODE: "ff14web", FF14WEB_ORIGIN: "http://127.0.0.1:3000", NODE_ENV: "production" } }));
  const config = readAuthConfig({ env: { AUTH_MODE: "ff14web", FF14WEB_ORIGIN: "https://ff14web.example", NODE_ENV: "production" } });
  const safe = { databaseConfig: { client: "mysql", tablePrefix: "collector_" }, publicOrigin: "https://collector.example", secureCookies: true };
  assert.doesNotThrow(() => validateAuthDeployment(config, safe));
  for (const databaseConfig of [undefined, { client: "sqlite", tablePrefix: "collector_" }, { client: "mysql", tablePrefix: "" }]) assert.throws(() => validateAuthDeployment(config, { ...safe, databaseConfig }));
  for (const publicOrigin of ["", "http://collector.example", "https://user:pass@collector.example", "https://collector.example/path", "https://collector.example?x=1", "https://collector.example#x"]) assert.throws(() => validateAuthDeployment(config, { ...safe, publicOrigin }));
  assert.throws(() => validateAuthDeployment(config, { ...safe, secureCookies: false }));
  assert.doesNotThrow(() => validateAuthDeployment({ mode: "local" }));
  await t.test("different upstream origins have different provider identities", () => {
    const a = readAuthConfig({ env: { AUTH_MODE: "ff14web", FF14WEB_ORIGIN: "https://one.example" } });
    const b = readAuthConfig({ env: { AUTH_MODE: "ff14web", FF14WEB_ORIGIN: "https://two.example" } });
    assert.notEqual(a.providerHash, b.providerHash);
  });
});

test("FF14WEB HTTP adapter accepts only the original login contract", async t => {
  await t.test("posts one request and returns only subject and irreversible session reference", async t => {
    let seen;
    const upstream = await stub(t, async (req, res) => {
      seen = { path: req.url, method: req.method, headers: req.headers, body: await readBody(req) };
      send(res, 200, { user: { id: "ff-subject", username: "统", twoFactorSecret: secret }, token: rawToken, refreshToken: refresh, clientIp: "192.0.2.1", region: "synthetic" }, { "Set-Cookie": "ffxiv_hunt_auth_session=" + rawToken });
    });
    const logs = [], methods = ["log", "warn", "error"], original = {};
    let result;
    try {
      for (const method of methods) { original[method] = console[method]; console[method] = (...args) => logs.push(args); }
      result = await requestFF14WebLogin(upstream.origin, loginValues, { cookie: "browser-secret-cookie", authorization: "Bearer browser-secret" });
    } finally { for (const method of methods) console[method] = original[method]; }
    assert.deepEqual(result, { subject: "ff-subject", upstreamTokenHash: digest(rawToken) });
    noSecrets(result);
    assert.deepEqual(logs, []);
    assert.equal(seen.path, "/api/v1/auth/login");
    assert.equal(seen.method, "POST");
    assert.deepEqual(seen.body, loginValues);
    assert.equal(seen.headers.cookie, undefined);
    assert.equal(seen.headers.authorization, undefined);
    assert.equal(seen.headers["accept-encoding"], "identity");
    assert.match(seen.headers["content-type"], /^application\/json/);
  });
  for (const item of [
    { name: "missing TOTP", status: 401, code: "TWO_FACTOR_REQUIRED", expectedStatus: 401, expectedCode: "two_factor_required" },
    { name: "incorrect TOTP", status: 401, code: "TWO_FACTOR_REQUIRED", expectedStatus: 401, expectedCode: "two_factor_required" },
    { name: "wrong password", status: 401, code: "WRONG_PASSWORD", expectedStatus: 401, expectedCode: "invalid_credentials" },
    { name: "invalid account", status: 400, code: "BAD_ACCOUNT", expectedStatus: 401, expectedCode: "invalid_credentials" },
    { name: "disabled account", status: 403, code: "DISABLED", expectedStatus: 403, expectedCode: "invalid_credentials" },
    { name: "rate limit", status: 429, code: "RATE_LIMITED", expectedStatus: 429, expectedCode: "rate_limited" },
    { name: "server failure", status: 500, code: "INTERNAL", expectedStatus: 503, expectedCode: "shared_auth_unavailable" },
  ]) await t.test("sanitizes " + item.name, async t => {
    const upstream = await stub(t, async (req, res) => { await readBody(req); send(res, item.status, { code: item.code, error: password + secret + refresh + rawToken, token: rawToken }); });
    await expectError(() => requestFF14WebLogin(upstream.origin, loginValues), item.expectedStatus, item.expectedCode);
  });
  for (const status of [301, 302, 303, 307, 308]) await t.test("refuses HTTP " + status + " without following", async t => {
    let targetHits = 0, originHits = 0;
    const target = await stub(t, (req, res) => { targetHits++; send(res, 200, { user: { id: "wrong" }, token: rawToken }); });
    const upstream = await stub(t, (req, res) => { originHits++; send(res, status, { error: secret }, { Location: target.origin + "/steal" }); });
    await expectError(() => requestFF14WebLogin(upstream.origin, loginValues), 503, "shared_auth_unavailable");
    assert.equal(originHits, 1);
    assert.equal(targetHits, 0);
  });
  const invalidResponses = [
    { name: "HTML response", headers: { "Content-Type": "text/html" }, body: "<html>" + secret + "</html>" },
    { name: "missing content type", headers: { "Content-Type": "" }, body: "{}" },
    { name: "encoded response", headers: { "Content-Encoding": "gzip" }, body: "{}" },
    { name: "truncated JSON", body: '{"user":{"id":"ff-subject"},"token":' },
    { name: "null JSON", body: "null" },
    { name: "array JSON", body: "[]" },
    { name: "string JSON", body: '"synthetic"' },
    { name: "missing user", body: { token: rawToken } },
    { name: "missing token", body: { user: { id: "ff-subject" } } },
    { name: "empty subject", body: { user: { id: "" }, token: rawToken } },
    { name: "oversized subject", body: { user: { id: "s".repeat(65) }, token: rawToken } },
    { name: "nonstring subject", body: { user: { id: 1 }, token: rawToken } },
    { name: "short token", body: { user: { id: "ff-subject" }, token: "a".repeat(47) } },
    { name: "uppercase token", body: { user: { id: "ff-subject" }, token: "A".repeat(48) } },
    { name: "nonhex token", body: { user: { id: "ff-subject" }, token: "z".repeat(48) } },
    { name: "token with trailing LF", body: { user: { id: "ff-subject" }, token: rawToken + "\n" } },
    { name: "token with trailing CRLF", body: { user: { id: "ff-subject" }, token: rawToken + "\r\n" } },
    { name: "token with trailing line separator", body: { user: { id: "ff-subject" }, token: rawToken + "\u2028" } },
    { name: "advertised body over 64KiB", headers: { "Content-Length": "65537" }, body: "{}" },
    { name: "chunked body over 64KiB", body: " ".repeat(65537) + "{}" },
  ];
  for (const item of invalidResponses) await t.test("rejects " + item.name, async t => {
    const upstream = await stub(t, (req, res) => send(res, 200, item.body, item.headers));
    await expectError(() => requestFF14WebLogin(upstream.origin, loginValues), 503, "shared_auth_unavailable");
  });
  await t.test("accepts an exactly 64KiB valid JSON response", async t => {
    const basic = JSON.stringify({ user: { id: "ff-subject" }, token: rawToken });
    const upstream = await stub(t, (req, res) => send(res, 200, basic + " ".repeat(65536 - Buffer.byteLength(basic))));
    assert.deepEqual(await requestFF14WebLogin(upstream.origin, loginValues), { subject: "ff-subject", upstreamTokenHash: digest(rawToken) });
  });
  await t.test("rejects an abruptly truncated HTTP body", async t => {
    const upstream = await stub(t, (req, res, timers) => {
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "4096" });
      res.write('{"user":');
      timers.add(setTimeout(() => res.destroy(), 10));
    });
    await expectError(() => requestFF14WebLogin(upstream.origin, loginValues), 503, "shared_auth_unavailable");
  });
  for (const phase of ["headers", "body"]) await t.test("absolute timeout bounds slow " + phase, async t => {
    const upstream = await stub(t, (req, res, timers) => {
      if (phase === "body") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.write(" ");
        timers.add(setInterval(() => res.write(" "), 15));
      }
      timers.add(setTimeout(() => send(res, 200, { user: { id: "too-late" }, token: rawToken }), 5000));
    });
    const started = Date.now();
    await expectError(() => requestFF14WebLogin(upstream.origin, loginValues, { timeout: 120 }), 503, "shared_auth_unavailable");
    assert.ok(Date.now() - started < 2000, "A trickling body must not reset the absolute upstream deadline.");
  });
  await t.test("refuses non-loopback HTTP before making a request", async () => {
    assert.throws(() => requestFF14WebLogin("http://example.invalid", loginValues));
  });
});

test("shared identity validation is SELECT-only and never creates login mappings during reads", async t => {
  await t.test("rejects SQLite and empty Collector namespaces before probing FF14WEB", async () => {
    for (const options of [{ kind: "sqlite", tablePrefix: "collector_" }, { kind: "mysql", tablePrefix: "" }]) {
      let probes = 0;
      await assert.rejects(() => createFF14WebAuth({ store: { ...options, pool: { execute() { probes++; throw new Error("Must not probe."); } } }, config: { origin: "https://ff14web.example" } }));
      assert.equal(probes, 0);
    }
  });
  await t.test("schema failure is explicit, sanitized and never attempts DDL", async () => {
    const { store, state } = mockStore(); state.unavailable = true;
    let caught;
    try { await createFF14WebAuth({ store, config: { origin: "https://ff14web.example" } }); } catch (error) { caught = error; }
    assert.ok(caught);
    assert.match(caught.message, /existing users\/auth_sessions/);
    noSecrets(caught.message);
    assert.equal(state.ensured.length, 0);
    assert.ok(state.calls.every(call => /^SELECT /.test(call.sql)));
  });
  await t.test("only a successful password/TOTP login creates the stable external identity", async t => {
    let seen;
    const upstream = await stub(t, async (req, res) => {
      seen = await readBody(req);
      if (seen.password !== password) return send(res, 401, { code: "INVALID_CREDENTIALS", error: secret });
      if (seen.twoFactorCode !== "123456") return send(res, 401, { code: "TWO_FACTOR_REQUIRED", error: secret });
      send(res, 200, { user: { id: "ff-subject", username: "ignored-upstream-name" }, token: rawToken, refreshToken: refresh });
    });
    const { store, state } = mockStore();
    const auth = await createFF14WebAuth({ store, config: { origin: upstream.origin }, clock: () => Date.parse("2029-01-01T00:00:00Z") });
    for (const twoFactorCode of [undefined, "654321"]) {
      await expectError(() => auth.authenticate({ username: "统", password, ...(twoFactorCode === undefined ? {} : { twoFactorCode }) }), 401, "two_factor_required");
      assert.equal(state.ensured.length, 0);
    }
    await expectError(() => auth.authenticate({ username: "统", password: "wrong" }), 401, "invalid_credentials");
    assert.equal(state.ensured.length, 0);
    for (const username of ["统", "长".repeat(100), "12345678"]) {
      const result = await auth.authenticate({ username: " " + username + " ", password, twoFactorCode: "123456", rememberMe: true, cookie: "forged" });
      assert.deepEqual(seen, { account: username, password, twoFactorCode: "123456", rememberMe: false });
      assert.equal(result.user.id, "collector-user");
      assert.equal(result.user.username, "统");
      assert.deepEqual(result.external, boundSession(upstream.origin).external);
      noSecrets(result);
    }
    assert.deepEqual(state.ensured[0], { providerHash: digest("ff14web:" + upstream.origin), subject: "ff-subject", username: "统" });
    const count = state.calls.length;
    for (const body of [undefined, {}, { username: "", password }, { username: " ", password }, { username: "x".repeat(101), password }, { username: "统", password: "" }, { username: "统", password: "x".repeat(257) }, { username: "统", password, twoFactorCode: 123456 }, { username: "统", password, twoFactorCode: "12345" }, { username: "统", password, twoFactorCode: "abcdef" }, { username: "统", password, twoFactorCode: "123456\n" }, { username: "统", password, twoFactorCode: "123456\r\n" }]) {
      await expectError(() => auth.authenticate(body), 400, "validation_error");
    }
    assert.equal(state.calls.length, count, "Invalid input must not query or create an external identity.");
  });
  await t.test("binding, current provider, identity mapping and original active session are all mandatory", async () => {
    const origin = "https://ff14web.example", { store, state } = mockStore();
    const now = Date.parse("2029-01-01T00:00:00Z");
    const auth = await createFF14WebAuth({ store, config: { origin }, clock: () => now });
    const valid = boundSession(origin);
    assert.deepEqual(await auth.validate(valid), { subject: "ff-subject", username: "统", expiresAt: Date.parse("2030-01-01T00:00:00Z") });
    for (const session of [{ userId: "collector-user" }, { ...valid, userId: "another-collector-user" }, boundSession(origin, { providerHash: digest("different-provider") }), boundSession(origin, { subject: "FF-SUBJECT" }), boundSession(origin, { upstreamTokenHash: rawToken }), boundSession(origin, { upstreamTokenHash: "b".repeat(64) }), boundSession(origin, { upstreamExpiresAt: now }), boundSession(origin, { upstreamExpiresAt: Infinity }), boundSession(origin, { upstreamExpiresAt: String(now + 10000) })]) assert.equal(await auth.validate(session), null);
    const beforeInvalidHashes = state.calls.length;
    for (const hash of [digest(rawToken) + "\n", digest(rawToken) + "\r\n", digest(rawToken) + "\u2028"]) assert.equal(await auth.validate(boundSession(origin, { upstreamTokenHash: hash })), null);
    assert.equal(state.calls.length, beforeInvalidHashes, "Malformed session hashes must be rejected before every database query.");
    state.mapping = null; assert.equal(await auth.validate(valid), null); state.mapping = "collector-user";
    const original = state.identity;
    for (const patch of [{ status: "disabled" }, { expires_at: new Date(now) }, { expires_at: "2030-01-01 00:00:00" }, { username: "" }, { username: "x".repeat(101) }]) { state.identity = { ...original, ...patch }; assert.equal(await auth.validate(valid), null); }
    state.identity = { ...original, username: "😀".repeat(100) };
    assert.equal((await auth.validate(valid)).username, state.identity.username, "MySQL VARCHAR(100) counts Unicode characters, not UTF-16 units.");
    state.identity = null; assert.equal(await auth.validate(valid), null);
    state.identity = original; state.unavailable = true;
    await expectError(() => auth.validate(valid), 503, "shared_auth_unavailable");
    assert.equal(state.ensured.length, 0, "Read validation must never create or relink accounts.");
  });
});

function identifier(value) {
  assert.ok(/^[a-zA-Z0-9_]+$/.test(value), "Refusing an unsafe suite-owned SQL identifier.");
  return String.fromCharCode(96) + value + String.fromCharCode(96);
}
async function listTables(connection) {
  const [rows] = await connection.query("SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME");
  return rows.map(row => row.name);
}
async function step(t, name, verify) {
  let completed = false;
  await t.test(name, async () => { await verify(); completed = true; });
  assert.ok(completed, "A dependent shared-auth integration step failed: " + name);
}
function expectStatus(response, status, code) {
  assert.equal(response.status, status, "Unexpected Collector HTTP status.");
  if (code) assert.equal(response.body.error && response.body.error.code, code);
  return response.body;
}
function browser(origin) {
  let cookie = "", csrf = "";
  return {
    get cookie() { return cookie; }, get csrf() { return csrf; },
    async request(pathname, options = {}) {
      const method = options.method || "GET", payload = options.body === undefined ? undefined : JSON.stringify(options.body);
      const headers = { Accept: "application/json", Connection: "close" };
      const selectedCookie = options.cookie === undefined ? cookie : options.cookie;
      if (selectedCookie) headers.Cookie = selectedCookie;
      if (payload !== undefined) { headers["Content-Type"] = "application/json"; headers["Content-Length"] = Buffer.byteLength(payload); }
      if (method !== "GET") {
        headers.Origin = options.origin === undefined ? origin : options.origin;
        if (options.csrf !== null) headers["X-CSRF-Token"] = options.csrf === undefined ? csrf : options.csrf;
      }
      const result = await new Promise((resolve, reject) => {
        const request = http.request(new URL(pathname, origin), { method, headers }, response => {
          const chunks = []; response.on("data", chunk => chunks.push(chunk)); response.on("error", reject);
          response.on("end", () => { try { resolve({ status: response.statusCode, headers: response.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); } catch (error) { reject(error); } });
        });
        request.setTimeout(15000, () => request.destroy(new Error("Synthetic Collector client timed out.")));
        request.on("error", reject); request.end(payload);
      });
      const setCookie = result.headers["set-cookie"];
      if (setCookie && setCookie[0]) cookie = setCookie[0].split(";", 1)[0];
      if (result.body.csrfToken) csrf = result.body.csrfToken;
      return result;
    },
  };
}

// Optional integration only: MYSQL_AUTH_TEST_URL must name an ALREADY CREATED,
// ENTIRELY EMPTY dedicated test schema. No production settings or dotenv fallback.
// The test owns its synthetic users/auth_sessions and a random Collector namespace.
// It refuses tables/views before DDL and cleans only that explicit allowlist finally.
test("MySQL FF14WEB shared-auth HTTP matrix in an explicitly empty test schema", { skip: !process.env.MYSQL_AUTH_TEST_URL, timeout: 240000 }, async t => {
  let parsed;
  try { parsed = new URL(process.env.MYSQL_AUTH_TEST_URL); } catch { throw new Error("MYSQL_AUTH_TEST_URL must be an explicit mysql:// URL for a dedicated empty test schema."); }
  assert.equal(parsed.protocol, "mysql:"); assert.equal(parsed.search, ""); assert.equal(parsed.hash, "");
  const databaseName = decodeURIComponent(parsed.pathname.slice(1));
  assert.match(databaseName, /(?:^|[_-])test(?:[_-]|$)/i, "Refusing a database name without a dedicated test marker.");
  const { readDatabaseConfig } = await import("../server/database-config.mjs");
  const { COLLECTOR_TABLES } = await import("../server/mysql-schema.mjs");
  const { createApplication } = await import("../server/application.mjs");
  const mysql = (await import("mysql2/promise")).default;
  const prefix = "collector_auth_" + randomBytes(5).toString("hex") + "_";
  const config = readDatabaseConfig({ root, env: { DATABASE_CLIENT: "mysql", MYSQL_URL: process.env.MYSQL_AUTH_TEST_URL, MYSQL_TABLE_PREFIX: prefix } });
  const planned = new Set(["users", "auth_sessions"].concat(COLLECTOR_TABLES.map(name => prefix + name)));
  const { connectionLimit, ...connectionOptions } = config.connection;
  const applications = [], emittedTokens = [], upstreamRequests = [], logs = [];
  const suiteLock = "collector:auth-test:" + digest(databaseName).slice(0, 32);
  const userOne = { id: "ff-test-subject-one", uid: "12345678", username: "统", two_factor_enabled: 1 };
  const userTwo = { id: "ff-test-subject-two", uid: "23456789", username: "同名账号", two_factor_enabled: 0 };
  let admin, emptyConfirmed = false, locked = false, upstreamMode = "normal", appA, appB, localApp, upstream, originA, originB, localOrigin;
  let failure;
  try {
    admin = await mysql.createConnection({ ...connectionOptions, charset: "utf8mb4", timezone: "+08:00", multipleStatements: false, flags: "-CLIENT_QUERY_ATTRIBUTES" });
    const [selected] = await admin.query("SELECT DATABASE() AS name"); assert.equal(selected[0].name, databaseName);
    const [lock] = await admin.execute("SELECT GET_LOCK(?,0) AS acquired", [suiteLock]); locked = Number(lock[0].acquired) === 1;
    assert.ok(locked, "Another authentication suite owns this test schema.");
    assert.deepEqual(await listTables(admin), [], "MYSQL_AUTH_TEST_URL schema must be completely empty; refusing business/previous-test tables and views.");
    emptyConfirmed = true;
    await admin.query("CREATE TABLE users (id VARCHAR(64) PRIMARY KEY, uid VARCHAR(64) NOT NULL UNIQUE, username VARCHAR(100) NOT NULL UNIQUE, password_hash VARCHAR(255) NOT NULL, status ENUM('active','disabled') NOT NULL DEFAULT 'active', two_factor_secret VARCHAR(80) NOT NULL, two_factor_enabled TINYINT NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci");
    await admin.query("CREATE TABLE auth_sessions (token VARCHAR(96) PRIMARY KEY, user_id VARCHAR(64) NOT NULL, expires_at DATETIME NOT NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, INDEX(user_id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci");
    const insertUser = user => admin.execute("INSERT INTO users (id,uid,username,password_hash,status,two_factor_secret,two_factor_enabled) VALUES (?,?,?,?, 'active',?,?)", [user.id, user.uid, user.username, "synthetic-password-hash-not-bcrypt", secret, user.two_factor_enabled]);
    await insertUser(userOne); await insertUser(userTwo);
    upstream = await stub(t, async (req, res) => {
      const body = await readBody(req); upstreamRequests.push({ url: req.url, method: req.method, headers: req.headers, body });
      if (req.url !== "/api/v1/auth/login" || req.method !== "POST") return send(res, 404, { error: "not found" });
      if (upstreamMode === "unavailable") return send(res, 503, { error: secret + refresh + password });
      const [users] = await admin.execute("SELECT * FROM users WHERE uid=? OR username=? LIMIT 1", [body.account, body.account]);
      const user = users[0];
      if (!user || body.password !== password) return send(res, 401, { code: "INVALID_CREDENTIALS", error: secret });
      if (user.status !== "active") return send(res, 403, { code: "DISABLED", error: secret });
      if (user.two_factor_enabled && body.twoFactorCode !== "123456") return send(res, 401, { code: "TWO_FACTOR_REQUIRED", error: secret });
      const token = randomBytes(24).toString("hex"); emittedTokens.push(token);
      await admin.execute("INSERT INTO auth_sessions (token,user_id,expires_at) VALUES (?,?,?)", [token, user.id, new Date(Date.now() + 7 * 86400000)]);
      send(res, 200, { user: { id: user.id, username: user.username, twoFactorSecret: secret }, token, refreshToken: refresh }, { "Set-Cookie": "ffxiv_hunt_auth_session=" + token + "; Path=/" });
    });
    const authConfig = readAuthConfig({ env: { AUTH_MODE: "ff14web", FF14WEB_ORIGIN: upstream.origin } });
    const open = async mode => {
      const app = await createApplication({ root, databaseConfig: config, authConfig: mode === "local" ? { mode: "local" } : authConfig, authLimit: 200, logger: { error(...args) { logs.push(args); } } });
      applications.push(app); const address = await app.listen(0, "127.0.0.1"); return { app, origin: "http://127.0.0.1:" + address.port };
    };
    const local = await open("local"); localApp = local.app; localOrigin = local.origin;
    const collision = browser(localOrigin); await collision.request("/api/session");
    const localAccount = expectStatus(await collision.request("/api/auth/register", { method: "POST", body: { username: userTwo.username, password } }), 201);
    const first = await open("ff14web"); appA = first.app; originA = first.origin;
    const second = await open("ff14web"); appB = second.app; originB = second.origin;
    const keys = appA.store.catalog.items.slice(0, 7).map(item => item.key); assert.ok(keys.length >= 7);
    const a = browser(originA), b = browser(originB); let sharedId, current;
    const login = async (client, account = userOne.uid, extras = {}) => {
      await client.request("/api/session");
      return client.request("/api/auth/login", { method: "POST", body: { username: account, password, twoFactorCode: "123456", ...extras } });
    };
    await step(t, "shared mode exposes configuration, blocks registration and preserves TOTP gate", async () => {
      assert.equal(expectStatus(await a.request("/api/health"), 200).schemaVersion, 2);
      const guest = expectStatus(await a.request("/api/session"), 200); assert.equal(guest.auth.mode, "ff14web"); assert.equal(guest.auth.origin, upstream.origin); assert.equal(guest.user.isGuest, true);
      expectStatus(await a.request("/api/auth/register", { method: "POST", body: { username: "forbidden", password } }), 403, "registration_external_only");
      for (const twoFactorCode of [undefined, "654321"]) expectStatus(await a.request("/api/auth/login", { method: "POST", body: { username: userOne.username, password, ...(twoFactorCode === undefined ? {} : { twoFactorCode }) } }), 401, "two_factor_required");
      const [accounts] = await admin.query("SELECT * FROM " + appA.store.table("external_accounts")); assert.equal(accounts.length, 0);
      const oldCookie = a.cookie, oldCsrf = a.csrf;
      const response = await login(a, userOne.username); current = expectStatus(response, 200); sharedId = current.user.id;
      assert.equal(current.user.username, userOne.username); assert.equal(current.user.isGuest, false); assert.notEqual(sharedId, userOne.id); assert.notEqual(a.cookie, oldCookie); assert.notEqual(a.csrf, oldCsrf);
      const cookie = response.headers["set-cookie"][0]; assert.match(cookie, /^eorzea_session=/); assert.match(cookie, /HttpOnly/); assert.match(cookie, /SameSite=Lax/); assert.doesNotMatch(cookie, /Domain=|ffxiv_hunt_auth_session/i);
      const maxAge = Number(/Max-Age=(\d+)/.exec(cookie)[1]); assert.ok(maxAge > 0 && maxAge <= 7 * 86400);
      noSecrets(response, leaks.concat(emittedTokens));
      const saved = copy(current.archive); saved.owned = [keys[0]];
      current = expectStatus(await a.request("/api/archive", { method: "PUT", body: { archive: saved, revision: current.revision } }), 200);
    });
    await step(t, "same subject is stable across two instances and guest merging is explicit", async () => {
      const guest = expectStatus(await b.request("/api/session"), 200); const unmerged = copy(guest.archive); unmerged.owned = [keys[1]];
      expectStatus(await b.request("/api/archive", { method: "PUT", body: { archive: unmerged, revision: guest.revision } }), 200);
      const logged = expectStatus(await login(b), 200); assert.equal(logged.user.id, sharedId); assert.deepEqual(logged.archive.owned, [keys[0]]);
      const c = browser(originB), guestC = expectStatus(await c.request("/api/session"), 200), merge = copy(guestC.archive); merge.owned = [keys[2]]; merge.wishlist = [keys[3]];
      expectStatus(await c.request("/api/archive", { method: "PUT", body: { archive: merge, revision: guestC.revision } }), 200);
      const merged = expectStatus(await login(c, userOne.uid, { mergeGuest: true }), 200); assert.equal(merged.user.id, sharedId); assert.deepEqual(merged.archive.owned.slice().sort(), [keys[0], keys[2]].sort()); assert.deepEqual(merged.archive.wishlist, [keys[3]]);
      assert.deepEqual((await appA.store.getArchive(guest.user.id)).archive.owned, [keys[1]], "Unrequested guest data remains separate.");
    });
    await step(t, "same-name local accounts never merge with upstream identities", async () => {
      expectStatus(await a.request("/api/archive", { cookie: collision.cookie }), 401, "shared_session_expired");
      const external = browser(originA), logged = expectStatus(await login(external, userTwo.uid, { mergeGuest: true }), 200);
      assert.notEqual(logged.user.id, localAccount.user.id); assert.equal(logged.user.username, userTwo.username);
      assert.equal((await localApp.store.getArchive(localAccount.user.id)).revision, localAccount.revision);
    });
    await step(t, "current upstream rename and 100-character usernames retain the same archive", async () => {
      const renamed = "长".repeat(100); await admin.execute("UPDATE users SET username=? WHERE id=?", [renamed, userOne.id]);
      const live = expectStatus(await a.request("/api/session"), 200); assert.equal(live.user.id, sharedId); assert.equal(live.user.username, renamed);
      const newcomer = browser(originB), logged = expectStatus(await login(newcomer, renamed), 200); assert.equal(logged.user.id, sharedId); assert.equal(logged.user.username, renamed); assert.ok(logged.archive.owned.includes(keys[0]));
    });
    await step(t, "CSRF and cross-site login/write attempts fail before contacting FF14WEB", async () => {
      const attacker = browser(originA); await attacker.request("/api/session"); const before = upstreamRequests.length;
      const body = { username: userOne.uid, password, twoFactorCode: "123456" };
      expectStatus(await attacker.request("/api/auth/login", { method: "POST", body, csrf: null }), 403, "csrf_rejected");
      expectStatus(await attacker.request("/api/auth/login", { method: "POST", body, csrf: "wrong" }), 403, "csrf_rejected");
      expectStatus(await attacker.request("/api/auth/login", { method: "POST", body, origin: "https://attacker.invalid" }), 403, "origin_rejected");
      assert.equal(upstreamRequests.length, before);
      const state = expectStatus(await a.request("/api/archive"), 200);
      expectStatus(await a.request("/api/archive", { method: "PUT", body: { archive: state.archive, revision: state.revision }, origin: "https://attacker.invalid" }), 403, "origin_rejected");
    });
    await step(t, "upstream and query failures yield 503 without replacing the session or losing data", async () => {
      const guest = browser(originA); const before = expectStatus(await guest.request("/api/session"), 200), originalCookie = guest.cookie;
      upstreamMode = "unavailable";
      try { const result = await guest.request("/api/auth/login", { method: "POST", body: { username: userOne.uid, password, twoFactorCode: "123456" } }); expectStatus(result, 503, "shared_auth_unavailable"); assert.equal(result.headers["set-cookie"], undefined); } finally { upstreamMode = "normal"; }
      assert.equal(guest.cookie, originalCookie); assert.deepEqual(expectStatus(await guest.request("/api/session"), 200).archive, before.archive);
      const execute = appA.store.pool.execute, accountCookie = a.cookie;
      appA.store.pool.execute = async function (query, ...values) { const sql = typeof query === "string" ? query : query.sql; if (/FROM auth_sessions/.test(sql)) throw new Error(secret); return execute.call(this, query, ...values); };
      try { const result = await a.request("/api/session"); expectStatus(result, 503, "shared_auth_unavailable"); assert.equal(result.headers["set-cookie"], undefined); assert.equal(a.cookie, accountCookie); } finally { appA.store.pool.execute = execute; }
      assert.equal(expectStatus(await a.request("/api/session"), 200).user.id, sharedId);
    });
    await step(t, "wrong bindings and external cookies under local mode are rejected", async () => {
      const valid = await appA.store.getSession(a.cookie.split("=", 2)[1]); assert.ok(valid.external);
      for (const patch of [{ providerHash: digest("other-provider") }, { subject: userTwo.id }, { upstreamTokenHash: digest("wrong-upstream-token") }]) {
        if (patch.providerHash || patch.subject) await assert.rejects(() => appA.store.rotateSession(sharedId, undefined, 30, { ...valid.external, ...patch }), { status: 400, code: "validation_error" });
        const damaged = await appA.store.rotateSession(sharedId, undefined, 30, valid.external);
        const binding = { ...valid.external, ...patch };
        // Corrupt only this suite-owned session row after valid creation to exercise read validation.
        const [changed] = await admin.execute("UPDATE " + appA.store.table("external_sessions") + " SET provider_hash=?,subject=?,upstream_token_hash=? WHERE token_hash=?", [binding.providerHash, binding.subject, binding.upstreamTokenHash, digest(damaged.token)]);
        assert.equal(changed.affectedRows, 1);
        expectStatus(await a.request("/api/archive", { cookie: "eorzea_session=" + damaged.token }), 401, "shared_session_expired");
      }
      const localBrowser = browser(localOrigin); expectStatus(await localBrowser.request("/api/archive", { cookie: a.cookie }), 401, "shared_session_expired");
      const downgraded = expectStatus(await localBrowser.request("/api/session", { cookie: a.cookie }), 200); assert.equal(downgraded.auth.mode, "local"); assert.equal(downgraded.auth.sessionExpired, true); assert.equal(downgraded.user.isGuest, true);
    });
    await step(t, "Collector logout revokes only its current local session", async () => {
      const fresh = browser(originA); expectStatus(await login(fresh), 200); const oldCookie = fresh.cookie;
      const [before] = await admin.query("SELECT token,user_id,expires_at FROM auth_sessions ORDER BY token");
      const result = expectStatus(await fresh.request("/api/auth/logout", { method: "POST", body: {} }), 200); assert.equal(result.user.isGuest, true);
      expectStatus(await fresh.request("/api/archive", { cookie: oldCookie }), 401, "session_required");
      const [after] = await admin.query("SELECT token,user_id,expires_at FROM auth_sessions ORDER BY token"); assert.deepEqual(after, before);
      assert.equal(expectStatus(await b.request("/api/session"), 200).user.id, sharedId);
    });
    for (const reason of ["disabled", "deleted", "expired", "logout-all"]) await step(t, "next protected request rejects an upstream " + reason + " session", async () => {
      const subject = browser(originA), logged = expectStatus(await login(subject), 200); assert.equal(logged.user.id, sharedId);
      const saved = copy((await appA.store.getArchive(sharedId)).archive), oldCookie = subject.cookie;
      const [before] = await admin.execute("SELECT * FROM users WHERE id=?", [userOne.id]);
      if (reason === "disabled") await admin.execute("UPDATE users SET status='disabled' WHERE id=?", [userOne.id]);
      if (reason === "deleted") await admin.execute("DELETE FROM users WHERE id=?", [userOne.id]);
      if (reason === "expired") await admin.execute("UPDATE auth_sessions SET expires_at=? WHERE user_id=?", [new Date(Date.now() - 60000), userOne.id]);
      if (reason === "logout-all") await admin.execute("DELETE FROM auth_sessions WHERE user_id=?", [userOne.id]);
      try {
        expectStatus(await subject.request("/api/archive"), 401, "shared_session_expired");
        expectStatus(await subject.request("/api/archive", { method: "PUT", body: { archive: saved, revision: logged.revision } }), 401, "session_required");
        const downgraded = expectStatus(await subject.request("/api/session"), 200); assert.equal(downgraded.user.isGuest, true); assert.equal(downgraded.auth.sessionExpired, true); assert.notEqual(subject.cookie, oldCookie);
        assert.deepEqual((await appA.store.getArchive(sharedId)).archive, saved);
      } finally {
        if (reason === "disabled") await admin.execute("UPDATE users SET status='active' WHERE id=?", [userOne.id]);
        if (reason === "deleted") { const user = before[0]; await admin.execute("INSERT INTO users (id,uid,username,password_hash,status,two_factor_secret,two_factor_enabled) VALUES (?,?,?,?,?,?,?)", [user.id, user.uid, user.username, user.password_hash, user.status, user.two_factor_secret, user.two_factor_enabled]); }
      }
      expectStatus(await subject.request("/api/archive", { cookie: oldCookie }), 401, "session_required");
    });
    await step(t, "Collector stores no upstream raw token, refresh token, password or TOTP secret", async () => {
      for (const name of COLLECTOR_TABLES) {
        const [rows] = await admin.query("SELECT * FROM " + identifier(prefix + name));
        noSecrets(rows, leaks.concat(emittedTokens));
      }
      assert.deepEqual(logs, [], "Handled authentication failures must not log upstream bodies or credentials.");
      for (const request of upstreamRequests) {
        assert.equal(request.headers.cookie, undefined); assert.equal(request.headers.authorization, undefined); assert.equal(request.body.rememberMe, false);
        assert.deepEqual(Object.keys(request.body).sort(), ["account", "password", "rememberMe", "twoFactorCode"].sort());
      }
      const actual = await listTables(admin); assert.ok(actual.every(name => planned.has(name)), "Only the synthetic FF14WEB fixture and random Collector namespace may exist.");
    });
  } catch (error) { failure = error; }
  finally {
    for (const app of applications.reverse()) { try { await app.close(); } catch (error) { if (!failure) failure = error; } }
    if (upstream) { try { await upstream.close(); } catch (error) { if (!failure) failure = error; } }
    if (admin) {
      try {
        if (emptyConfirmed) {
          // Never DROP DATABASE or a name outside our predeclared suite-owned set.
          const actual = await listTables(admin);
          await admin.query("SET FOREIGN_KEY_CHECKS=0");
          try { for (const name of actual.filter(name => planned.has(name)).reverse()) await admin.query("DROP TABLE " + identifier(name)); }
          finally { await admin.query("SET FOREIGN_KEY_CHECKS=1"); }
          assert.deepEqual(await listTables(admin), [], "The dedicated schema must be empty again after cleanup.");
        }
      } catch (error) { if (!failure) failure = error; }
      finally {
        if (locked) { try { await admin.execute("SELECT RELEASE_LOCK(?)", [suiteLock]); } catch (error) { if (!failure) failure = error; } }
        await admin.end();
      }
    }
  }
  if (failure) throw failure;
});
