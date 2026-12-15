/**
 * Isolated UI checks: read app.js, replace its API/DOM/timers in memory,
 * and suppress init(). No service, database, network, or product-file writes.
 * Run from project root: npm test
 */
import fs from "node:fs";
import vm from "node:vm";
import { strict as assert } from "assert";
import test from "./support/test.mjs";
import { fileURLToPath, URL } from "node:url";

const appPath = fileURLToPath(new URL("../app.js", import.meta.url));
const original = fs.readFileSync(appPath, "utf8");
assert.match(original, /^import \{ ArchiveApi, ArchiveSynchronizer \} from "\.\/api-client\.js";/);
assert.match(original, /\ninit\(\);\s*$/);
const source = original.replace(/^import[^\n]+\n/, "").replace(/\ninit\(\);\s*$/, "\n");
const section = { innerHTML: "" };
const node = {
  innerHTML: "", textContent: "", value: "",
  classList: { remove() {}, add() {} },
  removeAttribute() {}, querySelectorAll() { return []; },
};
const listeners = {}, timers = new Map(), storageWrites = [];
let timerId = 0;
const context = vm.createContext({
  console, URL,
  FormData: class {
    constructor(form) { this.values = form.values; }
    get(name) { return this.has(name) ? this.values[name] : null; }
    has(name) { return Object.prototype.hasOwnProperty.call(this.values, name); }
  },
  ArchiveApi: class {},
  ArchiveSynchronizer: class { constructor() { this.state = { message: "" }; } },
  window: { addEventListener() {} },
  document: {
    querySelector(selector) { return selector === "#catalog-section" ? section : node; },
    querySelectorAll() { return []; },
    addEventListener(name, handler) { (listeners[name] || (listeners[name] = [])).push(handler); },
  },
  localStorage: { setItem(key, value) { storageWrites.push([key, value]); } },
  fetch() { throw new Error("Network is disabled in collect-ui-check"); },
  setTimeout(fn, delay) { timers.set(++timerId, { fn, delay }); return timerId; },
  clearTimeout(id) { timers.delete(id); },
});
vm.runInContext(source, context, { filename: appPath });
const run = (code) => vm.runInContext(code, context);
const checks = [];
function check(name, verify) { test(name, verify); checks.push(name); }
context.items = Array.from({ length: 3414 }, (_, index) => ({
  key: "mounts-" + index, id: index, category: "mounts", name: "藏品" + index,
  english: "Item" + index, patch: "7.1", source: "任务", sourceType: "任务奖励",
  image: "assets/test.webp", description: "背景", sourceOriginal: [],
}));
run('catalog=items;rebuildCatalogIndexes();data={...demo(),owned:[...catalog.map(x=>x.key),"unknown-1"],wishlist:[],plan:[]};refreshArchiveIndexes();view="explore";category="all";');


check("shared account panel renders upstream limits, optional 2FA and safe management link", () => {
  const sync = run("archiveSync"), previous = sync.state;
  try {
    sync.state = { message:"访客档案已保存到数据库", error:"", user:{isGuest:true}, authentication:{mode:"ff14web",name:"FF14WEB 统一账号",origin:"https://accounts.example.test"} };
    const html = run("accountPanelHtml()");
    assert.match(html, /<h3>FF14WEB 统一账号<\/h3>/);
    assert.match(html, /name="username"[^>]*minlength="1" maxlength="100"/);
    assert.match(html, /name="password"[^>]*minlength="1" maxlength="256"/);
    const code = html.match(/<input[^>]*name="twoFactorCode"[^>]*>/)[0];
    assert.match(code, /inputmode="numeric"/); assert.match(code, /autocomplete="one-time-code"/);
    assert.match(code, /pattern="\[0-9\]\{6\}"/); assert(!/\brequired\b/.test(code));
    assert.equal((html.match(/type="submit"/g) || []).length, 1);
    assert.match(html, /使用 FF14WEB 账号登录/);
    assert(!html.includes('value="register"')); assert(!html.includes("注册并保留当前档案"));
    assert.match(html, /href="https:\/\/accounts\.example\.test" target="_blank" rel="noopener noreferrer"/);
    assert.match(html, /前往 FF14WEB 注册／管理账号/);
    assert.match(html, /不是 FF14 游戏账号/); assert.match(html, /二次验证/);
    assert.match(html, /不代表跨站免登录/); assert.match(html, /同名旧收藏站账号不会自动合并/);
    assert(!/token|令牌/i.test(html));
    assert.match(html, /访客也可保存收藏档案/);
  } finally { sync.state = previous; }
});

check("shared management link rejects unsafe or non-origin URLs", () => {
  const sync = run("archiveSync"), previous = sync.state;
  try {
    sync.state = { message:"", error:"", user:{isGuest:true}, authentication:{mode:"ff14web"} };
    for (const origin of ["javascript:alert(1)","data:text/html,hello","//accounts.example.test","ftp://accounts.example.test","https://user:secret@accounts.example.test","https://accounts.example.test/login","https://accounts.example.test?next=evil","https://accounts.example.test/#x","https://accounts.example.test\" onclick=\"alert(1)","https://accounts.example.test\\evil"," https://accounts.example.test","https://accounts.example.test\n",null,{}]) {
      sync.state.authentication.origin = origin;
      const html = run("accountPanelHtml()");
      assert(!html.includes("<a "), "unsafe origin must not produce a link: " + String(origin));
    }
    sync.state.authentication.origin = "http://localhost:4173/";
    assert.match(run("accountPanelHtml()"), /href="http:\/\/localhost:4173"/);
  } finally { sync.state = previous; }
});

check("authenticated usernames are escaped in shared and local panels", () => {
  const sync = run("archiveSync"), previous = sync.state;
  try {
    for (const mode of ["ff14web", "local"]) {
      sync.state = { message:"<b>status</b>",error:"<img src=x>",user:{isGuest:false,username:'<img src=x onerror="bad()">&\''},authentication:{mode} };
      const html = run("accountPanelHtml()");
      assert.match(html, /&lt;img src=x onerror=&quot;bad\(\)&quot;&gt;&amp;&#39;/);
      assert(!html.includes("<img")); assert(!html.includes("<b>status</b>"));
      if (mode === "ff14web") {
        assert.match(html, /退出当前收藏站/); assert.match(html, /不会退出 FF14WEB 原站或其他设备/);
      } else assert.match(html, /收藏站账号 ·/);
    }
  } finally { sync.state = previous; }
});

check("missing or local authentication retains standalone registration and local limits", () => {
  const sync = run("archiveSync"), previous = sync.state;
  try {
    let original;
    for (const authentication of [undefined,{mode:"local"},{mode:"unknown"}]) {
      sync.state = {message:"",error:"",user:{isGuest:true},authentication};
      const html = run("accountPanelHtml()");
      assert.match(html, /name="username"[^>]*minlength="3" maxlength="32"/);
      assert.match(html, /name="password"[^>]*minlength="8" maxlength="128"/);
      assert.match(html, /value="register">注册并保留当前档案/);
      assert(!html.includes('name="twoFactorCode"')); assert(!html.includes("FF14WEB"));
      if (original) assert.equal(html, original); else original = html;
    }
  } finally { sync.state = previous; }
});

check("2FA failure retains typed fields, submits upstream credentials verbatim and never persists them", async () => {
  const sync = run("archiveSync"), previous = {state:sync.state,authenticate:sync.authenticate,openProfile:run("openProfile"),toast:run("toast"),demo:run("data.profile.demo")};
  const buttons = [{disabled:false}], values = {username:" Ａ ",password:"UpstreamPassword!",twoFactorCode:"012345",mergeGuest:"on",token:"SHOULD_NOT_BE_SENT"};
  context.accountTestForm = {values,querySelectorAll() { return buttons; }};
  context.accountCalls = []; context.accountToasts = [];
  const countBefore = storageWrites.length;
  try {
    sync.state = {authentication:{mode:"ff14web"}};
    run('data.profile.demo=false;openProfile=()=>{throw Error("must retain current form on failure");};toast=message=>accountToasts.push(message);archiveSync.authenticate=async(mode,values)=>{accountCalls.push({mode,values});const error=Error("请输入原站的二次验证码");error.status=401;error.code="two_factor_required";throw error;};');
    await run('submitAccount(accountTestForm,"register")');
    assert.equal(buttons[0].disabled, false);
    assert.deepEqual(values, {username:" Ａ ",password:"UpstreamPassword!",twoFactorCode:"012345",mergeGuest:"on",token:"SHOULD_NOT_BE_SENT"});
    const calls = JSON.parse(run("JSON.stringify(accountCalls)"));
    assert.deepEqual(calls, [{mode:"login",values:{username:" Ａ ",password:"UpstreamPassword!",mergeGuest:true,twoFactorCode:"012345"}}]);
    assert.equal(run("accountToasts[0]"), "请输入原站的二次验证码");
    assert.equal(storageWrites.length, countBefore);
  } finally {
    sync.state = previous.state; sync.authenticate = previous.authenticate;
    context.savedAccountFunctions = previous;
    run("openProfile=savedAccountFunctions.openProfile;toast=savedAccountFunctions.toast;data.profile.demo=savedAccountFunctions.demo;");
  }
});

check("blank shared 2FA is omitted, demo merge is disabled, and local submit stays compatible", async () => {
  const sync = run("archiveSync"), previous = {state:sync.state,authenticate:sync.authenticate,openProfile:run("openProfile"),toast:run("toast"),demo:run("data.profile.demo")};
  context.accountTestForm = {values:{username:"x",password:"p",twoFactorCode:"",mergeGuest:"on"},querySelectorAll() { return []; }};
  context.accountCalls = [];
  try {
    run("openProfile=()=>{};toast=()=>{};archiveSync.authenticate=async(mode,values)=>{accountCalls.push({mode,values});};data.profile.demo=true;");
    sync.state = {authentication:{mode:"ff14web"}};
    await run('submitAccount(accountTestForm,"login")');
    sync.state = {authentication:{mode:"local"}};
    context.accountTestForm.values.twoFactorCode = "012345";
    run("data.profile.demo=false");
    await run('submitAccount(accountTestForm,"register")');
    assert.deepEqual(JSON.parse(run("JSON.stringify(accountCalls)")), [
      {mode:"login",values:{username:"x",password:"p",mergeGuest:false}},
      {mode:"register",values:{username:"x",password:"p",mergeGuest:true}},
    ]);
  } finally {
    sync.state = previous.state; sync.authenticate = previous.authenticate;
    context.savedAccountFunctions = previous;
    run("openProfile=savedAccountFunctions.openProfile;toast=savedAccountFunctions.toast;data.profile.demo=savedAccountFunctions.demo;");
  }
});

check("shared logout explains that upstream and other devices remain logged in", async () => {
  const sync = run("archiveSync"), previous = {state:sync.state,logout:sync.logout,openProfile:run("openProfile"),toast:run("toast")};
  context.accountToasts = [];
  try {
    sync.state = {authentication:{mode:"ff14web"}};
    run('openProfile=()=>{};toast=message=>accountToasts.push(message);archiveSync.logout=async()=>{archiveSync.state.authentication={mode:"local"};};');
    await run("logoutAccount()");
    assert.equal(run("accountToasts[0]"), "已退出当前收藏站；FF14WEB 原站及其他设备仍保持登录");
  } finally {
    sync.state = previous.state; sync.logout = previous.logout;
    context.savedAccountFunctions = previous;
    run("openProfile=savedAccountFunctions.openProfile;toast=savedAccountFunctions.toast;");
  }
});

check("failed R2 artwork falls back once and stays local on rerender", () => {
  const image = "https://example.test/123_test.webp", localImage = "assets/test.webp";
  const attrs = run("imageAttributes");
  assert.equal(attrs({ image, localImage }), `src="${image}" data-local-image="${localImage}"`);
  const target = { tagName: "IMG", src: image, dataset: { localImage } };
  listeners.error[0]({ target });
  assert.equal(target.src, localImage);
  assert.equal(target.dataset.localImage, undefined);
  listeners.error[0]({ target });
  assert.equal(target.src, localImage);
  assert.equal(attrs({ image, localImage }), `src="${localImage}"`);
  assert.equal(attrs({ image: localImage }), `src="${localImage}"`);
});

check("website announcement history is cleared", () => {
  assert.equal(run("siteAnnouncements.length"), 0);
});

check("3414 indexes; 96/192 batches; search includes last item", () => {
  assert.equal(run('find("mounts-3413").id'), 3413);
  run("renderCatalog()");
  assert.equal((section.innerHTML.match(/<article class="collectible"/g) || []).length, 96);
  assert.match(section.innerHTML, /再显示 96 件/);
  run("visibleLimit+=96;renderCatalog()");
  assert.equal((section.innerHTML.match(/<article class="collectible"/g) || []).length, 192);
  run('query="藏品3413";renderCatalog()');
  assert.equal((section.innerHTML.match(/<article class="collectible"/g) || []).length, 1);
  assert.match(section.innerHTML, /藏品3413/);
  assert.equal(run("catalog.length"), 3414);
});

check("list layout keeps names on the first row and type/patch on the second without losing source or actions", () => {
  context.savedListLayout = run("({layout,query})");
  try {
    run('layout="list";query="藏品3413";renderCatalog();');
    const html = section.innerHTML;
    assert.match(html, /class="collection-grid list-mode"/);
    const nameRow = html.match(/<div class="card-name-row">([\s\S]*?)<\/div>/);
    const metaRow = html.match(/<div class="card-meta-row">([\s\S]*?)<\/div>/);
    assert(nameRow, "list card must group its Chinese and English names");
    assert(metaRow, "list card must group its type and patch");
    assert.match(nameRow[1], /<h3>藏品3413<\/h3>\s*<span class="english">Item3413<\/span>/);
    assert(metaRow[1].includes('<span class="card-list-type">' + run("categories.mounts.name") + "</span>"));
    assert.match(metaRow[1], /<span class="card-list-patch">PATCH 7\.1<\/span>/);
    assert(metaRow[1].indexOf("card-list-type") < metaRow[1].indexOf("card-list-patch"));
    assert(html.indexOf(nameRow[0]) < html.indexOf(metaRow[0]));
    assert.match(html, /<div class="card-source">[\s\S]*?任务奖励[\s\S]*?<\/div>/);
    for (const action of ["detail", "wish-toggle", "owned-toggle"])
      assert(html.includes('data-action="' + action + '" data-key="mounts-3413"'), action + " must remain available");
  } finally {
    run("layout=savedListLayout.layout;query=savedListLayout.query;");
  }
});

check("unknown archive keys/order retained; progress counts only known keys", () => {
  assert.equal(run("countOwned()"), 3414);
  assert.equal(run("Math.round(countOwned()/catalog.length*100)"), 100);
  const normalized = run('normalize({...data,owned:["emotes-217","unknown-1","emotes-217"],wishlist:["emotes-198","emotes-217"],plan:["unknown-1","emotes-217"]})');
  assert.deepEqual(Array.from(normalized.owned), ["emotes-217", "unknown-1"]);
  assert.deepEqual(Array.from(normalized.wishlist), ["emotes-198"]);
  assert.deepEqual(Array.from(normalized.plan), ["unknown-1", "emotes-217"]);
});

check("mount false/zero, source relation IDs, and escaped API text", () => {
  context.mount = { category: "mounts", description: "desc", collect: { data: {
    seats: 0, custom_music: false, tradeable: false, item_id: 24626,
    enhanced_description: "背景<script>x</script>", tooltip: "引语<img>",
    sources: [{ type: "Achievement", text: "来源<&", related_type: "Achievement", related_id: 2227 }],
  } } };
  const html = run("collectDetailsHtml(mount)"), sources = run("collectSourcesHtml(mount)");
  assert.match(html, /座位数<\/dt><dd>0/);
  assert.match(html, /自带音乐<\/dt><dd>否/);
  assert.match(html, /可交易<\/dt><dd>否/);
  assert(!html.includes("<script>")); assert(!html.includes("<img>"));
  assert.match(sources, /#2227/); assert.match(sources, /&lt;&amp;/);
});

check("minion behavior/race and complete verminion facts", () => {
  context.minion = { category: "minions", collect: { data: {
    behavior: { id: 2, name: "自主" }, race: { id: 2, name: "魔物" },
    verminion: { cost: 0, attack: 30, defense: 40, hp: 390, speed: 2, area_attack: false,
      skill: "自爆", skill_description: "说明", skill_angle: 360, skill_cost: 30,
      eye: true, gate: false, shield: true, skill_type: { id: 1, name: "攻击" } },
  } } };
  const html = run("collectDetailsHtml(minion)");
  assert.match(html, /自主/); assert.match(html, /魔物/); assert.match(html, /萌宠之王/);
  assert.match(html, /召唤成本<\/dt><dd>0/); assert.match(html, /范围攻击<\/dt><dd>否/);
  assert.match(html, /特殊技点数/); assert.match(html, /特殊技类型/);
});

check("card formatted A points and zero sell_price", () => {
  context.card = { category: "cards", cardStats: { top: 10, right: 2, bottom: 3, left: 4 }, collect: { data: {
    number: "No. 1", stars: 1, sell_price: 0,
    stats: { numeric: { top: 10, right: 2, bottom: 3, left: 4 }, formatted: { top: "A", right: 2, bottom: 3, left: 4 } },
    type: { id: 0, name: "Normal" },
  } } };
  const html = run("collectDetailsHtml(card)");
  assert.match(html, /上：A · 右：2 · 下：3 · 左：4/);
  assert.match(html, /卖价<\/dt><dd>0/);
});

check("frame missing source/tradeable stays unknown rather than false", () => {
  context.frame = { category: "frames", collect: { data: { id: 254 } } };
  const html = run("collectDetailsHtml(frame)");
  assert.match(html, /未提供此肖像教材/);
  assert(!html.includes("<dt>可交易</dt><dd>否"));
});

check("2B API name label; detail always uses the mapped online image", () => {
  run('showModal=(html)=>{captured=html;};catalog[0].image="/api/icon?path=ui%2Ficon%2F004000%2F004034.tex";catalog[0].name="2B";catalog[0].english="2B";catalog[0].collect={data:{id:0}};catalog[0].previewImage="https://outside.example/image.png";openDetail("mounts-0")');
  const html = run("captured");
  assert.match(html, /src="\/api\/icon\?path=ui%2Ficon%2F004000%2F004034.tex"/);
  assert(!html.includes('src="https://outside'));
  assert(!html.includes("中文名待核实"));
  assert.match(html, /API 名称/);
  run('catalog[0].previewImage="assets/local-preview.webp";openDetail("mounts-0")');
  assert.match(run("captured"), /src="\/api\/icon\?path=ui%2Ficon%2F004000%2F004034.tex"/);
  assert(!run("captured").includes("assets/local-preview.webp"));
});

check("150ms debounce waits for IME completion", () => {
  const input = { id: "global-search", value: "未提交拼音" };
  listeners.compositionstart[0]({ target: input });
  listeners.input[0]({ target: input, isComposing: true });
  assert.equal(timers.size, 0);
  listeners.compositionend[0]({ target: input });
  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0].delay, 150);
  assert.equal(run("query"), "藏品3413");
  input.value = "啦哩吼舞";
  [...timers.values()][0].fn();
  assert.equal(run("query"), "啦哩吼舞");
});

check("website announcements are shared updates rather than personal collection activity", async () => {
  context.originalArchiveJSON = run("JSON.stringify(data)");
  context.originalShowModal = run("showModal");
  try {
    run('data.activity=[{text:"PRIVATE_COLLECTION_ACTIVITY",at:1}];showModal=(html,type)=>{announcementCapture={html,type};};');
    const archiveBefore = run("JSON.stringify(data)");
    await listeners.click[0]({ target: { closest: () => ({ dataset: { action: "announcements" } }) } });
    const captured = run("announcementCapture"), entries = Array.from(run("siteAnnouncements"));
    assert.equal(captured.type, "announcements");
    assert.match(captured.html, /<h2 id="modal-title">网站修改公告<\/h2>/);
    assert.equal(entries.length, 0);
    assert.match(captured.html, /暂无修改公告/);
    assert.equal((captured.html.match(/class="notice-entry"/g) || []).length, entries.length);
    for (const entry of entries) {
      assert.match(entry.date, /^\d{4}-\d{2}-\d{2}$/);
      assert(captured.html.includes(entry.title));
      assert(captured.html.includes('<time datetime="' + entry.date + '">'));
    }
    assert(!captured.html.includes("PRIVATE_COLLECTION_ACTIVITY"));
    assert(!captured.html.includes("收藏动态"));
    assert.equal(run("JSON.stringify(data)"), archiveBefore);
    run('data.activity=[];data.profile.demo=false;openAnnouncements();');
    assert.equal(run("announcementCapture.html"), captured.html);
  } finally {
    run("showModal=originalShowModal;data=JSON.parse(originalArchiveJSON);refreshArchiveIndexes();");
  }
});

check("planner keeps category and checkboxes while removing style and time controls", () => {
  context.savedPlannerUI = run("({archive:JSON.stringify(data),view,showModal})");
  try {
    run('view="overview";data.preferences={...data.preferences,style:"challenge",budget:"90"};showModal=(html,type)=>{plannerCapture={html,type};};openPlanner();');
    const captured = run("plannerCapture");
    assert.equal(captured.type, "planner");
    for (const name of ["category", "excludePaid", "prioritizeWish"]) assert(captured.html.includes('name="' + name + '"'));
    assert(!/name="(?:style|budget)"|今天的冒险方式|给今天的收藏留一点时间|分钟|时间预算/.test(captured.html));
    assert.equal(run("data.preferences.style"), "challenge");
    assert.equal(run("data.preferences.budget"), "90");
  } finally {
    run("showModal=savedPlannerUI.showModal;data=JSON.parse(savedPlannerUI.archive);view=savedPlannerUI.view;refreshArchiveIndexes();");
  }
});

check("planner ignores legacy style/time and preserves category, paid, owned and wishlist rules", () => {
  context.savedPlannerData = run("({catalog,archive:JSON.stringify(data)})");
  context.plannerFixture = [
    { key:"mounts-owned", category:"mounts", sourceType:"任务奖励", ownedRate:90 },
    { key:"mounts-quest", category:"mounts", sourceType:"任务奖励", ownedRate:50 },
    { key:"mounts-drop", category:"mounts", sourceType:"团队副本", ownedRate:1 },
    { key:"mounts-paid", category:"mounts", sourceType:"商城特典", ownedRate:80, premium:true },
    { key:"mounts-gold", category:"mounts", sourceType:"金碟游乐场", ownedRate:50 },
    { key:"mounts-achievement", category:"mounts", sourceType:"成就奖励", ownedRate:50 },
    { key:"minions-quest", category:"minions", sourceType:"任务奖励", ownedRate:50 },
  ];
  try {
    run('catalog=plannerFixture;rebuildCatalogIndexes();data={...demo(),owned:["mounts-owned"],wishlist:["mounts-drop","mounts-paid"],plan:[]};refreshArchiveIndexes();');
    const preferences = { category:"mounts", excludePaid:true, prioritizeWish:true };
    const recommend = (p) => Array.from(run("generatePlan(" + JSON.stringify(p) + ").map(x=>x.key)"));
    const expected = recommend(preferences);
    assert.equal(expected.length, 3);
    assert.equal(expected[0], "mounts-drop");
    assert(expected.every(key => key.indexOf("mounts-") === 0 && key !== "mounts-owned" && key !== "mounts-paid"));
    for (const style of ["casual", "solo", "challenge"]) for (const budget of ["20", "45", "90"]) {
      assert.deepEqual(recommend({...preferences,style,budget}), expected);
    }
    assert.equal(recommend({...preferences,prioritizeWish:false})[0], "mounts-quest");
    assert(recommend({...preferences,excludePaid:false}).includes("mounts-paid"));
    assert.deepEqual(recommend({...preferences,category:"minions"}), ["minions-quest"]);
    run("data.owned=catalog.map(x=>x.key);refreshArchiveIndexes();");
    assert.deepEqual(recommend(preferences), []);
  } finally {
    run("catalog=savedPlannerData.catalog;rebuildCatalogIndexes();data=JSON.parse(savedPlannerData.archive);refreshArchiveIndexes();");
  }
});

check("profile worlds match the four board regions and exclude temporary convoy groups", () => {
  const regions = JSON.parse(run("JSON.stringify(profileWorlds)"));
  assert.deepEqual(regions.map(x => x.name), ["陆行鸟区","莫古力区","猫小胖区","豆豆柴区"]);
  assert.deepEqual(regions.map(x => x.worlds.length), [8,8,7,8]);
  assert.equal(new Set(regions.flatMap(x => x.worlds)).size,31);
  assert(!regions.some(x => x.worlds.includes("临时车组")));
  for(const region of regions) for(const world of region.worlds) {
    const html = run("profileWorldFields("+JSON.stringify(world)+")");
    assert(html.includes(`value="${region.name}" selected`));
    assert(html.includes(`value="${world}" selected`));
    assert(!html.includes('name="server" disabled'));
  }
  const empty = run('profileWorldFields("艾欧泽亚")');
  assert(empty.includes('name="server" disabled'));
  const legacy = run('profileWorldFields("旧世界<测试>")');
  assert(legacy.includes("旧世界&lt;测试&gt;（原有记录）"));
  assert(!legacy.includes("旧世界<测试>"));
});

check("profile region changes replace only the world options without rendering or saving", async () => {
  const beforeWrites = storageWrites.length;
  const saved = {html:node.innerHTML,disabled:node.disabled};
  try {
    for(const handler of listeners.change) await handler({target:{id:"profile-region",value:"猫小胖区"}});
    assert(node.innerHTML.includes('value="紫水栈桥"'));
    assert(node.innerHTML.includes('value="琥珀原"'));
    assert(!node.innerHTML.includes("红玉海"));
    assert.equal(node.disabled,false);
    for(const handler of listeners.change) await handler({target:{id:"profile-region",value:""}});
    assert.equal(node.disabled,true);
    assert.equal(node.innerHTML,'<option value="">请选择服务器</option>');
    assert.equal(storageWrites.length,beforeWrites);
  } finally {node.innerHTML=saved.html;node.disabled=saved.disabled;}
});

