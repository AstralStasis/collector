import { mkdirSync, readFileSync, readdirSync } from "fs";
import { createHash } from "crypto";
import { randomUUID, randomToken } from "./runtime.mjs";
import { fileURLToPath } from "url";
import path from "path";
import { ApiError } from "./errors.mjs";
import { defaults, validateArchive } from "./validation.mjs";
const hash=(s) => createHash("sha256").update(s).digest("hex");

const externalError = () => new ApiError(400, "validation_error", "外部账号或会话信息无效。");
const externalText = (value, max) => typeof value === "string" && value.trim().length > 0 && [...value].length <= max && !/[\uD800-\uDFFF]/u.test(value);
const externalHash = value => typeof value === "string" && value.length === 64 && /^[a-fA-F0-9]{64}$/.test(value);
function externalIdentity(input, withUsername) {
  if (!input || typeof input !== "object" || Array.isArray(input) || !externalHash(input.providerHash) || !externalText(input.subject, 64) || (withUsername && !externalText(input.username, 100))) throw externalError();
  return { providerHash: input.providerHash, subject: input.subject, ...(withUsername ? { username: input.username } : {}) };
}
function externalBinding(input) {
  const identity = externalIdentity(input, false);
  if (!externalHash(input.upstreamTokenHash) || !Number.isSafeInteger(input.upstreamExpiresAt)) throw externalError();
  return { ...identity, upstreamTokenHash: input.upstreamTokenHash, upstreamExpiresAt: input.upstreamExpiresAt };
}
export class ArchiveStore {
  constructor(filename, {clock=Date.now,database}={}) {
    if(filename !== ":memory:") mkdirSync(path.dirname(filename),{recursive:true,mode:0o700});
    if(!database) throw new Error("SQLite must be initialized asynchronously through createStore.");
    this.kind="sqlite"; this.db=database; this.clock=clock;
    this.migrate(); this.refreshCatalog();
  }
  transaction(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    try { const value=fn(); this.db.exec("COMMIT"); return value; }
    catch(error) { try { this.db.exec("ROLLBACK"); } catch {} throw error; }
  }
  migrate() {
    this.db.exec("CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL) STRICT");
    const dir=fileURLToPath(new URL("../database/migrations/",import.meta.url));
    for(const name of readdirSync(dir).filter(x=>/^\d+_.+\.sql$/.test(x)).sort()) {
      const version=Number(name.split("_")[0]);
      if(this.db.prepare("SELECT version FROM schema_migrations WHERE version=?").get(version)) continue;
      this.transaction(()=>{this.db.exec(readFileSync(path.join(dir,name),"utf8"));this.db.prepare("INSERT INTO schema_migrations VALUES(?,?)").run(version,this.clock());});
    }
  }
  refreshCatalog() {
    const rows=this.db.prepare("SELECT item_key,category,document FROM catalog_items ORDER BY rowid").all();
    this.keys=new Set(rows.map(x=>x.item_key)); this.categories=new Set(rows.map(x=>x.category));
    const meta=this.db.prepare("SELECT document FROM catalog_metadata WHERE id=1").get();
    this.catalog={meta:JSON.parse(meta && meta.document != null ? meta.document : "{}"),items:rows.map(x=>JSON.parse(x.document))};
  }
  seedCatalog(catalog) {
    if(!catalog || !Array.isArray(catalog.items) || !catalog.items.length) throw Error("Catalog seed is empty.");
    const digest=hash(JSON.stringify(catalog));
    const meta=this.db.prepare("SELECT digest FROM catalog_metadata WHERE id=1").get();
    if(meta && meta.digest === digest) return false;
    this.transaction(()=>{
      const item=this.db.prepare("INSERT INTO catalog_items VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(item_key) DO UPDATE SET game_id=excluded.game_id,category=excluded.category,name=excluded.name,english=excluded.english,patch=excluded.patch,source_type=excluded.source_type,document=excluded.document");
      const offer=this.db.prepare("INSERT OR IGNORE INTO exchange_offers VALUES(?,?,?,?,?,?)");
      const clear=this.db.prepare("DELETE FROM exchange_offers WHERE item_key=?");
      for(const x of catalog.items) {
        item.run(x.key,x.id,x.category,x.name,x.english,x.patch,x.sourceType,JSON.stringify(x));clear.run(x.key);
        for(const e of x.exchanges == null ? [] : x.exchanges) offer.run(x.key,e.currency,e.amount,e.expansion == null ? "" : e.expansion,e.region == null ? "" : e.region,e.rank == null ? null : e.rank);
      }
      this.db.prepare("INSERT INTO catalog_metadata VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET digest=excluded.digest,document=excluded.document,updated_at=excluded.updated_at").run(digest,JSON.stringify(catalog.meta == null ? {} : catalog.meta),this.clock());
    });
    this.refreshCatalog(); return true;
  }
  createGuest() {
    const id=randomUUID(), a=defaults(), now=this.clock();
    this.transaction(()=>{
      this.db.prepare("INSERT INTO users VALUES(?,NULL,NULL,?)").run(id,now);
      this.db.prepare("INSERT INTO profiles VALUES(?,?,?,?,?,?,0,?)").run(id,a.profile.name,a.profile.server,0,JSON.stringify(a.preferences),"[]",now);
    });return id;
  }
  ensureExternalUser(input) {
    const identity=externalIdentity(input,true);
    return this.transaction(()=>{
      let row=this.db.prepare("SELECT user_id FROM external_accounts WHERE provider_hash=? AND subject=?").get(identity.providerHash,identity.subject);
      if(row) this.db.prepare("UPDATE external_accounts SET username=? WHERE provider_hash=? AND subject=?").run(identity.username,identity.providerHash,identity.subject);
      else {
        const id=randomUUID(), a=defaults(), now=this.clock();
        this.db.prepare("INSERT INTO users VALUES(?,NULL,NULL,?)").run(id,now);
        this.db.prepare("INSERT INTO profiles VALUES(?,?,?,?,?,?,0,?)").run(id,a.profile.name,a.profile.server,0,JSON.stringify(a.preferences),"[]",now);
        this.db.prepare("INSERT INTO external_accounts(provider_hash,subject,user_id,username,created_at) VALUES(?,?,?,?,?)").run(identity.providerHash,identity.subject,id,identity.username,now);
        row={user_id:id};
      }
      return {id:row.user_id,username:identity.username,isGuest:false,authProvider:"ff14web"};
    });
  }
  publicUser(id) {
    const row=this.db.prepare("SELECT u.id,u.username,e.user_id AS external_user_id,e.username AS external_username FROM users u LEFT JOIN external_accounts e ON e.user_id=u.id WHERE u.id=?").get(id);
    if(!row) return null;
    return row.external_user_id !== null ? {id:row.id,username:row.external_username,isGuest:false,authProvider:"ff14web"} : {id:row.id,username:row.username,isGuest:row.username === null};
  }
  findUser(username) { return this.db.prepare("SELECT * FROM users WHERE username=? COLLATE NOCASE").get(username); }
  register(id, username, passwordHash) {
    this.transaction(()=>{
      const user=this.publicUser(id);
      if(!user || !user.isGuest) throw new ApiError(409,"already_registered","当前会话已经登录。");
      if(this.findUser(username)) throw new ApiError(409,"username_taken","这个账号已被使用。");
      this.db.prepare("UPDATE users SET username=?,password_hash=? WHERE id=?").run(username,passwordHash,id);
    });
  }
  createSession(id, days=30) { return this.rotateSession(id,undefined,days); }
  rotateSession(id, previous, days=30, external) {
    const binding=external === undefined ? undefined : externalBinding(external);
    const token=randomToken(32), csrfToken=randomToken(24);
    const expiresAt=this.transaction(()=>{
      const now=this.clock(), account=this.db.prepare("SELECT provider_hash,subject FROM external_accounts WHERE user_id=?").get(id);
      if(account ? (!binding || account.provider_hash !== binding.providerHash || account.subject !== binding.subject || binding.upstreamExpiresAt<=now) : binding) throw externalError();
      const expiry=binding ? Math.min(now+days*86400000,binding.upstreamExpiresAt) : now+days*86400000;
      this.db.prepare("INSERT INTO sessions VALUES(?,?,?,?,?)").run(hash(token),id,csrfToken,expiry,now);
      if(binding) this.db.prepare("INSERT INTO external_sessions(token_hash,provider_hash,subject,upstream_token_hash,upstream_expires_at) VALUES(?,?,?,?,?)").run(hash(token),binding.providerHash,binding.subject,binding.upstreamTokenHash,binding.upstreamExpiresAt);
      this.db.prepare("DELETE FROM sessions WHERE expires_at<=?").run(now);
      if(previous)this.deleteSession(previous);
      return expiry;
    });
    return {token,csrfToken,userId:id,expiresAt};
  }
  getSession(token) {
    if(typeof token !== "string" || token.length > 100) return null;
    const row=this.db.prepare("SELECT s.user_id,s.csrf_token,s.expires_at,e.token_hash AS external_token_hash,e.provider_hash,e.subject,e.upstream_token_hash,e.upstream_expires_at FROM sessions s LEFT JOIN external_sessions e ON e.token_hash=s.token_hash WHERE s.token_hash=? AND s.expires_at>?").get(hash(token),this.clock());
    if(!row) return null;
    const session={userId:row.user_id,csrfToken:row.csrf_token,expiresAt:row.expires_at};
    if(row.external_token_hash !== null) session.external={providerHash:row.provider_hash,subject:row.subject,upstreamTokenHash:row.upstream_token_hash,upstreamExpiresAt:row.upstream_expires_at};
    return session;
  }
  deleteSession(token) { if(token) this.db.prepare("DELETE FROM sessions WHERE token_hash=?").run(hash(token)); }
  getArchive(id) {
    const p=this.db.prepare("SELECT * FROM profiles WHERE user_id=?").get(id);
    if(!p) throw new ApiError(404,"archive_not_found","档案不存在。");
    const rows=this.db.prepare("SELECT * FROM collection_entries WHERE user_id=? ORDER BY item_key").all(id);
    return {revision:p.revision,updatedAt:p.updated_at,archive:{version:1,profile:{name:p.display_name,server:p.server_name,demo:!!p.is_demo},owned:rows.filter(x=>x.owned).map(x=>x.item_key),wishlist:rows.filter(x=>x.wishlist).map(x=>x.item_key),plan:rows.filter(x=>x.plan_position !== null).sort((a,b)=>a.plan_position-b.plan_position).map(x=>x.item_key),preferences:JSON.parse(p.preferences),activity:JSON.parse(p.activity),lastUpdated:p.updated_at}};
  }
  saveArchive(id, input, revision) {
    const a=validateArchive(input,this.keys,this.categories);
    return this.transaction(()=>{
      const current=this.getArchive(id);
      if(current.revision !== revision) throw new ApiError(409,"revision_conflict","其他窗口或设备已经更新了档案。",{current});
      const owned=new Set(a.owned), wish=new Set(a.wishlist), plan=new Map(a.plan.map((x,i)=>[x,i]));
      this.db.prepare("DELETE FROM collection_entries WHERE user_id=?").run(id);
      const insert=this.db.prepare("INSERT INTO collection_entries VALUES(?,?,?,?,?)");
      for(const key of new Set([...a.owned,...a.wishlist,...a.plan])) insert.run(id,key,owned.has(key)?1:0,wish.has(key)?1:0,plan.has(key) ? plan.get(key) : null);
      this.db.prepare("UPDATE profiles SET display_name=?,server_name=?,is_demo=?,preferences=?,activity=?,revision=revision+1,updated_at=? WHERE user_id=?").run(a.profile.name,a.profile.server,a.profile.demo?1:0,JSON.stringify(a.preferences),JSON.stringify(a.activity),this.clock(),id);
      return this.getArchive(id);
    });
  }
  backup(filename) { return this.db.backup(filename); }
  health() { this.db.prepare("SELECT 1").get(); return {database:this.kind,schemaVersion:2}; }
  close() { this.db.close(); }
}
