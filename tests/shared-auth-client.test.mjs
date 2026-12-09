import test from "./support/test.mjs";
import { strict as assert } from "assert";
import { ArchiveApi, ArchiveSynchronizer } from "../api-client.js";
import { copyArchive, emptyArchive } from "../archive-model.js";

const storageKey = "collector.test.sync";
function archive(owned) {
  const value = emptyArchive();
  value.owned = owned || [];
  return value;
}
function guest(id) { return {id:id || "guest-current",username:null,isGuest:true}; }
function account(id) { return {id:id || "account-current",username:"原站最新用户名",isGuest:false,authProvider:"ff14web"}; }
function session(user, value, auth, revision) {
  return {user,archive:value,auth,revision:revision || 0,csrfToken:"csrf-memory-only"};
}
function fixture(options) {
  options = options || {};
  let local = copyArchive(options.local || emptyArchive());
  const entries = new Map(), writes = [], calls = [], applied = [], steps = (options.steps || []).slice();
  if (options.metadata) entries.set(storageKey, JSON.stringify(options.metadata));
  entries.set("offline.archive", JSON.stringify(local));
  const storage = {
    getItem(key) { return entries.has(key) ? entries.get(key) : null; },
    setItem(key, value) { entries.set(key, value); writes.push({key,value}); },
  };
  const api = new ArchiveApi({fetchImpl:async (path, request) => {
    const step = steps.shift();
    assert(step, "unexpected request " + path);
    assert.equal(path, step.path);
    assert.equal(request.method, step.method || "GET");
    calls.push({path,request,body:request.body === undefined ? undefined : JSON.parse(request.body)});
    const status = step.status || 200;
    return {ok:status >= 200 && status < 300,status,json:async () => copyArchive(step.data)};
  }});
  const sync = new ArchiveSynchronizer({api,storage,storageKey,
    getArchive() { return local; },
    setArchive(value, refresh) {
      local = copyArchive(value); applied.push({value:copyArchive(value),refresh});
      storage.setItem("offline.archive", JSON.stringify(value));
    },
  });
  return {api,sync,storage,entries,writes,calls,applied,steps,
    local() { return local; },
    metadata() { return JSON.parse(storage.getItem(storageKey)); },
    backup() { return JSON.parse(storage.getItem(storageKey + ".before-login")); },
  };
}
function assertNoSecrets(client) {
  const saved = Array.from(client.entries.values()).join("\n");
  for (const secret of ["secret-password-value","external-token-secret","csrf-memory-only","secret-two-factor-value"])
    assert(!saved.includes(secret), "must not persist " + secret);
  const meta = client.metadata();
  assert.deepEqual(Object.keys(meta).sort(), ["base","owner","ownerIsGuest","pending"]);
}

test("shared auth config flows through session/login/logout and only safe metadata is persisted", async () => {
  const shared = {mode:"ff14web",name:"FF14WEB 统一账号",origin:"https://accounts.example.test",token:"external-token-secret",password:"secret-password-value",twoFactorCode:"secret-two-factor-value",sessionExpired:false};
  const loggedIn = session(account(), archive(["mounts-account"]), shared, 4);
  const client = fixture({steps:[
    {path:"/api/session",data:session(guest(), emptyArchive(), shared)},
    {path:"/api/auth/login",method:"POST",data:loggedIn},
    {path:"/api/auth/logout",method:"POST",data:session(guest("after-logout"), emptyArchive(), {mode:"local",token:"external-token-secret"})},
  ]});
  assert.deepEqual(client.sync.state.authentication, {mode:"local"});
  assert.equal(await client.sync.start(), true);
  const expected = {mode:"ff14web",name:"FF14WEB 统一账号",origin:"https://accounts.example.test"};
  assert.deepEqual(client.sync.state.authentication, expected);
  const values = {username:" Ａ ",password:"secret-password-value",twoFactorCode:"012345",mergeGuest:true};
  await client.sync.authenticate("login", values);
  assert.deepEqual(client.sync.state.authentication, expected);
  assert.deepEqual(client.sync.state.user, loggedIn.user);
  assert.deepEqual(client.local(), loggedIn.archive);
  assert.equal(client.sync.revision, 4);
  assert.deepEqual(client.calls[1].body, values);
  assert.equal(client.calls[1].request.headers["X-CSRF-Token"], "csrf-memory-only");
  assert.equal(client.calls[1].request.credentials, "same-origin");
  assert.equal(client.calls[1].request.cache, "no-store");
  assert.equal(client.metadata().ownerIsGuest, false);
  assertNoSecrets(client);
  await client.sync.logout();
  assert.deepEqual(client.sync.state.authentication, {mode:"local"});
  assert.equal(client.metadata().ownerIsGuest, true);
  assert.equal(client.api.csrfToken, "csrf-memory-only");
  assert.equal(client.steps.length, 0);
  assertNoSecrets(client);
});

test("missing/invalid auth config defaults to local and strips unexpected fields", async () => {
  for (const auth of [undefined,null,{mode:"local",origin:"https://ignored.example",token:"external-token-secret"},{mode:"unknown"}]) {
    const client = fixture({steps:[{path:"/api/session",data:session(guest(),emptyArchive(),auth)}]});
    assert.equal(await client.sync.start(), true);
    assert.deepEqual(client.sync.state.authentication, {mode:"local"});
    assertNoSecrets(client);
  }
  const client = fixture({steps:[{path:"/api/session",data:session(guest(),emptyArchive(),{mode:"ff14web",name:42,origin:{unsafe:true},token:"external-token-secret"})}]});
  assert.equal(await client.sync.start(), true);
  assert.deepEqual(client.sync.state.authentication, {mode:"ff14web"});
  assertNoSecrets(client);
});

test("401 two_factor_required preserves Chinese error and leaves archive/auth state without saved secrets", async () => {
  const auth = {mode:"ff14web",name:"FF14WEB 统一账号",origin:"https://accounts.example.test"};
  const client = fixture({steps:[
    {path:"/api/session",data:session(guest(),emptyArchive(),auth)},
    {path:"/api/auth/login",method:"POST",status:401,data:{error:{code:"two_factor_required",message:"请输入原站的二次验证码"}}},
  ]});
  assert.equal(await client.sync.start(), true);
  await assert.rejects(client.sync.authenticate("login",{username:"原站账号",password:"secret-password-value",mergeGuest:false}), error =>
    error.status === 401 && error.code === "two_factor_required" && error.message === "请输入原站的二次验证码");
  assert.deepEqual(client.sync.state.authentication, auth);
  assert.equal(client.sync.state.user.isGuest, true);
  assert.deepEqual(client.local(), emptyArchive());
  assertNoSecrets(client);
});

test("explicit expired shared bindings back up offline account data and replace it without any guest PUT", async () => {
  for (const mode of ["ff14web","local"]) for (const pending of [true,false]) {
    const local = archive(["mounts-old-account","mounts-offline-edit"]), remote = emptyArchive();
    const client = fixture({local,metadata:{owner:"old-account",ownerIsGuest:false,pending,base:archive(["mounts-old-account"])},steps:[
      {path:"/api/session",data:session(guest(),remote,{mode,sessionExpired:true,token:"external-token-secret"})},
      {path:"/api/session",data:session(guest(),remote,{mode})},
    ]});
    assert.equal(await client.sync.start(), true);
    assert.deepEqual(client.backup(), local);
    assert.deepEqual(client.local(), remote);
    assert.equal(client.sync.state.pending, false);
    assert.equal(client.metadata().pending, false);
    assert.equal(client.metadata().owner, "guest-current");
    assert.equal(client.metadata().ownerIsGuest, true);
    assert.equal(client.applied[0].refresh, true);
    assert(!Object.prototype.hasOwnProperty.call(client.sync.state.authentication,"sessionExpired"));
    assert.equal(await client.sync.flush(), true);
    assert.equal(await client.sync.pull(), true);
    assert.deepEqual(client.local(), remote);
    assert.deepEqual(client.backup(), local);
    assert.deepEqual(client.calls.map(call => call.request.method), ["GET","GET"]);
    assertNoSecrets(client);
  }
});

test("missing account cookie never imports known account or unknown different-owner data into a guest", async () => {
  for (const ownerIsGuest of [false,undefined]) for (const pending of [false,true]) for (const revision of [0,3]) {
    const local = archive(["mounts-old-account"]), remote = archive(revision ? ["mounts-guest-remote"] : []);
    const metadata = {owner:"old-account",pending,base:emptyArchive()};
    if (ownerIsGuest !== undefined) metadata.ownerIsGuest = ownerIsGuest;
    const client = fixture({local,metadata,steps:[{path:"/api/session",data:session(guest(),remote,{mode:"ff14web"},revision)}]});
    assert.equal(await client.sync.start(), true);
    assert.deepEqual(client.backup(), local);
    assert.deepEqual(client.local(), remote);
    assert.equal(client.sync.state.pending, false);
    assert.equal(client.metadata().owner, "guest-current");
    assert.equal(client.metadata().ownerIsGuest, true);
    assert.equal(client.calls.length, 1);
    assertNoSecrets(client);
  }
});

test("first visitor and known guest offline imports retain their existing behavior", async () => {
  const local = archive(["mounts-offline"]);
  const owners = [undefined,{owner:"guest-current"},{owner:"old-guest",ownerIsGuest:true},{owner:"guest-current",ownerIsGuest:true}];
  for (const owner of owners) {
    const metadata = owner && {...owner,pending:true,base:emptyArchive()};
    const client = fixture({local,metadata,steps:[
      {path:"/api/session",data:session(guest(),emptyArchive(),{mode:"local"})},
      {path:"/api/archive",method:"PUT",data:{archive:local,revision:1}},
    ]});
    assert.equal(await client.sync.start(), true);
    assert.deepEqual(client.calls[1].body, {archive:local,revision:0});
    assert.deepEqual(client.local(), local);
    assert.equal(client.sync.state.pending, false);
    assert.equal(client.storage.getItem(storageKey + ".before-login"), null);
    assert.equal(client.metadata().ownerIsGuest, true);
    assertNoSecrets(client);
  }
});

test("same-owner pending guest changes merge with remote records instead of replacing them", async () => {
  const local = archive(["mounts-local"]), remote = archive(["mounts-remote"]);
  const merged = archive(["mounts-remote","mounts-local"]);
  const client = fixture({local,metadata:{owner:"guest-current",ownerIsGuest:true,pending:true,base:emptyArchive()},steps:[
    {path:"/api/session",data:session(guest(),remote,{mode:"local"},2)},
    {path:"/api/archive",method:"PUT",data:{archive:merged,revision:3}},
  ]});
  assert.equal(await client.sync.start(), true);
  assert.deepEqual(client.calls[1].body.archive.owned, merged.owned);
  assert.equal(client.calls[1].body.revision, 2);
  assert.deepEqual(client.local(), merged);
  assert.equal(client.storage.getItem(storageKey + ".before-login"), null);
});

test("registered account owner isolation remains intact", async () => {
  const local = archive(["mounts-account-a"]), remote = archive(["mounts-account-b"]);
  const client = fixture({local,metadata:{owner:"account-a",ownerIsGuest:false,pending:true,base:emptyArchive()},steps:[
    {path:"/api/session",data:session(account("account-b"),remote,{mode:"ff14web"},5)},
  ]});
  assert.equal(await client.sync.start(), true);
  assert.deepEqual(client.local(), remote);
  assert.deepEqual(client.backup(), local);
  assert.equal(client.sync.state.pending, false);
  assert.equal(client.metadata().owner, "account-b");
  assert.equal(client.metadata().ownerIsGuest, false);
  assert.equal(client.calls.length, 1);
});

test("offline queue preserves registered-owner metadata before reconnecting to a fresh guest", async () => {
  const local = archive(["mounts-offline-account"]);
  const client = fixture({local,metadata:{owner:"account-a",ownerIsGuest:false,pending:false,base:emptyArchive()},steps:[
    {path:"/api/session",data:session(guest(),emptyArchive(),{mode:"local"})},
  ]});
  client.sync.queue();
  assert.equal(client.metadata().owner, "account-a");
  assert.equal(client.metadata().ownerIsGuest, false);
  assert.equal(await client.sync.start(), true);
  assert.deepEqual(client.local(), emptyArchive());
  assert.deepEqual(client.backup(), local);
  assert.equal(client.calls.length, 1);
});

test("pending saves retain the real server error and local data before login, registration and logout", async () => {
  for(const action of ["login","register","logout"]) {
    const local=archive(["mounts-offline"]);
    const message="站点访问地址与服务器配置不一致，请核对 PUBLIC_ORIGIN。";
    const client=fixture({steps:[
      {path:"/api/session",data:session(guest(),emptyArchive(),{mode:"local"})},
      {path:"/api/archive",method:"PUT",status:403,data:{error:{code:"origin_rejected",message}}},
    ]});
    await client.sync.start();
    client.sync.setArchive(local,true);client.sync.queue();
    const operation=action==="logout"?client.sync.logout():client.sync.authenticate(action,{username:"tester",password:"secret-password-value"});
    await assert.rejects(operation,error=>error.status===403&&error.code==="origin_rejected"&&error.message.includes(message)&&error.message.includes("本机档案已保留"));
    assert.deepEqual(client.local(),local);
    assert.equal(client.sync.state.pending,true);
    assert.equal(client.metadata().pending,true);
    assert.equal(client.sync.state.user.isGuest,true);
    assert.equal(client.calls.length,2);
    assert.equal(client.steps.length,0);
    assertNoSecrets(client);
  }
});

test("login reports a failed initial sync without masking its error or sending credentials", async () => {
  const local=archive(["mounts-offline"]);
  const client=fixture({local,steps:[
    {path:"/api/session",data:session(guest(),emptyArchive(),{mode:"local"})},
    {path:"/api/archive",method:"PUT",status:403,data:{error:{code:"origin_rejected",message:"请核对反向代理 Host 配置。"}}},
  ]});
  await assert.rejects(client.sync.authenticate("login",{username:"tester",password:"secret-password-value"}),error=>error.code==="origin_rejected"&&error.message.includes("Host"));
  assert.deepEqual(client.local(),local);
  assert.equal(client.metadata().pending,true);
  assert.equal(client.calls.length,2);
  assertNoSecrets(client);
});

test("CSRF recovery backs up the old account instead of uploading it to a replacement guest", async () => {
  const original=archive(["mounts-account"]),pending=archive(["mounts-account","mounts-offline"]),replacement=emptyArchive();
  const client=fixture({local:original,metadata:{owner:"account-a",ownerIsGuest:false,pending:false,base:original},steps:[
    {path:"/api/session",data:session(account("account-a"),original,{mode:"local"},2)},
    {path:"/api/archive",method:"PUT",status:403,data:{error:{code:"csrf_rejected",message:"请求校验失败，请刷新后重试。"}}},
    {path:"/api/session",data:session(guest(),replacement,{mode:"local"})},
  ]});
  await client.sync.start();client.sync.setArchive(pending,true);client.sync.queue();
  assert.equal(await client.sync.flush(),false);
  assert.equal(await client.sync.pull(),true);
  assert.deepEqual(client.backup(),pending);
  assert.deepEqual(client.local(),replacement);
  assert.equal(client.metadata().pending,false);
  assert.equal(client.metadata().owner,"guest-current");
  assert.equal(client.calls.length,3);
  assert.equal(client.steps.length,0);
  assertNoSecrets(client);
});

test("retry refreshes an expired CSRF token then saves pending records before login", async () => {
  const local=archive(["mounts-offline"]),remote=archive(["mounts-offline","mounts-account"]);
  const refreshed=session(guest(),emptyArchive(),{mode:"local"});refreshed.csrfToken="csrf-refreshed";
  const client=fixture({steps:[
    {path:"/api/session",data:session(guest(),emptyArchive(),{mode:"local"})},
    {path:"/api/archive",method:"PUT",status:403,data:{error:{code:"csrf_rejected",message:"请求校验失败，请刷新后重试。"}}},
    {path:"/api/session",data:refreshed},
    {path:"/api/archive",method:"PUT",data:{archive:local,revision:1}},
    {path:"/api/auth/login",method:"POST",data:session(account(),remote,{mode:"local"},2)},
  ]});
  await client.sync.start();client.sync.setArchive(local,true);client.sync.queue();
  assert.equal(await client.sync.flush(),false);
  assert.equal(client.sync.ready,false);
  assert.deepEqual(client.local(),local);
  assert.equal(await client.sync.pull(),true);
  assert.equal(client.calls[3].request.headers["X-CSRF-Token"],"csrf-refreshed");
  assert.deepEqual(client.calls[3].body.archive,local);
  assert.equal(client.sync.lastSyncError,null);
  await client.sync.authenticate("login",{username:"tester",password:"secret-password-value",mergeGuest:true});
  assert.deepEqual(client.local(),remote);
  assert.equal(client.metadata().pending,false);
  assert.equal(client.sync.state.user.isGuest,false);
  assert.equal(client.steps.length,0);
  assertNoSecrets(client);
});
