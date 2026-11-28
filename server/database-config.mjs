import path from "path";
import { readFileSync } from "fs";
import { validateTablePrefix } from "./mysql-schema.mjs";

const identityFields = ["HOST", "PORT", "USER", "PASSWORD", "NAME"];
const optionalFields = ["CONNECTION_LIMIT", "CONNECT_TIMEOUT", "SSL", "SSL_CA", "TABLE_PREFIX"];
const legacyName = field => "MYSQL_" + (field === "NAME" ? "DATABASE" : field);
const integer = (value, fallback, name, max) => {
  if (value === undefined || value === "") return fallback;
  if (!/^\d+$/.test(String(value)) || Number(value) < 1 || Number(value) > max) throw new Error(name + " must be a positive integer up to " + max + ".");
  return Number(value);
};

export function readDatabaseConfig({ root, env = process.env } = {}) {
  const has = name => Object.prototype.hasOwnProperty.call(env, name);
  const configured = identityFields.concat(optionalFields).some(field => has("DB_" + field) || has(legacyName(field))) || has("MYSQL_URL");
  // Keep a new DB identity from connecting with leftover legacy credentials.
  const canonicalIdentity = identityFields.some(field => has("DB_" + field));
  const client = env.DATABASE_CLIENT || (configured ? "mysql" : "sqlite");
  if (client === "sqlite") return { client, filename: env.DATABASE_PATH === ":memory:" ? ":memory:" : path.resolve(root, env.DATABASE_PATH || "data/eorzea.sqlite") };
  if (client !== "mysql") throw new Error("DATABASE_CLIENT must be sqlite or mysql.");
  const field = (name, fallback) => has("DB_" + name) ? env["DB_" + name] : has(legacyName(name)) ? env[legacyName(name)] : fallback;
  const identity = (name, fallback) => canonicalIdentity ? (has("DB_" + name) ? env["DB_" + name] : fallback) : (has(legacyName(name)) ? env[legacyName(name)] : fallback);
  let address = {};
  if (!canonicalIdentity && env.MYSQL_URL) {
    try {
      const url = new URL(env.MYSQL_URL);
      if (url.protocol !== "mysql:" || url.search || url.hash) throw new Error();
      address = { host: url.hostname.replace(/^\[|\]$/g, ""), port: url.port, user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), database: decodeURIComponent(url.pathname.slice(1)) };
    } catch { throw new Error("MYSQL_URL must be mysql://user:password@host:port/database (without query parameters)."); }
  }
  const host = identity("HOST", address.host === undefined ? "127.0.0.1" : address.host);
  const user = identity("USER", address.user);
  const database = identity("NAME", address.database);
  if (typeof host !== "string" || !host || typeof user !== "string" || !user || typeof database !== "string" || !database || database.includes("/") || database.length > 64) throw new Error(canonicalIdentity
    ? "MySQL DB_* identity requires DB_USER and DB_NAME, with a non-empty host; legacy MYSQL_* identity and MYSQL_URL are ignored."
    : "MySQL requires MYSQL_USER and MYSQL_DATABASE, or a complete MYSQL_URL, with a non-empty host.");
  const sslSetting = field("SSL");
  const caSetting = field("SSL_CA");
  if (sslSetting && !["true", "false"].includes(sslSetting)) throw new Error("DB_SSL/MYSQL_SSL must be true or false.");
  if (caSetting && sslSetting !== "true") throw new Error("DB_SSL_CA/MYSQL_SSL_CA requires DB_SSL=true or MYSQL_SSL=true.");
  const ssl = sslSetting === "true" ? { rejectUnauthorized: true, ...(caSetting ? { ca: readFileSync(path.resolve(root, caSetting), "utf8") } : {}) } : undefined;
  const tablePrefix = canonicalIdentity ? (has("DB_TABLE_PREFIX") ? env.DB_TABLE_PREFIX : "collector_") : field("TABLE_PREFIX", "");
  validateTablePrefix(tablePrefix);
  return {
    client,
    tablePrefix,
    connection: {
      host, user, database, password: identity("PASSWORD", address.password === undefined ? "" : address.password),
      port: integer(identity("PORT", address.port), 3306, "DB_PORT/MYSQL_PORT", 65535),
      connectionLimit: integer(field("CONNECTION_LIMIT"), 10, "DB_CONNECTION_LIMIT/MYSQL_CONNECTION_LIMIT", 100),
      connectTimeout: integer(field("CONNECT_TIMEOUT"), 10000, "DB_CONNECT_TIMEOUT/MYSQL_CONNECT_TIMEOUT", 120000),
      ...(ssl ? { ssl } : {}),
    },
  };
}
