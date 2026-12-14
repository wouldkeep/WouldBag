import {Ideas, IDEA_FEATURE} from './ideas.mjs';
import {TechnologyEvaluations} from './technology.mjs';
import {applyUnambiguousRelation, projectLinkQueue, projectLinkSuggestions, setProjectRelation} from './project-relations.mjs';
import {IdeaValidation} from './idea-validation.mjs';
import {readResearchCards, researchCardTemplates, saveResearchCard} from './research-cards.mjs';
import {associateCaptions, mediaCues} from './media-captions.mjs';
import {commitPreparedDelivery} from './delivery-commit.mjs';
import {prepareDeliveryInputs} from './delivery-prepare.mjs';
import {runtimeStatus} from './runtime-status.mjs';
import {sendAssetDownload} from './asset-download.mjs';
import {receiveDeliveryObject} from './delivery-receive.mjs';
import {receiveAsset} from './asset-receive.mjs';
import {localResearchHandoff} from './local-research-handoff.mjs';
import {ROCrateExports} from './ro-crate/service.mjs';
import {DELIVERY_LIMITS} from './delivery-manifest.mjs';
import {createGeminiTools} from './paired-gemini.mjs';
import { createServer } from 'node:http';
import { McpImport } from './mcp-import.mjs';
import { CollaborationHub } from './collab-hub.mjs';
import { scanForSecrets } from './secure-storage.mjs';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { resolve, join, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { Library, VERSION, Fault, must, owner, contained, now, sha } from './core.mjs';
import { BACKLOG_API, BACKLOG_WRITER, ProjectBacklog, dispatchBacklog, isBacklogDesktop } from './project-backlog.mjs';
import { createBackupRunner } from './backup.mjs';
import { AnnotationLinks } from './annotation-links.mjs';
import {ClassificationService} from './classification-service.mjs';
import {libraryClassificationAdapter} from './classification-library-adapter.mjs';
import {dispatchClassification} from './classification-interface.mjs';
import {readDisplaySource} from './classification-display-source.mjs';
import { NasProjectFiles } from './nas-project-files.mjs';
import { NasBridge } from './nas-bridge.mjs';
import { createHostRuntime } from './host-access-runtime.mjs';
import { WorkbenchTools } from './workbench-tools.mjs';
import { Welcome } from './welcome.mjs';
import { Practice } from './practice.mjs';
import { BUILD_VERSION } from './web/build-info.mjs';
import { documentFileNames, ensureMarkdownLinks, resolveDocumentFileName, resolveMarkdownLink } from './markdown-links.mjs';
import { officeCheckout, officeRevision } from './office-revision.mjs';
import { paperNoteInfo, savePaperNote } from './paper-notes.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.wasm': 'application/wasm', '.ttf': 'font/ttf' };
function equal(a, b) { const x = Buffer.from(a || ''), y = Buffer.from(b || ''); return x.length === y.length && timingSafeEqual(x, y); }
async function body(req, max = 4 * 1024 * 1024, raw = false) {
  const chunks = []; let length = 0;
  for await (const part of req) { length += part.length; must(length <= max, 'TOO_LARGE', '本次上传超出限制', 413); chunks.push(part); }
  const bytes = Buffer.concat(chunks);
  if (raw) return bytes;
  try { return JSON.parse(bytes.toString('utf8')); } catch { throw new Fault('INVALID_JSON', '请求格式无效'); }
}
function send(res, status, value, extra = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra });
  res.end(JSON.stringify(value));
}
function cookie(req) { return req.headers.cookie?.split(';').map(x => x.trim()).find(x => x.startsWith('wouldbag_session='))?.slice(17); }
import { readProjectSeed } from './backlog-project-seed.mjs';
import { sendPairedCatalog } from './paired-catalog-http.mjs';

export function createApp(config) {
  const desktop = isBacklogDesktop(config);
  const projectSeed = desktop ? config.projectSeed ?? readProjectSeed(process.env.WOULDBAG_PROJECT_SEED) : null;
  const lib = new Library(config), attempts = new Map();
  ensureMarkdownLinks(lib);
  const backup = createBackupRunner(lib, config.backupRoot);
  const annotationLinks = new AnnotationLinks(lib);
  const classification = new ClassificationService({db:lib.db,adapter:libraryClassificationAdapter(lib)});
  const ideas = new Ideas(lib,classification);
  const technology = desktop ? new TechnologyEvaluations(lib, ideas) : null;
  const nasProjectFiles = config.nasProjects === true && config.secureCookies && config.host === '127.0.0.1'
    ? new NasProjectFiles(lib) : null;
  const nasBridge = nasProjectFiles && config.nasBridge ? new NasBridge(lib, nasProjectFiles, config.nasBridge) : null;
  const localWorkbench = config.host === '127.0.0.1' && (desktop || config.localPreview === true);
  const backlog = localWorkbench || nasProjectFiles ? new ProjectBacklog(lib, nasBridge, projectSeed) : null;
  const validations = desktop ? new IdeaValidation(lib, ideas, backlog) : null;
  const collabHub = new CollaborationHub(lib, { bootstrap: config.mcpImportBootstrap });
  const workbench = localWorkbench ? new WorkbenchTools(lib,backlog,{
    gateway:collabHub.modelGateway,permissions:collabHub.permissionCenter,
  }) : null;
  const welcome = config.localPreview === true && config.host === '127.0.0.1' ? new Welcome(lib) : null;
  const practice = welcome ? new Practice(lib) : null;
  const crateExports = desktop && config.mcpImportBootstrap
    ? new ROCrateExports(lib, collabHub.secureStorage, config.mcpImportBootstrap) : null;
  if (config.hostAccessConfig && process.platform === 'linux') {
    collabHub.hostAccess = createHostRuntime(lib, collabHub.permissionCenter,
      { workspace: 'nas', configFile: config.hostAccessConfig });
  }
  const mcpImport = desktop && config.mcpImportBootstrap
    ? new McpImport(lib, config.mcpImportBootstrap, {
      permissionCenter: collabHub.permissionCenter,
      hubHandler: ctx => collabHub.handleMcpAction(ctx),
      defaultFullAccessOnFresh: config.defaultFullAccessOnFresh === true,
    })
    : null;
  if (mcpImport) {
    collabHub.mcpImport = mcpImport;
    collabHub.geminiGateway = createGeminiTools(lib, collabHub, { mcp: mcpImport });
  }
  const features = [IDEA_FEATURE, 'document-file-names-v1', 'office-edit-v1', 'paper-notes-v1', 'ai-collaboration-hub-v1', ...(technology ? ['technical-evaluations-v1','idea-validation-v1','research-cards-v1'] : []), ...(backlog ? ['project-backlog-v1'] : []), ...(workbench ? ['local-workbench-tools-v1'] : []), ...(welcome ? ['guided-welcome-v1'] : []), ...(nasProjectFiles ? ['nas-project-files-v1'] : []), ...(nasBridge ? ['nas-library-bridge-v1'] : [])];
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost'), path = url.pathname, method = req.method;
      const hostName = new URL('http://' + (req.headers.host || 'invalid')).hostname;
      must((config.allowedHosts || ['127.0.0.1', 'localhost', '[::1]']).includes(hostName), 'HOST_REJECTED', '服务地址未配置为可信主机', 403);
      const origin = req.headers.origin;
      const allowedOrigins = config.allowedOrigins || [];
      const sameOrigin = origin && origin === `${req.socket.encrypted || config.secureCookies ? 'https' : 'http'}://${req.headers.host}`;
      const crossAllowed = origin && allowedOrigins.includes(origin);
      if (origin && !sameOrigin && !crossAllowed) throw new Fault('ORIGIN_REJECTED', '来源不受信任', 403);
      if (crossAllowed) { res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Vary', 'Origin'); res.setHeader('Access-Control-Allow-Credentials', 'true'); res.setHeader('Access-Control-Expose-Headers','Content-Disposition'); }
      if (method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET,POST,PATCH,PUT,DELETE', 'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Agent-Credential,Idempotency-Key,X-Wouldbag-Client,X-File-Name,X-File-Sha256' }); return res.end(); }
      if (path.startsWith('/api/') && method !== 'GET') must(req.headers['x-wouldbag-client'] === '1', 'CLIENT_HEADER_REQUIRED', '客户端标识缺失', 403);
      const mcpRoute = path.match(/^\/api\/v1\/mcp-import\/(projects|preview|commit|receipt|batches|resume|workspace|hub)$/);
      if (mcpRoute) {
        must(mcpImport && method === 'POST', 'NOT_FOUND', '本机 MCP 不可用。', 404);
        must(!origin && req.socket.remoteAddress === '127.0.0.1', 'FORBIDDEN', '仅允许本机 MCP 客户端。', 403);
        const max = mcpRoute[1] === 'hub' ? 512 * 1024 : mcpRoute[1] === 'workspace' ? 128 * 1024 : 32 * 1024;
        return send(res, 200, await mcpImport.request(mcpRoute[1], req.headers.authorization, await body(req, max)));
      }
      if (path === '/api/v1/health' && method === 'GET') return send(res, 200, { ok: true, version: 1, build: BUILD_VERSION, initialized: lib.initialized(), setupRequiresToken:Boolean(config.setupToken), instanceId: lib.setting('instanceId'), workspaceId:lib.setting('workspaceId'), recoveryGeneration:lib.setting('recoveryGeneration'), schema:VERSION, features, serverTime: now(), ai: 'worker_required', managedImports:config.managedImports===false?0:1 });
      if (path === '/api/v1/setup' && method === 'POST') {
        const b = await body(req);
        const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
        must(config.setupToken ? equal(b.setupToken, config.setupToken) : config.host === '127.0.0.1' && loopback, 'SETUP_NOT_LOCAL', '首次设置需要本机访问或管理员配置的一次性设置码', 403);
        if (b.trustMode !== undefined) must(workbench && loopback, 'WORKBENCH_LOCAL_REQUIRED', '信任设置只能在本机初始化时修改。', 403);
        return send(res, 201, lib.initialize(b.name, b.password,
          id => {
            if (b.trustMode !== undefined) workbench.chooseInitial(b.trustMode,b.trustConfirmed,{local:loopback});
            if (welcome && loopback) welcome.markNew(id);
          }));
      }
      if (path === '/api/v1/login' && method === 'POST') {
        const ip = req.socket.remoteAddress, a = attempts.get(ip) || { count: 0, at: Date.now() };
        if (Date.now() - a.at > 15 * 60000) { a.count = 0; a.at = Date.now(); }
        must(a.count < 10, 'RATE_LIMIT', '登录尝试过多，请稍后再试', 429);
        const b = await body(req); a.count++; attempts.set(ip, a);
        const result = lib.login(b.name, b.password, b.device); attempts.delete(ip);
        const secure = config.secureCookies ? '; Secure' : '';
        return send(res, 200, result, { 'Set-Cookie': 'wouldbag_session=' + result.token + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800' + secure });
      }
      if (path.startsWith('/api/')) {
        if (path.startsWith('/api/v1/hub/') && req.headers.authorization?.startsWith('Bearer wba_')) {
          must(mcpImport, 'AI_TASK_ROUTE_FORBIDDEN', '此资料库未启用 Agent 任务接入。', 403);
          must(!origin && req.socket.remoteAddress === '127.0.0.1',
            'AI_TASK_ROUTE_FORBIDDEN', 'Agent Worker 接口只接受本机非浏览器客户端。', 403);
          const authorizeWorker = () => mcpImport.taskAgent(
            mcpImport.authenticateConnection(req.headers.authorization, null, { allowOneShot: true }));
          const worker = authorizeWorker();
          const b = method === 'POST' ? await body(req) : null;
          return await collabHub.handleWorkerHttp({
            worker, authorizeWorker, method, path, body: b, query: url.searchParams,
            onAuthorizedHeartbeat: taskId => mcpImport.renewExternalTaskTokenAfterHeartbeat(req.headers.authorization, taskId),
            send: (status, data) => send(res, status, data),
          });
        }
        if (path.startsWith('/api/v1/hub/paired-companion/') || path === '/api/v1/hub/permissions/paired-companion') {
          must(['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress), 'COMPANION_LOCAL_PAIRING', '此连接只接受 Windows 本机请求。', 403);
        }
        if(path==='/api/v1/hub/permissions/storage-owner-report'||path==='/api/v1/hub/permissions/storage-boot-media'){
          must(desktop&&process.platform==='win32'&&['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress),
            'OWNER_REPORT_LOCAL_ONLY','报表仅接受 Windows 本机正式工作台。',403);
        }
        if (path.startsWith('/api/v1/hub/') && (req.headers.authorization?.startsWith('Bearer wbag_') || req.headers['x-agent-credential'])) {
          const b = method === 'POST' ? await body(req, 512 * 1024) : null;
          const rawCred = req.headers.authorization?.startsWith('Bearer wbag_')
            ? req.headers.authorization.slice(7).trim()
            : String(req.headers['x-agent-credential'] || '').trim();
          return await collabHub.handleExternalAgentHttp({
            rawCredential: rawCred, method, path, body: b, query: url.searchParams,
            send: (status, data) => method === 'GET' && path === '/api/v1/hub/paired-mcp/tools' && status === 200
              ? sendPairedCatalog(req, res, data) : send(res, status, data),
          });
        }
        const token = req.headers.authorization?.replace(/^Bearer /, '') || cookie(req), actor = lib.authenticate(token);
        const backlogPath = path.startsWith(BACKLOG_API + '/');
        if (actor.role === BACKLOG_WRITER) must(desktop && backlogPath, 'FORBIDDEN', '项目写入令牌仅供 Windows 本地项目脉络使用', 403);
        const crateRoute = path.match(/^\/api\/v1\/research-versions\/([a-f0-9-]{36})\/ro-crate\/(preview|[a-f0-9-]{36})(?:\/(start|cancel))?$/);
        if (crateRoute) {
          must(crateExports && req.socket.remoteAddress === '127.0.0.1', 'NOT_FOUND', '本机研究成果导出不可用。', 404);
          owner(actor);
          const [, versionId, id, action] = crateRoute;
          if (id === 'preview' && !action && method === 'POST')
            return send(res, 200, crateExports.preview(actor, versionId, await body(req, 8192)));
          if (id !== 'preview' && !action && method === 'GET')
            return send(res, 200, await crateExports.status(actor, versionId, id));
          if (id !== 'preview' && action === 'start' && method === 'POST')
            return send(res, 202, await crateExports.start(actor, versionId, id, await body(req, 4096) || {}, () => lib.authenticate(token)));
          if (id !== 'preview' && action === 'cancel' && method === 'POST')
            return send(res, 200, await crateExports.cancel(actor, versionId, id));
          throw new Fault('NOT_FOUND', '找不到研究成果导出操作。', 404);
        }
        const projectFileRoute = path.match(/^\/api\/v1\/projects\/([a-f0-9-]{36})\/(library-bundle|package-preview|package-download)$/i);
        if (projectFileRoute) {
          must(nasProjectFiles, 'NOT_FOUND', '当前服务未启用 NAS 项目文件交接。', 404);
          const [, projectId, action] = projectFileRoute;
          if (method === 'POST' && action === 'library-bundle') return send(res, 200, await nasProjectFiles.importBundle(req, actor, token, projectId));
          if (method === 'GET' && action === 'package-preview') return send(res, 200, nasProjectFiles.preview(actor, projectId));
          if (method === 'GET' && action === 'package-download') return await nasProjectFiles.download(res, actor, projectId, url.searchParams.get('revision'), url.searchParams.get('snapshot'));
          throw new Fault('NOT_FOUND', 'NAS 项目文件接口不存在。', 404);
        }
        const officeEdit = path.match(/^\/api\/v1\/entries\/([a-f0-9-]{36})\/office-edit$/i);
        if (officeEdit && method === 'GET') return send(res, 200, officeCheckout(lib, actor, officeEdit[1], Number(url.searchParams.get('revision'))));
        if (officeEdit && method === 'POST') {
          owner(actor);
          return send(res, 200, officeRevision(lib, actor, officeEdit[1], await body(req, 18 * 1024 * 1024)));
        }
        const bodyLimit = path.startsWith('/api/v1/workbench-tools') ? 32 * 1024 : path.startsWith('/api/v1/classification/') ? 131072 : backlogPath ? 384 * 1024 : 4 * 1024 * 1024;
        const b = ['POST', 'PATCH', 'DELETE'].includes(method) && !path.startsWith('/api/v1/assets') ? await body(req, bodyLimit) : null;
        if (path === '/api/v1/welcome/practice') {
          must(practice && req.socket.remoteAddress === '127.0.0.1', 'NOT_FOUND', '入门练习只提供给本机试用库。', 404);
          owner(actor);
          if(method==='GET')return send(res,200,practice.get(actor));
          if(method==='POST')return send(res,200,practice.perform(actor,b));
          throw new Fault('NOT_FOUND','没有该练习操作。',404);
        }
        if (path === '/api/v1/welcome/guide' || path === '/api/v1/welcome/example') {
          must(welcome && req.socket.remoteAddress === '127.0.0.1', 'NOT_FOUND', '新手教程只用于本机试用。', 404);
          owner(actor);
          must(method === 'GET' || method === 'POST', 'NOT_FOUND', '没有该教程操作。', 404);
          if (path.endsWith('/guide')) return send(res,200,welcome.progress(actor,method==='POST'?b:undefined));
          if (method==='POST') must(b && !Array.isArray(b) && Object.keys(b).length===0, 'WELCOME_EXAMPLE_FIXED', '示例只使用内置合成数据。', 400);
          return send(res,200,welcome.sample(actor,method==='POST'));
        }
        if (path === '/api/v1/workbench-tools' || path.startsWith('/api/v1/workbench-tools/')) {
          must(workbench && req.socket.remoteAddress === '127.0.0.1', 'NOT_FOUND', '该工作区工具仅在本机提供。', 404);
          owner(actor);
          const action=path.slice('/api/v1/workbench-tools'.length);
          if (method==='GET' && !action) return send(res,200,workbench.state(actor,url.searchParams.get('projectId')));
          if (method==='GET' && action==='/audit') return send(res,200,{items:workbench.log(actor)});
          if (method==='POST' && action==='/trust') return send(res,200,workbench.change(actor,b));
          if (method==='POST' && action==='/prepare') return send(res,200,workbench.propose(actor,b?.projectId ?? null,b?.modelId,b?.tool));
          if (method==='POST' && action==='/interpret') return send(res,200,await workbench.interpret(actor,b ?? {},()=>lib.authenticate(token)));
          if (method==='POST' && action==='/confirm') return send(res,200,workbench.finish(actor,b?.planId,b?.confirmed));
          if (method==='POST' && action==='/cancel') return send(res,200,workbench.discard(actor,b?.planId));
          throw new Fault('NOT_FOUND', '找不到该工作区工具。', 404);
        }
        if (path.startsWith('/api/v1/hub/')) {
          return await collabHub.handleHttp({ actor, method, path, body: b, query: url.searchParams, send: (status, data) => send(res, status, data) });
        }
        if(path.startsWith('/api/v1/classification/')) {
          const result=dispatchClassification(classification,{method,path,credential:token,idempotencyKey:req.headers['idempotency-key'],body:b,query:Object.fromEntries(url.searchParams)});
          if(method==='GET'&&result.status===200){
            if(path==='/api/v1/classification/proposals')result.body={...result.body,records:result.body.records.map(row=>{const stored=lib.db.prepare('SELECT data FROM classification_proposals WHERE id=?').get(row.id);return {...row,displaySource:stored?readDisplaySource(lib,JSON.parse(stored.data)):{version:1,kind:'unknown',evidence:'unverified',modelCalled:null}};})};
            else if(/^\/api\/v1\/classification\/proposals\/[^/]+$/.test(path))result.body={...result.body,displaySource:readDisplaySource(lib,result.body)};
          }
          return send(res,result.status,result.body);
        }
        const mutate = (fn, beforeReplay) => {
          const result = lib.once(actor, req.headers['idempotency-key'], { method, path, body: b }, fn, beforeReplay);
          return send(res, Number.isInteger(result.status) ? result.status : 200, result);
        };
        if (backlogPath) {
          must(backlog, 'NOT_FOUND', '当前资料库未启用项目脉络。', 404);
          if (!desktop) must(!/\/import\/project-seed$/.test(path) && !/\/writers(?:\/|$)/.test(path),
            'NOT_FOUND', '该操作只在 Windows 本地库提供。', 404);
          return dispatchBacklog(backlog, { actor, method, path, body: b, send: (status, data) => send(res, status, data), mutate, query: url.searchParams });
        }
        if (technology && path === '/api/v1/technical-evaluations' && method === 'GET')
          return send(res, 200, technology.view(actor, url.searchParams.get('projectId')));
        if (technology && path === '/api/v1/technical-evaluations/preview' && method === 'POST')
          return send(res, 200, technology.prepare(actor, b));
        if (technology && path === '/api/v1/technical-evaluations/apply' && method === 'POST')
          return mutate(() => technology.apply(actor, b), () => technology.guard(actor, b));
        if (technology && path === '/api/v1/technical-evaluations/merge-preview' && method === 'POST')
          return send(res, 200, technology.mergePreview(actor, b));
        if (technology && path === '/api/v1/technical-evaluations/merge' && method === 'POST')
          return mutate(() => technology.merge(actor, b), () => technology.guard(actor, b));
        if (technology && path === '/api/v1/project-link-suggestions' && method === 'GET')
          return send(res, 200, projectLinkQueue(lib, actor, Object.fromEntries(url.searchParams)));
        if (technology && path === '/api/v1/project-link-suggestions/apply' && method === 'POST')
          return mutate(() => applyUnambiguousRelation(lib, ideas, actor, b, id => mcpImport?.grantFor(id)),
            () => technology.guard(actor, b));
        const projectRelation = desktop && path.match(/^\/api\/v1\/ideas\/([^/]+)\/project-relations$/);
        if (projectRelation && method === 'GET') {
          owner(actor);
          const idea = ideas.get(actor, projectRelation[1]);
          return send(res, 200, { revision: idea.revision, relations: idea.projectRelations ?? [],
            suggestions: projectLinkSuggestions(lib, actor, idea) });
        }
        if (projectRelation && method === 'POST')
          return mutate(() => setProjectRelation(lib, ideas, actor, projectRelation[1], b), () => owner(actor));
        const validationRoute = validations && path.match(/^\/api\/v1\/ideas\/([^/]+)\/validation(?:\/(result))?$/);
        if (validationRoute && method === 'POST') {
          const [, id, outcome] = validationRoute;
          return mutate(() => outcome ? validations.recordResult(actor, id, b) : validations.start(actor, id, b),
            () => validations.guard(actor, id, b));
        }
        if (desktop && path === '/api/v1/research-card-templates' && method === 'GET') {
          owner(actor);
          return send(res, 200, { templates: researchCardTemplates });
        }
        const cards = desktop && path.match(/^\/api\/v1\/entries\/([a-f0-9-]{36})\/research-cards$/i);
        if (cards && method === 'GET')
          return send(res, 200, readResearchCards(lib, actor, cards[1], url.searchParams.has('revision') ? Number(url.searchParams.get('revision')) : undefined));
        if (cards && method === 'POST')
          return mutate(() => saveResearchCard(lib, actor, cards[1], b), () => owner(actor));
        const captions = desktop && path.match(/^\/api\/v1\/entries\/([a-f0-9-]{36})\/media-captions$/i);
        if (captions && method === 'GET')
          return send(res, 200, mediaCues(lib, actor, captions[1], url.searchParams.has('revision') ? Number(url.searchParams.get('revision')) : undefined));
        if (captions && method === 'POST')
          return mutate(() => associateCaptions(lib, actor, captions[1], b), () => owner(actor));
        if((path==='/api/v1/ideas'||path.startsWith('/api/v1/ideas/'))&&method!=='GET')must(b&&typeof b==='object'&&!Array.isArray(b),'INVALID_RECORD','Object body required');
        if(path==='/api/v1/ideas/status'&&method==='GET')return send(res,200,ideas.status(actor));
        if(path==='/api/v1/ideas/topics'&&method==='GET')return send(res,200,ideas.topics(actor));
        if(path==='/api/v1/ideas'&&method==='GET')return send(res,200,ideas.list(actor,Object.fromEntries(url.searchParams)));
        if(path==='/api/v1/ideas'&&method==='POST'){owner(actor);return mutate(()=>ideas.create(actor,b),()=>owner(actor));}
        const ideaRoute=path.match(/^\/api\/v1\/ideas\/([^/]+)(?:\/(versions|projects|trash|restore|export))?$/);
        if(ideaRoute){
          const [,id,action]=ideaRoute;
          if(method==='GET'&&!action)return send(res,200,ideas.get(actor,id,url.searchParams.has('revision')?Number(url.searchParams.get('revision')):undefined));
          if(method==='GET'&&action==='export')return send(res,200,ideas.export(actor,id));
          if(method==='GET'&&action==='versions'){ideas.get(actor,id);return send(res,200,lib.db.prepare('SELECT revision FROM revisions WHERE entry_id=? ORDER BY revision DESC').all(id).filter(v=>{try{ideas.get(actor,id,v.revision);return true;}catch{return false;}}));}
          if(method==='PATCH'&&!action){owner(actor);return mutate(()=>ideas.edit(actor,id,b.baseRevision,b.patch),()=>{owner(actor);ideas.get(actor,id);});}
          if(method==='POST'&&action==='projects'){owner(actor);return mutate(()=>ideas.project(actor,id,b),()=>{owner(actor);ideas.get(actor,id);});}
          if(method==='POST'&&['trash','restore'].includes(action)){owner(actor);return mutate(()=>ideas.trash(actor,id,b.baseRevision,action==='restore'),()=>{owner(actor);ideas.get(actor,id);});}
        }
        if(path==='/api/v1/deliveries/prepare'&&method==='POST'){
          must(typeof b.manifestBase64==='string'&&/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(b.manifestBase64),'INVALID_MANIFEST_BASE64','Canonical base64 required');
          const bytes=Buffer.from(b.manifestBase64,'base64');
          const result=prepareDeliveryInputs(lib,token,bytes,b.manifestSha256,{method,path,body:b},req.headers['idempotency-key']);
          return send(res,Number.isInteger(result.status)?result.status:200,result);
        }
        if(path==='/api/v1/deliveries/lookup'&&method==='GET')return send(res,200,lib.deliveries.lookup(actor,url.searchParams.get('source'),url.searchParams.get('deliveryId')));
        if(path==='/api/v1/deliveries'&&method==='GET')return send(res,200,{deliveries:lib.deliveries.list(actor,url.searchParams.get('projectId'))});
        const deliveryObject=path.match(/^\/api\/v1\/deliveries\/([^/]+)\/objects\/([a-f0-9]{64})$/);
        if(deliveryObject&&method==='PUT')return send(res,200,await receiveDeliveryObject(lib,token,deliveryObject[1],deliveryObject[2],req));
        const deliveryRoute=path.match(/^\/api\/v1\/deliveries\/([^/]+)\/(commit|receipt|classification-failure)$/);
        if(deliveryRoute){const [,id,action]=deliveryRoute;if(method==='GET'&&action==='receipt')return send(res,200,lib.deliveries.receipt(actor,id));if(method==='POST'&&action==='commit')return send(res,200,commitPreparedDelivery(lib,token,id,{method,path,body:b},req.headers['idempotency-key']));if(method==='POST'&&action==='classification-failure')return mutate(()=>lib.deliveries.classificationFailure(actor,id,b));}
        if(path==='/api/v1/runtime-status'&&method==='GET')return send(res,200,runtimeStatus(lib,actor,config));
        if (path === '/api/v1/workspace' && method === 'GET') return send(res,200,lib.research.identity(actor));
        const annotationReferencesRoute=path.match(/^\/api\/v1\/research-versions\/([^/]+)\/annotations\/([^/]+)\/references$/);
        if(annotationReferencesRoute&&method==='GET')return send(res,200,annotationLinks.byAnnotation(actor,annotationReferencesRoute[1],annotationReferencesRoute[2]));
        const entryAnnotationReferencesRoute=path.match(/^\/api\/v1\/entries\/([^/]+)\/annotation-references$/);
        if(entryAnnotationReferencesRoute&&method==='GET')return send(res,200,annotationLinks.forEntry(actor,entryAnnotationReferencesRoute[1],url.searchParams.has('revision')?Number(url.searchParams.get('revision')):undefined));
        const stagesRoute=path.match(/^\/api\/v1\/projects\/([^/]+)\/stages$/);
        if(stagesRoute&&method==='GET')return send(res,200,{stages:lib.research.stages(actor,stagesRoute[1])});
        if(stagesRoute&&method==='POST')return mutate(()=>lib.research.createStage(actor,{...b,projectId:stagesRoute[1]}));
        const stageRoute=path.match(/^\/api\/v1\/stages\/([^/]+)$/);
        if(stageRoute&&method==='PATCH')return mutate(()=>lib.research.updateStage(actor,stageRoute[1],b));
        const projectVersionsRoute=path.match(/^\/api\/v1\/projects\/([^/]+)\/research-versions$/);
        if(projectVersionsRoute&&method==='GET')return send(res,200,lib.research.versions(actor,projectVersionsRoute[1]));
        if(projectVersionsRoute&&method==='POST')return mutate(()=>lib.research.createVersion(actor,{...b,projectId:projectVersionsRoute[1]}));
        const localHandoff=path.match(/^\/api\/v1\/research-versions\/([^/]+)\/local-handoff$/);
        if(localHandoff&&method==='GET'){
          const pairs=[...url.searchParams];must(pairs.length===3&&new Set(pairs.map(([k])=>k)).size===3&&pairs.every(([k])=>['workspaceId','recoveryGeneration','manifestSha256'].includes(k)),'PRECONDITION_REQUIRED','Exact library identity and sealed manifest are required',428);
          return send(res,200,localResearchHandoff(lib,actor,localHandoff[1],Object.fromEntries(pairs)),{'Content-Disposition':'attachment; filename="wouldbag-local-handoff-'+localHandoff[1]+'.json"'});
        }
        const researchRoute=path.match(/^\/api\/v1\/research-versions\/([^/]+)(?:\/(members|seal|branch|annotations|recommend|trash))?$/);
        if(researchRoute){
          const [,id,action]=researchRoute;
          if(method==='GET'&&!action)return send(res,200,lib.research.version(actor,id));
          if(method==='POST'){
            if(action==='members')return mutate(()=>lib.research.select(actor,id,b));
            if(action==='seal')return mutate(()=>lib.research.seal(actor,id,b));
            if(action==='branch')return mutate(()=>lib.research.branch(actor,id,b));
            if(action==='annotations')return mutate(()=>lib.research.annotate(actor,id,b),()=>lib.research.annotationContext(actor,id,b));
            if(action==='recommend')return mutate(()=>lib.research.recommend(actor,id));
            if(action==='trash')return mutate(()=>lib.research.trash(actor,id,b));
          }
        }
        if (path === '/api/v1/me' && method === 'GET') return send(res, 200, { ...actor, instanceId: lib.setting('instanceId'), workspaceId:lib.setting('workspaceId'), recoveryGeneration:lib.setting('recoveryGeneration'), schema:VERSION, ...(crateExports && actor.role === 'owner' ? {roCrateExport: true} : {}) });
        if (path === '/api/v1/logout' && method === 'POST') { lib.db.prepare('UPDATE sessions SET revoked=1 WHERE id=?').run(actor.id); return send(res, 200, { loggedOut: true }, { 'Set-Cookie': 'wouldbag_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' }); }
        if (path === '/api/v1/sessions' && method === 'GET') return send(res, 200, lib.sessions(actor));
        if (path === '/api/v1/sessions' && method === 'POST') return send(res, 201, lib.newSession(actor, b));
        if (/^\/api\/v1\/sessions\/[^/]+$/.test(path) && method === 'DELETE') return send(res, 200, lib.revoke(actor, path.split('/').at(-1)));
        if (path === '/api/v1/entries' && method === 'GET') {
          const entryFilters = Object.fromEntries(['extension', 'tag', 'updatedFrom', 'updatedBefore'].map(key => [key, url.searchParams.get(key)]));
          const page = lib.searchPage(actor, { q: url.searchParams.get('q') || '', kind: url.searchParams.get('kind') || undefined, projectId: url.searchParams.get('projectId') || undefined, trash: url.searchParams.get('trash') === 'true', entryFilters, ...(url.searchParams.has('limit')?{limit:url.searchParams.get('limit')}:{}), ...(url.searchParams.has('offset')?{offset:url.searchParams.get('offset')}:{}), ...(url.searchParams.has('snapshot')?{snapshot:url.searchParams.get('snapshot')}:{}) });
          return send(res, 200, { ...page, records: page.records.map(({body,note,provenance,backlog,...summary})=>summary) });
        }
        if (path === '/api/v1/entries' && method === 'POST') {must(b.kind!=='idea','IDEA_API_REQUIRED','Use the ideas API',409);return mutate(() => ({ status: 201, record: lib.create(actor, b) }));}
        const markdownLink = path.match(/^\/api\/v1\/entries\/([a-f0-9-]{36})\/markdown-link$/i);
        if (markdownLink && method === 'POST') return send(res, 200, b?.kind === 'name' ? resolveDocumentFileName(lib, actor, markdownLink[1], b.revision, b.path) : resolveMarkdownLink(lib, actor, markdownLink[1], b?.revision, b?.path));
        const documentNames = path.match(/^\/api\/v1\/entries\/([a-f0-9-]{36})\/document-file-names$/i);
        if (documentNames && method === 'GET') return send(res, 200, documentFileNames(lib, actor, documentNames[1], Number(url.searchParams.get('revision'))));
        const paperNote = path.match(/^\/api\/v1\/entries\/([a-f0-9-]{36})\/paper-note$/i);
        if (paperNote && method === 'GET') return send(res, 200, paperNoteInfo(lib, actor, paperNote[1]));
        if (paperNote && method === 'POST') return mutate(() => savePaperNote(lib, actor, paperNote[1], b), () => owner(actor));
        if (path === '/api/v1/imports' && method === 'POST') return mutate(() => lib.importFile(actor,b));
        if(path==='/api/v1/managed-imports'&&method==='POST'){owner(actor);return mutate(()=>lib.managedImport(actor,b));}
        if(/^\/api\/v1\/managed-imports\/[a-f0-9-]{36}$/.test(path)&&method==='GET')return send(res,200,lib.managedReceipt(actor,path.split('/').at(-1)));
        if (/^\/api\/v1\/imports\/[a-f0-9]{64}$/.test(path) && method === 'GET') return send(res,200,{record:lib.importedAsset(actor,path.split('/').at(-1),url.searchParams.has('context')?{projectIds:url.searchParams.getAll('projectId'),provenance:{importPurpose:url.searchParams.get('purpose')||''}}:undefined)});
        const historicalAssetRoute=path.match(/^\/api\/v1\/entries\/([^/]+)\/assets\/([a-f0-9]{64})$/);
        if(historicalAssetRoute&&method==='GET'){
          return await sendAssetDownload(lib,token,req,res,{entryId:historicalAssetRoute[1],revision:Number(url.searchParams.get('revision')),hash:historicalAssetRoute[2]});
        }
        const recordRoute = path.match(/^\/api\/v1\/entries\/([^/]+)(?:\/(trash|restore|review|versions|relations))?$/);
        if (recordRoute) {
          const [, id, action] = recordRoute;
          if(method!=='GET')must(lib.get(actor,id).kind!=='idea'&&b?.patch?.kind!=='idea','IDEA_API_REQUIRED','Use the ideas API',409);
          if (method === 'GET' && action === 'relations') return send(res, 200, lib.relations(actor,id,url.searchParams.has('revision')?Number(url.searchParams.get('revision')):undefined));
          if (method === 'GET' && action === 'versions') {
            lib.get(actor, id);
            if (actor.role === 'owner') {
              return send(res, 200, lib.db.prepare('SELECT revision FROM revisions WHERE entry_id=? ORDER BY revision DESC').all(id));
            }
            const history = lib.db.prepare('SELECT revision,record FROM revisions WHERE entry_id=? ORDER BY revision DESC').iterate(id);
            const visible = [];
            for (const { revision, record } of history) {
              if (lib.accessible(actor, JSON.parse(record))) visible.push({ revision });
            }
            return send(res, 200, visible);
          }
          if (method === 'GET') return send(res, 200, lib.get(actor, id, url.searchParams.has('revision') ? Number(url.searchParams.get('revision')) : undefined));
          if (method === 'PATCH' && !action) return mutate(() => lib.edit(actor, id, b.baseRevision, b.patch));
          if (method === 'POST' && ['trash', 'restore'].includes(action)) return mutate(() => ({ record: lib.trash(actor, id, b.baseRevision, action === 'restore') }));
          if (method === 'POST' && action === 'review') return mutate(() => lib.requestReview(actor, id));
        }
        if (path === '/api/v1/changes' && method === 'GET') { owner(actor); return send(res, 200, lib.changes(actor, url.searchParams.get('cursor'))); }
        if (path === '/api/v1/assets' && method === 'POST') {
          return send(res, 201, await receiveAsset(lib,token,req));
        }
        if (/^\/api\/v1\/assets\/[a-f0-9]{64}$/.test(path) && method === 'GET') {
          return await sendAssetDownload(lib,token,req,res,{hash:path.split('/').at(-1)});
        }
        if (path === '/api/v1/proposals' && method === 'GET') return send(res, 200, lib.proposals(actor));
        if (/^\/api\/v1\/proposals\/[^/]+$/.test(path) && method === 'POST') return mutate(() => lib.review(actor, path.split('/').at(-1), b.decision));
        if (path === '/api/v1/handoffs' && method === 'POST') {
          const result = lib.once(actor, 'handoff:' + String(b.batchId), { path, body: b }, () => lib.handoff(actor, b)); return send(res, 200, result);
        }
        if (path === '/api/v1/ask' && method === 'POST') return mutate(() => lib.ask(actor, b));
        if (path === '/api/v1/jobs' && method === 'GET') return send(res, 200, lib.jobs(actor));
        if (path === '/api/v1/model-policy' && method === 'GET') return send(res, 200, lib.cloudPolicy(actor));
        if (path === '/api/v1/model-policy' && method === 'POST') return mutate(()=>lib.cloudPolicy(actor,b));
        if (path === '/api/v1/rules' && method === 'GET') return send(res,200,lib.rules(actor));
        if (path === '/api/v1/rules' && method === 'POST') return mutate(()=>lib.rules(actor,b));
        if (path === '/api/v1/worker/claim' && method === 'POST') return send(res, 200, lib.transaction(() => lib.claim(actor, b.route, b.jobId)));
        if (/^\/api\/v1\/worker\/jobs\/[^/]+$/.test(path) && method === 'POST') return send(res, 200, lib.transaction(() => lib.finish(actor, path.split('/').at(-1), b)));
        if (path === '/api/v1/reindex' && method === 'POST') return mutate(() => lib.rebuild(actor));
        if (path === '/api/v1/backups' && method === 'POST') { owner(actor); return send(res, 201, await backup()); }
        if (path === '/api/v1/export' && method === 'GET') return send(res, 200, lib.exportData(actor), { 'Content-Disposition': 'attachment; filename="wouldbag-export.json"' });
        if (path === '/api/v1/status' && method === 'GET') {
          owner(actor); return send(res, 200, { entries: lib.db.prepare('SELECT count(*) AS n FROM entries').get().n, assets: lib.db.prepare('SELECT count(*) AS n FROM assets').get().n, lastBackup: lib.setting('lastBackup') || null, lastRestoreCheck: lib.setting('lastRestoreCheck') || null });
        }
        throw new Fault('NOT_FOUND', '接口不存在', 404);
      }
      must(method === 'GET' || method === 'HEAD', 'METHOD', '方法不支持', 405);
      let file;
      if (path === '/legacy/library.js') file = join(root, 'client', 'library.js');
      else if (path.startsWith('/importer/')) file = contained(join(root, 'client', 'importer'), decodeURIComponent(path.slice(10)));
      else file = contained(join(root, 'nas', 'web'), path === '/' ? 'index.html' : decodeURIComponent(path.slice(1)));
      must(existsSync(file) && statSync(file).isFile(), 'NOT_FOUND', '页面不存在', 404);
      const bytes = readFileSync(file);
      res.writeHead(200, { 'Content-Type': types[extname(file)] || 'application/octet-stream', 'Content-Length': bytes.length, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; style-src 'self'; connect-src 'self'" + (config.localPreview ? "; form-action 'self'" : " https: http://127.0.0.1:*") + "; img-src 'self' data: blob:; font-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'" });
      res.end(method === 'HEAD' ? undefined : bytes);
    } catch (e) {
      const hubRequest = /^\/api\/v1\/(?:hub\/|mcp-import\/hub(?:\?|$))/.test(req.url || '');
      const code = /^[A-Z0-9_]{1,80}$/.test(e.code || '') ? e.code : 'INTERNAL';
      const receipt=e instanceof Fault && e.details?.modelCallReceipt;
      const hubDetails=receipt&&!scanForSecrets(JSON.stringify(receipt)).hasSecrets?{modelCallReceipt:receipt}:{};
      if (!res.headersSent) send(res, e.status || 500, { error: { code,
        message: e instanceof Fault && (!hubRequest || !scanForSecrets(e.message).hasSecrets)
          ? e.message : '操作未完成，请查看服务端错误记录', ...(hubRequest ? hubDetails : e.details) } });
      else res.end();
      if (!(e instanceof Fault)) console.error('[wouldbag] ' + code);
    }
  });
  server.requestTimeout = 120000;
  return { server, lib, backup, mcpImport, nasBridge, collabHub, workbench,
    start: () => new Promise((ok, fail) => { server.once('error', fail); server.listen(config.port ?? 48731, config.host || '127.0.0.1', () => { if (config.nasBridge?.background !== false) nasBridge?.start(); ok(server.address()); }); }),
    stop: async () => { mcpImport?.disconnect(); await nasBridge?.stop(); await collabHub.hostAccess?.close(); await crateExports?.close();
      return new Promise(ok => server.close(() => { lib.close(); ok(); })); } };
}
