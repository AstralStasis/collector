import test from "./support/test.mjs";
import { strict as assert } from "assert";
import { createHash } from "crypto";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { randomUUID } from "../server/runtime.mjs";
import { createStore } from "../server/store.mjs";
import { readDatabaseConfig } from "../server/database-config.mjs";
import { ArchiveStore } from "../server/database.mjs";
import { createSQLiteDatabase } from "../server/sqlite.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const digest = value => createHash("sha256").update(value).digest("hex");
const uniqueName = () => "ext_" + randomUUID().replace(/-/g, "").slice(0, 24);
const validationError = { status: 400, code: "validation_error" };

// MySQL is explicit opt-in and must use an existing dedicated test database.
// Cleanup deletes only users created by this fixture; FKs clean their children.
async function fixture(t, kind) {
  const env = kind === "sqlite" ? { DATABASE_CLIENT: "sqlite", DATABASE_PATH: ":memory:" } : {
    DATABASE_CLIENT: "mysql", MYSQL_URL: process.env.MYSQL_TEST_URL, MYSQL_TABLE_PREFIX: process.env.MYSQL_TEST_TABLE_PREFIX || "",
  };
  const config = readDatabaseConfig({ root, env });
  if (kind === "mysql") assert.match(config.connection.database, /(?:^|[_-])test(?:[_-]|$)/i, "MYSQL_TEST_URL must name a dedicated test database.");
  const store = await createStore(config), users = new Set();
  let now = Date.now();
  store.clock = () => now;
  const providerHash = digest(randomUUID());
  const table = base => kind === "mysql" ? store.table(base) : base;
  async function rows(base, clause = "", values = []) {
    const sql = "SELECT * FROM " + table(base) + " " + clause;
    return kind === "mysql" ? (await store.pool.execute(sql, values))[0] : store.db.prepare(sql).all(...values);
  }
  async function remove(base, clause, values) {
    const sql = "DELETE FROM " + table(base) + " " + clause;
    if (kind === "mysql") await store.pool.execute(sql, values);
    else store.db.prepare(sql).run(...values);
  }
  async function totals() {
    const values = [];
    for (const base of ["users", "profiles", "external_accounts", "sessions", "external_sessions"]) {
      const sql = "SELECT COUNT(*) AS amount FROM " + table(base);
      const row = kind === "mysql" ? (await store.pool.execute(sql))[0][0] : store.db.prepare(sql).get();
      values.push(Number(row.amount));
    }
    return values;
  }
  t.after(async () => {
    try { for (const id of users) await remove("users", "WHERE id=?", [id]); }
    finally { await store.close(); }
  });
  return {
    store, providerHash, rows, remove, totals, now: () => now, advance: milliseconds => { now += milliseconds; },
    async guest() { const id = await store.createGuest(); users.add(id); return id; },
    async external(subject, username, provider = providerHash) {
      const user = await store.ensureExternalUser({ providerHash: provider, subject, username }); users.add(user.id); return user;
    },
    binding(subject, changes = {}) { return { providerHash, subject, upstreamTokenHash: digest("upstream-" + randomUUID()), upstreamExpiresAt: now + 120000, ...changes }; },
  };
}

// Fail after earlier writes have happened, using the real transaction and
// rollback path on both engines. No persistent triggers/schema changes are used.
async function withWriteFailure(store, pattern, action) {
  const failure = new Error("injected external storage failure");
  if (store.kind === "sqlite") {
    const original = store.db.prepare;
    store.db.prepare = function(sql) { if (pattern.test(sql)) throw failure; return original.call(this, sql); };
    try { return await action(); } finally { store.db.prepare = original; }
  }
  const original = store.transaction;
  store.transaction = function(fn, options) {
    return original.call(this, connection => {
      const instrumented = Object.create(connection);
      instrumented.execute = (sql, values) => { if (pattern.test(sql)) throw failure; return connection.execute(sql, values); };
      return fn(instrumented);
    }, options);
  };
  try { return await action(); } finally { store.transaction = original; }
}

for (const kind of ["sqlite", "mysql"]) {
  test(kind + " external identity and session contract", { skip: kind === "mysql" && !process.env.MYSQL_TEST_URL, timeout: 120000 }, async t => {
    const f = await fixture(t, kind), store = f.store;

    await t.test("schema version 2 is stable on repeated migration", async () => {
      assert.deepEqual(await store.health(), { database: kind, schemaVersion: 2 });
      await store.migrate();
      assert.deepEqual((await f.rows("schema_migrations")).map(row => Number(row.version)).sort(), [1, 2]);
    });

    await t.test("same names stay independent and upstream rename preserves the external archive", async () => {
      const name = uniqueName(), local = await f.guest();
      await store.register(local, name, "local-password-hash");
      const localSession = await store.createSession(local), localArchive = await store.getArchive(local);
      const external = await f.external("same-name", name);
      assert.deepEqual(external, { id: external.id, username: name, isGuest: false, authProvider: "ff14web" });
      assert.match(external.id, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);
      assert.notEqual(external.id, local);
      assert.deepEqual(await store.publicUser(external.id), external);
      assert.deepEqual(await store.publicUser(local), { id: local, username: name, isGuest: false });
      assert.equal((await store.findUser(name)).id, local);
      const raw = (await f.rows("users", "WHERE id=?", [external.id]))[0];
      assert.equal(raw.username, null); assert.equal(raw.password_hash, null);
      const initial = await store.getArchive(external.id);
      assert.equal(initial.revision, 0); assert.deepEqual(initial.archive.owned, []);
      assert.deepEqual(initial.archive.wishlist, []); assert.deepEqual(initial.archive.plan, []);
      const saved = await store.saveArchive(external.id, { ...initial.archive, profile: { ...initial.archive.profile, name: "独立外部档案" } }, 0);
      const renamed = await f.external("same-name", "原站新名字");
      assert.deepEqual(renamed, { ...external, username: "原站新名字" });
      assert.deepEqual(await store.publicUser(external.id), renamed);
      assert.deepEqual(await store.getArchive(external.id), saved);
      assert.deepEqual(await store.getArchive(local), localArchive);
      assert.equal((await store.getSession(localSession.token)).userId, local);
      assert.equal((await store.findUser(name)).password_hash, "local-password-hash");
      await assert.rejects(async () => store.register(external.id, uniqueName(), "must-not-be-stored"), { status: 409, code: "already_registered" });
      assert.equal((await f.rows("users", "WHERE id=?", [external.id]))[0].username, null);
      const anotherSubject = await f.external("another-subject", name);
      const anotherProvider = await f.external("same-name", name, digest(f.providerHash));
      assert.equal(new Set([external.id, anotherSubject.id, anotherProvider.id, local]).size, 4);
      const onlyName = uniqueName(), only = await f.external("external-only", onlyName);
      assert.equal(await store.findUser(onlyName), undefined);
      const guest = await f.guest(); await store.register(guest, onlyName, "independent-local-hash");
      assert.equal((await store.findUser(onlyName)).id, guest);
      assert.equal((await store.publicUser(only.id)).authProvider, "ff14web");
    });

    await t.test("concurrent first logins create exactly one user and profile", async () => {
      const before = await f.totals();
      const users = await Promise.all(Array.from({ length: 12 }, () => f.external("concurrent-first", "相同名字")));
      assert.equal(new Set(users.map(user => user.id)).size, 1);
      assert.equal((await f.rows("external_accounts", "WHERE provider_hash=? AND subject=?", [f.providerHash, "concurrent-first"])).length, 1);
      assert.equal((await f.rows("profiles", "WHERE user_id=?", [users[0].id])).length, 1);
      const after = await f.totals();
      assert.deepEqual(after.map((value, index) => value - before[index]), [1, 1, 1, 0, 0]);
      const caseDistinct = await f.external("Concurrent-first", "相同名字");
      assert.notEqual(caseDistinct.id, users[0].id);
    });

    await t.test("identity validation rejects malformed values without writing", async () => {
      const valid = { providerHash: f.providerHash, subject: "validation", username: "名字" };
      const before = await f.totals();
      for (const input of [undefined, null, [], {}, { ...valid, providerHash: "g".repeat(64) }, { ...valid, providerHash: "a".repeat(63) }, { ...valid, providerHash: "a".repeat(63) + "\n" }, { ...valid, providerHash: 1 }, { ...valid, subject: "" }, { ...valid, subject: " " }, { ...valid, subject: 1 }, { ...valid, subject: "a".repeat(65) }, { ...valid, subject: "\ud800" }, { ...valid, username: "" }, { ...valid, username: "\t" }, { ...valid, username: 2 }, { ...valid, username: "a".repeat(101) }, { ...valid, username: "\udfff" }]) {
        await assert.rejects(async () => store.ensureExternalUser(input), validationError);
      }
      assert.deepEqual(await f.totals(), before);
      const boundary = await f.external("界".repeat(64), "😀".repeat(100));
      assert.equal((await store.publicUser(boundary.id)).username, "😀".repeat(100));
    });

    await t.test("failed external identity insertion rolls user and profile back", async () => {
      const before = await f.totals();
      await assert.rejects(() => withWriteFailure(store, /^INSERT INTO .*external_accounts/, async () => f.external("identity-rollback", "回滚")), /injected external storage failure/);
      assert.deepEqual(await f.totals(), before);
      assert.equal((await f.rows("external_accounts", "WHERE provider_hash=? AND subject=?", [f.providerHash, "identity-rollback"])).length, 0);
      const retry = await f.external("identity-rollback", "重试成功");
      assert.equal((await store.getArchive(retry.id)).revision, 0);
    });

    await t.test("external session exposes hashes only, caps expiry and requires exact binding", async () => {
      const user = await f.external("sessions", "会话账号"), binding = f.binding("sessions");
      await assert.rejects(async () => store.createSession(user.id), validationError);
      const issued = await store.rotateSession(user.id, undefined, 30, binding);
      assert.equal(issued.expiresAt, binding.upstreamExpiresAt);
      assert.deepEqual(await store.getSession(issued.token), { userId: user.id, csrfToken: issued.csrfToken, expiresAt: issued.expiresAt, external: binding });
      const persisted = (await f.rows("external_sessions", "WHERE token_hash=?", [digest(issued.token)]))[0];
      assert.deepEqual(Object.keys(persisted).sort(), ["provider_hash", "subject", "token_hash", "upstream_expires_at", "upstream_token_hash"]);
      assert.equal(persisted.token_hash, digest(issued.token)); assert.equal(persisted.upstream_token_hash, binding.upstreamTokenHash);
      const before = await f.totals();
      for (const invalid of [undefined, null, [], {}, { ...binding, providerHash: digest(f.providerHash) }, { ...binding, subject: "Sessions" }, { ...binding, subject: "" }, { ...binding, subject: "a".repeat(65) }, { ...binding, upstreamTokenHash: "raw-upstream-token" }, { ...binding, upstreamTokenHash: "z".repeat(64) }, { ...binding, upstreamTokenHash: "a".repeat(63) + "\n" }, { ...binding, upstreamExpiresAt: f.now() }, { ...binding, upstreamExpiresAt: f.now() - 1 }, { ...binding, upstreamExpiresAt: String(f.now() + 1) }, { ...binding, upstreamExpiresAt: f.now() + 0.5 }, { ...binding, upstreamExpiresAt: Infinity }, { ...binding, upstreamExpiresAt: NaN }]) {
        await assert.rejects(async () => store.rotateSession(user.id, issued.token, 30, invalid), validationError);
        assert.equal((await store.getSession(issued.token)).userId, user.id);
      }
      assert.deepEqual(await f.totals(), before);
      const guest = await f.guest(), ordinary = await store.createSession(guest);
      assert.deepEqual(await store.getSession(ordinary.token), { userId: guest, csrfToken: ordinary.csrfToken, expiresAt: ordinary.expiresAt });
      await assert.rejects(async () => store.rotateSession(guest, ordinary.token, 30, binding), validationError);
      assert.equal((await store.getSession(ordinary.token)).userId, guest);
      await store.register(guest, uniqueName(), "ordinary-password-hash");
      await assert.rejects(async () => store.rotateSession(guest, ordinary.token, 30, binding), validationError);
      assert.equal((await store.getSession(ordinary.token)).userId, guest);
      const short = await store.rotateSession(user.id, issued.token, 1 / 86400, binding);
      assert.equal(short.expiresAt, f.now() + 1000);
      assert.equal(await store.getSession(issued.token), null);
      assert.equal((await f.rows("external_sessions", "WHERE token_hash=?", [digest(issued.token)])).length, 0);
      f.advance(1000); assert.equal(await store.getSession(short.token), null);
      const refreshed = await store.rotateSession(user.id, short.token, 30, f.binding("sessions"));
      assert.equal((await store.getSession(refreshed.token)).userId, user.id);
      await store.deleteSession(refreshed.token);
      assert.equal(await store.getSession(refreshed.token), null);
      assert.equal((await f.rows("external_sessions", "WHERE token_hash=?", [digest(refreshed.token)])).length, 0);
    });

    await t.test("binding insert and previous deletion failures preserve the old session atomically", async () => {
      const user = await f.external("rotate-rollback", "轮换回滚"), oldBinding = f.binding("rotate-rollback");
      const old = await store.rotateSession(user.id, undefined, 30, oldBinding), before = await f.totals();
      for (const pattern of [/^INSERT INTO .*external_sessions/, /^DELETE FROM .*sessions.*WHERE token_hash/]) {
        await assert.rejects(() => withWriteFailure(store, pattern, async () => store.rotateSession(user.id, old.token, 30, f.binding("rotate-rollback"))), /injected external storage failure/);
        assert.deepEqual(await store.getSession(old.token), { userId: user.id, csrfToken: old.csrfToken, expiresAt: old.expiresAt, external: oldBinding });
        assert.deepEqual(await f.totals(), before);
      }
      const next = await store.rotateSession(user.id, old.token, 30, f.binding("rotate-rollback"));
      assert.equal(await store.getSession(old.token), null);
      assert.equal((await store.getSession(next.token)).userId, user.id);
    });

    await t.test("deleting an external user cascades only its Collector records", async () => {
      const user = await f.external("cascade", "级联账号"), ordinary = await f.guest();
      const ext = await store.rotateSession(user.id, undefined, 30, f.binding("cascade")), local = await store.createSession(ordinary);
      await f.remove("users", "WHERE id=?", [user.id]);
      assert.equal(await store.publicUser(user.id), null); assert.equal(await store.getSession(ext.token), null);
      assert.equal((await f.rows("external_accounts", "WHERE user_id=?", [user.id])).length, 0);
      assert.equal((await f.rows("profiles", "WHERE user_id=?", [user.id])).length, 0);
      assert.equal((await f.rows("external_sessions", "WHERE token_hash=?", [digest(ext.token)])).length, 0);
      assert.deepEqual(await store.publicUser(ordinary), { id: ordinary, username: null, isGuest: true });
      assert.equal((await store.getSession(local.token)).userId, ordinary);
    });
  });
}

test("SQLite upgrades an existing eight-table database without changing local identities", async () => {
  const database = await createSQLiteDatabase(":memory:");
  try {
    database.exec("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL) STRICT");
    database.exec(readFileSync(new URL("../database/migrations/001_initial.sql", import.meta.url), "utf8"));
    database.prepare("INSERT INTO schema_migrations VALUES(1,?)").run(123);
    const id = randomUUID(); database.prepare("INSERT INTO users VALUES(?,?,?,?)").run(id, "legacy-user", "legacy-password-hash", 123);
    database.prepare("INSERT INTO sessions VALUES(?,?,?,?,?)").run(digest("legacy-session"), id, "legacy-csrf", Date.now() + 60000, 123);
    const store = new ArchiveStore(":memory:", { database });
    assert.deepEqual(store.publicUser(id), { id, username: "legacy-user", isGuest: false });
    assert.equal(store.findUser("LEGACY-USER").password_hash, "legacy-password-hash");
    assert.equal(store.getSession("legacy-session").userId, id);
    assert.deepEqual(database.prepare("SELECT version FROM schema_migrations ORDER BY version").all().map(row => row.version), [1, 2]);
    const tables = database.prepare("PRAGMA table_list").all();
    for (const name of ["external_accounts", "external_sessions"]) assert.equal(tables.find(row => row.name === name).strict, 1);
    assert.deepEqual(store.health(), { database: "sqlite", schemaVersion: 2 });
  } finally { database.close(); }
});
