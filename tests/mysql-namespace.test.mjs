import assert from "assert";
import { readFileSync } from "fs";
import test from "./support/test.mjs";
import { MySQLArchiveStore } from "../server/mysql-store.mjs";
import { COLLECTOR_TABLES, validateTablePrefix, collectorTableIdentifiers, renderCollectorMigration, preflightCollectorSchema } from "../server/mysql-schema.mjs";

const database = "collector_test";
const template = ["001_initial.sql", "002_external_auth.sql"].map(name => readFileSync(new URL("../database/mysql/" + name, import.meta.url), "utf8").replace(/\r\n?/g, "\n")).join("\n");
const storeSource = readFileSync(new URL("../server/mysql-store.mjs", import.meta.url), "utf8");

// Build independent metadata from the migration template, rather than importing
// the preflight's expected schema. No MySQL socket is opened by these tests.
function fixture(prefix = "collector_") {
  const result = { tables: [], columns: [], indexes: [], foreign: [], checks: [], triggers: [], incoming: [], versions: [1, 2] };
  function addTable(name, body, collation) {
    const table_name = prefix + name;
    result.tables.push({ table_name, table_type: "BASE TABLE", engine: "InnoDB", table_collation: collation });
    let indexNumber = 0, foreignNumber = 0;
    function index(columns, unique, primary) {
      const index_name = primary ? "PRIMARY" : "generated_" + indexNumber++;
      columns.forEach((column_name, position) => result.indexes.push({ table_name, index_name, non_unique: unique ? 0 : 1, seq_in_index: position + 1, column_name, sub_part: null, index_type: "BTREE", is_visible: "YES" }));
    }
    for (const source of body.split("\n")) {
      const line = source.trim().replace(/,$/, "");
      if (!line) continue;
      let match;
      if ((match = /^PRIMARY KEY \(([^)]+)\)$/.exec(line))) { index(match[1].split(/,\s*/), true, true); continue; }
      if ((match = /^INDEX \w+ \(([^)]+)\)$/.exec(line))) { index(match[1].split(/,\s*/), false, false); continue; }
      if ((match = /^FOREIGN KEY \((\w+)\) REFERENCES \$\{TABLE_(\w+)\}\((\w+)\)( ON DELETE CASCADE)?$/.exec(line))) {
        result.foreign.push({ table_name, constraint_name: table_name + "_ibfk_" + ++foreignNumber, column_name: match[1], ordinal_position: 1, referenced_table_schema: database, referenced_table_name: prefix + match[2].toLowerCase(), referenced_column_name: match[3], delete_rule: match[4] ? "CASCADE" : "NO ACTION", update_rule: "NO ACTION" });
        continue;
      }
      if ((match = /^CHECK \((.*)\)$/.exec(line))) {
        result.checks.push({ table_name, check_clause: "((" + match[1].replace(/\b(username|password_hash|id|amount|is_demo|revision|owned|wishlist|plan_position)\b/g, "`$1`") + "))", enforced: "YES" });
        continue;
      }
      match = /^`?(\w+)`? ((?:CHAR|VARCHAR)\([0-9]+\)|(?:BIGINT|TINYINT|INT|JSON))( UNSIGNED)?(.*)$/.exec(line);
      assert.ok(match, "Unparsed migration definition: " + line);
      const column_name = match[1], tail = match[4];
      const character = /^(?:CHAR|VARCHAR)/.test(match[2]);
      const character_set_name = character ? (/CHARACTER SET ascii/.test(tail) ? "ascii" : "utf8mb4") : null;
      const collate = /COLLATE (\w+)/.exec(tail), defaultMatch = /DEFAULT ('[^']*'|[0-9]+)/.exec(tail);
      result.columns.push({ table_name, column_name, column_type: (match[2] + (match[3] || "")).toLowerCase(), is_nullable: /NOT NULL|PRIMARY KEY/.test(tail) ? "NO" : "YES", character_set_name, collation_name: character ? (collate ? collate[1] : character_set_name === "ascii" ? "ascii_general_ci" : "utf8mb4_bin") : null, column_default: defaultMatch ? defaultMatch[1].replace(/^'|'$/g, "") : null, extra: /AUTO_INCREMENT/.test(tail) ? "auto_increment" : "" });
      if (/PRIMARY KEY/.test(tail)) index([column_name], true, true);
      if (/UNIQUE/.test(tail)) index([column_name], true, false);
    }
  }
  addTable("schema_migrations", "version INT PRIMARY KEY\napplied_at BIGINT NOT NULL", "latin1_swedish_ci");
  const matcher = /CREATE TABLE IF NOT EXISTS \$\{TABLE_(\w+)\} \(\n([\s\S]+?)\n\) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;/g;
  let match;
  while ((match = matcher.exec(template))) addTable(match[1].toLowerCase(), match[2], "utf8mb4_bin");
  assert.equal(result.tables.length, 10);
  return result;
}

function mockConnection(metadata, version = "8.0.24") {
  const calls = [];
  const connection = {
    calls,
    async execute(sql, values = []) {
      calls.push({ sql, values });
      if (sql === "SELECT VERSION() AS version") return [[{ version }]];
      if (/GET_LOCK/.test(sql)) return [[{ acquired: 1 }]];
      if (/RELEASE_LOCK/.test(sql)) return [[{ released: 1 }]];
      const names = values.slice(1);
      const rows = entries => [entries.filter(entry => names.some(name => name.toLowerCase() === entry.table_name.toLowerCase()))];
      if (/FROM information_schema.TABLES /.test(sql)) return rows(metadata.tables);
      if (/FROM information_schema.COLUMNS /.test(sql)) return rows(metadata.columns);
      if (/FROM information_schema.STATISTICS /.test(sql)) return rows(metadata.indexes);
      if (/FROM information_schema.TRIGGERS /.test(sql)) return rows(metadata.triggers);
      if (/FROM information_schema.KEY_COLUMN_USAGE k /.test(sql)) {
        assert.ok(sql.includes("WHERE k.TABLE_SCHEMA = ? AND k.TABLE_NAME IN"));
        return rows(metadata.foreign);
      }
      if (/FROM information_schema.KEY_COLUMN_USAGE /.test(sql)) return [metadata.incoming];
      if (/FROM information_schema.TABLE_CONSTRAINTS t /.test(sql)) {
        assert.ok(sql.includes("WHERE t.TABLE_SCHEMA = ? AND t.TABLE_NAME IN"));
        return rows(metadata.checks);
      }
      if (/^SELECT version FROM `/.test(sql)) return [metadata.versions.map(value => ({ version: value }))];
      if (/^INSERT INTO `[^`]*schema_migrations`/.test(sql)) return [{ affectedRows: 1 }];
      throw new Error("Unexpected SQL in mock: " + sql);
    },
    async query(sql, values = []) { calls.push({ sql, values }); return [[]]; },
    async getConnection() { return connection; },
    release() {}, destroy() {}, async end() {},
  };
  return connection;
}

function mockStore(metadata, prefix = "collector_", version) {
  const store = Object.create(MySQLArchiveStore.prototype);
  store.database = database; store.tablePrefix = prefix; store.tables = collectorTableIdentifiers(prefix); store.clock = () => 123;
  store.pool = mockConnection(metadata, version);
  store.refreshCatalog = async () => {};
  return store;
}
const writes = calls => calls.filter(call => /^(?:CREATE|ALTER|INSERT|UPDATE|DELETE)\b/.test(call.sql));

test("MySQL namespace prefix is a strict whole string and table access is allowlisted", async () => {
  assert.deepEqual(COLLECTOR_TABLES, ["schema_migrations", "users", "catalog_items", "catalog_metadata", "exchange_offers", "profiles", "collection_entries", "sessions", "external_accounts", "external_sessions"]);
  for (const value of ["", "collector_", "a", "a".repeat(32)]) assert.equal(validateTablePrefix(value), value);
  for (const value of [undefined, null, 1, {}, "Collector_", "1collector_", "a-", "a`", "a.", "a ", "a\n", "a\r\n", "a".repeat(33), "a;DROP TABLE users"]) assert.throws(() => validateTablePrefix(value), /DB_TABLE_PREFIX/);
  const store = new MySQLArchiveStore({ database }, { tablePrefix: "collector_" });
  try {
    assert.equal(store.tablePrefix, "collector_");
    assert.equal(store.table("users"), "`collector_users`");
    for (const base of ["toString", "__proto__", "collector_users", "users`", "auth_sessions"]) assert.throws(() => store.table(base), /Unknown Collector/);
    assert.ok(Object.isFrozen(store.tables));
    const options = store.pool.pool.config.connectionConfig;
    assert.equal(options.multipleStatements, false);
    assert.equal(options.namedPlaceholders, true);
    assert.equal(options.timezone, "+08:00");
    assert.equal(options.clientFlags & 0x08000000, 0); // CLIENT_QUERY_ATTRIBUTES stays disabled.
    assert.equal(options.clientFlags & 0x00010000, 0); // MULTI_STATEMENTS stays disabled.
  } finally { await store.close(); }
});

test("MySQL migration placeholders render only allowlisted names and single statements", () => {
  const store = mockStore(fixture());
  const statements = renderCollectorMigration(template, base => store.table(base));
  assert.equal(statements.length, 9);
  for (const statement of statements) { assert.ok(!/\$\{|;/.test(statement)); assert.match(statement, /^CREATE TABLE IF NOT EXISTS `collector_/); }
  assert.ok(statements.some(statement => statement.includes("REFERENCES `collector_users`(id)")));
  assert.ok(statements.some(statement => statement.includes("REFERENCES `collector_catalog_items`(item_key)")));
  assert.throws(() => renderCollectorMigration("CREATE TABLE ${TABLE_AUTH_SESSIONS} (id INT);", base => store.table(base)), /Unknown Collector/);
  assert.throws(() => renderCollectorMigration("CREATE TABLE ${TABLE_users} (id INT);", base => store.table(base)), /placeholder/);
  assert.ok(!/\b(?:FROM|INTO|UPDATE|JOIN|REFERENCES|TABLE IF NOT EXISTS) (?:schema_migrations|users|catalog_items|catalog_metadata|exchange_offers|profiles|collection_entries|sessions|external_accounts|external_sessions)\b/.test(storeSource));
});

test("MySQL initialization checks version then every existing target before any DDL", async () => {
  for (const prefix of ["", "collector_"]) {
    const store = mockStore(fixture(prefix), prefix);
    await store.initialize();
    assert.equal(store.pool.calls[0].sql, "SELECT VERSION() AS version");
    const lockAt = store.pool.calls.findIndex(call => /GET_LOCK/.test(call.sql));
    const preflightAt = store.pool.calls.findIndex(call => /information_schema.TABLES/.test(call.sql));
    const finalPreflightAt = store.pool.calls.findIndex(call => /^SELECT version FROM/.test(call.sql));
    const firstWriteAt = store.pool.calls.findIndex(call => /^CREATE/.test(call.sql));
    assert.ok(lockAt > 0 && preflightAt > lockAt && firstWriteAt > finalPreflightAt);
    assert.equal(writes(store.pool.calls).length, 1);
    await store.initialize();
    assert.equal(writes(store.pool.calls).length, 2);
  }
  const unsupported = mockStore(fixture(), "collector_", "8.0.23");
  await assert.rejects(() => unsupported.initialize(), /8.0.24/);
  assert.equal(unsupported.pool.calls.length, 1);
});

test("MySQL preflight allows empty namespaces and interrupted canonical partial schemas", async () => {
  const empty = fixture();
  for (const key of ["tables", "columns", "indexes", "foreign", "checks"]) empty[key] = [];
  const store = mockStore(empty);
  await store.initialize();
  assert.equal(writes(store.pool.calls).filter(call => /^CREATE/.test(call.sql)).length, 10);
  assert.equal(writes(store.pool.calls).filter(call => /^INSERT/.test(call.sql)).length, 2);
  const partial = fixture();
  for (const key of ["tables", "columns", "indexes", "foreign", "checks"]) partial[key] = partial[key].filter(row => row.table_name === "collector_users");
  const partialStore = mockStore(partial);
  await partialStore.initialize();
  assert.equal(writes(partialStore.pool.calls).filter(call => /^CREATE/.test(call.sql)).length, 10);
  const interrupted = fixture(); interrupted.tables = interrupted.tables.filter(table => table.table_name !== "collector_sessions");
  const repaired = mockStore(interrupted);
  await repaired.initialize();
  assert.equal(writes(repaired.pool.calls).filter(call => /^CREATE/.test(call.sql)).length, 10);
  assert.equal(writes(repaired.pool.calls).filter(call => /^INSERT/.test(call.sql)).length, 0);
});

test("MySQL refuses FF14WEB users before creating any Collector table while prefixes isolate it", async () => {
  const ff = fixture("");
  ff.tables = ["users", "auth_sessions", "site_settings", "data_migrations"].map(table_name => ({ table_name, table_type: "BASE TABLE", engine: "InnoDB", table_collation: "utf8mb4_bin" }));
  ff.columns = [{ table_name: "users", column_name: "id", column_type: "bigint unsigned", is_nullable: "NO", character_set_name: null, collation_name: null, column_default: null, extra: "auto_increment" }];
  const unsafe = mockStore(ff, "");
  await assert.rejects(() => unsafe.initialize(), /schema conflict for users.*DB_TABLE_PREFIX/);
  assert.equal(writes(unsafe.pool.calls).length, 0);
  assert.ok(unsafe.pool.calls.some(call => /RELEASE_LOCK/.test(call.sql)));
  const safe = mockStore(ff);
  await safe.initialize();
  assert.equal(writes(safe.pool.calls).filter(call => /^CREATE/.test(call.sql)).length, 10);
});

test("MySQL rejects incompatible schemas, triggers and cross-namespace foreign keys with zero writes", async () => {
  const cases = [
    data => { data.tables[7].table_name = "COLLECTOR_SESSIONS"; },
    data => { data.tables[7].engine = "MyISAM"; },
    data => { data.tables[7].table_type = "VIEW"; },
    data => { data.tables[7].table_collation = "utf8mb4_0900_ai_ci"; },
    data => { data.columns.find(row => row.table_name === "collector_users" && row.column_name === "id").column_type = "bigint"; },
    data => { data.columns.find(row => row.column_name === "username").is_nullable = "NO"; },
    data => { data.columns.find(row => row.column_name === "username").collation_name = "utf8mb4_bin"; },
    data => { data.columns.push({ table_name: "collector_sessions", column_name: "required_extra", column_type: "int", is_nullable: "NO" }); },
    data => { data.indexes = data.indexes.filter(row => row.table_name !== "collector_users" || row.index_name !== "PRIMARY"); },
    data => { data.indexes.find(row => row.column_name === "username").sub_part = 4; },
    data => { data.indexes.find(row => row.column_name === "username").non_unique = 1; },
    data => { data.foreign[0].referenced_table_name = "catalog_items"; },
    data => { data.foreign[0].referenced_table_schema = "ff14web"; },
    data => { data.foreign[0].delete_rule = "SET NULL"; },
    data => { data.foreign = data.foreign.slice(1); },
    data => { data.checks[0].enforced = "NO"; },
    data => { data.checks = data.checks.slice(1); },
    data => { data.checks[0].check_clause = "username IS NULL AND (password_hash IS NULL OR username IS NOT NULL) AND password_hash IS NOT NULL"; },
    data => { data.triggers.push({ table_name: "collector_sessions", trigger_name: "touch_ff_users" }); },
    data => { data.incoming.push({ table_schema: database, table_name: "auth_sessions", referenced_table_name: "collector_users" }); },
    data => { data.incoming.push({ table_schema: "other_database", table_name: "collector_sessions", referenced_table_name: "collector_users" }); },
    data => { data.versions = [1, 2, 3]; },
  ];
  for (const mutate of cases) {
    const data = fixture(); mutate(data);
    const store = mockStore(data);
    await assert.rejects(() => store.initialize(), /Collector MySQL schema conflict/);
    assert.equal(writes(store.pool.calls).length, 0, String(mutate));
  }
});

test("MySQL accepts 8.0.24 CHECK negation rewrites without accepting changed logic", async () => {
  for (const prefix of ["", "collector_"]) {
    const data = fixture(prefix);
    const check = data.checks.find(entry => entry.table_name === prefix + "collection_entries" && /NOT/.test(entry.check_clause));
    // Exact CHECK_CLAUSE returned by the MySQL 8.0.24 integration fixture.
    check.check_clause = "((`owned` <> 1) or (`wishlist` <> 1))";
    const store = mockStore(data, prefix);
    await store.initialize();
    await store.initialize();
    assert.equal(writes(store.pool.calls).length, 2);
  }
  for (const clause of [
    "((`owned` <> 1) and (`wishlist` <> 1))",
    "NOT (owned = 1 OR wishlist = 1)",
    "((`owned` <> 1) or (`wishlist` = 1))",
    "((`owned` <> 0) or (`wishlist` <> 1))",
  ]) {
    const data = fixture();
    data.checks.find(entry => entry.table_name === "collector_collection_entries" && /NOT/.test(entry.check_clause)).check_clause = clause;
    const store = mockStore(data);
    await assert.rejects(() => store.initialize(), /Collector MySQL schema conflict/);
    assert.equal(writes(store.pool.calls).length, 0);
  }
});

test("MySQL preflight metadata is parameterized and locks differ by database and prefix", async () => {
  const connection = mockConnection(fixture());
  const state = await preflightCollectorSchema(connection, { database, tablePrefix: "collector_" });
  assert.equal(state.missing.length, 0);
  assert.ok(state.appliedVersions.has(1));
  for (const call of connection.calls.filter(call => /information_schema/.test(call.sql))) {
    assert.ok(!call.sql.includes(database) && !call.sql.includes("collector_users"));
    assert.equal(call.values[0], database);
    assert.equal(call.values.length, 11);
  }
  const locks = [];
  for (const pair of [[database, ""], [database, "collector_"], ["other_database", "collector_"]]) {
    const store = mockStore(fixture(pair[1]), pair[1]); store.database = pair[0];
    await store.withLock("migrate", async () => {});
    const lock = store.pool.calls.find(call => /GET_LOCK/.test(call.sql)).values[0];
    assert.ok(lock.length <= 64); locks.push(lock);
  }
  assert.equal(new Set(locks).size, 3);
});

test("MySQL upgrades canonical version-1 namespaces and recovers external migration under one named lock", async () => {
  for (const prefix of ["", "collector_"]) {
    for (const existingExternal of [[], ["external_accounts"], ["external_accounts", "external_sessions"]]) {
      const data = fixture(prefix); data.versions = [1];
      const retained = new Set(COLLECTOR_TABLES.filter(base => !/^external_/.test(base) || existingExternal.includes(base)).map(base => prefix + base));
      for (const key of ["tables", "columns", "indexes", "foreign", "checks"]) data[key] = data[key].filter(row => retained.has(row.table_name));
      const store = mockStore(data, prefix);
      await store.initialize();
      const calls = store.pool.calls, mutations = writes(calls);
      assert.deepEqual(mutations.filter(call => /^INSERT/.test(call.sql)).map(call => call.values[0]), [2]);
      assert.ok(mutations.some(call => call.sql.includes("CREATE TABLE IF NOT EXISTS `" + prefix + "external_accounts`")));
      assert.ok(mutations.some(call => call.sql.includes("CREATE TABLE IF NOT EXISTS `" + prefix + "external_sessions`")));
      const lockAt = calls.findIndex(call => /GET_LOCK/.test(call.sql)), releaseAt = calls.findIndex(call => /RELEASE_LOCK/.test(call.sql));
      const finalReadAt = calls.findIndex(call => /^SELECT version FROM/.test(call.sql));
      const firstWriteAt = calls.findIndex(call => /^(CREATE|INSERT)/.test(call.sql));
      assert.ok(lockAt < finalReadAt && finalReadAt < firstWriteAt && firstWriteAt < releaseAt);
      assert.equal(calls.filter(call => /GET_LOCK/.test(call.sql)).length, 1);
      assert.equal(calls.filter(call => /RELEASE_LOCK/.test(call.sql)).length, 1);
      assert.equal(calls[lockAt].values[0], calls[releaseAt].values[0]);
    }
  }
});

test("MySQL external table collisions are rejected before all DDL and stay in Collector namespace", async () => {
  const cases = [
    data => { data.columns.find(row => row.table_name === "collector_external_accounts" && row.column_name === "subject").collation_name = "utf8mb4_0900_ai_ci"; },
    data => { data.columns.find(row => row.table_name === "collector_external_accounts" && row.column_name === "username").column_type = "varchar(32)"; },
    data => { data.indexes = data.indexes.filter(row => row.table_name !== "collector_external_accounts" || row.column_name !== "user_id"); },
    data => { data.indexes.find(row => row.table_name === "collector_external_accounts" && row.index_name === "PRIMARY" && row.column_name === "subject").column_name = "user_id"; },
    data => { data.foreign.find(row => row.table_name === "collector_external_accounts").referenced_table_name = "users"; },
    data => { data.foreign.find(row => row.table_name === "collector_external_sessions").referenced_table_name = "auth_sessions"; },
    data => { data.foreign.find(row => row.table_name === "collector_external_sessions").delete_rule = "RESTRICT"; },
    data => { data.columns.push({ table_name: "collector_external_sessions", column_name: "access_token" }); },
    data => { data.triggers.push({ table_name: "collector_external_accounts", trigger_name: "touch_ff_users" }); },
    data => { data.incoming.push({ table_schema: database, table_name: "auth_sessions", referenced_table_name: "collector_external_sessions" }); },
  ];
  for (const mutate of cases) {
    const data = fixture(); data.versions = [1]; mutate(data);
    const store = mockStore(data);
    await assert.rejects(() => store.initialize(), /Collector MySQL schema conflict/);
    assert.equal(writes(store.pool.calls).length, 0, String(mutate));
    assert.ok(store.pool.calls.some(call => /RELEASE_LOCK/.test(call.sql)));
  }
});
