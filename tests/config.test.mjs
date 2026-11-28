import test from "./support/test.mjs";
import { strict as assert } from "assert";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { readDatabaseConfig } from "../server/database-config.mjs";
const root = fileURLToPath(new URL("../", import.meta.url));
const read = env => readDatabaseConfig({ root, env });
const legacy = { MYSQL_USER: "legacy", MYSQL_DATABASE: "legacy_archive" };
const canonical = { DB_USER: "collector", DB_NAME: "collector_archive" };

test("database configuration preserves SQLite defaults and explicit selection", () => {
  assert.deepEqual(read({ DATABASE_CLIENT: "sqlite", DATABASE_PATH: ":memory:" }), { client: "sqlite", filename: ":memory:" });
  assert.equal(read({}).client, "sqlite");
  assert.equal(read({ MYSQL_TEST_URL: "test-only-opt-in" }).client, "sqlite");
  assert.equal(read({ DATABASE_CLIENT: "sqlite", DB_USER: "" }).client, "sqlite");
  assert.throws(() => read({ DATABASE_CLIENT: "postgres" }), /DATABASE_CLIENT/);
});

test("legacy MySQL fields override URL credentials and keep existing unprefixed tables", () => {
  const config = read({ MYSQL_URL: "mysql://user:p%40ss%23word@localhost:13306/archive", MYSQL_HOST: "127.0.0.1", MYSQL_USER: "app", MYSQL_PASSWORD: "", MYSQL_CONNECTION_LIMIT: "4" });
  assert.deepEqual(config, { client: "mysql", tablePrefix: "", connection: { host: "127.0.0.1", user: "app", password: "", database: "archive", port: 13306, connectionLimit: 4, connectTimeout: 10000 } });
  const decoded = read({ MYSQL_URL: "mysql://user:p%40ss%23word@localhost/archive" });
  assert.equal(decoded.connection.password, "p@ss#word");
  assert.equal(decoded.tablePrefix, "");
  assert.equal(read(legacy).connection.host, "127.0.0.1");
});

test("canonical DB identity is a complete family and defaults to collector tables", () => {
  const env = { DB_HOST: "db.internal", DB_PORT: "23306", DB_USER: "collector", DB_PASSWORD: "", DB_NAME: "ffxiv_hunt_control", DB_CONNECTION_LIMIT: "6", DB_CONNECT_TIMEOUT: "1200" };
  const config = read(env);
  assert.deepEqual(config, { client: "mysql", tablePrefix: "collector_", connection: { host: "db.internal", port: 23306, user: "collector", password: "", database: "ffxiv_hunt_control", connectionLimit: 6, connectTimeout: 1200 } });
  assert.deepEqual(read({ ...env, MYSQL_HOST: "old-host", MYSQL_PORT: "13306", MYSQL_USER: "old-user", MYSQL_PASSWORD: "old-secret", MYSQL_DATABASE: "old-db", MYSQL_URL: "not-a-valid-legacy-url", MYSQL_CONNECTION_LIMIT: "2", MYSQL_CONNECT_TIMEOUT: "3000" }), config);
});

test("canonical identity never inherits legacy host port password or URL", () => {
  const config = read({ ...canonical, MYSQL_HOST: "old-host", MYSQL_PORT: "13306", MYSQL_PASSWORD: "old-secret", MYSQL_URL: "mysql://old:secret@old-url:13307/old_db" });
  assert.equal(config.connection.host, "127.0.0.1");
  assert.equal(config.connection.port, 3306);
  assert.equal(config.connection.password, "");
  assert.equal(config.connection.user, canonical.DB_USER);
  assert.equal(config.connection.database, canonical.DB_NAME);
});

test("any canonical identity key selects DB credentials even when empty", () => {
  const completeLegacy = { ...legacy, MYSQL_HOST: "old-host", MYSQL_PASSWORD: "old-secret", MYSQL_URL: "mysql://url:secret@localhost/url_db" };
  for (const key of ["DB_HOST", "DB_PORT", "DB_USER", "DB_PASSWORD", "DB_NAME"]) {
    for (const value of ["", "configured"]) {
      assert.throws(() => read({ ...completeLegacy, [key]: value }), /DB_USER.*DB_NAME/, key + " must not inherit legacy credentials");
    }
  }
  assert.throws(() => read({ ...canonical, DB_USER: "", ...legacy }), /DB_USER/);
  assert.throws(() => read({ ...canonical, DB_NAME: "", ...legacy }), /DB_NAME/);
  assert.throws(() => read({ ...canonical, DB_HOST: "" }), /non-empty host/);
});

test("canonical and legacy explicit empty passwords are preserved", () => {
  assert.equal(read({ ...canonical, DB_PASSWORD: "", MYSQL_PASSWORD: "legacy-secret" }).connection.password, "");
  assert.equal(read({ MYSQL_URL: "mysql://user:url-secret@localhost/archive", MYSQL_PASSWORD: "" }).connection.password, "");
});

test("partial database settings never silently select SQLite", () => {
  const fields = ["HOST", "PORT", "USER", "PASSWORD", "NAME", "CONNECTION_LIMIT", "CONNECT_TIMEOUT", "SSL", "SSL_CA", "TABLE_PREFIX"];
  for (const prefix of ["DB_", "MYSQL_"]) {
    for (const field of fields) {
      const key = prefix + (prefix === "MYSQL_" && field === "NAME" ? "DATABASE" : field);
      for (const value of ["", "configured"]) assert.throws(() => read({ [key]: value }), Error, key + "=" + value);
    }
  }
  assert.throws(() => read({ MYSQL_URL: "" }), /MYSQL_USER.*MYSQL_DATABASE/);
  assert.throws(() => read({ DATABASE_CLIENT: "mysql" }), /MYSQL_USER.*MYSQL_DATABASE/);
});

test("canonical tuning overrides legacy tuning without changing the identity namespace", () => {
  const config = read({ ...legacy, DB_CONNECTION_LIMIT: "7", MYSQL_CONNECTION_LIMIT: "3", DB_CONNECT_TIMEOUT: "1500", MYSQL_CONNECT_TIMEOUT: "2500", DB_SSL: "false", MYSQL_SSL: "true", DB_SSL_CA: "", MYSQL_SSL_CA: "missing.pem" });
  assert.equal(config.tablePrefix, "");
  assert.equal(config.connection.user, legacy.MYSQL_USER);
  assert.equal(config.connection.connectionLimit, 7);
  assert.equal(config.connection.connectTimeout, 1500);
  assert.equal(config.connection.ssl, undefined);
  const inherited = read({ ...canonical, MYSQL_CONNECTION_LIMIT: "3", MYSQL_CONNECT_TIMEOUT: "2500", MYSQL_SSL: "true" });
  assert.equal(inherited.tablePrefix, "collector_");
  assert.equal(inherited.connection.connectionLimit, 3);
  assert.equal(inherited.connection.connectTimeout, 2500);
  assert.equal(inherited.connection.ssl.rejectUnauthorized, true);
  assert.equal(read({ ...legacy, DB_CONNECTION_LIMIT: "", DB_CONNECT_TIMEOUT: "" }).tablePrefix, "");
});

test("explicit canonical table prefixes override legacy prefixes including empty strings", () => {
  assert.equal(read({ ...canonical, DB_TABLE_PREFIX: "", MYSQL_TABLE_PREFIX: "old_" }).tablePrefix, "");
  assert.equal(read({ ...legacy, DB_TABLE_PREFIX: "collector_", MYSQL_TABLE_PREFIX: "old_" }).tablePrefix, "collector_");
  assert.equal(read({ ...legacy, MYSQL_TABLE_PREFIX: "old_" }).tablePrefix, "old_");
  assert.equal(read({ ...legacy, MYSQL_TABLE_PREFIX: "" }).tablePrefix, "");
  for (const value of ["", "a", "collector_", "a0_", "a".repeat(32)]) assert.equal(read({ ...canonical, DB_TABLE_PREFIX: value }).tablePrefix, value);
});

test("canonical identity ignores leftover legacy table prefixes", () => {
  for (const MYSQL_TABLE_PREFIX of ["", "old_", "x;DROP TABLE users", "x\n"]) assert.equal(read({ ...canonical, MYSQL_TABLE_PREFIX }).tablePrefix, "collector_");
  assert.equal(read({ ...canonical, DB_TABLE_PREFIX: "", MYSQL_TABLE_PREFIX: "old_" }).tablePrefix, "");
});

test("canonical and legacy table prefixes reject unsafe identifiers", () => {
  for (const key of ["DB_TABLE_PREFIX", "MYSQL_TABLE_PREFIX"]) {
    for (const value of ["Collector_", "1collector_", "_collector", "collector-", "a".repeat(33), "x;DROP TABLE users", "x\n"]) {
      assert.throws(() => read({ ...(key === "DB_TABLE_PREFIX" ? canonical : legacy), [key]: value }), Error, key + " must reject " + JSON.stringify(value));
    }
  }
});

test("canonical and legacy TLS retain certificate verification and load the selected CA", () => {
  const ca = readFileSync(new URL("./support/test.mjs", import.meta.url), "utf8");
  const config = read({ ...canonical, DB_SSL: "true", MYSQL_SSL: "false", DB_SSL_CA: "tests/support/test.mjs", MYSQL_SSL_CA: "missing.pem" });
  assert.deepEqual(config.connection.ssl, { rejectUnauthorized: true, ca });
  const legacyTls = read({ ...legacy, MYSQL_SSL: "true", MYSQL_SSL_CA: "tests/support/test.mjs" });
  assert.deepEqual(legacyTls.connection.ssl, { rejectUnauthorized: true, ca });
  assert.deepEqual(read({ ...legacy, DB_SSL: "true", MYSQL_SSL_CA: "tests/support/test.mjs" }).connection.ssl, { rejectUnauthorized: true, ca });
});

test("MySQL rejects unsafe URLs invalid limits and ambiguous TLS settings", () => {
  for (const prefix of ["DB_", "MYSQL_"]) {
    for (const env of [
      { PORT: "0" }, { PORT: "65536" }, { PORT: "3306x" },
      { CONNECTION_LIMIT: "0" }, { CONNECTION_LIMIT: "101" },
      { CONNECT_TIMEOUT: "-1" }, { CONNECT_TIMEOUT: "120001" }, { SSL: "disable-verification" },
      { SSL_CA: "missing.pem" }, { SSL: "false", SSL_CA: "missing.pem" },
    ]) {
      const values = {};
      for (const key of Object.keys(env)) values[prefix + key] = env[key];
      assert.throws(() => read({ ...(prefix === "DB_" ? canonical : legacy), ...values }));
    }
  }
  for (const MYSQL_URL of ["postgres://user:pass@localhost/archive", "mysql://user:secret@localhost/archive?ssl=false", "mysql://user:secret@localhost/archive#hash", "mysql://user:secret@localhost/", "mysql://user:secret@localhost/a%2Fb"]) assert.throws(() => read({ MYSQL_URL }));
  for (const DB_NAME of ["a/b", "a".repeat(65)]) assert.throws(() => read({ ...canonical, DB_NAME }));
  assert.throws(() => read({ MYSQL_URL: "mysql://user:do-not-echo@host/db?invalid=yes" }), error => !error.message.includes("do-not-echo"));
});
