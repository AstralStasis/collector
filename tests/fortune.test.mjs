/**
 * Isolated fortune/card checks. Only app.js's import and init() are suppressed;
 * generation, event routing, rendering, modal lifecycle and escaping stay real.
 * Use npm test, or the project portable runner on Node 12 (not node this-file).
 */
import { readFileSync } from "fs";
import vm from "vm";
import { fileURLToPath, URL } from "url";
import { strict as assert } from "assert";
import test from "./support/test.mjs";

const appPath = fileURLToPath(new URL("../app.js", import.meta.url));
const original = readFileSync(appPath, "utf8");
assert.match(original, /^import \{ ArchiveApi, ArchiveSynchronizer \} from "\.\/api-client\.js";/);
assert.match(original, /\ninit\(\);\s*$/);
const source = original.replace(/^import[^\n]+\n/, "").replace(/\ninit\(\);\s*$/, "\n");

function harness(initialMode = "night") {
  const effects = { network: [], sync: [], storage: [], math: 0, timers: [] };
  const listeners = {}, nodes = {}, bodyClasses = new Set();
  let mode = initialMode, document;
  function refreshFortuneNodes() {
    const root = nodes["#modal-root"];
    for (const selector of ['#modal-root .fortune-stage', '#modal-root [data-action="fortune-draw"]']) delete nodes[selector];
    if (!root.innerHTML) return;
    nodes[".modal"] = node(".modal");
    const stageMatch = root.innerHTML.match(/<div class="(fortune-stage[^"]*)">([\s\S]*?)<\/div><div class="fortune-actions">/);
    if (!stageMatch) return;
    const stage = node("fortune-stage");
    let stageClass = stageMatch[1], stageHtml = stageMatch[2];
    const updateStage = () => root.replaceHtml(root.innerHTML.replace(/<div class="fortune-stage[^"]*">[\s\S]*?<\/div><div class="fortune-actions">/, () => `<div class="${stageClass}">${stageHtml}</div><div class="fortune-actions">`));
    Object.defineProperties(stage, {
      innerHTML: { get() { return stageHtml; }, set(value) { stageHtml = value; stage.writes++; updateStage(); } },
      className: { get() { return stageClass; }, set(value) { stageClass = value; updateStage(); } },
    });
    stage.classList = {
      add(value) { stage.className = [...new Set(stageClass.split(" ").concat(value))].join(" "); },
      remove(value) { stage.className = stageClass.split(" ").filter(name => name !== value).join(" "); },
      toggle(value, force) {
        const enabled = force === undefined ? !stageClass.split(" ").includes(value) : force;
        if (enabled) this.add(value); else this.remove(value);
        return enabled;
      },
    };
    nodes['#modal-root .fortune-stage'] = stage;
    const button = node("fortune-draw");
    let buttonHtml = root.innerHTML.match(/<button\b[^>]*data-action="fortune-draw"[^>]*>([\s\S]*?)<\/button>/)[1];
    Object.defineProperty(button, "innerHTML", {
      get() { return buttonHtml; },
      set(value) { buttonHtml = value; button.writes++; root.replaceHtml(root.innerHTML.replace(/(<button\b[^>]*data-action="fortune-draw"[^>]*>)[\s\S]*?<\/button>/, (_, opening) => opening + value + "</button>")); },
    });
    nodes['#modal-root [data-action="fortune-draw"]'] = button;
  }
  function node(name) {
    let html = "";
    const classes = new Set();
    return {
      name, textContent: "", value: "", inert: false, isConnected: true, writes: 0, focused: 0,
      get innerHTML() { return html; },
      set innerHTML(value) { html = value; this.writes++; if (name === "#modal-root") refreshFortuneNodes(); },
      replaceHtml(value) { html = value; },
      classList: { add(value) { classes.add(value); }, remove(value) { classes.delete(value); } },
      setAttribute() {}, removeAttribute() {}, getAttribute() { return null; },
      querySelectorAll() { return []; },
      focus() { this.focused++; document.activeElement = this; },
      select() {}, scrollIntoView() {},
    };
  }
  for (const name of ["#app", "#main", "#catalog-section", "#modal-root", ".modal", "#global-search", "other", "opener"])
    nodes[name] = node(name);
  document = {
    activeElement: nodes.opener,
    body: { classList: { add(value) { bodyClasses.add(value); }, remove(value) { bodyClasses.delete(value); } } },
    querySelector(selector) { return nodes[selector] || (selector.startsWith("#modal-root ") ? null : nodes.other); },
    querySelectorAll() { return []; },
    addEventListener(name, handler) { (listeners[name] || (listeners[name] = [])).push(handler); },
  };
  const network = (name) => () => { effects.network.push(name); throw new Error("Network disabled in fortune tests: " + name); };
  const context = vm.createContext({
    console, URL, document, effects,
    ArchiveApi: class { constructor() { this.catalog = network("api.catalog"); } },
    ArchiveSynchronizer: class {
      constructor() { this.state = { message: "fixture", error: "" }; this.ready = true; }
      queue() { effects.sync.push("queue"); }
      start() { effects.sync.push("start"); }
      pull() { effects.sync.push("pull"); }
      authenticate() { effects.sync.push("authenticate"); }
      logout() { effects.sync.push("logout"); }
    },
    window: {
      ArchiveTheme: { getTheme() { return mode; }, setTheme(value) { mode = value; } },
      addEventListener() {}, scrollTo() {},
    },
    localStorage: {
      getItem(key) { effects.storage.push(["get", key]); return null; },
      setItem(key, value) { effects.storage.push(["set", key, value]); },
      removeItem(key) { effects.storage.push(["remove", key]); },
    },
    fetch: network("fetch"),
    queueMicrotask(callback) { callback(); },
    setTimeout(callback, delay) { effects.timers.push({ callback, delay }); return effects.timers.length; },
    clearTimeout() {},
  });
  const run = (code) => vm.runInContext(code, context, { filename: appPath });
  const json = (code) => JSON.parse(run("JSON.stringify(" + code + ")"));
  run(source);
  context.fixture = {
    key: "mounts-fixture", id: 42, category: "mounts", name: "测试藏品", english: "Fixture",
    patch: "7.1", source: "测试任务", sourceType: "任务奖励", image: "assets/fixture.webp", description: "背景",
  };
  run('catalog=[fixture];rebuildCatalogIndexes();data={...demo(),owned:[],wishlist:[],plan:[],lastUpdated:123};refreshArchiveIndexes();');
  return {
    context, run, json, effects, nodes, document, bodyClasses,
    setMode(value) { mode = value; },
    setRandom(value) {
      context.randomValue = value;
      run("Math.random=()=>{effects.math++;return randomValue;};");
    },
    setPicks(values) {
      context.scriptedPicks = values.slice();
      context.indexRequests = [];
      run('fortuneIndex=size=>{indexRequests.push(size);if(!scriptedPicks.length)throw Error("Missing scripted fortune pick");return scriptedPicks.shift();};');
    },
    click(action, extra = {}) {
      const element = { dataset: Object.assign({ action }, extra) };
      const event = { target: { closest() { return element; } } };
      for (const listener of listeners.click || []) listener(event);
    },
  };
}

function assertLocal(h) {
  assert.deepEqual(h.effects.network, [], "fortune must not issue network/API requests");
  assert.deepEqual(h.effects.sync, [], "fortune must not queue or change archive synchronization");
  assert.deepEqual(h.effects.storage, [], "fortune must not read or write the archive backup");
}
const escaped = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const rangeError = (message) => (error) => error.name === "RangeError" && error.message === message;

test("fortune: seven simulated omikuji grades have positive weights totaling 100", () => {
  const h = harness(), grades = h.json("omikujiGrades");
  assert.deepEqual(grades.map(grade => grade.label), ["大吉", "吉", "半吉", "小吉", "末小吉", "末吉", "凶"]);
  assert.deepEqual(grades.map(grade => grade.weight), [17, 35, 5, 4, 3, 6, 30]);
  assert.equal(grades.reduce((total, grade) => total + grade.weight, 0), 100);
  for (const grade of grades) for (const field of ["label", "message", "hint"])
    assert.equal(typeof grade[field] === "string" && grade[field].trim().length > 0, true, field);
  assertLocal(h);
});

test("fortune: all 100 omikuji slots map exactly across every weight boundary", () => {
  const h = harness(), grades = h.json("omikujiGrades");
  const expected = [];
  for (const grade of grades) for (let i = 0; i < grade.weight; i++) expected.push(grade);
  h.setPicks(Array.from({ length: 100 }, (_, index) => index));
  for (let pick = 0; pick < 100; pick++) {
    const grade = expected[pick];
    assert.deepEqual(h.json('createFortune("day")'), {
      mode: "day", label: grade.label, message: grade.message, hint: grade.hint,
    }, "omikuji slot " + pick);
  }
  assert.deepEqual(h.json("indexRequests"), Array(100).fill(100));
  assertLocal(h);
});

test("fortune: tarot data contains 22 distinct RWS major arcana with both readings", () => {
  const h = harness(), cards = h.json("tarotArcana");
  assert.equal(cards.length, 22);
  assert.deepEqual(cards.map(card => card.number), Array.from({ length: 22 }, (_, index) => index));
  assert.equal(new Set(cards.map(card => card.name)).size, 22);
  assert.equal(cards[0].name, "愚者");
  assert.equal(cards[8].name, "力量");
  assert.equal(cards[11].name, "正义");
  for (const card of cards) {
    for (const field of ["name", "keyword", "upright", "reversed"])
      assert.equal(typeof card[field] === "string" && card[field].trim().length > 0, true, field);
    assert.notEqual(card.upright, card.reversed);
  }
  assertLocal(h);
});

test("fortune: every tarot card can be drawn upright and reversed with its own reading", () => {
  const h = harness(), cards = h.json("tarotArcana"), picks = [];
  for (let card = 0; card < cards.length; card++) picks.push(card, 0, card, 1);
  h.setPicks(picks);
  for (const card of cards) for (const orientation of ["upright", "reversed"]) {
    assert.deepEqual(h.json('createFortune("night")'), {
      mode: "night", number: card.number, name: card.name, keyword: card.keyword,
      orientation, message: card[orientation],
    });
  }
  assert.deepEqual(h.json("indexRequests"), Array.from({ length: 44 }, () => [22, 2]).reduce((all, pair) => all.concat(pair), []));
  assertLocal(h);
});

test("fortune: invalid modes and random pool sizes are rejected before drawing", () => {
  const h = harness();
  h.setRandom(0.5);
  for (const value of [undefined, null, "", "DAY", "__proto__", "<img src=x onerror=bad()>", {}, 1]) {
    h.context.invalidMode = value;
    assert.throws(() => h.run("createFortune(invalidMode)"), rangeError("Invalid fortune mode"));
  }
  for (const value of [undefined, null, "22", 0, -1, 1.5, 65537, Infinity, NaN, {}, []]) {
    h.context.invalidSize = value;
    assert.throws(() => h.run("fortuneIndex(invalidSize)"), rangeError("Invalid fortune pool size"));
  }
  assert.equal(h.effects.math, 0);
  assertLocal(h);
});

test("fortune: Web Crypto rejection sampling accepts only an unbiased pool range", () => {
  const h = harness(), samples = [4294967295, 4294967199, 0, 65535];
  let calls = 0;
  h.context.window.crypto = { getRandomValues(values) { calls++; assert.equal(values.length, 1); values[0] = samples.shift(); return values; } };
  h.setRandom(0.5);
  assert.equal(h.run("fortuneIndex(100)"), 99, "reject the incomplete top interval before taking a remainder");
  assert.equal(h.run("fortuneIndex(1)"), 0);
  assert.equal(h.run("fortuneIndex(65536)"), 65535);
  assert.equal(calls, 4);
  assert.equal(h.effects.math, 0, "accepted secure samples must not use Math.random");
  assertLocal(h);
});

test("fortune: random fallback remains bounded after unavailable, throwing or exhausted crypto", () => {
  const h = harness();
  h.setRandom(0.75);
  let attempts = 0;
  h.context.window.crypto = { getRandomValues(values) { attempts++; values[0] = 4294967295; return values; } };
  assert.equal(h.run("fortuneIndex(22)"), 16);
  assert.equal(attempts, 8, "rejected secure samples must have a finite retry budget");
  h.context.window.crypto = { getRandomValues() { throw new Error("Crypto unavailable"); } };
  assert.equal(h.run("fortuneIndex(22)"), 16);
  for (const crypto of [undefined, {}, { getRandomValues: null }]) {
    h.context.window.crypto = crypto;
    for (const pair of [[0, 0], [0.5, 11], [0.999999, 21]]) {
      h.setRandom(pair[0]);
      assert.equal(h.run("fortuneIndex(22)"), pair[1]);
    }
  }
  for (const value of [-1, 1, Infinity, -Infinity, NaN, undefined, null, "0.5"]) {
    h.setRandom(value);
    assert.equal(h.run("fortuneIndex(22)"), 0, "invalid fallback sample " + String(value));
  }
  assertLocal(h);
});

test("fortune: hero exposes a native button with the current theme label", () => {
  const h = harness();
  for (const mode of ["day", "night"]) {
    h.setMode(mode);
    h.run('view="overview";renderMain();');
    const html = h.nodes["#main"].innerHTML;
    const button = html.match(/<button\b[^>]*data-action="fortune"[^>]*>[\s\S]*?<\/button>/);
    assert(button, "fortune entry must be a native button");
    assert.match(button[0], /\btype="button"/);
    assert.match(button[0], /data-theme-copy="fortuneLabel"/);
    assert(button[0].includes(mode === "day" ? "浅草御签" : "塔罗占卜"));
  }
  assertLocal(h);
});

test("overview: the dynamic welcome note appears only after the journey button in both themes", () => {
  const h = harness();
  for (const mode of ["day", "night"]) for (const demo of [false, true]) {
    h.setMode(mode);
    h.context.demoProfile = demo;
    h.run('data.profile.demo=demoProfile;view="overview";renderMain();');
    const html = h.nodes["#main"].innerHTML;
    const welcome = html.match(/<div class="welcome">([\s\S]*?)<div class="hero-row">/);
    const bottom = html.match(/<div class="journey-bottom">([\s\S]*?)<\/div>/);
    assert(welcome, "overview must retain its welcome bar");
    assert.match(welcome[1], /data-action="profile"/);
    assert(!/welcome-note|正在浏览演示收藏|继续书写你的收藏故事/.test(welcome[1]));
    assert(bottom, "journey card must retain its bottom section");
    const button = bottom[1].match(/<button\b[^>]*data-action="navigate"[^>]*data-view="progress"[^>]*>查看旅程 →<\/button>/);
    const note = bottom[1].match(/<span class="welcome-note">([^<]*)<\/span>/);
    assert(button, "journey navigation must remain a button");
    assert(note, "welcome note must be inside journey-bottom");
    assert.equal(note[1], "~ " + (demo ? "正在浏览演示收藏" : "继续书写你的收藏故事"));
    assert(bottom[1].indexOf(button[0]) < bottom[1].indexOf(note[0]), "note must follow the journey button");
    assert.equal((html.match(/class="welcome-note"/g) || []).length, 1);
  }
  assertLocal(h);
});

test("fortune: modal locks the opening mode, allows repeats and resets on close/reopen", () => {
  for (const mode of ["day", "night"]) {
    const h = harness(mode);
    h.setPicks(mode === "day" ? [0, 99] : [0, 0, 21, 1]);
    h.click("fortune", { mode: mode === "day" ? "night" : "day" });
    assert.deepEqual(h.json("fortuneState"), { mode, result: null });
    assert.equal(h.run("activeModal"), "fortune");
    assert.equal(h.json("indexRequests").length, 0, "opening must not pre-draw");
    assert.match(h.nodes["#modal-root"].innerHTML, /role="dialog" aria-modal="true"/);
    assert.match(h.nodes["#modal-root"].innerHTML, /class="modal fortune-dialog"/);
    assert(!h.nodes["#modal-root"].innerHTML.includes("is-revealing"), "opening must not animate an undrawn result");
    assert.equal(h.nodes["#app"].inert, true);
    const modal = h.nodes[".modal"], stage = h.nodes['#modal-root .fortune-stage'];
    const rootWrites = h.nodes["#modal-root"].writes, modalFocuses = modal.focused;
    const stageBefore = stage.innerHTML;
    h.document.activeElement = h.nodes['#modal-root [data-action="fortune-draw"]'];
    const drawFocus = h.document.activeElement;
    h.setMode(mode === "day" ? "night" : "day");
    h.click("fortune-draw");
    assert.equal(h.nodes["#modal-root"].writes, rootWrites, "drawing must not replace the modal root");
    assert.equal(h.nodes[".modal"], modal, "dialog identity must survive the first draw");
    assert.equal(h.nodes['#modal-root .fortune-stage'], stage);
    assert.notEqual(stage.innerHTML, stageBefore);
    assert.equal(modal.focused, modalFocuses, "drawing must not refocus the dialog");
    assert.equal(h.document.activeElement, drawFocus, "draw button focus must be preserved");
    const first = h.json("fortuneState.result");
    assert.equal(first.mode, mode);
    assert(h.nodes["#modal-root"].innerHTML.includes('data-fortune-mode="' + mode + '"'));
    assert.match(h.nodes["#modal-root"].innerHTML, /aria-live="polite" aria-atomic="true"/);
    assert.match(h.nodes["#modal-root"].innerHTML, /再抽一次/);
    assert.match(h.nodes["#modal-root"].innerHTML, /class="fortune-stage is-revealing"/);
    const firstStage = stage.innerHTML;
    h.click("fortune-draw");
    const second = h.json("fortuneState.result");
    assert.equal(h.nodes["#modal-root"].writes, rootWrites, "repeated draws must not rebuild the modal");
    assert.equal(h.nodes[".modal"], modal);
    assert.equal(h.nodes['#modal-root .fortune-stage'], stage);
    assert.notEqual(stage.innerHTML, firstStage, "the existing stage must show the new card or slip");
    assert.equal(modal.focused, modalFocuses);
    assert.equal(h.document.activeElement, drawFocus);
    assert.equal(second.mode, mode);
    assert.notDeepEqual(second, first);
    assert.match(h.nodes["#modal-root"].innerHTML, /class="fortune-stage is-revealing"/);
    assert.equal(mode === "day" ? second.label : second.orientation, mode === "day" ? "凶" : "reversed");
    h.click("close-modal");
    assert.equal(h.run("fortuneState"), null);
    assert.equal(h.run("activeModal"), null);
    assert.equal(h.nodes["#modal-root"].innerHTML, "");
    assert.equal(h.nodes["#app"].inert, false);
    assert.equal(h.bodyClasses.has("body-modal"), false);
    assert.equal(h.document.activeElement, h.nodes.opener);
    h.click("fortune");
    assert.deepEqual(h.json("fortuneState"), { mode: mode === "day" ? "night" : "day", result: null });
    assertLocal(h);
  }
});

test("fortune: repeated draws leave archive, search, filters and catalog DOM untouched", () => {
  for (const mode of ["day", "night"]) {
    const h = harness(mode);
    h.run('data.profile.demo=false;data.owned=[fixture.key];data.wishlist=["unknown-wish"];data.plan=[fixture.key];data.activity=[{text:"KEEP",at:1}];refreshArchiveIndexes();view="explore";query="保留的搜索";category="all";status="owned";source="任务奖励";patchFilter="7.";jobFilter="PLD";seriesFilter="series";layout="list";showFilters=true;visibleLimit=192;');
    const before = h.json("({data,view,query,category,status,source,patchFilter,jobFilter,seriesFilter,layout,showFilters,visibleLimit})");
    const syncBefore = h.json("archiveSync.state");
    for (const name of ["#app", "#main", "#catalog-section"]) h.nodes[name].innerHTML = "KEEP " + name;
    const writesBefore = ["#app", "#main", "#catalog-section"].map(name => h.nodes[name].writes);
    h.setPicks(mode === "day" ? Array(24).fill(0) : Array.from({ length: 24 }, (_, index) => [index % 22, index % 2]).reduce((all, pair) => all.concat(pair), []));
    h.click("fortune");
    for (let index = 0; index < 24; index++) h.click("fortune-draw");
    h.click("close-modal");
    assert.deepEqual(h.json("({data,view,query,category,status,source,patchFilter,jobFilter,seriesFilter,layout,showFilters,visibleLimit})"), before);
    assert.deepEqual(h.json("archiveSync.state"), syncBefore);
    for (const name of ["#app", "#main", "#catalog-section"]) assert.equal(h.nodes[name].innerHTML, "KEEP " + name);
    assert.deepEqual(["#app", "#main", "#catalog-section"].map(name => h.nodes[name].writes), writesBefore);
    assertLocal(h);
  }
});

test("fortune: rendered day and night readings escape hostile text in every result field", () => {
  const payload = '<img src=x onerror="bad()">&\'"<script>bad()</script>';
  for (const mode of ["day", "night"]) {
    const h = harness(mode), fields = mode === "day" ? ["label", "message", "hint"] : ["name", "keyword", "message"];
    h.context.hostileResult = { mode, number: 18, orientation: "reversed" };
    for (const field of fields) h.context.hostileResult[field] = payload + field;
    h.run('fortuneState={mode:hostileResult.mode,result:hostileResult};renderFortune();');
    const html = h.nodes["#modal-root"].innerHTML;
    const portraits = html.match(/<img\b[^>]*>/g) || [];
    assert.equal(portraits.length, mode === "night" ? 1 : 0);
    if (mode === "night") assert.match(portraits[0], /^<img class="fortune-ffxiv-portrait" src="\/api\/icon\?path=ui%2Ficon%2F088000%2F\d{6}\.tex" alt="" width="104" height="128">$/);
    assert(!html.includes('<img src=x'));
    assert(!html.includes("<script>"));
    for (const field of fields) assert(html.includes(escaped(payload + field)), field + " must be escaped");
    if (mode === "night") {
      assert.match(html, /fortune-card-number">XVIII<\/span>/);
      assert.match(html, /fortune-card-symbol is-reversed/);
      assert.match(html, /逆位/);
    }
    assertLocal(h);
  }
});

test("fortune: all 22 tarot results render distinct fixed FF14 portraits in the same dialog", () => {
  const h = harness("night"), sources = new Set();
  h.setPicks(Array.from({ length: 22 }, (_, index) => [index, index % 2]).reduce((all, pair) => all.concat(pair), []));
  h.click("fortune");
  const modal = h.nodes[".modal"], writes = h.nodes["#modal-root"].writes;
  for (let index = 0; index < 22; index++) {
    h.click("fortune-draw");
    const html = h.nodes['#modal-root .fortune-stage'].innerHTML;
    const match = html.match(/<img class="fortune-ffxiv-portrait" src="([^"]+)" alt="" width="104" height="128">/);
    assert(match, "FF14 portrait for arcana " + index);
    const route = new URL(match[1], "http://collector.test");
    assert.equal(route.pathname, "/api/icon");
    assert.deepEqual([...route.searchParams.keys()], ["path"]);
    assert.match(route.searchParams.get("path"), /^ui\/icon\/088000\/088\d{3}\.tex$/);
    sources.add(match[1]);
    assert.match(html, /class="fortune-portrait-name">[^<]+<\/small>/);
    assert.equal(h.nodes[".modal"], modal);
    assert.equal(h.nodes["#modal-root"].writes, writes);
  }
  assert.equal(sources.size, 22, "each arcana has its own FF14 portrait");
  assertLocal(h);
});

test("fortune: stale draw actions and unknown actions cannot create or replace a modal", () => {
  const h = harness();
  h.setPicks([]);
  const before = h.json("data");
  h.run("drawFortune();renderFortune();");
  h.click("fortune-draw");
  for (const action of [undefined, "", "fortune-draw-extra", "createFortune", "__proto__", "constructor", '<img src=x onerror="bad()">']) h.click(action);
  assert.equal(h.run("fortuneState"), null);
  assert.equal(h.run("activeModal"), null);
  assert.equal(h.nodes["#modal-root"].writes, 0);
  h.run('activeModal="profile";fortuneState={mode:"day",result:null};drawFortune();');
  h.click("fortune-draw");
  assert.deepEqual(h.json("fortuneState"), { mode: "day", result: null });
  assert.equal(h.run("activeModal"), "profile");
  h.run('activeModal="fortune";fortuneState=null;drawFortune();');
  h.click("fortune-draw");
  assert.equal(h.nodes["#modal-root"].writes, 0);
  h.run('activeModal=null;');
  h.click("fortune");
  h.click("close-modal");
  const closedWrites = h.nodes["#modal-root"].writes;
  h.click("fortune-draw");
  assert.equal(h.nodes["#modal-root"].writes, closedWrites);
  assert.equal(h.run("fortuneState"), null);
  assert.deepEqual(h.json("indexRequests"), []);
  assert.deepEqual(h.json("data"), before);
  assertLocal(h);
});

test("cards: patch and type remain grouped in every owned/wishlist state with separate ownership", () => {
  const h = harness(), categories = h.json("Object.keys(categories)");
  for (const category of categories) for (const owned of [false, true]) for (const wished of [false, true]) {
    h.context.cardCategory = category;
    h.context.cardOwned = owned;
    h.context.cardWished = wished;
    h.run('fixture.category=cardCategory;data.owned=cardOwned?[fixture.key]:[];data.wishlist=cardWished?[fixture.key]:[];refreshArchiveIndexes();');
    const html = h.run("card(fixture,0)"), labels = html.match(/<div class="card-labels">([\s\S]*?)<\/div>/);
    assert(labels, "card labels for " + category);
    assert.match(labels[1], /<span class="card-badge">PATCH 7\.1<\/span>/);
    assert.equal((html.match(/class="card-badge"/g) || []).length, 1);
    assert.equal((html.match(/class="card-type"/g) || []).length, 1);
    assert(labels[1].includes('<span class="card-type">' + h.run("categories[cardCategory].name") + "</span>"));
    assert(labels[1].indexOf("card-badge") < labels[1].indexOf("card-type"));
    const meta = html.match(/<div class="card-meta-row">([\s\S]*?)<\/div>/);
    assert(meta, "list metadata for " + category);
    assert(meta[1].includes('<span class="card-list-type">' + h.run("categories[cardCategory].name") + "</span>"));
    assert.match(meta[1], /<span class="card-list-patch">PATCH 7\.1<\/span>/);
    assert.equal((html.match(/class="card-list-type"/g) || []).length, 1);
    assert.equal((html.match(/class="card-list-patch"/g) || []).length, 1);
    assert.equal((html.match(/class="card-owned-indicator"/g) || []).length, owned ? 1 : 0);
    if (owned) assert(labels[1].indexOf("card-type") < labels[1].indexOf("card-owned-indicator"));
    const source = html.match(/<div class="card-source">([\s\S]*?)<\/div>/)[1];
    assert(!source.includes("card-type"));
    assert(!source.includes(h.run("categories[cardCategory].name")));
    assert.match(html, new RegExp('class="card-heart ' + (wished ? "selected" : "") + '"[^>]*aria-pressed="' + wished + '"'));
    assert.match(html, new RegExp('class="owned-btn ' + (owned ? "is-owned" : "") + '"[^>]*aria-pressed="' + owned + '"'));
  }
  const hostile = '<img src=x onerror="bad()">&\'';
  h.context.hostilePatch = hostile;
  h.run('fixture.patch=hostilePatch;fixture.name=hostilePatch;fixture.english=hostilePatch+" EN";');
  const html = h.run("card(fixture,0)");
  assert(html.includes('class="card-badge">PATCH ' + escaped(hostile) + "</span>"));
  assert(html.includes('class="card-list-patch">PATCH ' + escaped(hostile) + "</span>"));
  assert(html.includes("<h3>" + escaped(hostile) + "</h3>"));
  assert(html.includes('class="english">' + escaped(hostile + " EN") + "</span>"));
  assert(!html.includes(hostile));
  assertLocal(h);
});
