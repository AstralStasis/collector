import test from "./support/test.mjs";
import { strict as assert } from "assert";
import { createHash, randomBytes } from "crypto";
import { promises as fs } from "fs";
import path from "path";
import { tmpdir } from "os";
import { fileURLToPath } from "url";
import { rm } from "./support/files.mjs";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const sharedUrl = process.env.MYSQL_SHARED_TEST_URL;
const collectorTables = ["schema_migrations", "users", "catalog_items", "catalog_metadata", "exchange_offers", "profiles", "collection_entries", "sessions", "external_accounts", "external_sessions"];
const fixtureTables = ["users", "auth_sessions", "site_settings", "data_migrations"];
const copy = value => JSON.parse(JSON.stringify(value));
const sorted = values => [...values].sort();
function identifier(name) {
  assert.ok(/^[a-zA-Z0-9_]+$/.test(name), "Only suite-owned SQL identifiers may be interpolated.");
  return "\u0060" + name + "\u0060";
}
async function listTables(connection) {
  // Include views as well as base tables: either fails the empty-schema guard.
  const [rows] = await connection.query("SELECT TABLE_NAME AS name, TABLE_TYPE AS type FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME");
  return rows.map(row => ({ name: row.name, type: row.type }));
}
async function snapshotFixture(connection) {
  const result = {};
  const order = { users: "id", auth_sessions: "token", site_settings: "setting_key", data_migrations: "migration_id" };
  for (const name of fixtureTables) {
    const [definition] = await connection.query("SHOW CREATE TABLE " + identifier(name));
    const [rows] = await connection.query("SELECT * FROM " + identifier(name) + " ORDER BY " + identifier(order[name]));
    result[name] = { definition: definition[0]["Create Table"], rows: copy(rows) };
  }
  return result;
}
async function step(t, name, verify) {
  // Both node:test and the portable runner report child failures without throwing.
  // Stop dependent steps after a failed child, while still running the suite finally.
  let completed = false;
  await t.test(name, async () => { await verify(); completed = true; });
  assert.ok(completed, "Shared-database step failed: " + name);
}
function expectStatus(response, status, code) {
  assert.equal(response.status, status, JSON.stringify(response.body));
  if (code) assert.equal(response.body.error && response.body.error.code, code);
  return response.body;
}
async function preflightRefusal(mysql, initialize, verifyUnchanged) {
  // Block DDL as an extra safety fence: only a metadata preflight refusal passes.
  const ddl = [], wrapped = new WeakSet();
  const originalCreatePool = mysql.createPool;
  function watch(queryable) {
    if (wrapped.has(queryable)) return queryable;
    wrapped.add(queryable);
    for (const method of ["query", "execute"]) {
      const original = queryable[method].bind(queryable);
      queryable[method] = async function (query, ...values) {
        const sql = String(typeof query === "string" ? query : query.sql).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*(?:--[^\n]*|#[^\n]*)\n/gm, "").trim();
        if (/^(CREATE|ALTER|DROP|RENAME|TRUNCATE)\b/i.test(sql)) {
          ddl.push(sql);
          throw new Error("Shared-database test blocked unexpected DDL before compatibility validation.");
        }
        return original(query, ...values);
      };
    }
    return queryable;
  }
  mysql.createPool = function (...args) {
    const pool = watch(originalCreatePool.apply(this, args));
    const acquire = pool.getConnection.bind(pool);
    pool.getConnection = async function () { return watch(await acquire()); };
    return pool;
  };
  let rejected;
  try { await initialize(); }
  catch (error) { rejected = error; }
  finally { mysql.createPool = originalCreatePool; }
  await verifyUnchanged();
  assert.deepEqual(ddl, [], "Compatibility rejection must happen before attempting ANY DDL.");
  assert.ok(rejected, "Expected an incompatible Collector namespace to be rejected.");
  assert.ok(/incompatib|schema|table|namespace|refus/i.test(rejected.message), "Expected an explicit schema compatibility refusal.");
}
function createClient(fetch, origin) {
  let cookie = "", csrf = "";
  return {
    get cookie() { return cookie; },
    get csrf() { return csrf; },
    async request(pathname, options = {}) {
      const method = options.method || "GET";
      const headers = { Accept: "application/json", Connection: "close" };
      const sessionCookie = options.cookie === undefined ? cookie : options.cookie;
      if (sessionCookie) headers.Cookie = sessionCookie;
      if (options.body !== undefined) headers["Content-Type"] = "application/json";
      if (method !== "GET") {
        headers.Origin = options.origin === undefined ? origin : options.origin;
        headers["X-CSRF-Token"] = options.csrf === undefined ? csrf : options.csrf;
      }
      // Import node-fetch explicitly in the opt-in callback; Node 12 has no global fetch.
      const response = await fetch(origin + pathname, {
        method, headers, timeout: 15000,
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      });
      const body = await response.json();
      const setCookie = response.headers.get("set-cookie");
      if (setCookie) cookie = setCookie.split(";", 1)[0];
      if (body.csrfToken) csrf = body.csrfToken;
      return { status: response.status, body, headers: response.headers };
    },
  };
}

// Explicit opt-in ONLY. Never load dotenv, production settings, or the FF14WEB app.
// The URL must identify a dedicated, already-created, entirely empty test schema.
// Example (placeholders only): MYSQL_SHARED_TEST_URL=mysql://tester:password@127.0.0.1/collector_shared_test
// Run with the regular runner, or COLLECTOR_PORTABLE_TESTS=1 on Node >=12.20.2.
test("MySQL same-schema FF14WEB coexistence and shared-site isolation", { skip: !sharedUrl, timeout: 240000 }, async t => {
  // Keep all database/application imports below the skip gate, so an unset env
  // neither opens sockets nor depends on optional database dependencies at import time.
  let parsed;
  try { parsed = new URL(sharedUrl); }
  catch { throw new Error("MYSQL_SHARED_TEST_URL must be an explicit mysql:// URL for a dedicated empty test database."); }
  assert.equal(parsed.protocol, "mysql:", "MYSQL_SHARED_TEST_URL must use mysql://.");
  const databaseName = decodeURIComponent(parsed.pathname.slice(1));
  assert.ok(/test/i.test(databaseName), "MYSQL_SHARED_TEST_URL database name must contain test; refusing any connection otherwise.");
  assert.equal(parsed.search, "", "MYSQL_SHARED_TEST_URL must not contain query parameters.");
  assert.equal(parsed.hash, "", "MYSQL_SHARED_TEST_URL must not contain a fragment.");

  const { readDatabaseConfig } = await import("../server/database-config.mjs");
  const legacyConfig = readDatabaseConfig({ root: projectRoot, env: { DATABASE_CLIENT: "mysql", MYSQL_URL: sharedUrl } });
  assert.equal(legacyConfig.connection.database, databaseName);
  assert.equal(legacyConfig.tablePrefix, "", "Legacy MYSQL_* connections keep the empty namespace.");
  const canonicalEnv = {
    DB_HOST: legacyConfig.connection.host, DB_PORT: String(legacyConfig.connection.port),
    DB_USER: legacyConfig.connection.user, DB_PASSWORD: legacyConfig.connection.password,
    DB_NAME: databaseName, DB_CONNECTION_LIMIT: "4", DB_CONNECT_TIMEOUT: "10000",
  };
  assert.equal(readDatabaseConfig({ root: projectRoot, env: canonicalEnv }).tablePrefix, "collector_", "DB_* connections default to Collector's safe namespace.");
  const suffix = randomBytes(6).toString("hex");
  const prefixA = "collector_shared_" + suffix + "_";
  const prefixB = "collector_other_" + suffix + "_";
  const configFor = prefix => readDatabaseConfig({ root: projectRoot, env: { ...canonicalEnv, DB_TABLE_PREFIX: prefix } });
  const configA = configFor(prefixA), configB = configFor(prefixB);
  const expectedTables = sorted(fixtureTables.concat(collectorTables.map(name => prefixA + name), collectorTables.map(name => prefixB + name)));
  const plannedNames = new Set(expectedTables);
  const mysql = (await import("mysql2/promise")).default;
  const { connectionLimit, ...connectionOptions } = legacyConfig.connection;
  const stores = new Set(), apps = new Set(), createdTables = new Set();
  let admin, tempRoot, emptySchemaConfirmed = false, suiteLockAcquired = false, primaryFailure;
  const suiteLock = "collector:shared-test:" + createHash("sha256").update(databaseName).digest("hex").slice(0, 32);

  try {
    admin = await mysql.createConnection({ ...connectionOptions, charset: "utf8mb4", timezone: "Z", dateStrings: true, multipleStatements: false, flags: "-CLIENT_QUERY_ATTRIBUTES" });
    const [selected] = await admin.query("SELECT DATABASE() AS database_name");
    assert.equal(selected[0].database_name, databaseName, "Refusing an unexpected selected schema.");
    const [lockRows] = await admin.execute("SELECT GET_LOCK(?, 0) AS acquired", [suiteLock]);
    suiteLockAcquired = Number(lockRows[0].acquired) === 1;
    assert.ok(suiteLockAcquired, "Another shared-database suite owns this test schema; refusing to proceed.");
    // This is the LAST operation before authorizing any table creation.
    // A nonempty schema exits without DDL, cleanup, or deleting any existing table.
    assert.deepEqual(await listTables(admin), [], "MYSQL_SHARED_TEST_URL must point to an entirely empty test database; refusing to create or clean up tables.");
    emptySchemaConfirmed = true;

    // Synthetic FF14WEB contracts copied from server/init-db.js. No FF14WEB
    // credentials, imports, seed users, or live business data are ever consulted.
    const fixtures = [
      ["users", [
        "id VARCHAR(64) PRIMARY KEY", "uid VARCHAR(64) NOT NULL UNIQUE", "username VARCHAR(100) NOT NULL UNIQUE",
        "qq VARCHAR(32) NOT NULL DEFAULT ''", "qq_openid VARCHAR(128) NULL DEFAULT NULL", "qq_unionid VARCHAR(128) NULL DEFAULT NULL",
        "qq_nickname VARCHAR(100) NOT NULL DEFAULT ''", "qq_avatar VARCHAR(500) NOT NULL DEFAULT ''", "qq_bound_at DATETIME NULL",
        "password_hash VARCHAR(255) NOT NULL",
        "role ENUM('owner','admin','server-admin','driver','legacy-manager','fate-manager','temp-group','user','guest') NOT NULL DEFAULT 'user'",
        "home_server_id VARCHAR(64) NOT NULL", "assigned_server_ids TEXT NOT NULL", "status ENUM('active','disabled') NOT NULL DEFAULT 'active'",
        "created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP", "last_login_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP", "updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP",
        "two_factor_secret VARCHAR(80) NOT NULL DEFAULT ''", "two_factor_enabled TINYINT(1) NOT NULL DEFAULT 0",
        "INDEX idx_users_role (role)", "INDEX idx_users_status (status)", "UNIQUE KEY uniq_users_qq_openid (qq_openid)", "UNIQUE KEY uniq_users_qq_unionid (qq_unionid)",
      ]],
      ["auth_sessions", ["token VARCHAR(96) PRIMARY KEY", "user_id VARCHAR(64) NOT NULL", "expires_at DATETIME NOT NULL", "created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP", "INDEX idx_auth_sessions_user_id (user_id)", "INDEX idx_auth_sessions_expires_at (expires_at)"]],
      ["site_settings", ["setting_key VARCHAR(100) PRIMARY KEY", "setting_value LONGTEXT NOT NULL", "updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP"]],
      ["data_migrations", ["migration_id VARCHAR(100) PRIMARY KEY", "completed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP"]],
    ];
    for (const [name, columns] of fixtures) {
      await admin.query("CREATE TABLE " + identifier(name) + " (" + columns.join(", ") + ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci");
      createdTables.add(name);
    }
    const stamp = "2026-01-02 03:04:05";
    const { hashPassword } = await import("../server/auth.mjs");
    const ff14webPassword = "synthetic-ff14web-password-2026";
    const ff14webHash = await hashPassword(ff14webPassword);
    await admin.execute("INSERT INTO users (id, uid, username, password_hash, home_server_id, assigned_server_ids, created_at, last_login_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", ["ff14web-fixture-user", "ff14web-fixture-uid", "ff14web_sentinel", ff14webHash, "fixture-server", '["fixture-server"]', stamp, stamp, stamp]);
    await admin.execute("INSERT INTO auth_sessions (token, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)", ["synthetic-ff14web-session-token", "ff14web-fixture-user", "2099-01-01 00:00:00", stamp]);
    await admin.execute("INSERT INTO site_settings (setting_key, setting_value, updated_at) VALUES (?, ?, ?)", ["shared_database_fixture", '{"synthetic":true,"mustRemain":"untouched"}', stamp]);
    await admin.execute("INSERT INTO data_migrations (migration_id, completed_at) VALUES (?, ?)", ["synthetic_ff14web_migration", stamp]);
    const sentinelBefore = await snapshotFixture(admin);
    const fixtureListBefore = await listTables(admin);

    const { createStore } = await import("../server/store.mjs");
    const openStore = async config => { const store = await createStore(config); stores.add(store); return store; };
    let storeA, storeAAgain, storeB;
    await step(t, "empty-prefix misconnection rejects before any DDL and preserves every FF14WEB sentinel", async () => {
      await preflightRefusal(mysql, () => openStore(legacyConfig), async () => {
        assert.deepEqual(await listTables(admin), fixtureListBefore, "Refusal must not create schema_migrations or any other table.");
        assert.deepEqual(await snapshotFixture(admin), sentinelBefore, "FF14WEB table definitions and rows must remain byte-for-byte equivalent.");
      });
    });

    const migrationRows = async prefix => {
      const [rows] = await admin.query("SELECT version, applied_at FROM " + identifier(prefix + "schema_migrations") + " ORDER BY version");
      return copy(rows);
    };
    await step(t, "parallel prefixed initialization and repeated migrations keep all ten tables in each namespace", async () => {
      const initialized = await Promise.allSettled([openStore(configA), openStore(configA), openStore(configB)]);
      const failures = initialized.filter(result => result.status === "rejected");
      if (failures.length) throw failures[0].reason;
      [storeA, storeAAgain, storeB] = initialized.map(result => result.value);
      const versions = (await fs.readdir(new URL("../database/mysql/", import.meta.url))).filter(name => /^\d+_.+\.sql$/.test(name)).sort().map(name => Number(name.split("_")[0]));
      const beforeA = await migrationRows(prefixA), beforeB = await migrationRows(prefixB);
      assert.deepEqual(beforeA.map(row => Number(row.version)), versions);
      assert.deepEqual(beforeB.map(row => Number(row.version)), versions);
      await Promise.all([storeA.migrate(), storeAAgain.migrate(), storeB.migrate()]);
      await Promise.all([storeA.migrate(), storeAAgain.migrate(), storeB.migrate()]);
      assert.deepEqual(await migrationRows(prefixA), beforeA, "Reruns must not duplicate or rewrite migrations.");
      assert.deepEqual(await migrationRows(prefixB), beforeB);
      assert.deepEqual((await listTables(admin)).map(row => row.name), expectedTables, "No unprefixed Collector table may leak into the shared schema.");
      assert.deepEqual(await snapshotFixture(admin), sentinelBefore);
    });

    await step(t, "migration advisory locks are independent between prefixes", async () => {
      let release, notifyHeld, timer;
      const gate = new Promise(resolve => { release = resolve; });
      const held = new Promise(resolve => { notifyHeld = resolve; });
      const holder = storeA.withLock("migrate", async () => { notifyHeld(); await gate; });
      const acquired = await Promise.race([held.then(() => true), holder.then(() => false)]);
      assert.equal(acquired, true, "The first namespace must acquire its migration lock.");
      let contender;
      try {
        contender = storeB.withLock("migrate", async () => true);
        const independent = await Promise.race([
          contender,
          new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error("Different prefixes blocked each other's migration advisory lock.")), 5000); }),
        ]);
        assert.equal(independent, true);
      } finally {
        clearTimeout(timer);
        release();
        // Always settle both operations before pools can be closed in finally.
        const settled = await Promise.allSettled([holder, ...(contender ? [contender] : [])]);
        const failed = settled.find(result => result.status === "rejected");
        if (failed) throw failed.reason;
      }
    });

    // A migration ledger is not proof of table ownership or compatibility.
    // Corrupt only this suite's empty namespace, then restore it in each finally.
    const rejectCollision = async (table, change, restore) => {
      const ledger = await migrationRows(prefixA);
      assert.ok(ledger.some(row => Number(row.version) === 1), "Collision fixture must already claim migration version 1.");
      await change();
      try {
        const beforeList = await listTables(admin);
        const [beforeDefinition] = await admin.query("SHOW CREATE TABLE " + identifier(table));
        const [beforeRows] = await admin.query("SELECT * FROM " + identifier(table));
        await preflightRefusal(mysql, () => openStore(configA), async () => {
          assert.deepEqual(await listTables(admin), beforeList, "Collision rejection must not create any new table.");
          const [afterDefinition] = await admin.query("SHOW CREATE TABLE " + identifier(table));
          const [afterRows] = await admin.query("SELECT * FROM " + identifier(table));
          assert.deepEqual(copy(afterDefinition), copy(beforeDefinition));
          assert.deepEqual(copy(afterRows), copy(beforeRows));
          assert.deepEqual(await migrationRows(prefixA), ledger, "An existing migration ledger must stay untouched.");
          assert.deepEqual(await snapshotFixture(admin), sentinelBefore);
        });
      } finally { await restore(); }
    };
    await step(t, "an applied ledger cannot hide an extra mandatory column", async () => {
      const table = prefixA + "users";
      await rejectCollision(table,
        () => admin.query("ALTER TABLE " + identifier(table) + " ADD COLUMN shared_fixture_required VARCHAR(32) NOT NULL"),
        () => admin.query("ALTER TABLE " + identifier(table) + " DROP COLUMN shared_fixture_required"));
    });
    await step(t, "an applied ledger cannot hide an incompatible primary key", async () => {
      const table = prefixA + "catalog_metadata";
      await rejectCollision(table,
        () => admin.query("ALTER TABLE " + identifier(table) + " DROP PRIMARY KEY, ADD PRIMARY KEY (digest)"),
        () => admin.query("ALTER TABLE " + identifier(table) + " DROP PRIMARY KEY, ADD PRIMARY KEY (id)"));
    });
    await step(t, "an applied ledger cannot hide a changed CHECK constraint", async () => {
      const table = prefixA + "profiles";
      const [checks] = await admin.execute("SELECT t.CONSTRAINT_NAME AS name, c.CHECK_CLAUSE AS clause FROM information_schema.TABLE_CONSTRAINTS t JOIN information_schema.CHECK_CONSTRAINTS c ON c.CONSTRAINT_SCHEMA=t.CONSTRAINT_SCHEMA AND c.CONSTRAINT_NAME=t.CONSTRAINT_NAME WHERE t.TABLE_SCHEMA=DATABASE() AND t.TABLE_NAME=? AND t.CONSTRAINT_TYPE='CHECK'", [table]);
      const revision = checks.find(check => /revision/i.test(check.clause));
      assert.ok(revision, "Fixture must contain the original revision CHECK.");
      await rejectCollision(table,
        () => admin.query("ALTER TABLE " + identifier(table) + " DROP CHECK " + identifier(revision.name) + ", ADD CONSTRAINT " + identifier(revision.name) + " CHECK (revision >= 1)"),
        () => admin.query("ALTER TABLE " + identifier(table) + " DROP CHECK " + identifier(revision.name) + ", ADD CONSTRAINT " + identifier(revision.name) + " CHECK (" + revision.clause + ")"));
    });
    await step(t, "an applied ledger cannot hide a foreign key into external users", async () => {
      const table = prefixA + "profiles", external = prefixA + "external_users";
      plannedNames.add(external);
      await admin.query("CREATE TABLE " + identifier(external) + " (id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY) ENGINE=InnoDB");
      createdTables.add(external);
      await admin.execute("INSERT INTO " + identifier(external) + " (id) VALUES (?)", ["00000000-0000-4000-8000-000000000001"]);
      const [foreign] = await admin.execute("SELECT CONSTRAINT_NAME AS name FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME='user_id' AND REFERENCED_TABLE_NAME=?", [table, prefixA + "users"]);
      assert.equal(foreign.length, 1, "Fixture must reference its own users table initially.");
      const name = foreign[0].name, temporaryName = prefixA + "outside_users_fk";
      try {
        await rejectCollision(table,
          // MySQL 8.0.24 cannot drop/add the same FK name in one ALTER.
          () => admin.query("ALTER TABLE " + identifier(table) + " DROP FOREIGN KEY " + identifier(name) + ", ADD CONSTRAINT " + identifier(temporaryName) + " FOREIGN KEY (user_id) REFERENCES " + identifier(external) + " (id) ON DELETE CASCADE"),
          () => admin.query("ALTER TABLE " + identifier(table) + " DROP FOREIGN KEY " + identifier(temporaryName) + ", ADD CONSTRAINT " + identifier(name) + " FOREIGN KEY (user_id) REFERENCES " + identifier(prefixA + "users") + " (id) ON DELETE CASCADE"));
        const [rows] = await admin.query("SELECT id FROM " + identifier(external));
        assert.deepEqual(copy(rows), [{ id: "00000000-0000-4000-8000-000000000001" }]);
      } finally {
        // If restoration itself fails, leave the external table for suite cleanup.
        const [references] = await admin.execute("SELECT CONSTRAINT_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE REFERENCED_TABLE_SCHEMA=DATABASE() AND REFERENCED_TABLE_NAME=?", [external]);
        if (!references.length) {
          await admin.query("DROP TABLE " + identifier(external));
          createdTables.delete(external);
        }
      }
    });

    const catalog = JSON.parse(await fs.readFile(new URL("../catalog.json", import.meta.url), "utf8"));
    const smallCatalog = { meta: catalog.meta, items: catalog.items.slice(0, 4) };
    assert.equal(smallCatalog.items.length, 4, "HTTP fixture needs four catalog entries.");
    tempRoot = await fs.mkdtemp(path.join(tmpdir(), "collector-shared-database-"));
    await fs.writeFile(path.join(tempRoot, "catalog.json"), JSON.stringify(smallCatalog), "utf8");
    const { createApplication } = await import("../server/application.mjs");
    const fetch = (await import("node-fetch")).default;
    const openApp = async () => {
      const app = await createApplication({ root: tempRoot, databaseConfig: configA, authLimit: 100, logger: { error() {} } });
      apps.add(app);
      const address = await app.listen(0, "127.0.0.1");
      return { app, origin: "http://127.0.0.1:" + address.port };
    };
    const opened = await Promise.allSettled([openApp(), openApp()]);
    const appFailure = opened.find(result => result.status === "rejected");
    if (appFailure) throw appFailure.reason;
    const [siteA, siteB] = opened.map(result => result.value);
    assert.notEqual(siteA.origin, siteB.origin, "Two temporary sites must use distinct random localhost ports.");
    const browserA = createClient(fetch, siteA.origin), browserB = createClient(fetch, siteB.origin);
    const stranger = createClient(fetch, siteB.origin), otherUser = createClient(fetch, siteB.origin);
    const username = "shared_" + suffix, password = "shared-test-password-2026";
    const keys = smallCatalog.items.map(item => item.key);
    let accountId, current;

    await step(t, "registration on one site and login on the other read and update the same account archive", async () => {
      const guest = expectStatus(await browserA.request("/api/session"), 200);
      accountId = guest.user.id;
      current = expectStatus(await browserA.request("/api/archive", { method: "PUT", body: {
        revision: guest.revision,
        archive: { ...copy(guest.archive), profile: { ...guest.archive.profile, name: "共享档案哨兵" }, owned: [keys[0]], wishlist: [keys[1]], plan: [keys[2], keys[0]] },
      } }), 200);
      const registered = expectStatus(await browserA.request("/api/auth/register", { method: "POST", body: { username, password } }), 201);
      assert.equal(registered.user.id, accountId);
      assert.equal(registered.user.isGuest, false);
      assert.deepEqual(registered.archive, current.archive);
      expectStatus(await browserB.request("/api/session"), 200);
      const loggedIn = expectStatus(await browserB.request("/api/auth/login", { method: "POST", body: { username, password, mergeGuest: false } }), 200);
      assert.equal(loggedIn.user.id, accountId);
      assert.deepEqual(loggedIn.archive, current.archive);
      assert.equal(loggedIn.revision, current.revision);
      assert.notEqual(browserA.cookie, browserB.cookie, "Sites use separate valid sessions for the same shared account.");
      assert.deepEqual(expectStatus(await browserB.request("/api/archive"), 200), current);
      current = expectStatus(await browserB.request("/api/profile", { method: "PATCH", body: { profile: { name: "另一站保存" }, revision: current.revision } }), 200);
      assert.deepEqual(expectStatus(await browserA.request("/api/archive"), 200), current);
    });

    await step(t, "shared sessions still reject cross-Origin writes and unknown sessions", async () => {
      // Valid A credentials also exist in B's namespace, but A's Origin must be rejected by B.
      expectStatus(await browserB.request("/api/profile", { method: "PATCH", cookie: browserA.cookie, csrf: browserA.csrf, origin: siteA.origin, body: { profile: { name: "不应写入" }, revision: current.revision } }), 403, "origin_rejected");
      assert.equal((await storeA.findUser("ff14web_sentinel")) == null, true, "A synthetic FF14WEB user is not a Collector account.");
      expectStatus(await stranger.request("/api/archive", { cookie: "eorzea_session=synthetic-ff14web-session-token" }), 401, "session_required");
      expectStatus(await stranger.request("/api/session"), 200);
      expectStatus(await stranger.request("/api/auth/login", { method: "POST", body: { username: "ff14web_sentinel", password: ff14webPassword } }), 401, "invalid_credentials");
      const unknown = "eorzea_session=synthetic-unknown-session-" + suffix;
      expectStatus(await stranger.request("/api/archive", { cookie: unknown }), 401, "session_required");
      expectStatus(await stranger.request("/api/profile", { method: "PATCH", cookie: unknown, body: { profile: { name: "不应写入" }, revision: current.revision } }), 401, "session_required");
      assert.deepEqual(expectStatus(await browserA.request("/api/archive"), 200), current);
      assert.deepEqual(expectStatus(await browserB.request("/api/archive"), 200), current);
    });

    await step(t, "another account stays isolated even when its request supplies the first account's id", async () => {
      const guest = expectStatus(await otherUser.request("/api/session"), 200);
      const registered = expectStatus(await otherUser.request("/api/auth/register", { method: "POST", body: { username: "other_" + suffix, password } }), 201);
      assert.notEqual(registered.user.id, accountId);
      assert.deepEqual(registered.archive.owned, []);
      const otherArchive = { ...copy(guest.archive), profile: { ...guest.archive.profile, name: "独立用户哨兵" }, owned: [keys[3]], plan: [keys[3]] };
      const otherCurrent = expectStatus(await otherUser.request("/api/archive", { method: "PUT", body: { userId: accountId, archive: otherArchive, revision: registered.revision } }), 200);
      assert.equal(otherCurrent.archive.profile.name, "独立用户哨兵");
      assert.deepEqual(otherCurrent.archive.owned, [keys[3]]);
      assert.deepEqual(expectStatus(await browserA.request("/api/archive"), 200), current);
      assert.deepEqual(expectStatus(await browserB.request("/api/archive"), 200), current);
      assert.deepEqual(expectStatus(await otherUser.request("/api/archive"), 200), otherCurrent);
    });

    await step(t, "same-revision saves on separate sites yield exactly one 200 and one complete 409", async () => {
      const revision = current.revision;
      const candidates = ["跨站并发甲", "跨站并发乙"].map((name, index) => ({ ...copy(current.archive), profile: { ...current.archive.profile, name }, owned: [keys[index]], wishlist: [keys[2]], plan: [keys[3], keys[index]] }));
      const responses = await Promise.all([browserA, browserB].map((browser, index) => browser.request("/api/archive", { method: "PUT", body: { archive: candidates[index], revision } })));
      assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
      const winner = responses.find(response => response.status === 200).body;
      const loser = responses.find(response => response.status === 409).body;
      assert.equal(loser.error.code, "revision_conflict");
      assert.equal(winner.revision, revision + 1);
      assert.deepEqual(loser.current, winner);
      const selected = candidates.find(candidate => candidate.profile.name === winner.archive.profile.name);
      assert.ok(selected, "Winning archive must be one complete submitted candidate.");
      assert.deepEqual(winner.archive.owned, selected.owned);
      assert.deepEqual(winner.archive.wishlist, selected.wishlist);
      assert.deepEqual(winner.archive.plan, selected.plan);
      assert.deepEqual(expectStatus(await browserA.request("/api/archive"), 200), winner);
      assert.deepEqual(expectStatus(await browserB.request("/api/archive"), 200), winner);
      current = winner;
    });

    await step(t, "a second prefix cannot see shared users, sessions or archives and can reuse the username", async () => {
      assert.equal((await storeB.findUser(username)) == null, true);
      assert.equal(await storeB.publicUser(accountId), null);
      assert.equal(await storeB.getSession(browserA.cookie.slice(browserA.cookie.indexOf("=") + 1)), null);
      await assert.rejects(() => storeB.getArchive(accountId), { status: 404, code: "archive_not_found" });
      await storeB.seedCatalog(smallCatalog);
      const isolatedId = await storeB.createGuest();
      const sourceUser = await storeA.findUser(username);
      await storeB.register(isolatedId, username, sourceUser.password_hash);
      const independent = await storeB.getArchive(isolatedId);
      const isolated = await storeB.saveArchive(isolatedId, { ...copy(independent.archive), profile: { ...independent.archive.profile, name: "独立命名空间" }, owned: [keys[3]] }, independent.revision);
      assert.equal((await storeB.findUser(username)).id, isolatedId);
      assert.notEqual(isolatedId, accountId);
      assert.deepEqual(isolated.archive.owned, [keys[3]]);
      assert.equal(await storeA.publicUser(isolatedId), null);
      const isolatedSession = await storeB.createSession(isolatedId);
      assert.equal(await storeA.getSession(isolatedSession.token), null);
      assert.deepEqual(expectStatus(await browserA.request("/api/archive"), 200), current);
      assert.deepEqual(expectStatus(await browserB.request("/api/archive"), 200), current);
    });

    await step(t, "all FF14WEB definitions and rows survive shared-site traffic and namespace migrations", async () => {
      assert.deepEqual(await snapshotFixture(admin), sentinelBefore);
      assert.deepEqual((await listTables(admin)).map(row => row.name), expectedTables);
    });
  } catch (error) { primaryFailure = error; }
  finally {
    const cleanupFailures = [];
    const attempt = async action => { try { await action(); } catch (error) { cleanupFailures.push(error); } };
    // Finish all ephemeral HTTP listeners and pools before touching their tables.
    for (const app of apps) await attempt(() => app.close());
    for (const store of stores) await attempt(() => store.close());
    if (admin) {
      if (emptySchemaConfirmed) await attempt(async () => {
        // Random prefix tables can be partially created by a failed migration.
        // Only the explicit suite allowlist in the originally-empty schema is eligible.
        const present = await listTables(admin);
        for (const table of present) if (plannedNames.has(table.name) && !fixtureTables.includes(table.name)) createdTables.add(table.name);
        const owned = [...createdTables].filter(name => present.some(table => table.name === name));
        if (owned.length) {
          await admin.query("SET FOREIGN_KEY_CHECKS=0");
          try { for (const name of owned.reverse()) await admin.query("DROP TABLE IF EXISTS " + identifier(name)); }
          finally { await admin.query("SET FOREIGN_KEY_CHECKS=1"); }
        }
        assert.deepEqual(await listTables(admin), [], "Cleanup found unrecognized tables; they were deliberately left untouched.");
      });
      if (suiteLockAcquired) await attempt(() => admin.execute("SELECT RELEASE_LOCK(?)", [suiteLock]));
      await attempt(() => admin.end());
    }
    if (tempRoot) await attempt(() => rm(tempRoot, { recursive: true, force: true }));
    if (cleanupFailures.length) {
      const cleanup = new Error("Shared-database suite cleanup failed: " + cleanupFailures.map(error => error.message).join("; "));
      if (primaryFailure) primaryFailure.message += "\n" + cleanup.message;
      else primaryFailure = cleanup;
    }
  }
  if (primaryFailure) throw primaryFailure;
});
