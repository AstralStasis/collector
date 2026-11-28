import test from "./support/test.mjs";
import { strict as assert } from "assert";
import { fileURLToPath } from "url";
import { createApplication } from "../server/application.mjs";
import fetch, { timeoutSignal } from "../scripts/http.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
test("theme bootstrap and original artwork are public without exposing source or private files", { timeout: 30000 }, async (t) => {
  const app = await createApplication({ root, databasePath: ":memory:", logger: { error() {} } });
  t.after(() => app.close());
  const address = await app.listen(0, "127.0.0.1");
  const origin = "http://127.0.0.1:" + address.port;
  const request = (name, options) => fetch(origin + name, Object.assign({ signal: timeoutSignal(10000) }, options));
  const homepage = await request("/");
  assert.equal(homepage.status, 200);
  assert.match(homepage.headers.get("content-security-policy"), /script-src 'self'/);
  const html = await homepage.text();
  assert(html.indexOf('<script src="theme.js"></script>') >= 0);
  assert(html.indexOf('<script src="theme.js"></script>') < html.indexOf('<link rel="stylesheet"'));
  const script = await request("/theme.js");
  assert.equal(script.status, 200);
  assert.match(script.headers.get("content-type"), /javascript/);
  assert.equal(script.headers.get("cache-control"), "no-cache");
  assert.match(await script.text(), /eorzea-archive-theme/);
  const head = await request("/theme.js", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  for (const name of ["theme-tarot-night", "theme-omikuji-day"]) {
    const artwork = await request("/assets/" + name + ".svg");
    assert.equal(artwork.status, 200, name);
    assert.match(artwork.headers.get("content-type"), /image\/svg\+xml/);
    const svg = await artwork.text();
    assert.match(svg, /<svg[\s>]/);
    assert(!/<script[\s>]|<foreignObject[\s>]|(?:href|src)=["']https?:/i.test(svg), "decorative SVG remains self-contained");
  }
  for (const name of ["/server/auth.mjs", "/theme.js.map", "/README.md", "/docs/BAOTA-DEPLOY.zh-CN.md"]) {
    const response = await request(name);
    assert.equal(response.status, 404, name);
  }
  const secret = await request("/.env");
  assert.equal(secret.status, 403);
});
