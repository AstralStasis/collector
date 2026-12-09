import test from "./support/test.mjs";
import { strict as assert } from "assert";
import { EventEmitter } from "events";
import icons from "../server/icon-service.cjs";

const game = "ui/icon/004000/004034.tex", other = "ui/icon/004000/004035.tex";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAC0lEQVR42mNgQAcAABIAAeRVjecAAAAASUVORK5CYII=", "base64");
function transportFor(replies = []) {
  const calls = [];
  return { calls, get(target, callback) {
    const request = new EventEmitter(); request.destroyed = false; request.destroy = () => { request.destroyed = true; };
    const call = { target, request }; calls.push(call);
    const reply = replies.shift() || {};
    process.nextTick(() => {
      if (reply.hang) return;
      if (reply.error) { request.emit("error", reply.error); return; }
      const response = new EventEmitter(); call.response = response;
      response.statusCode = reply.status === undefined ? 200 : reply.status;
      response.headers = { "content-type": "image/png", ...(reply.headers || {}) };
      response.destroy = () => { response.destroyed = true; };
      callback(response);
      if (response.destroyed) return;
      if (reply.aborted) { response.emit("aborted"); return; }
      for (const bytes of reply.chunks || [reply.body === undefined ? png : reply.body]) response.emit("data", bytes);
      response.emit("end");
    });
    return request;
  } };
}
const load = (service, path = game) => new Promise((resolve, reject) => service.load(path, (error, image) => error ? reject(error) : resolve(image)));

test("icon sources allow only Huiji PNGs and known game references", () => {
  const [domestic] = icons.sourcesFor(game);
  assert.match(domestic, /^https:\/\/huiji-public\.huijistatic\.com\/ff14\/uploads\/[a-f0-9]\/[a-f0-9]{2}\/004034\.png$/);
  assert.deepEqual(icons.sourcesFor("mount:4034"), [domestic]);
  assert.deepEqual(icons.sourcesFor(game.replace(".tex", "_hr1.tex")), [domestic]);
  assert.deepEqual(icons.sourcesFor(domestic), [domestic]);
  for (const value of [undefined, null, {}, "", "assets/icon.png", "../icon.png", "https://example.com/icon.png", domestic + "?redirect=1", domestic.replace("https:", "http:"), domestic.replace("huijistatic.com/", "huijistatic.com.evil/"), "ui/icon/004000/../../secret.tex", "mount:1234567"]) assert.deepEqual(icons.sourcesFor(value), [], String(value));
});

test("invalid paths never contact transport", async () => {
  const transport = transportFor(), service = icons.createIconService(transport);
  await assert.rejects(load(service, "http://127.0.0.1/private"), /无效的图标地址/);
  assert.equal(transport.calls.length, 0);
});

test("PNG loads coalesce and share cached ETags", async () => {
  const transport = transportFor(), service = icons.createIconService(transport);
  const [first, concurrent] = await Promise.all([load(service), load(service, "mount:4034")]);
  assert.strictEqual(first, concurrent); assert.deepEqual(first.body, png); assert.match(first.etag, /^"[a-f0-9]{40}"$/);
  assert.strictEqual(await load(service), first); assert.equal(transport.calls.length, 1);
  assert.equal(transport.calls[0].target.hostname, "huiji-public.huijistatic.com");
  assert.equal(transport.calls[0].target.headers.Accept, "image/png");
});

test("cache enforces entry LRU and byte budgets", async () => {
  const transport = transportFor(), service = icons.createIconService(transport, { maxEntries: 2 });
  await load(service); await load(service, other); await load(service);
  await load(service, "mount:4036"); await load(service); assert.equal(transport.calls.length, 3);
  await load(service, other); assert.equal(transport.calls.length, 4);
  const limited = transportFor(), noCache = icons.createIconService(limited, { maxBytes: png.length - 1 });
  await load(noCache); await load(noCache); assert.equal(limited.calls.length, 2);
  const bounded = transportFor(), byteCache = icons.createIconService(bounded, { maxBytes: png.length * 2 - 1 });
  await load(byteCache); await load(byteCache, other); await load(byteCache); assert.equal(bounded.calls.length, 3);
});

test("expired entries are fetched again", async () => {
  const originalNow = Date.now; let now = originalNow(); Date.now = () => now;
  try {
    const transport = transportFor(), service = icons.createIconService(transport, { ttlMs: 10 });
    const initial = await load(service); now += 9; assert.strictEqual(await load(service), initial);
    now += 1; assert.notStrictEqual(await load(service), initial); assert.equal(transport.calls.length, 2);
  } finally { Date.now = originalNow; }
});

test("invalid PNG responses fail closed and are never cached", async t => {
  const tiny = Buffer.from(png); tiny.writeUInt32BE(1, 16);
  const wrongSignature = Buffer.from(png); wrongSignature[0] = 0;
  const missingEnd = Buffer.from(png); missingEnd.write("FAIL", missingEnd.length - 8, "ascii");
  const cases = [
    { name: "HTML content type", headers: { "content-type": "text/html" } },
    { name: "redirect", status: 302, headers: { location: "http://127.0.0.1/private" } },
    { name: "server error", status: 503 },
    { name: "empty body", body: Buffer.alloc(0) },
    { name: "signature", body: wrongSignature },
    { name: "one-pixel placeholder", body: tiny },
    { name: "truncated PNG", body: png.slice(0, 30) },
    { name: "missing IEND", body: missingEnd },
    { name: "content length mismatch", headers: { "content-length": String(png.length + 1) } },
    { name: "oversized declared length", headers: { "content-length": String(512 * 1024 + 1) } },
    { name: "oversized streamed body", chunks: [png, Buffer.alloc(512 * 1024)] },
    { name: "aborted response", aborted: true },
    { name: "transport error", error: new Error("offline") }
  ];
  for (const example of cases) await t.test(example.name, async () => {
    const transport = transportFor([example, {}]), service = icons.createIconService(transport);
    await assert.rejects(load(service), /图标服务暂不可用/);
    assert.deepEqual((await load(service)).body, png); assert.equal(transport.calls.length, 2);
  });
});

test("timeout releases waiters, destroys request and permits retry", async () => {
  const transport = transportFor([{ hang: true }, {}]), service = icons.createIconService(transport, { timeoutMs: 15 });
  let completions = 0;
  const first = load(service).catch(error => { completions++; throw error; });
  const second = load(service).catch(error => { completions++; throw error; });
  await Promise.all([assert.rejects(first, /图标服务暂不可用/), assert.rejects(second, /图标服务暂不可用/)]);
  assert.equal(completions, 2); assert.equal(transport.calls.length, 1); assert.equal(transport.calls[0].request.destroyed, true);
  transport.calls[0].request.emit("error", new Error("late error"));
  assert.deepEqual((await load(service)).body, png); assert.equal(transport.calls.length, 2);
});
