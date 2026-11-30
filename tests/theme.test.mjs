/**
 * Isolated day/night checks. No service, database, network, or product writes.
 * Modern runner: node --test tests/theme.test.mjs
 * Node 12: import this file with COLLECTOR_PORTABLE_TESTS=1, then call
 * runRegisteredTests() from tests/support/test.mjs (see npm test runner).
 */
import fs from "fs";
import vm from "vm";
import { strict as assert } from "assert";
import { fileURLToPath, URL } from "url";
import test from "./support/test.mjs";

const themePath = fileURLToPath(new URL("../theme.js", import.meta.url));
const appPath = fileURLToPath(new URL("../app.js", import.meta.url));
const indexPath = fileURLToPath(new URL("../index.html", import.meta.url));
const stylePath = fileURLToPath(new URL("../style.css", import.meta.url));
const themeSource = fs.readFileSync(themePath, "utf8");
const appSource = fs.readFileSync(appPath, "utf8");
const styleSource = fs.readFileSync(stylePath, "utf8");
const storageKey = "eorzea-archive-theme";
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

function createThemeBrowser(options = {}) {
  const values = options.values || new Map();
  if (own(options, "stored")) values.set(storageKey, options.stored);
  const writes = [], reads = [], events = [], listeners = {}, mediaListeners = [];
  const mediaRegistrations = [], queries = [];
  const root = {
    attributes: {},
    setAttribute(name, value) { this.attributes[name] = String(value); },
  };
  if (!options.noStyle) root.style = {};
  const meta = {
    attributes: {},
    setAttribute(name, value) { this.attributes[name] = String(value); },
  };
  const storage = {
    getItem(key) {
      reads.push(key);
      if (options.readThrows) throw new Error("Storage read denied");
      return values.has(key) ? values.get(key) : null;
    },
    setItem(key, value) {
      writes.push([key, value]);
      if (options.writeThrows) throw new Error("Storage quota exceeded");
      values.set(key, String(value));
    },
  };
  const media = { matches: !!options.dark, media: "(prefers-color-scheme: dark)" };
  const listenerApi = options.listenerApi || "modern";
  if (listenerApi === "modern" || listenerApi === "both") {
    media.addEventListener = (name, callback) => {
      mediaRegistrations.push(["addEventListener", name]);
      if (name === "change") mediaListeners.push(callback);
    };
  }
  if (listenerApi === "legacy" || listenerApi === "both") {
    media.addListener = (callback) => {
      mediaRegistrations.push(["addListener", "change"]);
      mediaListeners.push(callback);
    };
  }
  const browserWindow = {
    addEventListener(name, callback) { (listeners[name] || (listeners[name] = [])).push(callback); },
    dispatchEvent(event) {
      events.push(event);
      for (const callback of listeners[event.type] || []) callback(event);
      return true;
    },
  };
  if (!options.noCustomEvent) {
    browserWindow.CustomEvent = class CustomEvent {
      constructor(type, init) { this.type = type; this.detail = init.detail; }
    };
  }
  Object.defineProperty(browserWindow, "localStorage", {
    get() {
      if (options.accessThrows) throw new Error("Storage access denied");
      return storage;
    },
  });
  if (!options.noMedia) {
    browserWindow.matchMedia = (query) => {
      queries.push(query);
      if (options.mediaThrows) throw new Error("Media query API unavailable");
      return media;
    };
  }
  const document = {
    documentElement: root,
    querySelector(selector) {
      assert.equal(selector, 'meta[name="theme-color"]');
      return options.noMeta ? null : meta;
    },
  };
  const context = vm.createContext({ window: browserWindow, document });
  vm.runInContext(themeSource, context, { filename: themePath, timeout: 1000 });
  return {
    window: browserWindow, root, meta, storage, values, reads, writes, events, queries, mediaRegistrations,
    api: browserWindow.ArchiveTheme,
    changeSystem(dark) {
      media.matches = dark;
      for (const callback of mediaListeners) callback({ type: "change", matches: dark, media: media.media });
    },
    changeStorage(newValue, overrides = {}) {
      const event = Object.assign({ type: "storage", key: storageKey, newValue, storageArea: storage }, overrides);
      if (event.storageArea === storage) {
        if (event.key === null) values.clear();
        else if (event.newValue === null) values.delete(event.key);
        else values.set(event.key, event.newValue);
      }
      for (const callback of listeners.storage || []) callback(event);
    },
  };
}

function assertTheme(browser, expected) {
  assert.equal(browser.api.getTheme(), expected);
  assert.equal(browser.root.attributes["data-theme"], expected);
  if (browser.root.style) assert.equal(browser.root.style.colorScheme, expected === "day" ? "light" : "dark");
  if (browser.meta.attributes.content) assert.equal(browser.meta.attributes.content, expected === "day" ? "#f4eddf" : "#11101b");
}

const invalidThemes = [
  "", "DAY", "Night", " day", "night ", "light", "dark",
  "__proto__", "constructor", 'day\" onclick=\"alert(1)',
  '<img src=x onerror="alert(1)">', "night; background:url(javascript:alert(1))",
  null, undefined, false, 0, {}, ["day"],
];

test("theme bootstrap is an external classic head script before styles with no inline scripts", () => {
  const html = fs.readFileSync(indexPath, "utf8");
  const head = html.match(/<head\b[^>]*>([\s\S]*?)<\/head>/i);
  assert(head, "index must contain a head element");
  const themeScripts = Array.from(head[1].matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi))
    .filter(match => /\bsrc\s*=\s*["'](?:\.\/|\/)?theme\.js["']/i.test(match[1]));
  assert.equal(themeScripts.length, 1);
  assert(!/\b(?:async|defer|type)\s*(?:=|$|\s)/i.test(themeScripts[0][1]), "theme bootstrap must not be async, deferred, or a module");
  const styleIndex = head[1].search(/<link\b[^>]*\bhref\s*=\s*["'](?:\.\/|\/)?style\.css(?:[?][^"']*)?["']/i);
  assert(styleIndex > themeScripts[0].index, "theme must apply before CSS loads");
  for (const script of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    assert(/\bsrc\s*=/i.test(script[1]), "CSP self requires external scripts");
    assert.equal(script[2].trim(), "");
  }
  assert(!/\bon[a-z]+\s*=/i.test(html), "inline event handlers are not CSP-compatible");
  assert(!/^\s*(?:import|export)\b/m.test(themeSource), "classic bootstrap must not import or export");
});

test("stored day/night takes precedence over opposite system preference and updates root and meta", () => {
  for (const stored of ["day", "night"]) {
    const browser = createThemeBrowser({ stored, dark: stored === "day" });
    assertTheme(browser, stored);
    assert.equal(browser.meta.attributes.content, stored === "day" ? "#f4eddf" : "#11101b");
    assert.deepEqual(browser.reads, [storageKey]);
    assert.deepEqual(browser.writes, []);
  }
});

test("first visit follows available system preference and falls back to night without media API", () => {
  for (const dark of [false, true]) {
    const browser = createThemeBrowser({ dark });
    assertTheme(browser, dark ? "night" : "day");
    assert.deepEqual(browser.queries, ["(prefers-color-scheme: dark)"]);
    assert.deepEqual(browser.writes, [], "automatic theme must not become an explicit saved choice");
  }
  assertTheme(createThemeBrowser({ noMedia: true }), "night");
  assertTheme(createThemeBrowser({ mediaThrows: true }), "night");
});

test("invalid saved theme values and injection strings never become DOM attributes or saved choices", () => {
  for (const stored of invalidThemes) {
    const browser = createThemeBrowser({ stored, dark: false });
    assertTheme(browser, "day");
    assert.deepEqual(browser.writes, []);
    browser.changeSystem(true);
    assertTheme(browser, "night");
  }
});

test("modern media changes follow the system until an explicit selection", () => {
  const browser = createThemeBrowser({ dark: false, listenerApi: "both" });
  assert.deepEqual(browser.mediaRegistrations, [["addEventListener", "change"]]);
  browser.changeSystem(true);
  assertTheme(browser, "night");
  browser.changeSystem(false);
  assertTheme(browser, "day");
  assert.deepEqual(browser.writes, []);
});

test("legacy MediaQueryList addListener follows system changes too", () => {
  const browser = createThemeBrowser({ dark: true, listenerApi: "legacy" });
  assert.deepEqual(browser.mediaRegistrations, [["addListener", "change"]]);
  browser.changeSystem(false);
  assertTheme(browser, "day");
  browser.changeSystem(true);
  assertTheme(browser, "night");
});

test("explicit selection persists across reloads and system changes no longer override it", () => {
  const values = new Map([["eorzea.archive.v1", "private archive sentinel"]]);
  const browser = createThemeBrowser({ values, dark: true });
  browser.api.setTheme("day");
  assertTheme(browser, "day");
  assert.deepEqual(browser.writes, [[storageKey, "day"]]);
  browser.changeSystem(false);
  browser.changeSystem(true);
  assertTheme(browser, "day");
  const reloaded = createThemeBrowser({ values, dark: true });
  assertTheme(reloaded, "day");
  reloaded.changeSystem(false);
  reloaded.changeSystem(true);
  assertTheme(reloaded, "day");
  assert.equal(values.get("eorzea.archive.v1"), "private archive sentinel");
  assert.deepEqual(Array.from(values.keys()).sort(), ["eorzea-archive-theme", "eorzea.archive.v1"]);
});

test("selecting the already-active mode still records an explicit preference", () => {
  const browser = createThemeBrowser({ dark: false });
  browser.api.setTheme("day");
  assert.deepEqual(browser.writes, [[storageKey, "day"]]);
  browser.changeSystem(true);
  assertTheme(browser, "day");
});

test("setTheme rejects invalid and hostile values without coercion, events, or persistence", () => {
  const browser = createThemeBrowser({ stored: "night", dark: false });
  const eventCount = browser.events.length;
  const hostile = { toString() { throw new Error("theme values must not be coerced"); } };
  for (const value of invalidThemes.concat([hostile])) {
    assert.doesNotThrow(() => browser.api.setTheme(value));
    assertTheme(browser, "night");
  }
  assert.deepEqual(browser.writes, []);
  assert.equal(browser.events.length, eventCount);
});

test("localStorage property, read, and write failures do not prevent switching or explicit priority", () => {
  for (const failure of ["accessThrows", "readThrows", "writeThrows"]) {
    const browser = createThemeBrowser({ [failure]: true, dark: false });
    assertTheme(browser, "day");
    assert.doesNotThrow(() => browser.api.setTheme("night"));
    assertTheme(browser, "night");
    browser.changeSystem(true);
    browser.changeSystem(false);
    assertTheme(browser, "night");
    assert.doesNotThrow(() => browser.api.setTheme("day"));
    assertTheme(browser, "day");
  }
});

test("missing optional meta, style, or CustomEvent support does not break switching", () => {
  const browser = createThemeBrowser({ dark: false, noMeta: true, noStyle: true, noCustomEvent: true });
  assertTheme(browser, "day");
  assert.doesNotThrow(() => browser.api.setTheme("night"));
  assertTheme(browser, "night");
});

test("theme changes dispatch window CustomEvents after DOM application with detail.theme", () => {
  const browser = createThemeBrowser({ dark: false });
  const seen = [];
  browser.window.addEventListener("archive:theme-change", (event) => {
    assert(event instanceof browser.window.CustomEvent);
    assert.equal(event.detail.theme, browser.root.attributes["data-theme"]);
    assert.equal(event.detail.theme, browser.api.getTheme());
    seen.push(event.detail.theme);
  });
  browser.api.setTheme("night");
  browser.api.setTheme("day");
  browser.changeStorage("night");
  browser.changeStorage(null);
  assert.deepEqual(seen, ["night", "day", "night", "day"]);
});

test("valid cross-tab storage values synchronize without writing back and lock system override", () => {
  const browser = createThemeBrowser({ dark: false });
  browser.changeStorage("night");
  assertTheme(browser, "night");
  browser.changeSystem(true);
  browser.changeSystem(false);
  assertTheme(browser, "night");
  browser.changeStorage("day");
  assertTheme(browser, "day");
  browser.changeSystem(true);
  assertTheme(browser, "day");
  assert.deepEqual(browser.writes, []);
});

test("cross-tab removal and localStorage clear restore automatic system following", () => {
  for (const listenerApi of ["modern", "legacy"]) {
    for (const key of [storageKey, null]) {
      const browser = createThemeBrowser({ stored: "night", dark: false, listenerApi });
      browser.changeStorage(null, { key });
      assertTheme(browser, "day");
      browser.changeSystem(true);
      assertTheme(browser, "night");
      browser.changeSystem(false);
      assertTheme(browser, "day");
      assert.deepEqual(browser.writes, []);
    }
  }
});

test("unrelated keys and another storage area cannot override the active theme", () => {
  const browser = createThemeBrowser({ stored: "night", dark: false });
  browser.changeStorage("day", { key: "eorzea.archive.v1" });
  assertTheme(browser, "night");
  browser.changeStorage("day", { storageArea: {} });
  assertTheme(browser, "night");
  browser.changeStorage(null, { key: null, storageArea: {} });
  assertTheme(browser, "night");
  assert.deepEqual(browser.writes, []);
});

test("invalid cross-tab values cannot inject a theme or cause storage write-back", () => {
  for (const value of invalidThemes) {
    const browser = createThemeBrowser({ stored: "night", dark: false });
    assert.doesNotThrow(() => browser.changeStorage(value));
    const mode = browser.api.getTheme();
    assert(["day", "night"].includes(mode));
    assertTheme(browser, mode);
    assert.deepEqual(browser.writes, []);
  }
});

function createAppBrowser(initialMode = "night") {
  assert.match(appSource, /^import \{ ArchiveApi, ArchiveSynchronizer \} from "\.\/api-client\.js";/);
  assert.match(appSource, /\ninit\(\);\s*$/);
  const source = appSource.replace(/^import[^\n]+\n/, "").replace(/\ninit\(\);\s*$/, "\n");
  const documentListeners = {}, windowListeners = {}, themeCalls = [], syncCalls = [], storageCalls = [], timers = [];
  const domWrites = [];
  let currentMode = initialMode;
  function node(name, dataset = {}) {
    const attributes = {}, values = { innerHTML: "sentinel:" + name, textContent: "sentinel:" + name };
    const element = {
      dataset, attributes,
      setAttribute(key, value) { attributes[key] = String(value); },
      getAttribute(key) { return key === "data-theme-copy" ? dataset.themeCopy : attributes[key]; },
      removeAttribute(key) { delete attributes[key]; },
      querySelectorAll() { return []; },
      classList: { add() {}, remove() {} },
    };
    for (const key of ["innerHTML", "textContent"]) {
      Object.defineProperty(element, key, {
        get() { return values[key]; },
        set(value) { domWrites.push([name, key, value]); values[key] = value; },
      });
    }
    return element;
  }
  const buttons = [node("day-button", { action: "theme-change", theme: "day" }), node("night-button", { action: "theme-change", theme: "night" })];
  const copy = {};
  for (const key of ["eyebrow", "title", "description", "discover", "caption", "fortuneLabel", "unknown-copy"]) copy[key] = node("copy:" + key, { themeCopy: key });
  const search = Object.assign(node("search"), { id: "global-search", value: "保留搜索词", selectionStart: 2, selectionEnd: 5, selectionDirection: "forward" });
  const protectedNodes = {};
  for (const selector of ["#app", "#main", "#catalog-section", "#modal-root"]) protectedNodes[selector] = node(selector);
  const fallbackNode = node("fallback");
  const browserWindow = {
    ArchiveTheme: {
      getTheme() { return currentMode; },
      setTheme(mode) {
        themeCalls.push(mode);
        currentMode = mode;
        for (const callback of windowListeners["archive:theme-change"] || []) callback({ detail: { theme: mode } });
        return mode;
      },
    },
    addEventListener(name, callback) { (windowListeners[name] || (windowListeners[name] = [])).push(callback); },
  };
  const document = {
    activeElement: search,
    querySelector(selector) { return selector === "#global-search" ? search : protectedNodes[selector] || fallbackNode; },
    querySelectorAll(selector) {
      if (selector === ".theme-choice") return buttons;
      if (selector === "[data-theme-copy]") return Object.values(copy);
      return [];
    },
    addEventListener(name, callback) { (documentListeners[name] || (documentListeners[name] = [])).push(callback); },
  };
  class ArchiveSynchronizer {
    constructor() {
      this.state = Object.freeze({ message: "archive state sentinel", error: "" });
      Object.freeze(this);
    }
    queue() { syncCalls.push("queue"); throw new Error("Theme must not queue archive synchronization"); }
    start() { syncCalls.push("start"); throw new Error("Theme must not start archive synchronization"); }
    pull() { syncCalls.push("pull"); throw new Error("Theme must not pull archive synchronization"); }
  }
  const context = vm.createContext({
    console, URL, window: browserWindow, document, ArchiveApi: class {}, ArchiveSynchronizer,
    localStorage: {
      getItem(key) { storageCalls.push(["getItem", key]); throw new Error("App theme must use ArchiveTheme, not archive storage"); },
      setItem(key, value) { storageCalls.push(["setItem", key, value]); throw new Error("App theme must not persist private archive"); },
    },
    fetch() { throw new Error("Network disabled in theme checks"); },
    setTimeout(callback, delay) { timers.push([callback, delay]); return timers.length; },
    clearTimeout() {},
  });
  vm.runInContext(source, context, { filename: appPath, timeout: 1000 });
  const run = (code) => vm.runInContext(code, context, { timeout: 1000 });
  run('data=demo();data.owned=["mounts-47","unknown-owned"];data.wishlist=["mounts-105"];data.plan=["minions-110"];data.activity=[{text:"private activity",at:123}];data.lastUpdated=456;refreshArchiveIndexes();view="explore";category="mounts";query="保留搜索词";status="unowned";source="任务奖励";patchFilter="7";jobFilter="战士";seriesFilter="series";sort="name";layout="list";visibleLimit=192;showFilters=true;searchComposing=true;searchTimer=57;');
  run('render=()=>{throw Error("Theme must not re-render the app");};renderMain=()=>{throw Error("Theme must not re-render main");};renderCatalog=()=>{throw Error("Theme must not re-render catalog");};');
  const snapshot = () => run("JSON.stringify({data,view,category,query,status,source,patchFilter,jobFilter,seriesFilter,sort,layout,visibleLimit,showFilters,searchComposing,searchTimer})");
  return {
    run, document, window: browserWindow, buttons, copy, search, protectedNodes, domWrites, syncCalls, storageCalls, timers, themeCalls, snapshot,
    click(mode) {
      const element = { dataset: { action: "theme-change", theme: mode } };
      const event = { target: { closest(selector) { assert.equal(selector, "[data-action]"); return element; } } };
      for (const callback of documentListeners.click || []) callback(event);
    },
    externalChange(mode) {
      currentMode = mode;
      for (const callback of windowListeners["archive:theme-change"] || []) callback({ detail: { theme: mode } });
    },
  };
}

function assertAppUnchanged(browser, before) {
  assert.equal(browser.snapshot(), before);
  assert.equal(browser.search.value, "保留搜索词");
  assert.equal(browser.document.activeElement, browser.search);
  assert.deepEqual([browser.search.selectionStart, browser.search.selectionEnd, browser.search.selectionDirection], [2, 5, "forward"]);
  assert.deepEqual(browser.syncCalls, []);
  assert.deepEqual(browser.storageCalls, []);
  assert.deepEqual(browser.timers, []);
  assert(!browser.domWrites.some(write => write[0][0] === "#" || write[0] === "search" || write[0] === "fallback"), "only theme buttons and copy may change");
}

function assertAppTheme(browser, mode) {
  for (const button of browser.buttons) assert.equal(button.attributes["aria-pressed"], String(button.dataset.theme === mode));
  const expected = JSON.parse(browser.run("JSON.stringify(themeCopy[" + JSON.stringify(mode) + "])"));
  for (const key of Object.keys(expected)) {
    const property = key === "title" || key === "description" ? "innerHTML" : "textContent";
    assert.equal(browser.copy[key][property], expected[key]);
  }
  assert.equal(browser.copy["unknown-copy"].textContent, "sentinel:copy:unknown-copy");
}

test("theme controls expose labelled native buttons and accurate aria-pressed in both modes", () => {
  const browser = createAppBrowser();
  for (const mode of ["day", "night"]) {
    browser.externalChange(mode);
    const html = browser.run("themeControls()");
    assert.match(html, /role="group"[^>]*aria-label="[^"]+"/);
    const buttons = Array.from(html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g));
    assert.equal(buttons.length, 2);
    for (const entry of buttons) {
      assert.match(entry[1], /\btype="button"/);
      assert.match(entry[1], /\baria-label="[^"]+"/);
      assert.match(entry[1], /\bdata-action="theme-change"/);
      const value = entry[1].match(/\bdata-theme="(day|night)"/);
      assert(value);
      assert(entry[1].includes('aria-pressed="' + String(value[1] === mode) + '"'));
      assert(!/\bdisabled\b|\btabindex="-1"|\bonclick\s*=/.test(entry[1]), "native keyboard activation must remain available");
    }
  }
});

test("theme button clicks update only theme attributes/copy and preserve archive, search, focus and filters", () => {
  const browser = createAppBrowser("night");
  const before = browser.snapshot();
  const dataReference = browser.run("data"), catalogReference = browser.run("catalog"), syncReference = browser.run("archiveSync");
  browser.click("day");
  assertAppTheme(browser, "day");
  assertAppUnchanged(browser, before);
  browser.click("night");
  assertAppTheme(browser, "night");
  assertAppUnchanged(browser, before);
  assert.deepEqual(browser.themeCalls, ["day", "night"]);
  assert.equal(browser.run("data"), dataReference);
  assert.equal(browser.run("catalog"), catalogReference);
  assert.equal(browser.run("archiveSync"), syncReference);
});

test("controller events refresh app button states and hero text without archive synchronization or re-render", () => {
  const browser = createAppBrowser("night");
  const before = browser.snapshot();
  browser.externalChange("day");
  assertAppTheme(browser, "day");
  assertAppUnchanged(browser, before);
  browser.externalChange("night");
  assertAppTheme(browser, "night");
  assertAppUnchanged(browser, before);
  assert.deepEqual(browser.themeCalls, []);
});

test("app rejects invalid theme action values and tolerates a missing controller without side effects", () => {
  const browser = createAppBrowser();
  const before = browser.snapshot();
  for (const value of invalidThemes) browser.click(value);
  assert.deepEqual(browser.themeCalls, []);
  assertAppUnchanged(browser, before);
  delete browser.window.ArchiveTheme;
  assert.equal(browser.run("themeMode()"), "night");
  assert.doesNotThrow(() => browser.click("day"));
  assertAppUnchanged(browser, before);
});

function parseCssRules(source) {
  const css = source.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules = [];

  function openingBrace(start, end) {
    let quote = "";
    let escaped = false;
    for (let index = start; index < end; index += 1) {
      const character = css[index];
      if (quote) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === quote) quote = "";
      } else if (character === "\"" || character === "'") quote = character;
      else if (character === "{") return index;
    }
    return -1;
  }

  function closingBrace(open, end) {
    let depth = 1, quote = "", escaped = false;
    for (let index = open + 1; index < end; index += 1) {
      const character = css[index];
      if (quote) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === quote) quote = "";
      } else if (character === "\"" || character === "'") quote = character;
      else if (character === "{") depth += 1;
      else if (character === "}" && --depth === 0) return index;
    }
    return -1;
  }

  function visit(start, end, conditions) {
    let cursor = start;
    while (cursor < end) {
      while (cursor < end && /\s/.test(css[cursor])) cursor += 1;
      if (cursor >= end) break;
      const open = openingBrace(cursor, end);
      if (open < 0) break;
      const close = closingBrace(open, end);
      if (close < 0) break;
      const selector = css.slice(cursor, open).trim();
      if (/^@(media|supports|container)\b/i.test(selector)) {
        visit(open + 1, close, conditions.concat(selector));
      } else if (!/^@(?:-webkit-)?keyframes\b/i.test(selector)) {
        rules.push({ selector, declarations: css.slice(open + 1, close).trim(), conditions });
      }
      cursor = close + 1;
    }
  }

  visit(0, css.length, []);
  return rules;
}

function cssDeclaration(block, property) {
  const match = block.match(new RegExp("(?:^|;)\\s*" + property + "\\s*:\\s*([^;]+)", "i"));
  return match ? match[1].trim() : "";
}

function cssSelectors(selector) {
  return selector.split(",").map((entry) => entry.trim());
}

function hasCssFontRule(rules, selectorPart, token) {
  return rules.some((rule) => rule.selector.includes(selectorPart) &&
    cssDeclaration(rule.declarations, "font-size").replace(/\s+/g, "") === "var(" + token + ")");
}

test("night star layers are decorative, animated, and static under reduced motion", () => {
  const rules = parseCssRules(styleSource);
  const layers = [
    'html[data-theme="night"] .hero::after',
    'html[data-theme="night"] .main::before',
  ];
  assert.match(styleSource, /@keyframes\s+collector-star-twinkle\b/);

  for (const selector of layers) {
    const rule = rules.find((entry) => cssSelectors(entry.selector).includes(selector) &&
      /radial-gradient\s*\(/i.test(cssDeclaration(entry.declarations, "background-image")));
    assert(rule, selector + " must own a radial-gradient star field");
    assert.equal(cssDeclaration(rule.declarations, "pointer-events").toLowerCase(), "none",
      selector + " must not intercept interaction");
    const animation = cssDeclaration(rule.declarations, "animation");
    assert.match(animation, /collector-star-twinkle\b/);
    assert(!/^none\b/i.test(animation));

    const reduced = rules.find((entry) => cssSelectors(entry.selector).includes(selector) &&
      entry.conditions.some((condition) => /prefers-reduced-motion\s*:\s*reduce/i.test(condition)));
    assert(reduced, selector + " needs a reduced-motion override");
    assert.match(cssDeclaration(reduced.declarations, "animation"), /^none(?:\s*!important)?$/i);
  }

  const dayHero = rules.find((entry) => cssSelectors(entry.selector).includes('html[data-theme="day"] .hero::after'));
  assert(dayHero, "day hero border styling should remain available");
  assert.equal(cssDeclaration(dayHero.declarations, "background-image"), "",
    "the hero star field must not run in day mode");
  assert.equal(cssDeclaration(dayHero.declarations, "animation"), "",
    "the hero star field must not animate in day mode");
});

test("fluid typography uses bounded rem and vw clamps across rendered app regions", () => {
  const rules = parseCssRules(styleSource);
  const scaleRule = rules.find((rule) => cssSelectors(rule.selector).includes("html[data-theme]") &&
    cssDeclaration(rule.declarations, "--font-body"));
  assert(scaleRule, "theme font tokens must be declared on the themed root");
  assert(rules.some((rule) => cssSelectors(rule.selector).includes("html[data-theme]") &&
    cssDeclaration(rule.declarations, "font-size").replace(/\s+/g, "") === "100%"),
    "the themed html root must preserve the browser/user rem baseline with font-size: 100%");
  const tokens = [
    "--font-body", "--font-section", "--font-heading", "--font-hero", "--font-card",
    "--font-metric", "--font-ui", "--font-small", "--font-input",
  ];
  const bounds = Object.create(null);

  for (const token of tokens) {
    const value = cssDeclaration(scaleRule.declarations, token);
    const clamp = value.match(/^clamp\(\s*([0-9]*\.?[0-9]+)rem\s*,\s*(.+?)\s*,\s*([0-9]*\.?[0-9]+)rem\s*\)$/i);
    assert(clamp, token + " must use rem min/max bounds in clamp(), not fixed px");
    assert.match(clamp[2], /(?:\d|\.)rem\b/i, token + " fluid term must retain the user's rem scale");
    assert.match(clamp[2], /(?:\d|\.)vw\b/i, token + " fluid term must respond to viewport width");
    assert(!/px\b/i.test(value), token + " must not use px-based font bounds");
    const min = Number(clamp[1]);
    const max = Number(clamp[3]);
    assert(min >= 0.7 && min <= max && max <= 3,
      token + " clamp bounds must be positive, ordered, and within a readable type scale");
    bounds[token] = { min, max };
  }

  assert(bounds["--font-body"].min >= 0.75 && bounds["--font-body"].max <= 1.25,
    "body copy must stay within a compact, readable rem range");
  assert(bounds["--font-metric"].min > bounds["--font-body"].max,
    "metrics need a distinct larger scale rather than inheriting body copy");
  for (const token of ["--font-card", "--font-ui", "--font-small", "--font-input"]) {
    assert.equal(cssDeclaration(scaleRule.declarations, token),
      cssDeclaration(scaleRule.declarations, "--font-body"),
      token + " must share the body size across controls and metadata");
  }
  const mobileScale = rules.find((rule) => rule.conditions.some((condition) =>
    /max-width:\s*600px/.test(condition)) &&
    cssDeclaration(rule.declarations, "--font-input") === "1rem");
  assert(mobileScale, "mobile controls must remain 1rem without enlarging desktop theme buttons");
  assert.equal(cssDeclaration(mobileScale.declarations, "--font-body"), "1rem");
  assert.match(styleSource, /--font-family:\s*"SimSun",\s*"Songti SC"/);

  assert.match(appSource, /class="main"/);
  assert.match(appSource, /class="topbar"/);
  assert.match(appSource, /class="sidebar"/);
  assert.match(appSource, /class="modal\s+\$\{extra\}"/);
  for (const [zone, token] of [
    ["html[data-theme] body", "--font-body"],
    ["html[data-theme] .main", "--font-body"],
    ["html[data-theme] .modal", "--font-body"],
    ["html[data-theme] .main", "--font-heading"],
    ["html[data-theme] .modal", "--font-heading"],
    ["html[data-theme] .main", "--font-section"],
    ["html[data-theme] .modal", "--font-section"],
    ["html[data-theme] .main", "--font-hero"],
    ["html[data-theme] .main", "--font-card"],
    ["html[data-theme] .main", "--font-metric"],
    ["html[data-theme] .topbar", "--font-small"],
    ["html[data-theme] .topbar", "--font-ui"],
    ["html[data-theme] .sidebar", "--font-small"],
    ["html[data-theme] .sidebar", "--font-ui"],
    ["html[data-theme] :is(input", "--font-input"],
  ]) {
    assert(hasCssFontRule(rules, zone, token), zone + " must render font-size via " + token);
  }

  assert(rules.some((rule) => rule.selector.includes(".main :is(.stat-number") &&
    rule.selector.includes(".ring-text strong") &&
    cssDeclaration(rule.declarations, "font-size").replace(/\s+/g, "") === "var(--font-metric)"),
    "statistic and ring metrics must use the separate metric scale");
});

test("viewport preserves user zoom and app roots do not scale the whole interface", () => {
  const html = fs.readFileSync(indexPath, "utf8");
  const viewport = html.match(/<meta\b[^>]*\bname\s*=\s*["']viewport["'][^>]*>/i);
  assert(viewport, "index must declare a viewport meta tag");
  const content = viewport[0].match(/\bcontent\s*=\s*["']([^"']*)["']/i);
  assert(content, "viewport meta needs a content value");
  const settings = Object.create(null);
  for (const part of content[1].split(",")) {
    const setting = part.match(/^\s*([a-z-]+)\s*=\s*([^\s]+)\s*$/i);
    if (setting) settings[setting[1].toLowerCase()] = setting[2];
  }
  assert(!/^(?:no|0)$/i.test(settings["user-scalable"] || ""),
    "viewport must not disable user scaling");
  if (settings["maximum-scale"] !== undefined) {
    assert(Number(settings["maximum-scale"]) > 1, "maximum-scale must allow zooming in");
  }
  if (settings["minimum-scale"] !== undefined) {
    assert(Number(settings["minimum-scale"]) <= 1, "minimum-scale must allow zooming out to the default scale");
  }

  const rules = parseCssRules(styleSource);
  const wholeAppRoot = /^(?:\*|:root|html|body|#app(?:$|[^a-z0-9_-])|#root(?:$|[^a-z0-9_-])|\.app-shell(?:$|[^a-z0-9_-])|\.app-root(?:$|[^a-z0-9_-]))/i;
  for (const rule of rules) {
    for (const selector of cssSelectors(rule.selector)) {
      if (!wholeAppRoot.test(selector)) continue;
      const transform = cssDeclaration(rule.declarations, "transform");
      assert(!/\bscale(?:3d|x|y|z)?\s*\(/i.test(transform),
        "whole-app roots must not use transform scale");
      const scale = cssDeclaration(rule.declarations, "scale");
      assert(!scale || /^(?:none|1(?:\.0+)?(?:\s+1(?:\.0+)?){0,2})$/i.test(scale),
        "whole-app roots must not use the individual scale property");
      const zoom = cssDeclaration(rule.declarations, "zoom");
      assert(!zoom || /^(?:normal|1(?:\.0+)?)$/i.test(zoom),
        "whole-app roots must not use CSS zoom as a scale workaround");
    }
  }
});
