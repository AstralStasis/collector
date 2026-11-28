import { createHash } from "crypto";

export function normalizeFF14WebOrigin(value, { production = false } = {}) {
  let url;
  try { url = new URL(value); } catch { throw new Error("FF14WEB_ORIGIN must be an absolute HTTPS origin."); }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (typeof value !== "string" || !/^https?:\/\/[^/?#\\\s@]+\/?$/i.test(value) || url.username || url.password || url.search || url.hash || url.pathname !== "/" || (url.protocol !== "https:" && !(url.protocol === "http:" && loopback && !production))) {
    throw new Error("FF14WEB_ORIGIN must be a credential-free HTTPS origin; HTTP is only allowed for local loopback development.");
  }
  return url.origin;
}

export function readAuthConfig({ env = process.env } = {}) {
  const mode = env.AUTH_MODE === undefined ? "local" : env.AUTH_MODE;
  if (!["local", "ff14web"].includes(mode)) throw new Error("AUTH_MODE must be local or ff14web.");
  if (mode === "local") return { mode };
  const origin = normalizeFF14WebOrigin(env.FF14WEB_ORIGIN, { production: env.NODE_ENV === "production" });
  return { mode, origin, providerHash: createHash("sha256").update("ff14web:" + origin).digest("hex") };
}

export function validateAuthDeployment(config, { databaseConfig, publicOrigin = "", secureCookies = false } = {}) {
  if (config.mode === "local") return;
  if (config.mode !== "ff14web") throw new Error("AUTH_MODE must be local or ff14web.");
  const origin = normalizeFF14WebOrigin(config.origin);
  if (!databaseConfig || databaseConfig.client !== "mysql" || !databaseConfig.tablePrefix) {
    throw new Error("FF14WEB shared authentication requires MySQL and a non-empty DB_TABLE_PREFIX; FF14WEB users and sessions must remain separate from Collector tables.");
  }
  if (new URL(origin).protocol === "https:") {
    let ownOrigin;
    try { ownOrigin = new URL(publicOrigin); } catch { /* Fail closed below. */ }
    if (!secureCookies || !ownOrigin || ownOrigin.protocol !== "https:" || ownOrigin.username || ownOrigin.password || ownOrigin.search || ownOrigin.hash || ownOrigin.pathname !== "/") {
      throw new Error("FF14WEB shared authentication requires an HTTPS PUBLIC_ORIGIN and Secure cookies (COOKIE_SECURE=true or NODE_ENV=production).");
    }
  }
}
