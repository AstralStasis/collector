import { strict as assert } from "assert";
import net from "net";
import test from "./support/test.mjs";
import { MySQLArchiveStore } from "../server/mysql-store.mjs";

const CLIENT_COMPRESS = 0x00000020;
const CLIENT_QUERY_ATTRIBUTES = 0x08000000;
const CLIENT_PROTOCOL_41 = 0x00000200;
const CLIENT_SECURE_CONNECTION = 0x00008000;
const CLIENT_PLUGIN_AUTH = 0x00080000;
const CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA = 0x00200000;
const CLIENT_CONNECT_WITH_DB = 0x00000008;
const CLIENT_CONNECT_ATTRS = 0x00100000;
const CLIENT_SESSION_TRACK = 0x00800000;
const CLIENT_DEPRECATE_EOF = 0x01000000;
const CLIENT_MULTI_RESULTS = 0x00020000;
const SERVER_CAPABILITIES = CLIENT_COMPRESS | CLIENT_QUERY_ATTRIBUTES | CLIENT_PROTOCOL_41 |
  CLIENT_SECURE_CONNECTION | CLIENT_PLUGIN_AUTH | CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA |
  CLIENT_CONNECT_WITH_DB | CLIENT_CONNECT_ATTRS | CLIENT_SESSION_TRACK |
  CLIENT_DEPRECATE_EOF | CLIENT_MULTI_RESULTS | 0x00000001 | 0x00000004 | 0x00002000;
const TEST_PASSWORD = "mysql-security-test-only-password";
const OK_PACKET = Buffer.from([0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00]);

function withDeadline(promise, milliseconds, label) {
  let timer;
  const deadline = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(label + " deadline exceeded")), milliseconds);
  });
  return Promise.race([promise, deadline]).then(value => {
    clearTimeout(timer);
    return value;
  }, error => {
    clearTimeout(timer);
    throw error;
  });
}

function uint16(value) {
  const result = Buffer.alloc(2);
  result.writeUInt16LE(value, 0);
  return result;
}

function uint32(value) {
  const result = Buffer.alloc(4);
  result.writeUInt32LE(value, 0);
  return result;
}

function packet(payload, sequenceId) {
  const header = Buffer.alloc(4);
  header.writeUIntLE(payload.length, 0, 3);
  header[3] = sequenceId;
  return Buffer.concat([header, payload]);
}

function handshakePacket() {
  const payload = Buffer.concat([
    Buffer.from([0x0a]),
    Buffer.from("8.0.24-loopback-test\0", "ascii"),
    uint32(42),
    Buffer.from("12345678", "ascii"),
    Buffer.from([0]),
    uint16(SERVER_CAPABILITIES & 0xffff),
    Buffer.from([45]),
    uint16(2),
    uint16((SERVER_CAPABILITIES >>> 16) & 0xffff),
    Buffer.from([21]),
    Buffer.alloc(10),
    Buffer.from("abcdefghijkl\0", "ascii"),
    Buffer.from("mysql_native_password\0", "ascii"),
  ]);
  return packet(payload, 0);
}

function authSwitchPacket(pluginName, sequenceId) {
  const payload = Buffer.concat([
    Buffer.from([0xfe]),
    Buffer.from(pluginName + "\0", "ascii"),
    Buffer.from("abcdefghijklmnopqrst\0", "ascii"),
  ]);
  return packet(payload, sequenceId);
}

async function listenMysql({ onPacket, closeOnAuthReply }) {
  const records = [];
  const serverErrors = [];
  const server = net.createServer(socket => {
    const record = {
      socket,
      packets: [],
      input: Buffer.alloc(0),
      postSwitchBytes: Buffer.alloc(0),
      authSwitchSent: false,
      handshakeFlags: null,
      failures: [],
    };
    record.firstPacket = new Promise(resolve => { record.resolveFirstPacket = resolve; });
    record.closed = new Promise(resolve => socket.once("close", resolve));
    records.push(record);
    socket.setNoDelay(true);
    socket.on("error", error => {
      record.socketErrors = record.socketErrors || [];
      record.socketErrors.push(error.code || "socket_error");
    });
    socket.on("data", data => {
      if (record.authSwitchSent) record.postSwitchBytes = Buffer.concat([record.postSwitchBytes, data]);
      record.input = Buffer.concat([record.input, data]);
      while (record.input.length >= 4) {
        const size = record.input.readUIntLE(0, 3);
        if (record.input.length < size + 4) break;
        const sequenceId = record.input[3];
        const payload = record.input.slice(4, size + 4);
        record.input = record.input.slice(size + 4);
        const received = { sequenceId, payload };
        record.packets.push(received);
        if (record.packets.length === 1) {
          record.handshakeFlags = payload.length >= 4 ? payload.readUInt32LE(0) : null;
          record.resolveFirstPacket(received);
        }
        try {
          if (onPacket) onPacket(record, received);
          if (closeOnAuthReply && record.authSwitchSent && record.packets.length > 1) socket.destroy();
          if (payload.length === 1 && payload[0] === 0x01) socket.end();
        } catch (error) {
          record.failures.push(error);
          socket.destroy();
        }
      }
    });
    socket.write(handshakePacket());
  });
  server.on("error", error => serverErrors.push(error));
  await withDeadline(new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
    server.listen(0, "127.0.0.1");
  }), 1500, "loopback MySQL server startup");
  const address = server.address();
  assert.ok(address && typeof address === "object");

  return {
    port: address.port,
    records,
    serverErrors,
    async firstRecord() {
      const deadline = Date.now() + 1500;
      while (!records.length && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      assert.ok(records.length > 0, "mysql2 did not open a loopback socket");
      return records[0];
    },
    async close() {
      for (const record of records) record.socket.destroy();
      if (server.listening) {
        await withDeadline(new Promise(resolve => server.close(resolve)), 1500, "loopback MySQL server shutdown");
      }
    },
  };
}

function storeFor(port, extra) {
  return new MySQLArchiveStore(Object.assign({
    host: "127.0.0.1",
    port,
    user: "collector_security_test",
    password: TEST_PASSWORD,
    database: "collector_security_test",
    connectTimeout: 2500,
    connectionLimit: 1,
  }, extra || {}));
}

function assertNoOptionalClientFlags(record) {
  assert.ok(record.handshakeFlags !== null, "missing MySQL HandshakeResponse41");
  assert.strictEqual(record.handshakeFlags & CLIENT_COMPRESS, 0, "client must not negotiate COMPRESS");
  assert.strictEqual(record.handshakeFlags & CLIENT_QUERY_ATTRIBUTES, 0, "client must not negotiate QUERY_ATTRIBUTES");
}

async function cleanup(store, connection, harness) {
  try {
    if (connection) connection.release();
  } finally {
    try {
      if (store) await withDeadline(store.close(), 2000, "mysql2 pool shutdown");
    } finally {
      if (harness) await harness.close();
    }
  }
}

test("MySQL clear-password switch is refused without a client reply", { timeout: 8000 }, async () => {
  let handlerCalls = 0;
  let pluginFactoryCalls = 0;
  let pluginCalls = 0;
  let harness;
  let store;
  try {
    harness = await listenMysql({
      closeOnAuthReply: true,
      onPacket(record, received) {
        if (record.packets.length === 1) {
          record.authSwitchSent = true;
          record.socket.write(authSwitchPacket("mysql_clear_password", 2));
        }
      },
    });
    store = storeFor(harness.port, {
      uri: "mysql://uri-security-test:uri-security-test@127.0.0.1:" + harness.port + "/collector_security_test?compress=true",
      compress: true,
      flags: "COMPRESS,CLIENT_QUERY_ATTRIBUTES",
      authSwitchHandler(info, callback) {
        handlerCalls++;
        callback(null, Buffer.from(TEST_PASSWORD));
      },
      authPlugins: {
        mysql_clear_password() {
          pluginFactoryCalls++;
          return function () {
            pluginCalls++;
            return Promise.resolve(Buffer.from(TEST_PASSWORD));
          };
        },
      },
    });

    const config = store.pool.pool.config.connectionConfig;
    assert.strictEqual(config.compress, false);
    assert.strictEqual(config.clientFlags & CLIENT_COMPRESS, 0);
    assert.strictEqual(config.clientFlags & CLIENT_QUERY_ATTRIBUTES, 0);
    assert.strictEqual(config.authSwitchHandler, undefined);
    assert.deepStrictEqual(Object.keys(config.authPlugins), ["mysql_clear_password"]);
    assert.strictEqual(typeof config.authPlugins.mysql_clear_password, "function");
    assert.strictEqual(config.authPlugins.caching_sha2_password, undefined);

    await assert.rejects(store.pool.getConnection(), error => {
      assert.strictEqual(error.code, "AUTH_SWITCH_PLUGIN_ERROR");
      assert.strictEqual(error.message.indexOf(TEST_PASSWORD), -1);
      return true;
    });
    const record = await harness.firstRecord();
    await withDeadline(record.firstPacket, 1000, "initial handshake response");
    await withDeadline(record.closed, 1500, "rejected authentication socket close");
    assertNoOptionalClientFlags(record);
    assert.strictEqual(record.authSwitchSent, true, "server must have sent mysql_clear_password AuthSwitchRequest");
    assert.strictEqual(record.postSwitchBytes.length, 0, "mysql2 must send no authentication reply after the rejected switch");
    assert.strictEqual(record.packets.length, 1, "only the initial login response may reach the server");
    assert.strictEqual(handlerCalls, 0, "caller authSwitchHandler must not run");
    assert.strictEqual(pluginFactoryCalls, 0, "caller clear-password plugin must not run");
    assert.strictEqual(pluginCalls, 0, "caller clear-password plugin must not send credentials");
    assert.deepStrictEqual(record.failures, []);
    assert.deepStrictEqual(harness.serverErrors, []);
  } finally {
    await cleanup(store, null, harness);
  }
});

test("MySQL native-password default authentication remains enabled", { timeout: 8000 }, async () => {
  let harness;
  let store;
  let connection;
  try {
    harness = await listenMysql({
      onPacket(record, received) {
        if (record.packets.length === 1) record.socket.write(packet(OK_PACKET, 2));
      },
    });
    store = storeFor(harness.port);
    connection = await withDeadline(store.pool.getConnection(), 4000, "native-password connection");
    const record = await harness.firstRecord();
    await withDeadline(record.firstPacket, 1000, "native-password handshake response");
    assertNoOptionalClientFlags(record);
    assert.strictEqual(record.packets[0].sequenceId, 1);
    assert.strictEqual(record.packets[0].payload.includes(Buffer.from(TEST_PASSWORD)), false, "initial login response must not contain the plaintext password");
    assert.strictEqual(record.failures.length, 0);
    assert.deepStrictEqual(harness.serverErrors, []);
  } finally {
    await cleanup(store, connection, harness);
  }
});

test("MySQL caching_sha2 default fast authentication remains enabled", { timeout: 8000 }, async () => {
  let harness;
  let store;
  let connection;
  try {
    harness = await listenMysql({
      onPacket(record, received) {
        if (record.packets.length === 1) {
          record.authSwitchSent = true;
          record.socket.write(authSwitchPacket("caching_sha2_password", 2));
        } else if (record.packets.length === 2) {
          record.authReply = received.payload;
          record.socket.write(packet(Buffer.from([0x01, 0x03]), 4));
          record.socket.write(packet(OK_PACKET, 5));
        }
      },
    });
    store = storeFor(harness.port);
    connection = await withDeadline(store.pool.getConnection(), 4000, "caching_sha2 connection");
    const record = await harness.firstRecord();
    await withDeadline(record.firstPacket, 1000, "caching_sha2 handshake response");
    assertNoOptionalClientFlags(record);
    assert.strictEqual(record.authSwitchSent, true, "server must request caching_sha2_password");
    assert.ok(Buffer.isBuffer(record.authReply), "driver default plugin must send its fast-auth token");
    assert.strictEqual(record.authReply.length, 32, "caching_sha2 fast-auth token must be a SHA-256 response");
    assert.strictEqual(record.authReply.equals(Buffer.from(TEST_PASSWORD + "\0")), false, "caching_sha2 reply must not expose the password");
    assert.strictEqual(record.failures.length, 0);
    assert.deepStrictEqual(harness.serverErrors, []);
  } finally {
    await cleanup(store, connection, harness);
  }
});
