import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Fault, must, owner } from './core.mjs';

export const authorityFilename = 'host-authorization.sqlite';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const label = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const fileId = /^(?:[a-f0-9]{8}:[a-f0-9]{16}|linux:[a-f0-9]+:[a-f0-9]+)$/;
const operations = new Set(['list','stat','read','hash','volume','receipt','search','structured_read','write','copy','mkdir','rollback']);
const unsafeComponent = /^(?:\.|\.{2}|\.wb-host-.*|\.ssh|\.aws|\.env(?:\..*)?|credentials|secrets|passwords)$/i;
const budgetCap = {chunkBytes:4*1024**2,fileBytes:64*1024**3,stagingBytes:128*1024**3,hashBytes:64*1024**3,
  activeJobs:64,listEntries:1000,batchFiles:100,searchEntries:50000,structuredBytes:64*1024};
const transitions = {pause:{from:['active'],to:'paused'},resume:{from:['paused'],to:'active'},
  revoke:{from:['active','paused','expired'],to:'revoked'}};

function boundedChild(path, parent) {
  if (typeof path !== 'string' || path.length > 500 || path.split('/').some(part =>
    !part || part.length > 120 || unsafeComponent.test(part) || /[\\:\x00-\x1f]/.test(part))) return null;
  const dir = resolve(parent,path);
  const rel = relative(parent,dir);
  return rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..'+sep) ? dir : null;
}

function expiry(value, future = true) {
  return typeof value === 'string' && value.length <= 40 && /(?:Z|[+-]\d\d:\d\d)$/.test(value) &&
    Number.isFinite(Date.parse(value)) && (!future || Date.parse(value) > Date.now());
}

function serialize(row, device = null) {
  const state = row.state !== 'revoked' && Date.parse(row.expiresAt) <= Date.now() ? 'expired' : row.state;
  return {grantId:row.grantId,deviceId:row.deviceId,workspaceId:row.workspaceId,projectId:row.projectId,agentId:row.agentId,
    scope:row.scope,operations:JSON.parse(row.operations),createdAt:row.createdAt,expiresAt:row.expiresAt,state,
    policyRevision:row.policyRevision,authorizationSource:row.authorizationSource,
    ...(device ? {effectiveState:device.paused ? 'device_paused' : state,devicePolicyRevision:device.policyRevision} : {})};
}

export class HostAuthorizationStore {
  constructor(directory, binding) {
    this.path = join(directory,authorityFilename);
    if(existsSync(this.path)){
      const st=lstatSync(this.path);
      must(st.isFile()&&!st.isSymbolicLink()&&st.nlink===1,'HOST_AUTH_STORE','本机授权存储路径无效。',409);
    }
    this.db = new DatabaseSync(this.path);
    this.binding = binding;
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=2500;");
    this.db.exec("CREATE TABLE IF NOT EXISTS device_authorization ("+
      "singleton INTEGER PRIMARY KEY CHECK(singleton=1), workspaceId TEXT NOT NULL, generation TEXT NOT NULL, deviceId TEXT NOT NULL,"+
      "paused INTEGER NOT NULL, policyRevision TEXT NOT NULL, epoch TEXT);"+
      "CREATE TABLE IF NOT EXISTS host_grants ("+
      "grantId TEXT PRIMARY KEY, workspaceId TEXT NOT NULL, generation TEXT NOT NULL, deviceId TEXT NOT NULL,"+
      "projectId TEXT NOT NULL, agentId TEXT NOT NULL, scope TEXT NOT NULL, root TEXT NOT NULL, identity TEXT NOT NULL,"+
      "operations TEXT NOT NULL, budgets TEXT NOT NULL, parentExpiry TEXT, createdAt TEXT NOT NULL, expiresAt TEXT NOT NULL,"+
      "state TEXT NOT NULL, policyRevision TEXT NOT NULL, authorizationSource TEXT NOT NULL);"+
      "CREATE INDEX IF NOT EXISTS host_grants_subject ON host_grants(projectId,agentId,scope);"+
      "CREATE TABLE IF NOT EXISTS host_grant_audit ("+
      "sequence INTEGER PRIMARY KEY, at TEXT NOT NULL, actor TEXT NOT NULL, grantId TEXT, action TEXT NOT NULL,"+
      "state TEXT NOT NULL, policyRevision TEXT NOT NULL);");
    try {
      this.db.prepare('INSERT OR IGNORE INTO device_authorization VALUES(1,?,?,?,0,?,NULL)')
        .run(binding.workspaceId,binding.recoveryGeneration,binding.deviceId,randomUUID());
      this.device();
    } catch(error) { this.close(); throw error; }
  }

  close(){this.db.close();}

  device(){
    const row=this.db.prepare('SELECT * FROM device_authorization WHERE singleton=1').get();
    must(row&&row.workspaceId===this.binding.workspaceId&&row.generation===this.binding.recoveryGeneration&&
      row.deviceId===this.binding.deviceId,'HOST_AUTH_BINDING','设备、资料库或恢复代次已经切换。',409);
    return row;
  }

  transaction(fn){
    try { this.db.exec('BEGIN IMMEDIATE'); }
    catch(error) {
      if(/busy|locked/i.test(String(error.message)))throw new Fault('HOST_AUTH_BUSY','设备正在收尾一个文件步骤。请用原修订重新提交管理请求。',409);
      throw error;
    }
    try { this.device();const value=fn();this.db.exec('COMMIT');return value; }
    catch(error){this.db.exec('ROLLBACK');throw error;}
  }

  audit(actor, grant, action, state, revision){
    this.db.prepare('INSERT INTO host_grant_audit(at,actor,grantId,action,state,policyRevision) VALUES(?,?,?,?,?,?)')
      .run(new Date().toISOString(),String(actor.id ?? actor.name ?? 'owner').slice(0,120),grant,action,state,revision);
  }

  list(actor){
    owner(actor);
    const device=this.device();
    const grants=this.db.prepare('SELECT * FROM host_grants ORDER BY createdAt DESC,grantId LIMIT 200').all();
    return {device:{id:device.deviceId,workspaceId:device.workspaceId,paused:!!device.paused,policyRevision:device.policyRevision},
      grants:grants.map(grant=>serialize(grant,device))};
  }

  subject(grantId,agentId,projectId){
    const row=this.db.prepare('SELECT * FROM host_grants WHERE grantId=? AND agentId=? AND projectId=?')
      .get(grantId,agentId,projectId);
    must(row,'HOST_AUTHORIZATION_NOT_FOUND','找不到属于当前身份和项目的授权。',403);
    return serialize(row,this.device());
  }

  discover(agentId,projectId){
    const device=this.device();
    return this.db.prepare('SELECT * FROM host_grants WHERE agentId=? AND projectId=? ORDER BY createdAt DESC,grantId LIMIT 40')
      .all(agentId,projectId).map(row=>serialize(row,device)).filter(row=>row.state==='active');
  }

  history(actor,limit=100){
    owner(actor);
    this.device();
    must(Number.isSafeInteger(limit)&&limit>=1&&limit<=200,'HOST_AUTH_INPUT','审计查询条数无效。');
    return {entries:this.db.prepare('SELECT * FROM host_grant_audit ORDER BY sequence DESC LIMIT ?').all(limit)};
  }

  issue(actor, spec, parent){
    owner(actor);
    const {agentId,projectId,scope,directory,identity,expiresAt} = spec;
    const root=parent && boundedChild(directory,parent.path);
    const rights=spec.operations;
    const valid=uuid.test(projectId??'') && /^[a-z0-9][a-z0-9_.-]{0,99}$/.test(agentId??'') && agentId!=='owner' &&
      label.test(scope??'') && root && fileId.test(identity??'') && expiry(expiresAt) && Array.isArray(rights) &&
      rights.length && new Set(rights).size===rights.length && rights.every(r=>operations.has(r)) &&
      (!parent.expiresAt || (expiry(parent.expiresAt,false)&&Date.parse(expiresAt)<=Date.parse(parent.expiresAt)));
    must(valid,'HOST_AUTH_INPUT','授权需绑定合成子目录、文件身份、有效期限及允许操作。');
    const configured=spec.budgets??{};
    must(configured&&typeof configured==='object'&&!Array.isArray(configured)&&Object.entries(configured).every(([key,value])=>
      budgetCap[key] && Number.isSafeInteger(value) && value>=1 && value<=budgetCap[key] &&
      (parent.budgets?.[key]===undefined || value<=parent.budgets[key])),'HOST_AUTH_BUDGET','授权预算超出父范围限制。');
    const budgets={...(parent.budgets??{}),...configured};
    return this.transaction(()=>{
      const bind=this.device();
      const grantId=randomUUID(), policyRevision=randomUUID(), createdAt=new Date().toISOString(), authorizationSource='device-owner';
      this.db.prepare('INSERT INTO host_grants VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(grantId,
        bind.workspaceId,bind.generation,bind.deviceId,projectId,agentId,scope,root,identity,JSON.stringify(rights),JSON.stringify(budgets),
        parent.expiresAt??null,createdAt,expiresAt,'active',policyRevision,authorizationSource);
      this.audit(actor,grantId,'issue','active',policyRevision);
      return this.subject(grantId,agentId,projectId);
    });
  }

  change(actor,{grantId,action,baseRevision}){
    owner(actor);
    must(uuid.test(grantId??'')&&uuid.test(baseRevision??'')&&Object.hasOwn(transitions,action),
      'HOST_AUTH_INPUT','请提供授权编号、当前修订及合法状态操作。');
    return this.transaction(()=>{
      const row=this.db.prepare('SELECT * FROM host_grants WHERE grantId=?').get(grantId);
      must(row&&row.policyRevision===baseRevision,'HOST_AUTH_CHANGED','授权修订已改变。',409);
      const current=serialize(row).state;
      const next=transitions[action];
      must(next.from.includes(current),'HOST_AUTH_TRANSITION','当前授权状态不允许此操作。',409);
      const revision=randomUUID();
      this.db.prepare('UPDATE host_grants SET state=?,policyRevision=? WHERE grantId=?').run(next.to,revision,grantId);
      this.audit(actor,grantId,action,next.to,revision);
      return this.subject(grantId,row.agentId,row.projectId);
    });
  }

  setDevice(actor,{paused,baseRevision}){
    owner(actor);
    must(typeof paused==='boolean'&&uuid.test(baseRevision??''),'HOST_AUTH_INPUT','请提供设备修订及暂停状态。');
    return this.transaction(()=>{
      const row=this.device();
      must(row.policyRevision===baseRevision,'HOST_AUTH_CHANGED','设备授权修订已改变。',409);
      if(!!row.paused===paused)return {paused,policyRevision:baseRevision};
      const revision=randomUUID();
      this.db.prepare('UPDATE device_authorization SET paused=?,policyRevision=?,epoch=? WHERE singleton=1')
        .run(Number(paused),revision,revision);
      const rotate=this.db.prepare('UPDATE host_grants SET policyRevision=? WHERE grantId=?');
      for(const {grantId} of this.db.prepare("SELECT grantId FROM host_grants WHERE state<>'revoked'").all())
        rotate.run(randomUUID(),grantId);
      this.audit(actor,null,paused?'device_pause':'device_resume',paused?'paused':'active',revision);
      return {paused,policyRevision:revision};
    });
  }
}
