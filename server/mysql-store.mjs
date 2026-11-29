import mysql from "mysql2/promise";
import { promises as fsPromises } from "fs";
const { readFile, readdir } = fsPromises;
import { createHash } from "crypto";
import { ApiError } from "./errors.mjs";
import { defaults, validateArchive } from "./validation.mjs";
import { randomUUID, randomToken, delay } from "./runtime.mjs";
import { COLLECTOR_TABLES, validateTablePrefix, collectorTableIdentifiers, renderCollectorMigration, preflightCollectorSchema } from "./mysql-schema.mjs";

const hash = value => createHash("sha256").update(value).digest("hex");
const decode = value => typeof value === "string" ? JSON.parse(value) : value;
const first = async (connection, sql, values = []) => (await connection.execute(sql, values))[0][0];

const externalError = () => new ApiError(400, "validation_error", "外部账号或会话信息无效。");
const externalText = (value, max) => typeof value === "string" && value.trim().length > 0 && [...value].length <= max && !/[\uD800-\uDFFF]/u.test(value);
const externalHash = value => typeof value === "string" && value.length === 64 && /^[a-fA-F0-9]{64}$/.test(value);
function externalIdentity(input, withUsername) {
  if (!input || typeof input !== "object" || Array.isArray(input) || !externalHash(input.providerHash) || !externalText(input.subject, 64) || (withUsername && !externalText(input.username, 100))) throw externalError();
  return { providerHash: input.providerHash, subject: input.subject, ...(withUsername ? { username: input.username } : {}) };
}
function externalBinding(input) {
  const identity = externalIdentity(input, false);
  if (!externalHash(input.upstreamTokenHash) || !Number.isSafeInteger(input.upstreamExpiresAt)) throw externalError();
  return { ...identity, upstreamTokenHash: input.upstreamTokenHash, upstreamExpiresAt: input.upstreamExpiresAt };
}

export class MySQLArchiveStore {
  constructor(connection, { tablePrefix = "", clock = Date.now } = {}) {
    this.kind = "mysql";
    this.clock = clock;
    this.database = connection.database;
    this.tablePrefix = validateTablePrefix(tablePrefix);
    this.tables = collectorTableIdentifiers(this.tablePrefix);
    // Keep the classic MySQL 8.0.24 protocol and refuse optional compression or cleartext auth.
    // These application guards mitigate the pinned Node 12 driver advisories; they do not replace an upstream upgrade.
    this.pool = mysql.createPool({ ...connection, uri: undefined, flags: "-CLIENT_QUERY_ATTRIBUTES,-COMPRESS", compress: false, authSwitchHandler: undefined,
      authPlugins: { mysql_clear_password: () => () => Promise.reject(new Error("Collector refuses mysql_clear_password authentication; use caching_sha2_password or mysql_native_password.")) },
      charset: "utf8mb4", namedPlaceholders: true, timezone: "+08:00", supportBigNumbers: true, waitForConnections: true, queueLimit: 100, multipleStatements: false, enableKeepAlive: true });
  }

  table(base) {
    if (!COLLECTOR_TABLES.includes(base) || !Object.prototype.hasOwnProperty.call(this.tables, base)) throw new Error("Unknown Collector MySQL table: " + base);
    return this.tables[base];
  }

  async initialize() {
    const { version } = await first(this.pool, "SELECT VERSION() AS version");
    const parts = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
    const compatible = parts && !/mariadb/i.test(version) && (Number(parts[1]) > 8 || (Number(parts[1]) === 8 && (Number(parts[2]) > 0 || Number(parts[3]) >= 24)));
    if (!compatible) throw new Error("MySQL 8.0.24 or later is required.");
    this.serverVersion = version;
    await this.migrate();
    await this.refreshCatalog();
  }

  async transaction(fn, { isolation = "REPEATABLE READ" } = {}) {
    // Callbacks contain database work only: a deadlocked transaction can be replayed safely.
    for (let attempt = 0; ; attempt++) {
      const connection = await this.pool.getConnection();
      let retry = false;
      try {
        await connection.query(isolation === "READ COMMITTED" ? "SET TRANSACTION ISOLATION LEVEL READ COMMITTED" : "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
        await connection.beginTransaction();
        const result = await fn(connection);
        await connection.commit();
        return result;
      } catch (error) {
        try { await connection.rollback(); } catch { /* Preserve the original failure. */ }
        retry = attempt < 2 && ["ER_LOCK_DEADLOCK", "ER_LOCK_WAIT_TIMEOUT"].includes(error.code);
        if (!retry) throw error;
      } finally { connection.release(); }
      if (retry) await delay(10 * 2 ** attempt);
    }
  }

  async withLock(name, fn) {
    const connection = await this.pool.getConnection();
    const lock = "eorzea:" + name + ":" + hash(JSON.stringify([this.database, this.tablePrefix])).slice(0, 32);
    let acquired = false;
    try {
      const row = await first(connection, "SELECT GET_LOCK(?, 30) AS acquired", [lock]);
      if (Number(row.acquired) !== 1) throw new Error("Timed out waiting for database " + name + " lock.");
      acquired = true;
      return await fn(connection);
    } finally {
      if (acquired) {
        try { await connection.execute("SELECT RELEASE_LOCK(?)", [lock]); }
        catch { connection.destroy(); }
      }
      connection.release();
    }
  }

  async migrate() {
    await this.withLock("migrate", async connection => {
      const directory = new URL("../database/mysql/", import.meta.url);
      const migrations = [];
      for (const name of (await readdir(directory)).filter(name => /^\d+_.+\.sql$/.test(name)).sort()) {
        const version = Number(name.split("_")[0]);
        if (!Number.isSafeInteger(version) || version < 1 || migrations.some(migration => migration.version === version)) throw new Error("Invalid Collector MySQL migration version: " + name);
        const template = await readFile(new URL(name, directory), "utf8");
        migrations.push({ version, statements: renderCollectorMigration(template, base => this.table(base)) });
      }
      // Inspect every existing target before the first DDL, even when version 1
      // is already recorded. A foreign users table must never be adopted.
      const state = await preflightCollectorSchema(connection, { database: this.database, tablePrefix: this.tablePrefix, versions: migrations.map(migration => migration.version) });
      await connection.query("CREATE TABLE IF NOT EXISTS " + this.table("schema_migrations") + " (version INT PRIMARY KEY, applied_at BIGINT NOT NULL) ENGINE=InnoDB");
      for (const migration of migrations) {
        if (state.appliedVersions.has(migration.version) && !state.missing.length) continue;
        // DDL commits implicitly. Each template is safely rerunnable after an
        // interrupted migration and each statement uses the classic protocol.
        for (const statement of migration.statements) await connection.query(statement);
        if (!state.appliedVersions.has(migration.version)) await connection.execute("INSERT INTO " + this.table("schema_migrations") + " (version, applied_at) VALUES (?, ?)", [migration.version, this.clock()]);
      }
    });
  }

  async refreshCatalog() {
    const catalog = await this.transaction(async connection => {
      const [rows] = await connection.query("SELECT item_key, category, document FROM " + this.table("catalog_items") + " ORDER BY sort_order");
      const meta = await first(connection, "SELECT document FROM " + this.table("catalog_metadata") + " WHERE id=1");
      return { meta: meta ? decode(meta.document) : {}, items: rows.map(row => decode(row.document)) };
    });
    this.catalog = catalog;
    this.keys = new Set(catalog.items.map(item => item.key));
    this.categories = new Set(catalog.items.map(item => item.category));
  }

  async seedCatalog(catalog) {
    if (!catalog || !Array.isArray(catalog.items) || !catalog.items.length) throw new Error("Catalog seed is empty.");
    const digest = hash(JSON.stringify(catalog));
    const changed = await this.withLock("seed", async connection => {
      await connection.beginTransaction();
      try {
        const meta = await first(connection, "SELECT digest FROM " + this.table("catalog_metadata") + " WHERE id=1 FOR UPDATE");
        if (meta && meta.digest === digest) { await connection.commit(); return false; }
        for (const item of catalog.items) {
          await connection.execute("INSERT INTO " + this.table("catalog_items") + " (item_key, game_id, category, name, english, patch, source_type, document) VALUES (?, ?, ?, ?, ?, ?, ?, ?) AS incoming ON DUPLICATE KEY UPDATE game_id=incoming.game_id, category=incoming.category, name=incoming.name, english=incoming.english, patch=incoming.patch, source_type=incoming.source_type, document=incoming.document", [item.key, item.id, item.category, item.name, item.english, item.patch, item.sourceType, JSON.stringify(item)]);
          await connection.execute("DELETE FROM " + this.table("exchange_offers") + " WHERE item_key=?", [item.key]);
          for (const offer of item.exchanges == null ? [] : item.exchanges) {
            await connection.execute("INSERT INTO " + this.table("exchange_offers") + " (item_key, currency, amount, expansion, region, `rank`) VALUES (?, ?, ?, ?, ?, ?) AS incoming ON DUPLICATE KEY UPDATE `rank`=incoming.`rank`", [item.key, offer.currency, offer.amount, offer.expansion == null ? "" : offer.expansion, offer.region == null ? "" : offer.region, offer.rank == null ? null : offer.rank]);
          }
        }
        await connection.execute("INSERT INTO " + this.table("catalog_metadata") + " (id, digest, document, updated_at) VALUES (1, ?, ?, ?) AS incoming ON DUPLICATE KEY UPDATE digest=incoming.digest, document=incoming.document, updated_at=incoming.updated_at", [digest, JSON.stringify(catalog.meta == null ? {} : catalog.meta), this.clock()]);
        await connection.commit();
        return true;
      } catch (error) { try { await connection.rollback(); } catch {} throw error; }
    });
    await this.refreshCatalog();
    return changed;
  }

  async createGuest() {
    const id = randomUUID(), archive = defaults(), now = this.clock();
    await this.transaction(async connection => {
      await connection.execute("INSERT INTO " + this.table("users") + " (id, username, password_hash, created_at) VALUES (?, NULL, NULL, ?)", [id, now]);
      await connection.execute("INSERT INTO " + this.table("profiles") + " (user_id, display_name, server_name, is_demo, preferences, activity, revision, updated_at) VALUES (?, ?, ?, 0, ?, '[]', 0, ?)", [id, archive.profile.name, archive.profile.server, JSON.stringify(archive.preferences), now]);
    });
    return id;
  }

  async ensureExternalUser(input) {
    const identity = externalIdentity(input, true);
    const lookup = connection => first(connection, "SELECT user_id FROM " + this.table("external_accounts") + " WHERE provider_hash=? AND subject=? FOR UPDATE", [identity.providerHash, identity.subject]);
    const rename = async (connection, row) => {
      await connection.execute("UPDATE " + this.table("external_accounts") + " SET username=? WHERE provider_hash=? AND subject=?", [identity.username, identity.providerHash, identity.subject]);
      return { id: row.user_id, username: identity.username, isGuest: false, authProvider: "ff14web" };
    };
    try {
      return await this.transaction(async connection => {
        const row = await lookup(connection);
        if (row) return rename(connection, row);
        const id = randomUUID(), archive = defaults(), now = this.clock();
        await connection.execute("INSERT INTO " + this.table("users") + " (id, username, password_hash, created_at) VALUES (?, NULL, NULL, ?)", [id, now]);
        await connection.execute("INSERT INTO " + this.table("profiles") + " (user_id, display_name, server_name, is_demo, preferences, activity, revision, updated_at) VALUES (?, ?, ?, 0, ?, '[]', 0, ?)", [id, archive.profile.name, archive.profile.server, JSON.stringify(archive.preferences), now]);
        await connection.execute("INSERT INTO " + this.table("external_accounts") + " (provider_hash, subject, user_id, username, created_at) VALUES (?, ?, ?, ?, ?)", [identity.providerHash, identity.subject, id, identity.username, now]);
        return { id, username: identity.username, isGuest: false, authProvider: "ff14web" };
      }, { isolation: "READ COMMITTED" });
    } catch (error) {
      if (error.code !== "ER_DUP_ENTRY") throw error;
      // The unique external identity arbitrates first-login races. The losing
      // transaction has rolled back its user/profile before reading the winner.
      return this.transaction(async connection => {
        const row = await lookup(connection);
        if (!row) throw error;
        return rename(connection, row);
      }, { isolation: "READ COMMITTED" });
    }
  }

  async publicUser(id) {
    const row = await first(this.pool, "SELECT u.id, u.username, e.user_id AS external_user_id, e.username AS external_username FROM " + this.table("users") + " u LEFT JOIN " + this.table("external_accounts") + " e ON e.user_id=u.id WHERE u.id=?", [id]);
    if (!row) return null;
    return row.external_user_id !== null ? { id: row.id, username: row.external_username, isGuest: false, authProvider: "ff14web" } : { id: row.id, username: row.username, isGuest: row.username === null };
  }

  async findUser(username) { return first(this.pool, "SELECT * FROM " + this.table("users") + " WHERE username=?", [username]); }

  async register(id, username, passwordHash) {
    try {
      await this.transaction(async connection => {
        const row = await first(connection, "SELECT username FROM " + this.table("users") + " WHERE id=? FOR UPDATE", [id]);
        const external = row && await first(connection, "SELECT user_id FROM " + this.table("external_accounts") + " WHERE user_id=?", [id]);
        if (!row || row.username !== null || external) throw new ApiError(409, "already_registered", "当前会话已经登录。");
        await connection.execute("UPDATE " + this.table("users") + " SET username=?, password_hash=? WHERE id=?", [username, passwordHash, id]);
      });
    } catch (error) {
      if (error.code === "ER_DUP_ENTRY") throw new ApiError(409, "username_taken", "这个账号已被使用。");
      throw error;
    }
  }

  async createSession(id, days = 30) { return this.rotateSession(id, undefined, days); }

  async rotateSession(id, previous, days = 30, external) {
    const binding = external === undefined ? undefined : externalBinding(external);
    const token = randomToken(32), csrfToken = randomToken(24);
    const expiresAt = await this.transaction(async connection => {
      const now = this.clock();
      const account = await first(connection, "SELECT provider_hash, subject FROM " + this.table("external_accounts") + " WHERE user_id=?", [id]);
      if (account ? (!binding || account.provider_hash !== binding.providerHash || account.subject !== binding.subject || binding.upstreamExpiresAt <= now) : binding) throw externalError();
      const expiry = binding ? Math.min(now + days * 86400000, binding.upstreamExpiresAt) : now + days * 86400000;
      await connection.execute("INSERT INTO " + this.table("sessions") + " (token_hash, user_id, csrf_token, expires_at, created_at) VALUES (?, ?, ?, ?, ?)", [hash(token), id, csrfToken, expiry, now]);
      if (binding) await connection.execute("INSERT INTO " + this.table("external_sessions") + " (token_hash, provider_hash, subject, upstream_token_hash, upstream_expires_at) VALUES (?, ?, ?, ?, ?)", [hash(token), binding.providerHash, binding.subject, binding.upstreamTokenHash, binding.upstreamExpiresAt]);
      await connection.execute("DELETE FROM " + this.table("sessions") + " WHERE expires_at<=?", [now]);
      if (previous) await connection.execute("DELETE FROM " + this.table("sessions") + " WHERE token_hash=?", [hash(previous)]);
      return expiry;
    }, { isolation: "READ COMMITTED" });
    return { token, csrfToken, userId: id, expiresAt };
  }

  async getSession(token) {
    if (typeof token !== "string" || token.length > 100) return null;
    const row = await first(this.pool, "SELECT s.user_id, s.csrf_token, s.expires_at, e.token_hash AS external_token_hash, e.provider_hash, e.subject, e.upstream_token_hash, e.upstream_expires_at FROM " + this.table("sessions") + " s LEFT JOIN " + this.table("external_sessions") + " e ON e.token_hash=s.token_hash WHERE s.token_hash=? AND s.expires_at>?", [hash(token), this.clock()]);
    if (!row) return null;
    const session = { userId: row.user_id, csrfToken: row.csrf_token, expiresAt: Number(row.expires_at) };
    if (row.external_token_hash !== null) session.external = { providerHash: row.provider_hash, subject: row.subject, upstreamTokenHash: row.upstream_token_hash, upstreamExpiresAt: Number(row.upstream_expires_at) };
    return session;
  }

  async deleteSession(token) { if (token) await this.pool.execute("DELETE FROM " + this.table("sessions") + " WHERE token_hash=?", [hash(token)]); }

  async readArchive(connection, id, profile) {
    const row = profile == null ? await first(connection, "SELECT * FROM " + this.table("profiles") + " WHERE user_id=?", [id]) : profile;
    if (!row) throw new ApiError(404, "archive_not_found", "档案不存在。");
    const [entries] = await connection.execute("SELECT * FROM " + this.table("collection_entries") + " WHERE user_id=? ORDER BY item_key", [id]);
    const updatedAt = Number(row.updated_at);
    return {
      revision: Number(row.revision), updatedAt,
      archive: {
        version: 1, profile: { name: row.display_name, server: row.server_name, demo: !!row.is_demo },
        owned: entries.filter(entry => entry.owned).map(entry => entry.item_key),
        wishlist: entries.filter(entry => entry.wishlist).map(entry => entry.item_key),
        plan: entries.filter(entry => entry.plan_position !== null).sort((a, b) => a.plan_position - b.plan_position).map(entry => entry.item_key),
        preferences: decode(row.preferences), activity: decode(row.activity), lastUpdated: updatedAt,
      },
    };
  }

  async getArchive(id) { return this.transaction(connection => this.readArchive(connection, id)); }

  async saveArchive(id, input, revision) {
    const archive = validateArchive(input, this.keys, this.categories);
    return this.transaction(async connection => {
      const profile = await first(connection, "SELECT * FROM " + this.table("profiles") + " WHERE user_id=? FOR UPDATE", [id]);
      const current = await this.readArchive(connection, id, profile);
      if (current.revision !== revision) throw new ApiError(409, "revision_conflict", "其他窗口或设备已经更新了档案。", { current });
      const owned = new Set(archive.owned), wish = new Set(archive.wishlist), plan = new Map(archive.plan.map((key, index) => [key, index]));
      await connection.execute("DELETE FROM " + this.table("collection_entries") + " WHERE user_id=?", [id]);
      for (const key of new Set([...archive.owned, ...archive.wishlist, ...archive.plan])) {
        await connection.execute("INSERT INTO " + this.table("collection_entries") + " (user_id, item_key, owned, wishlist, plan_position) VALUES (?, ?, ?, ?, ?)", [id, key, owned.has(key) ? 1 : 0, wish.has(key) ? 1 : 0, plan.has(key) ? plan.get(key) : null]);
      }
      await connection.execute("UPDATE " + this.table("profiles") + " SET display_name=?, server_name=?, is_demo=?, preferences=?, activity=?, revision=revision+1, updated_at=? WHERE user_id=?", [archive.profile.name, archive.profile.server, archive.profile.demo ? 1 : 0, JSON.stringify(archive.preferences), JSON.stringify(archive.activity), this.clock(), id]);
      return this.readArchive(connection, id);
    }, { isolation: "READ COMMITTED" });
  }

  async health() { await this.pool.query("SELECT 1"); return { database: this.kind, schemaVersion: 2 }; }
  async backup() { throw new Error("Use mysqldump --single-transaction for MySQL backups; see README.md."); }
  async close() { await this.pool.end(); }
}
