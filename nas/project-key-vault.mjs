import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { Fault, owner, must } from './core.mjs';
import { assertPlainDirectory } from './safe-object.mjs';
import { AIError, chatEndpoint, modelCompletionTimeoutMs, requestAI, safeProviderId } from './ai-chat.mjs';
import { modelReceiptSummary } from './web/model-call-receipt.mjs';
import { publicURL, workspaceAnswer } from './workspace-settings.mjs';
import { paperProviders } from './paper-ai.mjs';
import { credentialGroups, models, officialOpenAIEndpoint } from './web/credential-templates.mjs';
import { commandId } from './library-command-format.mjs';
import { scanForSecrets } from './secure-storage.mjs';
import { localProvider } from './managed-local-models.mjs';
import { modelCallInput } from './model-call-input.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const workspaceTarget = '*';
const generalTarget = '@general';
const scopeOf = target => target === workspaceTarget ? 'workspace' : target === generalTarget ? 'general' : 'project';

function grantTarget(scope,projectId){
  const project=scope===undefined||scope==='project';
  must(project?typeof projectId==='string':
    projectId===undefined&&['all-projects','workspace','general'].includes(scope),'VAULT_INPUT','请选择有效的授权范围。');
  return project?commandId(projectId):scope==='general'?generalTarget:workspaceTarget;
}

function monthlyLimit(value) {
  must(value === null || Number.isSafeInteger(value) && value >= 1 && value <= 1000000,
    'VAULT_INPUT', '每月调用上限须为 1 至 1000000 次，或留空。');
  return value;
}

function monthBounds(now) {
  return [0, 1].map(offset => new Date(now.getFullYear(), now.getMonth() + offset, 1).toISOString());
}
const codecScript = `
$ErrorActionPreference='Stop'
try {
  Add-Type -AssemblyName System.Security
  $r=[Console]::In.ReadToEnd()|ConvertFrom-Json
  $data=[Convert]::FromBase64String($r.data)
  $entropy=[Convert]::FromBase64String($r.entropy)
  $scope=[Security.Cryptography.DataProtectionScope]::CurrentUser
  if($r.encrypt){$out=[Security.Cryptography.ProtectedData]::Protect($data,$entropy,$scope)}
  else{$out=[Security.Cryptography.ProtectedData]::Unprotect($data,$entropy,$scope)}
  [Console]::Out.Write([Convert]::ToBase64String($out))
} catch {exit 1}
finally {if($data){[Array]::Clear($data,0,$data.Length)};if($out){[Array]::Clear($out,0,$out.Length)}}
`;

export async function windowsVaultCodec(encrypt, data, context) {
  must(process.platform==='win32','VAULT_PLATFORM','此密钥库需要 Windows。');
  const shell=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const proc=spawn(shell,['-NoProfile','-NonInteractive','-Command',codecScript],{windowsHide:true,stdio:['pipe','pipe','ignore']});
  const output=[];
  const finished=new Promise((resolve,reject)=>{
    proc.on('error',()=>reject(Error('无法启动 Windows 密钥保护服务。')));
    proc.on('close',code=>code===0?resolve():reject(Error('Windows 密钥保护操作未成功。')));
  });
  const timer=setTimeout(()=>proc.kill(),15000);
  proc.stdin.on('error',()=>{});
  proc.stdout.on('data',chunk=>output.push(chunk));
  try {
    proc.stdin.end(JSON.stringify({encrypt,data:data.toString('base64'),entropy:Buffer.from(context).toString('base64')}));
    await finished;
    return Buffer.from(Buffer.concat(output).toString('ascii'),'base64');
  } finally {clearTimeout(timer);}
}

function projectAnswer(ai,key,input,{clientSessionId,beforeSend,onReceipt}) {
  const maxTokens=ai.endpoint===paperProviders.go.endpoint&&ai.model===paperProviders.go.model?8192:1800;
  return workspaceAnswer(ai,key,input,{maxTokens,request:(endpoint,options)=>{
    if(endpoint===officialOpenAIEndpoint){
      const {max_tokens,...body}=JSON.parse(options.body);
      options.body=JSON.stringify({...body,max_completion_tokens:max_tokens});
    }
    if(clientSessionId)options.headers['x-opencode-session']=clientSessionId;
    if(endpoint===paperProviders.deepseek.endpoint)options.body=JSON.stringify({...JSON.parse(options.body),thinking:{type:'disabled'}});
    return requestAI(endpoint,options,{validateURL:publicURL,timeoutMs:modelCompletionTimeoutMs,beforeSend,onReceipt});
  }});
}

export function grantHasUse(grant) {
  return grant.mode === 'persistent' || grant.uses === 0;
}

export class ProjectKeyVault {
  constructor(lib,bootstrap,{codec=windowsVaultCodec,answer=projectAnswer,localModels=null,clock=()=>new Date()}={}) {
    this.lib=lib;this.codec=codec;this.answer=answer;this.clock=clock;this.closed=false;
    this.localModels=localModels;
    this.scope=digest(JSON.stringify([lib.setting('workspaceId'),lib.setting('recoveryGeneration')]));
    const dir=join(bootstrap,'project-key-vault');
    assertPlainDirectory(bootstrap);mkdirSync(dir,{recursive:true,mode:0o700});assertPlainDirectory(dir);
    const path=join(dir,this.scope+'.sqlite');
    if(existsSync(path)){const st=lstatSync(path);must(st.isFile()&&!st.isSymbolicLink()&&st.nlink===1,'VAULT_STORAGE','密钥存储路径无效。');}
    this.db=new DatabaseSync(path);
    this.db.exec(`PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON; PRAGMA busy_timeout=4000;
      CREATE TABLE IF NOT EXISTS credentials(id TEXT PRIMARY KEY,label TEXT NOT NULL,category TEXT NOT NULL,template TEXT NOT NULL,payload BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS credential_project_bindings(
        credentialId TEXT PRIMARY KEY REFERENCES credentials(id) ON DELETE CASCADE,
        projectId TEXT NOT NULL, agentId TEXT NOT NULL, taskId TEXT, requestId TEXT NOT NULL, createdAt TEXT NOT NULL,
        UNIQUE(projectId,agentId,requestId)
      );
      CREATE TABLE IF NOT EXISTS keys(id TEXT PRIMARY KEY,label TEXT NOT NULL,provider TEXT NOT NULL,endpoint TEXT NOT NULL,model TEXT NOT NULL,secret BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS vault_preferences(name TEXT PRIMARY KEY, enabled INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS grants(keyId TEXT REFERENCES keys(id) ON DELETE CASCADE,projectId TEXT,epoch TEXT NOT NULL,mode TEXT NOT NULL,uses INTEGER NOT NULL,PRIMARY KEY(keyId,projectId));
      CREATE TABLE IF NOT EXISTS calls(requestId TEXT PRIMARY KEY,keyId TEXT REFERENCES keys(id) ON DELETE CASCADE,projectId TEXT NOT NULL,epoch TEXT NOT NULL,fingerprint TEXT NOT NULL,state TEXT NOT NULL,at TEXT NOT NULL,reply BLOB);`);
    this.transaction(()=>{
      if(!this.db.prepare('PRAGMA table_info(keys)').all().some(column=>column.name==='monthlyLimit'))
        this.db.exec('ALTER TABLE keys ADD COLUMN monthlyLimit INTEGER');
      if(!this.db.prepare('PRAGMA table_info(grants)').all().some(column=>column.name==='monthlyLimit'))
        this.db.exec('ALTER TABLE grants ADD COLUMN monthlyLimit INTEGER');
      if(!this.db.prepare('PRAGMA table_info(calls)').all().some(column=>column.name==='authorization')){
        this.db.exec(`ALTER TABLE calls ADD COLUMN authorization TEXT;
          UPDATE calls SET authorization=(SELECT projectId FROM grants
            WHERE grants.keyId=calls.keyId AND grants.epoch=calls.epoch);`);
      }
      if(!this.db.prepare('PRAGMA table_info(calls)').all().some(column=>column.name==='receipt'))
        this.db.exec('ALTER TABLE calls ADD COLUMN receipt TEXT');
      this.db.exec('CREATE INDEX IF NOT EXISTS calls_key_at ON calls(keyId,at,authorization)');
    });
  }
  transaction(fn){
    this.db.exec('BEGIN IMMEDIATE');
    try{const value=fn();this.db.exec('COMMIT');return value;}
    catch(error){this.db.exec('ROLLBACK');throw error;}
  }
  close(){this.closed=true;this.db.close();}
  project(actor,id){owner(actor);const r=this.lib.get(actor,commandId(id));must(r.kind==='project'&&!r.deletedAt,'VAULT_PROJECT','请选择在用项目。');}
  context(key){return JSON.stringify(['wouldbag.project-model-key.v1',this.scope,key.id,key.provider,key.endpoint,key.model]);}
  list(actor){
    owner(actor);
    const period=monthBounds(this.clock());
    const grants=this.db.prepare('SELECT keyId,projectId,mode,uses,monthlyLimit FROM grants ORDER BY projectId').all()
      .map(grant=>({...grant,scope:scopeOf(grant.projectId),usedThisMonth:this.countCalls(grant.keyId,period,grant.projectId)}));
    return {grantNewModels:this.grantNewModels(),keys:this.db.prepare('SELECT id,label,provider,endpoint,model,monthlyLimit FROM keys ORDER BY label').all()
        .map(key=>({...key,usedThisMonth:this.countCalls(key.id,period)})),
      credentials:this.db.prepare(`SELECT c.id,c.label,c.category,c.template,b.projectId,b.agentId,b.taskId,b.createdAt
        FROM credentials c LEFT JOIN credential_project_bindings b ON b.credentialId=c.id ORDER BY c.label`).all()
        .map(({projectId,agentId,taskId,createdAt,...entry})=>{
          if (!projectId) return entry;
          let projectTitle;
          try { projectTitle=this.lib.get(actor,projectId).title; } catch { /* Keep the stored project link. */ }
          return {...entry,projectId,projectTitle,agentId,taskId,createdAt};
        }),
      grants:grants.filter(grant=>grant.scope==='project'),
      allProjectGrants:grants.filter(grant=>grant.scope==='workspace'),
      generalGrants:grants.filter(grant=>grant.scope==='general'),
      recent:this.logs(actor,{limit:20}).calls, resetsAt:period[1]};
  }
  countCalls(keyId,[from,to],target){
    const query='SELECT count(*) AS n FROM calls WHERE keyId=? AND at>=? AND at<?';
    if(target===undefined)return this.db.prepare(query).get(keyId,from,to).n;
    // Previous calls with an unknown authorization are included in both applicable
    // project limits. Their key-wide total always counts each submission once.
    return this.db.prepare(query+` AND (authorization=? OR
      authorization IS NULL AND (?='*' OR projectId=?))`).get(keyId,from,to,target,target,target).n;
  }
  logs(actor,{keyId,before,limit=50}={}){
    owner(actor);
    must(Number.isSafeInteger(limit)&&limit>=1&&limit<=100&&
      (before===undefined||Number.isSafeInteger(before)&&before>0),'VAULT_INPUT','调用日志页码无效。');
    const id=keyId===undefined?null:commandId(keyId);
    const rows=this.db.prepare(`SELECT calls.rowid AS cursor,requestId,keyId,keys.label AS keyLabel,keys.model,
      projectId,calls.authorization,state,at,receipt FROM calls JOIN keys ON keys.id=calls.keyId
      WHERE (? IS NULL OR keyId=?) AND (? IS NULL OR calls.rowid<?) ORDER BY calls.rowid DESC LIMIT ?`)
      .all(id,id,before??null,before??null,limit+1);
    return {calls:rows.slice(0,limit).map(({cursor,authorization,projectId,receipt,...row})=>({
      ...row,scope:authorization===null?'legacy':scopeOf(authorization),projectId:projectId===generalTarget?null:projectId,
      ...(receipt?{receipt:JSON.parse(receipt)}:{}),
    })),next:rows.length>limit?rows[limit-1].cursor:null};
  }
  setQuota(actor,{keyId,limit,scope,projectId}){
    owner(actor);
    keyId=commandId(keyId);
    limit=monthlyLimit(limit);
    const changed=scope===undefined&&projectId===undefined?
      this.db.prepare('UPDATE keys SET monthlyLimit=? WHERE id=?').run(limit,keyId):
      this.db.prepare('UPDATE grants SET monthlyLimit=? WHERE keyId=? AND projectId=?')
        .run(limit,keyId,grantTarget(scope,projectId));
    must(changed.changes===1,'VAULT_INPUT','此密钥或授权已不存在。');
    return {saved:true};
  }
  async add(actor,input){
    owner(actor);
    const {label,provider,model,secret}=input;
    must(typeof label==='string'&&label.trim()&&label.length<=100&&Object.hasOwn(models,provider),
      'VAULT_INPUT','请填写密钥名称并选择模型服务。');
    must(typeof secret==='string'&&/^[!-~]{8,4096}$/.test(secret)&&typeof model==='string'&&/^[\w./:-]{1,160}$/.test(model),
      'VAULT_INPUT','请填写有效 API 密钥和模型 ID。');
    const endpoint=provider==='compatible'?chatEndpoint(input.endpoint):
      provider==='openai'?officialOpenAIEndpoint:paperProviders[provider].endpoint;
    must(!label.includes(secret)&&!endpoint.includes(secret)&&!model.includes(secret),'VAULT_INPUT','名称、接口地址和模型 ID 中不能包含密钥。');
    const key={id:randomUUID(),label:label.trim(),provider,endpoint,model};
    const plain=Buffer.from(secret);
    try {
      const cipher=await this.codec(true,plain,this.context(key));
      this.transaction(() => {
        this.db.prepare('INSERT INTO keys(id,label,provider,endpoint,model,secret) VALUES(?,?,?,?,?,?)')
          .run(key.id,key.label,provider,endpoint,model,cipher);
        if (this.grantNewModels()) this.fillSharedGrants(key.id);
      });
      return key;
    } finally {plain.fill(0);}
  }
  enrollLocal(actor,{alias,model,revision}){
    owner(actor);
    must(/^[a-z0-9][a-z0-9._-]{0,63}$/.test(alias)&&/^[\w./:-]{1,160}$/.test(model)&&/^[a-f0-9]{40}$/.test(revision),
      'LOCAL_MODEL_CONFIG','本机模型绑定无效。');
    const endpoint='wouldbag-local:'+alias+'/'+revision;
    return this.transaction(()=>{
      const match=this.db.prepare('SELECT id,label,provider,endpoint,model FROM keys WHERE lower(label)=lower(?)').all(alias);
      must(match.length===0||match.length===1&&match[0].provider===localProvider&&match[0].endpoint===endpoint&&match[0].model===model,
        'LOCAL_MODEL_ALIAS_CONFLICT','此别名已绑定其他模型或模型修订，请使用独立别名。',409);
      const key=match[0]??{id:randomUUID(),label:alias,provider:localProvider,endpoint,model};
      if (!match.length) this.db.prepare('INSERT INTO keys(id,label,provider,endpoint,model,secret) VALUES(?,?,?,?,?,?)')
        .run(key.id,alias,key.provider,endpoint,model,Buffer.alloc(0));
      this.fillSharedGrants(key.id);
      return {id:key.id,label:alias,provider:localProvider,model,revision,scope:['project','workspace','general']};
    });
  }
  credentialContext({id,label,category,template,projectId,agentId,taskId,requestId}){
    return JSON.stringify(projectId
      ? ['wouldbag.project-signing-credential.v1',this.scope,id,label,category,template,projectId,agentId,taskId,requestId]
      : ['wouldbag.stored-credential.v1',this.scope,id,label,category,template]);
  }
  async saveCredential(actor,{label,category,template,fields}){
    owner(actor);
    const named=value=>typeof value==='string'&&value.trim()&&value.length<=100&&!/[\x00-\x1f]/.test(value);
    must(named(label)&&Object.hasOwn(credentialGroups,category)&&named(template),'VAULT_INPUT','请填写名称并选择凭据类型。');
    must(Array.isArray(fields)&&fields.length>=1&&fields.length<=32,'VAULT_INPUT','请填写 1 至 32 个凭据字段。');
    const names=new Set();
    const values=fields.map(row=>{
      must(named(row?.name)&&!names.has(row.name.trim())&&typeof row.value==='string'&&row.value.trim()
        &&row.value.length<=32768,'VAULT_INPUT','字段名称须唯一，字段值不能为空或超过 32768 字。');
      names.add(row.name.trim());
      return {name:row.name.trim(),value:row.value};
    });
    if(Object.hasOwn(credentialGroups[category].templates,template)){
      for(const required of credentialGroups[category].templates[template].filter(name=>!name.endsWith('?')))
        must(names.has(required),'VAULT_INPUT','请补全所选模板的必填字段。');
    }
    const entry={id:randomUUID(),label:label.trim(),category,template:template.trim()};
    const plain=Buffer.from(JSON.stringify(values));
    try{
      must(plain.length<=131072,'VAULT_INPUT','单项凭据最多 128 KiB。');
      const cipher=await this.codec(true,plain,this.credentialContext(entry));
      this.db.prepare('INSERT INTO credentials VALUES(?,?,?,?,?)').run(entry.id,entry.label,entry.category,entry.template,cipher);
      return entry;
    }finally{plain.fill(0);}
  }
  async saveProjectSigningCredential({ projectId, agentId, taskId = null }, input, authorize) {
    const id = commandId(input.requestId);
    const label = typeof input.label === 'string' ? input.label.trim() : '';
    must(label.length > 0 && label.length <= 100 && !/[\x00-\x1f\x7f]/.test(label)
      && !scanForSecrets(label).hasSecrets, 'VAULT_SIGNING_INPUT', '请提供不含秘密值的凭据名称。');
    const rawThumbprint = typeof input.thumbprint === 'string' ? input.thumbprint.trim().toUpperCase() : '';
    must(input.thumbprint == null || typeof input.thumbprint === 'string',
      'VAULT_SIGNING_INPUT', '证书指纹必须为文本。');
    const validThumbprint = /^(?:[0-9A-F]{40}|[0-9A-F]{64})$/.test(rawThumbprint);
    let template, fields;
    if (input.format === 'windows-certificate') {
      must(validThumbprint && ['CurrentUser/My', 'LocalMachine/My'].includes(input.store)
        && input.pfxBase64 == null && input.password == null,
      'VAULT_SIGNING_INPUT', '证书引用需要十六进制指纹和 Windows 个人证书存储区。');
      template = 'Windows 证书引用';
      fields = [{ name: '证书指纹', value: rawThumbprint }, { name: '证书存储区', value: input.store }];
    } else {
      must(input.format === 'pfx' && typeof input.pfxBase64 === 'string'
        && /^[A-Za-z0-9+/]+={0,2}$/.test(input.pfxBase64) && input.pfxBase64.length <= 98_304
        && (!rawThumbprint || validThumbprint)
        && (input.password == null || (typeof input.password === 'string' && input.password.length <= 4096))
        && (input.password?.length < 8 || !input.password || !label.includes(input.password)),
      'VAULT_SIGNING_INPUT', '请提供有效的 PFX 数据和可选密码或指纹。');
      const bytes = Buffer.from(input.pfxBase64, 'base64');
      try {
        must(bytes.length > 0 && bytes[0] === 0x30 && bytes.toString('base64') === input.pfxBase64,
          'VAULT_SIGNING_INPUT', 'PFX 数据格式无效。');
      } finally { bytes.fill(0); }
      must(!label.includes(input.pfxBase64), 'VAULT_SIGNING_INPUT', '凭据名称不能包含秘密值。');
      template = 'PFX 签名凭据';
      fields = [{ name: 'PFX（Base64）', value: input.pfxBase64 }];
      if (input.password) fields.push({ name: 'PFX 密码', value: input.password });
      if (rawThumbprint) fields.push({ name: '证书指纹', value: rawThumbprint });
    }
    const entry = { id: randomUUID(), label, category: 'signing', template,
      projectId, agentId, taskId, requestId: id, createdAt: this.clock().toISOString() };
    const plain = Buffer.from(JSON.stringify(fields));
    const existing = () => this.db.prepare(`SELECT c.*,b.projectId,b.agentId,b.taskId,b.requestId,b.createdAt
      FROM credentials c JOIN credential_project_bindings b ON b.credentialId=c.id
      WHERE b.projectId=? AND b.agentId=? AND b.requestId=?`).get(projectId, agentId, id);
    try {
      authorize();
      let stored = existing();
      if (!stored) {
        const cipher = await this.codec(true, plain, this.credentialContext(entry));
        authorize();
        stored = this.transaction(() => {
          const duplicate = existing();
          if (duplicate) return duplicate;
          this.db.prepare('INSERT INTO credentials VALUES(?,?,?,?,?)')
            .run(entry.id, entry.label, entry.category, entry.template, cipher);
          this.db.prepare('INSERT INTO credential_project_bindings VALUES(?,?,?,?,?,?)')
            .run(entry.id, projectId, agentId, taskId, id, entry.createdAt);
          return entry;
        });
      }
      if (stored.id !== entry.id) {
        must(stored.label === label && stored.template === template && stored.taskId === taskId,
          'VAULT_SIGNING_REQUEST_MISMATCH', '该存储请求编号已用于不同凭据。', 409);
        const prior = await this.codec(false, Buffer.from(stored.payload), this.credentialContext(stored));
        try {
          authorize();
          must(prior.length === plain.length && timingSafeEqual(prior, plain),
            'VAULT_SIGNING_REQUEST_MISMATCH', '该存储请求编号已用于不同凭据。', 409);
        } finally { prior.fill(0); }
      }
      return { id: stored.id, projectId, agentId, taskId, template, createdAt: stored.createdAt };
    } finally { plain.fill(0); }
  }

  async readCredential(actor,{id}){
    owner(actor);
    const row=this.db.prepare(`SELECT c.*,b.projectId,b.agentId,b.taskId,b.requestId
      FROM credentials c LEFT JOIN credential_project_bindings b ON b.credentialId=c.id
      WHERE c.id=?`).get(commandId(id));
    must(row,'VAULT_INPUT','此凭据已不存在。');
    const plain=await this.codec(false,Buffer.from(row.payload),this.credentialContext(row));
    try{return {fields:JSON.parse(plain.toString())};}finally{plain.fill(0);}
  }
  removeCredential(actor,{id}){
    owner(actor);
    return {removed:this.db.prepare('DELETE FROM credentials WHERE id=?').run(commandId(id)).changes===1};
  }
  grantNewModels() {
    return this.db.prepare("SELECT enabled FROM vault_preferences WHERE name='grantNewModels'").get()?.enabled === 1;
  }
  fillSharedGrants(keyId) {
    const save = this.db.prepare(`INSERT INTO grants(keyId,projectId,epoch,mode,uses) VALUES(?,?,?,'persistent',0)
      ON CONFLICT(keyId,projectId) DO UPDATE SET mode='persistent'
      WHERE grants.mode <> 'persistent'`);
    for (const scope of [workspaceTarget, generalTarget]) save.run(keyId, scope, randomUUID());
  }
  setWorkspaceGrants(actor, {enabled, applyExisting = false}) {
    owner(actor);
    must(typeof enabled === 'boolean' && typeof applyExisting === 'boolean' && (!applyExisting || enabled),
      'VAULT_INPUT','请选择有效的模型授权范围。');
    return this.transaction(() => {
      this.db.prepare("INSERT OR REPLACE INTO vault_preferences VALUES('grantNewModels',?)").run(Number(enabled));
      const keys = applyExisting ? this.db.prepare('SELECT id FROM keys').all() : [];
      for (const key of keys) this.fillSharedGrants(key.id);
      return {grantNewModels:enabled, keyCount:keys.length};
    });
  }
  grant(actor,{keyId,projectId,projectIds,scope,mode,limit=null}){
    owner(actor);
    keyId=commandId(keyId);
    must(['once','persistent'].includes(mode)&&this.db.prepare('SELECT 1 FROM keys WHERE id=?').get(keyId),
      'VAULT_INPUT','请选择密钥和授权方式。');
    limit=monthlyLimit(limit);
    const projectScope=scope===undefined||scope==='project';
    const shared=scope==='workspace'||scope==='general'||scope==='all-projects'&&mode==='persistent';
    must(projectScope ? (projectId===undefined&&Array.isArray(projectIds)&&projectIds.length>0 ||
      projectIds===undefined&&typeof projectId==='string') : shared&&projectId===undefined&&projectIds===undefined,
    'VAULT_INPUT','请选择有效的授权范围和目标。');
    const targets=projectScope?[...new Set(projectIds??[projectId])]:[scope==='general'?generalTarget:workspaceTarget];
    if(projectScope)for(const id of targets)this.project(actor,id);
    this.transaction(()=>{
      const save=this.db.prepare('INSERT OR REPLACE INTO grants(keyId,projectId,epoch,mode,uses,monthlyLimit) VALUES(?,?,?,?,0,?)');
      for(const id of targets)save.run(keyId,id,randomUUID(),mode,limit);
    });
    return {saved:true};
  }
  revoke(actor,{keyId,projectId,scope}){
    owner(actor);
    keyId=commandId(keyId);
    if(scope==='all'&&projectId===undefined){
      this.db.prepare('DELETE FROM grants WHERE keyId=?').run(keyId);
      return {revoked:true};
    }
    this.db.prepare('DELETE FROM grants WHERE keyId=? AND projectId=?').run(keyId,grantTarget(scope,projectId));
    return {revoked:true};
  }
  remove(actor,{keyId}){owner(actor);this.db.prepare('DELETE FROM keys WHERE id=?').run(commandId(keyId));return {removed:true};}
  applicableGrants(keyId,projectId){
    if(projectId===generalTarget)return this.db.prepare('SELECT * FROM grants WHERE keyId=? AND projectId=?').all(keyId,generalTarget);
    return this.db.prepare(`SELECT * FROM grants WHERE keyId=? AND projectId IN (?,?)
      ORDER BY projectId=? DESC`).all(keyId,projectId,workspaceTarget,workspaceTarget);
  }
  fitsQuota(keyId,period,limit,target){
    return limit===null||this.countCalls(keyId,period,target)<limit;
  }
  usableGrant(key,grants,period){
    if(!this.fitsQuota(key.id,period,key.monthlyLimit))return null;
    return grants.find(grant=>grantHasUse(grant)&&
      this.fitsQuota(key.id,period,grant.monthlyLimit,grant.projectId));
  }
  available(actor,projectId){
    this.project(actor,projectId);
    return this.availableFor(projectId);
  }
  availableGeneral(actor){owner(actor);return this.availableFor(generalTarget);}
  availableFor(projectId){
    const period=monthBounds(this.clock());
    const keys=this.db.prepare('SELECT id,label,provider,model,monthlyLimit FROM keys ORDER BY label,id').all();
    return {keys:keys.flatMap(key=>{
      const grant=this.usableGrant(key,this.applicableGrants(key.id,projectId),period);
      return grant?[{id:key.id,label:key.label,provider:key.provider,model:key.model,mode:grant.mode,scope:scopeOf(grant.projectId)}]:[];
    })};
  }
  async ask(ctx,args,beforeSubmit){
    const projectId=ctx.project.id;
    return this.submit(projectId,args,()=>{
      const current=ctx.guard();
      this.project(current.actor,projectId);
      must(current.grant.permissions.write,'VAULT_PERMISSION','当前项目没有模型调用所需的写权限。',403);
    },beforeSubmit);
  }
  async askGeneral(actor,args,beforeSubmit,systemInstructions=null){
    must(args.projectId===undefined&&args.projectIds===undefined,'VAULT_INPUT','通用 AI 任务只接受独立问题。');
    return this.submit(generalTarget,args,()=>owner(actor),beforeSubmit,systemInstructions);
  }
  async submit(projectId,args,guard,beforeSubmit,systemInstructions=null){
    const keyId=commandId(args.keyId),requestId=commandId(args.requestId);
    const prompt=args.prompt;
    const local=args.localInput;
    const messages=args.messages;
    const promptLength=typeof prompt==='string' ? prompt.length : 0;
    if(messages!==undefined){
      must(!local&&systemInstructions===null,'VAULT_INPUT','完整对话必须单独传入。');
      try{modelCallInput({prompt,messages});}
      catch(error){throw new Fault('VAULT_INPUT',error.message,400);}
    }else{
      must(local||typeof prompt==='string'&&prompt.trim()&&promptLength<=16000,'VAULT_INPUT','请输入 1 至 16000 字的问题。');
    }
    must(systemInstructions===null||(typeof systemInstructions==='string'&&systemInstructions.length<=1500),
      'VAULT_INPUT','模型系统指令超出支持范围。');
    const structured=messages?.map(({role,content})=>({role,content}));
    const fingerprint=digest(local?JSON.stringify(['wouldbag.local-model.v1',local.agentId,local.format,local.seed,local.messages])
      :structured?JSON.stringify(['wouldbag.remote-model.v1',args.responseFormat,structured])
      :systemInstructions===null?prompt:JSON.stringify([systemInstructions,prompt]));
    const check=(epoch)=>{
      must(!this.closed,'VAULT_CLOSED','资料库已关闭。');
      must(this.scope===digest(JSON.stringify([this.lib.setting('workspaceId'),this.lib.setting('recoveryGeneration')])),
        'VAULT_SCOPE','资料库已经切换或恢复。',409);
      guard();
      local?.recheck();
      if(structured)args.recheck?.();
      const grants=this.applicableGrants(keyId,projectId).filter(grant=>!epoch||grant.epoch===epoch);
      must(grants.length,'VAULT_PERMISSION',projectId===generalTarget?'请在本机密钥库设置通用模型授权。':'请所有者在本机密钥库授权当前项目。',403);
      return grants;
    };
    const initial=check();
    const key=this.db.prepare('SELECT * FROM keys WHERE id=?').get(keyId);
    must(key&&Boolean(local)===(key.provider===localProvider),'LOCAL_MODEL_ROUTE','模型请求与登记的推理适配器不符。',409);
    const context=this.context(key);
    const localDetails=receipt=>local?{finishReason:receipt?.finishReason??null,
      provenance:receipt?.provenance??null,modelCallReceipt:receipt}:{};
    const replyContext=epoch=>JSON.stringify([context,projectId,epoch,requestId,fingerprint]);
    const prior=this.db.prepare('SELECT * FROM calls WHERE requestId=?').get(requestId);
    if(prior){
      must(prior.keyId===keyId&&prior.projectId===projectId&&prior.fingerprint===fingerprint,
        'VAULT_CONFLICT','此请求编号已使用。',409);
      check(prior.epoch);
      const receipt=prior.receipt?JSON.parse(prior.receipt):null;
      if(prior.state!=='completed'||!prior.reply){
        const summary=modelReceiptSummary(receipt);
        const status=prior.state==='submitted'?'结果仍待确认，可稍后按原编号查询。':'原调用缺少可恢复正文，请核对服务商日志。';
        throw new Fault('VAULT_ALREADY_SENT','请求 '+requestId+' 已登记，未重复发送。'+status+
          summary,409,receipt?{modelCallReceipt:receipt}:{});
      }
      const plain=await this.codec(false,Buffer.from(prior.reply),replyContext(prior.epoch));
      try {check(prior.epoch);return {answer:local?JSON.parse(plain.toString()).answer:plain.toString(),model:key.model,requestId,
        replayed:true,originalSubmittedAt:prior.at,...localDetails(receipt),
        ...(receipt?.usage?{usage:receipt.usage}:{}),...(receipt?.providerRequestId?{providerRequestId:receipt.providerRequestId}:{})};} finally {plain.fill(0);}
    }
    const select=(currentKey,grants,period)=>{
      must(grants.some(grantHasUse),'VAULT_CONSUMED','单次授权已使用。',403);
      const selected=this.usableGrant(currentKey,grants,period);
      must(selected,'VAULT_QUOTA','此密钥或授权的本月调用额度已用完。',403);
      return selected;
    };
    const grant=select(key,initial,monthBounds(this.clock()));
    const plain=local?Buffer.alloc(0):await this.codec(false,Buffer.from(key.secret),context);
    try{
      const secret=plain.toString();
      const receipt={requestId,stage:'submitted'};
      if(key.endpoint===paperProviders.go.endpoint)receipt.clientSessionId='ses_'+randomUUID().replaceAll('-','');
      must(!this.closed,'VAULT_CLOSED','资料库已关闭。');
      let submitted=false;
      let submittedAt;
      const beforeSend=()=>{
        this.transaction(()=>{
          const now=this.clock();
          const current=check(grant.epoch);
          const currentKey=this.db.prepare('SELECT id,monthlyLimit FROM keys WHERE id=?').get(keyId);
          must(!this.db.prepare('SELECT 1 FROM calls WHERE requestId=?').get(requestId),
            'VAULT_ALREADY_SENT','此请求已登记，请核对调用记录。',409);
          select(currentKey,current,monthBounds(now));
          beforeSubmit?.();
          const claimed=this.db.prepare("UPDATE grants SET uses=uses+1 WHERE keyId=? AND projectId=? AND epoch=? AND (mode='persistent' OR uses=0)").run(keyId,grant.projectId,grant.epoch);
          must(claimed.changes===1,'VAULT_CONSUMED','授权已变更或用尽。',403);
          this.db.prepare(`INSERT INTO calls(requestId,keyId,projectId,epoch,fingerprint,state,at,authorization,receipt)
            VALUES(?,?,?,?,?,'submitted',?,?,?)`).run(requestId,keyId,projectId,grant.epoch,fingerprint,now.toISOString(),grant.projectId,JSON.stringify(receipt));
          submittedAt=now.toISOString();
        });
        submitted=true;
      };
      const remember=({stage,httpStatus,providerTraceId,providerRequestId,providerErrorCode,finishReason,usage,provenance})=>{
        if(stage)receipt.stage=stage;
        if(httpStatus)receipt.httpStatus=httpStatus;
        if(finishReason)receipt.finishReason=finishReason;
        if(local&&provenance)receipt.provenance=provenance;
        if(providerErrorCode)receipt.providerErrorCode=providerErrorCode;
        if(safeProviderId(providerTraceId,secret)&&!scanForSecrets(providerTraceId).hasSecrets)receipt.providerTraceId=providerTraceId;
        if(safeProviderId(providerRequestId,secret)&&!scanForSecrets(providerRequestId).hasSecrets)receipt.providerRequestId=providerRequestId;
        if(usage&&Number.isSafeInteger(usage.input_tokens)&&usage.input_tokens>=0&&
            Number.isSafeInteger(usage.output_tokens)&&usage.output_tokens>=0){
          const counters=['input_tokens','output_tokens','cached_input_tokens','cache_write_tokens'];
          receipt.usage=Object.fromEntries(counters.filter(k=>Number.isSafeInteger(usage[k])&&usage[k]>=0).map(k=>[k,usage[k]]));
        }
      };
      const onReceipt=metadata=>{
        remember(metadata);
        receipt.observedAt=this.clock().toISOString();
        if(!this.closed){
          try{this.db.prepare('UPDATE calls SET receipt=? WHERE requestId=?').run(JSON.stringify(receipt),requestId);}
          catch{console.error('[wouldbag] MODEL_RECEIPT_CHECKPOINT_FAILED');}
        }
      };
      let receivedAnswer=false;
      try{
        if(!local&&this.answer!==projectAnswer)beforeSend();
        const input=structured?{messages:structured,responseFormat:args.responseFormat}:{prompt,
          instructions:systemInstructions??(projectId===generalTarget?'回答用户提出的独立问题。':'回答用户的项目问题。')};
        const result=local?await this.localModels.invoke(key,{...local,requestId},beforeSend,onReceipt)
          :await this.answer({endpoint:key.endpoint,model:key.model},secret,input,
          {clientSessionId:receipt.clientSessionId,beforeSend,onReceipt});
        remember({usage:result.usage,providerRequestId:result.providerRequestId});
        if(typeof result.answer!=='string'||!local&&!result.answer.trim())throw new AIError('AI_RESPONSE','没有可交付的回复正文');
        receivedAnswer=true;
        onReceipt({stage:'answer_received'});
        const answer=local?result.answer:result.answer.slice(0,16000).split(secret).join('[密钥已隐藏]');
        const answerBuffer=Buffer.from(local?JSON.stringify({answer}):answer);
        let encrypted;
        try{
          try{encrypted=await this.codec(true,answerBuffer,replyContext(grant.epoch));}
          catch{
            check(grant.epoch);
            encrypted=await this.codec(true,answerBuffer,replyContext(grant.epoch));
          }
        }
        finally{answerBuffer.fill(0);}
        check(grant.epoch);
        this.db.prepare("UPDATE calls SET state='completed',reply=?,receipt=? WHERE requestId=?").run(encrypted,JSON.stringify(receipt),requestId);
        return {answer,model:key.model,requestId,...(local?{originalSubmittedAt:submittedAt,...localDetails(receipt)}:{}),
          ...(receipt.usage?{usage:receipt.usage}:{}),
          ...(receipt.providerRequestId?{providerRequestId:receipt.providerRequestId}:{})};
      }catch(error){
        if(!submitted){
          if(!(error instanceof AIError))throw error;
          const stopped={requestId,stage:'not_sent',code:error.code};
          throw new Fault(error.code,modelReceiptSummary(stopped)+'。请求在发送前停止，可使用原编号重试。',502,
            {modelCallReceipt:stopped});
        }
        const revoked=error instanceof Fault&&error.status===403;
        receipt.code=error instanceof AIError?error.code:revoked?'VAULT_PERMISSION':
          receivedAnswer?'VAULT_REPLY_STORAGE':'VAULT_CALL_UNCONFIRMED';
        if(!this.closed)this.db.prepare('UPDATE calls SET state=?,receipt=? WHERE requestId=?')
          .run(revoked?'revoked':'unconfirmed',JSON.stringify(receipt),requestId);
        if(revoked)throw error;
        check(grant.epoch);
        throw new Fault(receipt.code,modelReceiptSummary(receipt)+'。请求 '+requestId+' 已登记，请核对调用日志。',
          receipt.code==='AI_TIMEOUT'?504:502,{modelCallReceipt:receipt});
      }
    } finally {plain.fill(0);}
  }
}
