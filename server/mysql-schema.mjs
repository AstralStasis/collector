export const COLLECTOR_TABLES = Object.freeze([
  "schema_migrations", "users", "catalog_items", "catalog_metadata",
  "exchange_offers", "profiles", "collection_entries", "sessions", "external_accounts", "external_sessions",
]);

export function validateTablePrefix(prefix) {
  if (typeof prefix !== "string" || (prefix !== "" && (!/^[a-z][a-z0-9_]{0,31}$/.test(prefix) || /[^a-z0-9_]/.test(prefix)))) {
    throw new Error("DB_TABLE_PREFIX must be empty or match /^[a-z][a-z0-9_]{0,31}$/.");
  }
  return prefix;
}

export function collectorTableIdentifiers(prefix) {
  validateTablePrefix(prefix);
  const tables = Object.create(null);
  for (const base of COLLECTOR_TABLES) tables[base] = "`" + prefix + base + "`";
  return Object.freeze(tables);
}

export function renderCollectorMigration(template, table) {
  const sql = template.replace(/\$\{TABLE_([A-Z_]+)\}/g, (placeholder, name) => table(name.toLowerCase()));
  if (/\$\{/.test(sql)) throw new Error("Unknown Collector MySQL migration placeholder.");
  return sql.split(";").map(statement => statement.trim()).filter(Boolean);
}

// This describes the existing migration, including its legacy empty-prefix form.
// Compare structural keys instead of auto-generated constraint/index names.
const column = (type, nullable = false, charset = null, collation = null, defaultValue = null, extra = "") => ({ type, nullable, charset, collation, defaultValue, extra });
const text = (type, nullable = false, defaultValue = null) => column(type, nullable, "utf8mb4", "utf8mb4_bin", defaultValue);
const ascii = (type, nullable = false, binary = true) => column(type, nullable, "ascii", binary ? "ascii_bin" : "ascii_general_ci");
const schema = {
  schema_migrations: { columns: { version: column("int"), applied_at: column("bigint") }, primary: ["version"] },
  users: {
    columns: { id: ascii("char(36)"), username: column("varchar(32)", true, "utf8mb4", "utf8mb4_0900_as_ci"), password_hash: text("varchar(512)", true), created_at: column("bigint") },
    primary: ["id"], unique: [["username"]],
    checks: ["(username IS NULL AND password_hash IS NULL) OR (username IS NOT NULL AND password_hash IS NOT NULL)"],
  },
  catalog_items: {
    columns: { item_key: ascii("varchar(96)"), sort_order: column("bigint unsigned", false, null, null, null, "auto_increment"), game_id: column("bigint"), category: text("varchar(64)"), name: text("varchar(255)"), english: text("varchar(255)"), patch: text("varchar(32)"), source_type: text("varchar(64)"), document: column("json") },
    primary: ["item_key"], unique: [["sort_order"]], indexes: [["category"]],
  },
  catalog_metadata: {
    columns: { id: column("tinyint"), digest: ascii("char(64)", false, false), document: column("json"), updated_at: column("bigint") },
    primary: ["id"], checks: ["id = 1"],
  },
  exchange_offers: {
    columns: { item_key: ascii("varchar(96)"), currency: text("varchar(64)"), amount: column("bigint"), expansion: text("varchar(32)", false, ""), region: text("varchar(128)", false, ""), rank: column("int", true) },
    primary: ["item_key", "currency", "amount", "expansion", "region"], indexes: [["currency", "expansion", "region"]],
    foreign: [["item_key", "catalog_items", "item_key", "CASCADE"]], checks: ["amount >= 0"],
  },
  profiles: {
    columns: { user_id: ascii("char(36)"), display_name: text("varchar(72)"), server_name: text("varchar(96)"), is_demo: column("tinyint"), preferences: column("json"), activity: column("json"), revision: column("bigint", false, null, null, "0"), updated_at: column("bigint") },
    primary: ["user_id"], foreign: [["user_id", "users", "id", "CASCADE"]], checks: ["is_demo IN (0, 1)", "revision >= 0"],
  },
  collection_entries: {
    columns: { user_id: ascii("char(36)"), item_key: ascii("varchar(96)"), owned: column("tinyint", false, null, null, "0"), wishlist: column("tinyint", false, null, null, "0"), plan_position: column("int", true) },
    primary: ["user_id", "item_key"], indexes: [["user_id", "plan_position"]],
    foreign: [["user_id", "users", "id", "CASCADE"], ["item_key", "catalog_items", "item_key", "RESTRICT"]],
    checks: ["owned IN (0, 1)", "wishlist IN (0, 1)", "plan_position >= 0", "NOT (owned = 1 AND wishlist = 1)", "owned = 1 OR wishlist = 1 OR plan_position IS NOT NULL"],
  },
  sessions: {
    columns: { token_hash: ascii("char(64)"), user_id: ascii("char(36)"), csrf_token: ascii("varchar(64)", false, false), expires_at: column("bigint"), created_at: column("bigint") },
    primary: ["token_hash"], indexes: [["expires_at"]], foreign: [["user_id", "users", "id", "CASCADE"]],
  },
  external_accounts: {
    columns: { provider_hash: ascii("char(64)"), subject: text("varchar(64)"), user_id: ascii("char(36)"), username: text("varchar(100)"), created_at: column("bigint") },
    primary: ["provider_hash", "subject"], unique: [["user_id"]], foreign: [["user_id", "users", "id", "CASCADE"]],
  },
  external_sessions: {
    columns: { token_hash: ascii("char(64)"), provider_hash: ascii("char(64)"), subject: text("varchar(64)"), upstream_token_hash: ascii("char(64)"), upstream_expires_at: column("bigint") },
    primary: ["token_hash"], foreign: [["token_hash", "sessions", "token_hash", "CASCADE"]],
  },
};

// MySQL adds redundant parentheses/backticks to CHECK_CLAUSE. Parse the small
// expression grammar used here so grouping still matters during comparison.
function checkSignature(clause) {
  const source = String(clause).toLowerCase().replace(/`([a-z_][a-z0-9_]*)`/g, "$1");
  const tokens = source.match(/[a-z_][a-z0-9_]*|[0-9]+|>=|<=|<>|!=|[()=,<>]/g) || [];
  if (tokens.join("") !== source.replace(/\s+/g, "")) throw new Error("Unsupported CHECK expression.");
  let position = 0;
  const take = token => tokens[position] === token && (++position > 0);
  const require = token => { if (!take(token)) throw new Error("Invalid CHECK expression."); };
  function primary() {
    if (take("(")) { const value = or(); require(")"); return value; }
    const token = tokens[position++];
    if (!token || !/^(?:[a-z_][a-z0-9_]*|[0-9]+)$/.test(token)) throw new Error("Invalid CHECK operand.");
    return token;
  }
  function comparison() {
    const left = primary(), operator = tokens[position];
    if (["=", ">=", "<=", "<>", "!=", ">", "<"].includes(operator)) { position++; return [operator, left, primary()]; }
    if (take("is")) { const negative = take("not"); require("null"); return [negative ? "is not null" : "is null", left]; }
    if (take("in")) { const values = []; require("("); do { values.push(primary()); } while (take(",")); require(")"); return ["in", left, values]; }
    return left;
  }
  function not() { return take("not") ? ["not", not()] : comparison(); }
  function and() { let value = not(); while (take("and")) value = ["and", value, not()]; return value; }
  function or() { let value = and(); while (take("or")) value = ["or", value, and()]; return value; }
  const result = or();
  if (position !== tokens.length) throw new Error("Invalid CHECK expression.");
  // MySQL 8.0.24 stores NOT (a = 1 AND b = 1) as a <> 1 OR b <> 1.
  // Normalize negation with SQL-valid De Morgan/comparison rules, retaining
  // the AND/OR tree so different grouping cannot pass the structural check.
  function canonical(value, negative = false) {
    if (!Array.isArray(value)) return negative ? ["not", value] : value;
    const operator = value[0] === "!=" ? "<>" : value[0];
    if (operator === "not") return canonical(value[1], !negative);
    if (operator === "and" || operator === "or") {
      return [negative ? (operator === "and" ? "or" : "and") : operator, canonical(value[1], negative), canonical(value[2], negative)];
    }
    const inverse = { "=": "<>", "<>": "=", ">": "<=", "<": ">=", ">=": "<", "<=": ">", "is null": "is not null", "is not null": "is null" };
    const normalized = [negative && inverse[operator] ? inverse[operator] : operator].concat(value.slice(1));
    return negative && !inverse[operator] ? ["not", normalized] : normalized;
  }
  return JSON.stringify(canonical(result));
}

const signature = value => JSON.stringify(value);
const normalizeType = value => String(value).toLowerCase().replace(/^(tinyint|smallint|mediumint|int|bigint)\([0-9]+\)/, "$1");
const restrict = value => value === "NO ACTION" ? "RESTRICT" : value;

export async function preflightCollectorSchema(connection, { database, tablePrefix = "", versions = [1, 2] }) {
  validateTablePrefix(tablePrefix);
  const identifiers = collectorTableIdentifiers(tablePrefix);
  const names = COLLECTOR_TABLES.map(base => tablePrefix + base);
  const slots = "(" + names.map(() => "?").join(", ") + ")";
  const where = "TABLE_SCHEMA = ? AND TABLE_NAME IN " + slots;
  const values = [database].concat(names);
  const [tables] = await connection.execute("SELECT TABLE_NAME AS table_name, TABLE_TYPE AS table_type, ENGINE AS engine, TABLE_COLLATION AS table_collation FROM information_schema.TABLES WHERE " + where, values);
  const byName = new Map(tables.map(table => [table.table_name, table]));
  const missing = names.filter(name => !byName.has(name));
  if (!tables.length) return { missing, appliedVersions: new Set() };
  const fail = (name, detail) => { throw new Error("Collector MySQL schema conflict for " + name + ": " + detail + ". No Collector tables were created or changed; choose an unused DB_TABLE_PREFIX or restore the expected Collector schema."); };
  for (const table of tables) if (!names.includes(table.table_name)) fail(table.table_name, "unexpected Collector table name or case");
  for (const base of COLLECTOR_TABLES) {
    const table = byName.get(tablePrefix + base);
    if (table && (table.table_type !== "BASE TABLE" || String(table.engine).toLowerCase() !== "innodb" || (base !== "schema_migrations" && table.table_collation !== "utf8mb4_bin"))) fail(table.table_name, "expected a Collector InnoDB base table with its original collation");
  }
  const [triggers] = await connection.execute("SELECT EVENT_OBJECT_TABLE AS table_name, TRIGGER_NAME AS trigger_name FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? AND EVENT_OBJECT_TABLE IN " + slots, values);
  if (triggers.length) fail(triggers[0].table_name, "unexpected trigger " + triggers[0].trigger_name);
  const [incoming] = await connection.execute("SELECT TABLE_SCHEMA AS table_schema, TABLE_NAME AS table_name, REFERENCED_TABLE_NAME AS referenced_table_name FROM information_schema.KEY_COLUMN_USAGE WHERE REFERENCED_TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME IN " + slots, values);
  for (const entry of incoming) if (entry.table_schema !== database || !names.includes(entry.table_name)) fail(entry.referenced_table_name, "foreign key from outside this Collector namespace");
  const [columns] = await connection.execute("SELECT TABLE_NAME AS table_name, COLUMN_NAME AS column_name, COLUMN_TYPE AS column_type, IS_NULLABLE AS is_nullable, CHARACTER_SET_NAME AS character_set_name, COLLATION_NAME AS collation_name, COLUMN_DEFAULT AS column_default, EXTRA AS extra FROM information_schema.COLUMNS WHERE " + where, values);
  const [indexes] = await connection.execute("SELECT TABLE_NAME AS table_name, INDEX_NAME AS index_name, NON_UNIQUE AS non_unique, SEQ_IN_INDEX AS seq_in_index, COLUMN_NAME AS column_name, SUB_PART AS sub_part, INDEX_TYPE AS index_type, IS_VISIBLE AS is_visible FROM information_schema.STATISTICS WHERE " + where, values);
  const [foreign] = await connection.execute("SELECT k.TABLE_NAME AS table_name, k.CONSTRAINT_NAME AS constraint_name, k.COLUMN_NAME AS column_name, k.ORDINAL_POSITION AS ordinal_position, k.REFERENCED_TABLE_SCHEMA AS referenced_table_schema, k.REFERENCED_TABLE_NAME AS referenced_table_name, k.REFERENCED_COLUMN_NAME AS referenced_column_name, r.DELETE_RULE AS delete_rule, r.UPDATE_RULE AS update_rule FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA=k.CONSTRAINT_SCHEMA AND r.TABLE_NAME=k.TABLE_NAME AND r.CONSTRAINT_NAME=k.CONSTRAINT_NAME WHERE k." + where.replace(/TABLE_NAME/g, "k.TABLE_NAME") + " AND k.REFERENCED_TABLE_NAME IS NOT NULL", values);
  const [checks] = await connection.execute("SELECT t.TABLE_NAME AS table_name, c.CHECK_CLAUSE AS check_clause, t.ENFORCED AS enforced FROM information_schema.TABLE_CONSTRAINTS t JOIN information_schema.CHECK_CONSTRAINTS c ON c.CONSTRAINT_SCHEMA=t.CONSTRAINT_SCHEMA AND c.CONSTRAINT_NAME=t.CONSTRAINT_NAME WHERE t." + where.replace(/TABLE_NAME/g, "t.TABLE_NAME") + " AND t.CONSTRAINT_TYPE='CHECK'", values);
  for (const base of COLLECTOR_TABLES) {
    const name = tablePrefix + base, expected = schema[base];
    if (!byName.has(name)) continue;
    const actualColumns = columns.filter(entry => entry.table_name === name);
    if (actualColumns.length !== Object.keys(expected.columns).length) fail(name, "unexpected or missing Collector columns");
    for (const entry of actualColumns) {
      const wanted = expected.columns[entry.column_name];
      if (!wanted || normalizeType(entry.column_type) !== wanted.type || (entry.is_nullable === "YES") !== wanted.nullable || entry.character_set_name !== wanted.charset || entry.collation_name !== wanted.collation || (entry.column_default === null ? null : String(entry.column_default)) !== wanted.defaultValue || String(entry.extra).toLowerCase() !== wanted.extra) fail(name, "incompatible column " + entry.column_name);
    }
    const groupedIndexes = new Map();
    for (const entry of indexes.filter(entry => entry.table_name === name)) {
      if (!groupedIndexes.has(entry.index_name)) groupedIndexes.set(entry.index_name, []);
      groupedIndexes.get(entry.index_name).push(entry);
    }
    const actualIndexes = [];
    for (const [indexName, rows] of groupedIndexes) {
      rows.sort((a, b) => Number(a.seq_in_index) - Number(b.seq_in_index));
      if (rows.some(row => row.sub_part !== null || row.index_type !== "BTREE" || row.is_visible !== "YES" || !row.column_name)) fail(name, "incompatible index " + indexName);
      actualIndexes.push({ primary: indexName === "PRIMARY", unique: Number(rows[0].non_unique) === 0, columns: rows.map(row => row.column_name) });
    }
    if (!actualIndexes.some(index => index.primary && index.unique && signature(index.columns) === signature(expected.primary))) fail(name, "incompatible primary key");
    const actualUnique = actualIndexes.filter(index => index.unique && !index.primary).map(index => signature(index.columns)).sort();
    const expectedUnique = (expected.unique || []).map(signature).sort();
    if (signature(actualUnique) !== signature(expectedUnique)) fail(name, "incompatible unique keys");
    for (const index of expected.indexes || []) if (!actualIndexes.some(actual => signature(actual.columns) === signature(index))) fail(name, "missing Collector index on " + index.join(", "));
    const groupedForeign = new Map();
    for (const entry of foreign.filter(entry => entry.table_name === name)) {
      if (!groupedForeign.has(entry.constraint_name)) groupedForeign.set(entry.constraint_name, []);
      groupedForeign.get(entry.constraint_name).push(entry);
    }
    const actualForeign = [];
    for (const rows of groupedForeign.values()) {
      if (rows.length !== 1 || rows[0].referenced_table_schema !== database || restrict(rows[0].update_rule) !== "RESTRICT") fail(name, "incompatible Collector foreign key");
      const entry = rows[0];
      actualForeign.push(signature([entry.column_name, entry.referenced_table_name, entry.referenced_column_name, restrict(entry.delete_rule)]));
    }
    const expectedForeign = (expected.foreign || []).map(entry => signature([entry[0], tablePrefix + entry[1], entry[2], entry[3]])).sort();
    if (signature(actualForeign.sort()) !== signature(expectedForeign)) fail(name, "foreign keys must reference the same Collector namespace with the expected delete rules");
    let actualChecks;
    try {
      actualChecks = checks.filter(entry => entry.table_name === name).map(entry => {
        if (entry.enforced !== "YES") throw new Error("CHECK is not enforced.");
        return checkSignature(entry.check_clause);
      }).sort();
    } catch (error) { fail(name, "incompatible or unenforced Collector CHECK constraint"); }
    if (signature(actualChecks) !== signature((expected.checks || []).map(checkSignature).sort())) fail(name, "incompatible Collector CHECK constraints");
  }
  const appliedVersions = new Set();
  if (byName.has(tablePrefix + "schema_migrations")) {
    const [applied] = await connection.execute("SELECT version FROM " + identifiers.schema_migrations);
    for (const row of applied) {
      const version = Number(row.version);
      if (!versions.includes(version)) fail(tablePrefix + "schema_migrations", "unknown Collector migration version " + row.version);
      appliedVersions.add(version);
    }
  }
  return { missing, appliedVersions };
}
