import {localModelInputProperties,modelCallInput} from './model-call-input.mjs';
const id = description => ({type:'string',format:'uuid',description});
const text = (maxLength,description) => ({type:'string',maxLength,description});
const revision = {type:'integer',minimum:1};
const digest = {type:'string',pattern:'^[a-f0-9]{64}$'};
const confirmed = {type:'boolean',enum:[true],description:'用户已同意本次操作。项目已开便捷模式时可省略。'};
const previewId = id('使用相应预览返回的编号。');
const recordId = id('项目内条目的稳定 ID。');
const workItemId = text(80,'项目脉络中的阶段、工作包或任务 ID。');
const requestId = id('本次写入的唯一编号，同一次重试复用。');
const change = {
  type:'object',additionalProperties:false,required:['op','id'],
  properties:{op:{enum:['add','edit','evidence']},id:workItemId,parentId:workItemId,kind:{enum:['stage','branch','task']},
    fields:{type:'object'},criterionIndex:{type:'integer',minimum:0},ref:{type:'object'},evidence:text(4000)},
};
const plan = {baseRevision:revision,summary:text(240,'说明这次调整的目的。'),
  changes:{type:'array',minItems:1,maxItems:30,items:change}};
const tags = {entries:{type:'array',minItems:1,maxItems:25,items:{type:'object',additionalProperties:false,required:['id','baseRevision'],
  properties:{id:recordId,baseRevision:revision}}},mode:{enum:['add','remove','replace']},
  tags:{type:'array',maxItems:10,items:text(100)}};
const office = {id:recordId};
const paper = {id:recordId};

export const sharedProjectTools = [
  ['list_project_model_keys','vault-list','read',true,'列出所有者已授权给本项目的模型服务、模型和密钥别名。',{},[]],
  ['call_project_model','vault-ask','write',false,'按用户请求用项目获准的模型服务发送指定问题，可能使用服务额度。只返回模型回答，重试复用请求编号。',{keyId:id('本项目授权的密钥编号'),requestId,prompt:text(16000,'发送给获准模型服务的正文')},['keyId','requestId','prompt']],
  ['recycle_project_records','project-recycle','manage',false,'将用户明确指定的项目独占资料或笔记批量送入 WouldBag 回收站。核对 ID 和修订后提交。', {entries:tags.entries,requestId,confirmed:{type:'boolean',enum:[true]}},['entries','requestId','confirmed']],
  ['save_project_office_from_file','office-from-file','manage',false,'将已授权目录里编辑完成的 DOCX、XLSX、PPTX 或 CSV 校验后保存为项目内的新修订。', {id:recordId,baseRevision:revision,baseHash:digest,source:text(1024),hash:digest,confirmed},['id','baseRevision','baseHash','source','hash']],
  ['get_cloud_drive_status','drive-status','read',true,'查看当前 Windows 库的百度网盘与 OneDrive 同步文件夹配置、自动发布和最近本地快照。',{},[]],
  ['register_project_file_reference','file-reference','manage',false,'通过已授权源目录登记指定文件的原处引用，校验文件哈希并返回资料编号。',{source:text(1024,'已授权目录中的完整文件路径。')},['source']],
  ['save_project_paper_excerpt','paper-excerpt','write',false,'保存用户选中的 PDF 引文和批注为关联笔记，固定原件哈希、修订和页码。',
    {id:recordId,revision,hash:digest,page:{type:'integer',minimum:1},quote:text(4000),comment:text(8000),requestId},['id','revision','hash','page','quote','requestId']],
  ['list_project_migration_sources','migration-list','source',true,
    '列出项目授权源目录或其中指定子目录的文件和子文件夹。可按名称片段筛选。',
    {directory:text(1024,'默认为已授权根目录。可传该目录中的子目录路径。'),nameContains:text(120),
      offset:{type:'integer',minimum:0,maximum:100000}},[]],
  ['preview_project_migration','migration-preview','source',true,
    '预览已授权源目录中的一个文件或文件夹。文件迁移后保留原址符号链接，文件夹保留原址目录联接。',
    {source:text(1024,'使用用户点名的完整路径，或相对于项目授权源目录的路径。')},['source']],
  ['commit_project_migration','migration-commit','source',false,
    '按用户确认的预览搬迁文件或文件夹。Windows 提示创建文件链接时由本机用户确认。',
    {previewId,previewDigest:digest,confirmed},['previewId','previewDigest']],
  ['verify_project_migration','migration-verify','source',true,
    '核对该预览的原路径链接、库内文件完整性和项目条目。',
    {previewId},['previewId']],
  ['preview_project_package','package-preview','package',true,
    '预览本机完整项目 ZIP，包含项目结构、子项目、可读取原件和缺失清单。',
    {},[]],
  ['start_project_package','package-start','package',false,
    '使用已确认的预览开始在本机生成项目 ZIP，返回导出编号。文件保存在 WouldBag 下载目录。',
    {previewId,confirmed},['previewId']],
  ['get_project_package_status','package-status','package',true,
    '按预览编号查看项目 ZIP 的进度、缺失项数量、结果文件路径或失败状态。',
    {previewId},['previewId']],
  ['cancel_project_package','package-cancel','package',false,
    '取消指定项目正在进行的导出，按返回状态判断是否已生成。',
    {previewId},['previewId']],
  ['preview_project_tags','tags-preview','write',true,
    '按条目和修订预览批量增加、移除或替换标签。',
    tags,['entries','mode','tags']],
  ['apply_project_tags','tags-apply','write',false,
    '按已确认的预览原子保存批量标签。条目或修订改变时保留原标签。',
    {...tags,previewDigest:digest,requestId,confirmed},['entries','mode','tags','requestId']],
  ['prepare_project_office_copy','office-prepare','write',false,
    '为项目内单一 Office 原件生成可在本机 Office 软件中编辑的工作副本。',
    {...office,revision},['id','revision']],
  ['get_project_office_edit_status','office-status','read',true,
    '查看工作副本路径、变更哈希和修订冲突。',
    office,['id']],
  ['save_project_office_edit','office-save','write',false,
    '按变更哈希回存已编辑的 Office 工作副本。另存选项会创建一条新资料。',
    {...office,hash:digest,asCopy:{type:'boolean'},confirmed},['id','hash']],
  ['get_project_paper_note','paper-note','read',true,
    '查看项目内某篇 PDF 的已有阅读笔记。',
    paper,['id']],
  ['save_project_paper_answers','paper-save','write',false,
    '保存根据用户选区生成并经用户选中的答案，将同一论文的多条回答合并为一篇有固定引用的阅读笔记。',
    {...paper,requestId,replies:{type:'array',minItems:1,maxItems:10,items:{type:'object',additionalProperties:false,
      properties:{id:id('单条回答编号，修改答案时复用。'),revision,asset:digest,page:{type:'integer',minimum:1},
        question:text(1200),selection:text(2500),answer:text(12000)},required:['id','revision','asset','page','question','selection','answer']}}},
    ['id','requestId','replies']],
];

export const onlineProjectTools = [
  ...sharedProjectTools,
  ['import_library_transfer_to_windows','library-import','write',false,'把用户已暂存的 Library 原件包导入指定 Windows 项目并返回逐文件回执。先用 stage_library_files 暂存所选文件，再使用其 transferId。',
    {transferId:id('Library 暂存资料包编号。')},['transferId']],
  ['read_project_work_item','work-item','read',true,'按稳定 ID 查看阶段、工作包或任务详情。',
    {itemId:workItemId},['itemId']],
  ['locate_project_original','file-location','read',true,'定位项目原件及固定历史修订，多个候选时指定哈希。',
    {id:recordId,revision,hash:digest,name:text(240)},['id']],
  ['preview_project_changes','preview-changes','propose',true,'预览工作项增改和验收证据差异。',
    plan,['baseRevision','summary','changes']],
  ['submit_project_changes','submit-changes','propose',false,'提交项目修改。便捷模式下校验后生效，其他项目进入待审中心。',
    {...plan,previewDigest:digest,requestId},['baseRevision','summary','changes','requestId']],
  ['read_project_change_receipt','change-receipt','propose',true,'查询项目修改建议的审核回执。',
    {proposalId:id('提交返回的建议编号。')},['proposalId']],
];

export const desktopProjectAction = 'windows-project-tool';
export const desktopProjectProtocol = 'project-tools-v1';

export function desktopProjectPayload(raw) {
  const definition=onlineProjectTools.find(([name])=>name===raw?.tool);
  if(!definition)throw Error('不支持此项目操作。');
  const input=raw.arguments;
  if(!input||typeof input!=='object'||Array.isArray(input))throw Error('项目操作参数无效。');
  const {projectId}=input;
  if(typeof projectId!=='string'||projectId.length!==36||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(projectId))throw Error('请用指定项目的稳定 ID。');
  const fields=definition[5], required=definition[6];
  if(required.some(key=>!Object.hasOwn(input,key))||Object.keys(input).some(key=>key!=='projectId'&&!Object.hasOwn(fields,key)))throw Error('项目操作包含缺失或未识别字段。');
  if(Object.hasOwn(fields,'confirmed')&&Object.hasOwn(input,'confirmed')&&input.confirmed!==true)throw Error('请向用户确认本次操作。');
  if(new TextEncoder().encode(JSON.stringify(input)).length>108000)throw Error('此请求超过批次容量，请分次提交。');
  return {tool:raw.tool,arguments:input};
}
export function projectSourceDirectories(grant) {
  return grant?.sourceDirectories ?? (grant?.sourceDirectory ? [grant.sourceDirectory] : []);
}

export const hubMcpTools = [
  ['get_ai_permission_status', 'permission-status', 'read', true,
    '查询统一 AI 权限中心的全局默认授权、紧急暂停状态、各 Agent 独立权限及项目例外。',
    { targetAgentId: text(64, '可选：查询指定 Agent 身份权限。'), projectId: id('可选：查询指定项目的解析权限。') }, []],
  ['update_ai_permission_policy', 'permission-policy-update', 'manage', false,
    '修改 AI 授权策略（仅限所有者会话显式确认，普通 Agent 禁止自行提升权限）。',
    { operation: { enum: ['emergency_pause', 'update_defaults', 'update_agent', 'pause_agent', 'resume_agent', 'revoke_agent', 'project_override'] },
      ownerConfirmed: { type: 'boolean', enum: [true] },
      paused: { type: 'boolean' }, reason: text(300, '操作原因'),
      targetAgentId: text(64, '目标 Agent ID'), projectId: id('目标项目 ID'),
      patch: { type: 'object' }, override: { type: 'object' } }, ['operation', 'ownerConfirmed']],
  ['get_workspace_overview', 'workspace-overview', 'read', true,
    '一次获取全工作区所有项目的真实阶段与进度、活跃 Agent 任务、待验收队列、阻塞原因、待验证假设、优先事项及模型额度消耗。',
    { includeArchived: { type: 'boolean', description: '是否包含已归档/停用项目。' } }, []],
  ['list_agents', 'list-agents', 'read', true,
    '列出 Agent 注册表中的所有外接 AI（Codex、Gemini/Antigravity、Hermes、ChatGPT Work、本地模型等）及其真实连接与工作状态。',
    {}, []],
  ['get_agent_status', 'get-agent-status', 'read', true,
    '查询指定 Agent 的真实状态、最近心跳、能力范围、权限范围及当前正在执行的任务。',
    { targetAgentId: text(64, 'Agent 唯一标识，如 codex、hermes、gemini-antigravity。') }, ['targetAgentId']],
  ['list_agent_tasks', 'list-agent-tasks', 'read', true,
    '按项目、Agent 或状态查询调度任务列表。',
    { projectId: id('可选：按项目筛选。'), targetAgentId: text(64, '可选：按执行 Agent 筛选。'),
      status: { enum: ['queued', 'assigned', 'running', 'paused', 'review', 'completed', 'blocked', 'failed', 'cancelled'] },
      limit: { type: 'integer', minimum: 1, maximum: 200 } }, []],
  ['dispatch_agent_task', 'dispatch-agent-task', 'dispatch', false,
    '向指定已注册 Agent 派发科研或工程任务，支持项目/阶段/工作项关联、依赖阻塞检测、幂等 requestId 及防重复派发。',
    { projectId: id('关联项目 ID。'), targetAgentId: text(64, '执行 Agent ID。'), requestId,
      title: text(240, '任务标题。'), instructions: text(20000, '详细执行指令。'),
      taskType: text(60, '任务类型，如 coding、simulation_script、research、analysis。'),
      executionMode: { enum: ['text', 'external'], description: 'text 只接受正文文本。external 使用独立授权的执行方。' },
      stageId: text(80, '可选：关联研究阶段 ID。'), workItemId: text(80, '可选：关联 Backlog 工作项 ID。'),
      inputs: { type: 'array', items: { type: 'object' } },
      expectedOutputs: { type: 'array', items: text(240) },
      acceptanceCriteria: { type: 'array', items: text(400) },
      budget: { type: 'object' },
      dependencies: { type: 'array', items: id('前置依赖任务 ID。') },
      allowDuplicate: { type: 'boolean' } }, ['projectId', 'targetAgentId', 'requestId', 'title', 'instructions']],
  ['get_agent_task_status', 'get-agent-task-status', 'read', true,
    '查询指定 Agent 任务的实时状态、租约、重试次数、阻塞原因、已提交成果和验收审查结论。',
    { taskId: id('任务 ID。') }, ['taskId']],
  ['cancel_agent_task', 'cancel-agent-task', 'dispatch', false,
    '取消尚未验收完成的 Agent 任务。',
    { taskId: id('任务 ID。'), reason: text(300, '取消原因。') }, ['taskId']],
  ['submit_agent_output', 'submit-agent-output', 'deliverables', false,
    'Agent 提交任务成果摘要、构件与证据引用。提交后任务进入 review 待验收状态，不会自动标记完成。',
    { taskId: id('任务 ID。'), leaseId: id('当前领取的租约 ID。'), submissionId: text(80, '幂等提交编号。'), summary: text(16000, '成果摘要。'),
      targetAgentId: text(64, '提交 Agent ID。'),
      artifacts: { type: 'array', items: { type: 'object' } },
      evidenceRefs: { type: 'array', items: { type: 'object' } },
      conclusions: text(8000, '研究结论。'), limitations: text(8000, '局限性说明。'),
      deliverableId: id('可选：关联的成果包 ID。') }, ['taskId', 'summary']],
  ['review_agent_output', 'review-agent-output', 'deliverables', false,
    '验收审查已提交的 Agent 任务成果（approve/reject/request_changes）。通过后任务完成并自动解除后续依赖任务阻塞。',
    { taskId: id('任务 ID。'), decision: { enum: ['approve', 'reject', 'request_changes'] },
      notes: text(4000, '验收意见与依据。'),
      verifiedEvidence: { type: 'array', items: { type: 'object' } } }, ['taskId', 'decision']],
  ['list_models', 'list-models', 'models', true,
    '列出统一模型网关中已授权的模型、别名、能力标签、上下文限制、调用成本及本月剩余额度（不暴露明文 API Key）。',
    { scope: { enum: ['all', 'project', 'workspace', 'general'] }, projectId: id('scope=project 时指定项目 ID。') }, []],
  ['call_model', 'call-model', 'models', false,
    '调用已授权的模型。可传单问 prompt 或完整 messages，同一逻辑调用复用 requestId。确定性 seed 仅用于本机模型。',
    { scope: { enum: ['project', 'workspace', 'general'] }, projectId: id('scope=project 时必填。'),
      keyId: id('可选：模型密钥 ID。'), alias: text(100, '可选：模型别名或名称。'),
      requestId, prompt: text(16000, '单问正文，与 messages 二选一。'), ...localModelInputProperties,
      responseFormat: { enum: ['text', 'json'] }, maxRetries: { type: 'integer', minimum: 0, maximum: 3 } }, ['requestId']],
  ['inspect_project_original', 'inspect-original', 'originals', true,
    '只读查看项目内受管理科研原件的元数据、格式、页数/行数、数据来源分类（原始/处理后/AI生成/人工审核）及 SHA-256。',
    { projectId: id('项目 ID。'), id: recordId, revision, hash: digest }, ['projectId', 'id']],
  ['read_project_original', 'read-original', 'originals', true,
    '只读分块或按页码/行号读取项目内已授权科研原件正文（支持 PDF 页码、Markdown/TXT/CSV/JSON/Python/Office），并返回固定修订引用。',
    { projectId: id('项目 ID。'), id: recordId, revision, hash: digest,
      page: { type: 'integer', minimum: 1 }, offset: { type: 'integer', minimum: 0 },
      limit: { type: 'integer', minimum: 200, maximum: 16000 },
      lineStart: { type: 'integer', minimum: 1 }, lineEnd: { type: 'integer', minimum: 1 } }, ['projectId', 'id']],
  ['search_project_original', 'search-original', 'originals', true,
    '在指定项目科研原件内容中检索关键词，返回匹配页码/行号、上下文片段和标准科研引用。',
    { projectId: id('项目 ID。'), id: recordId, revision, hash: digest,
      query: text(200, '检索关键词。'), maxMatches: { type: 'integer', minimum: 1, maximum: 50 } }, ['projectId', 'id', 'query']],
  ['cite_project_original', 'cite-original', 'originals', true,
    '为项目原件生成绑定项目 ID、资料 ID、固定修订号、文件 SHA-256 及页码/行号的标准科研引用。',
    { projectId: id('项目 ID。'), id: recordId, revision, hash: digest,
      page: { type: 'integer', minimum: 1 }, lineStart: { type: 'integer', minimum: 1 },
      lineEnd: { type: 'integer', minimum: 1 } }, ['projectId', 'id']],
  ['submit_research_deliverable', 'submit-deliverable', 'deliverables', false,
    '封存并校验科研成果包（SHA-256 完整性校验、防重复提交、不覆盖正式数据），入库 WouldBag 并进入待验收队列。',
    { projectId: id('项目 ID。'), requestId, title: text(240, '成果标题。'), summary: text(16000, '成果摘要。'),
      stageId: text(80), workItemId: text(80), taskId: id('可选：关联 Agent 任务 ID。'), leaseId: id('当前领取的租约 ID。'),
      targetAgentId: text(64), expectedProjectRevision: revision,
      conclusions: text(8000), limitations: text(8000),
      dataOrigin: { enum: ['raw_data', 'processed_data', 'ai_generated', 'human_reviewed'] },
      artifacts: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'object' } },
      allowDuplicate: { type: 'boolean' } }, ['projectId', 'requestId', 'title', 'summary', 'artifacts']],
  ['register_acceptance_evidence', 'register-evidence', 'deliverables', false,
    '为项目、成果包或任务登记可追溯的验收证据。',
    { projectId: id('项目 ID。'), deliverableId: id('可选：成果包 ID。'), taskId: id('可选：任务 ID。'),
      workItemId: text(80), kind: text(60), title: text(240), description: text(8000),
      citation: { type: 'object' }, verificationStatus: { enum: ['pending', 'verified', 'failed'] } },
    ['projectId', 'title', 'description']],
  ['review_research_deliverable', 'review-deliverable', 'deliverables', false,
    '审查并验收科研成果包（通过后将对应产出记录标记为已验证，可选晋级正式知识并完成关联任务）。',
    { deliverableId: id('成果包 ID。'), decision: { enum: ['approve', 'reject'] },
      notes: text(4000), promoteRecord: { type: 'boolean' } }, ['deliverableId', 'decision']],
  ['list_research_versions', 'list-research-versions', 'read', true,
    '查询指定项目的研究阶段、封存研究版本及已提交成果包列表。',
    { projectId: id('项目 ID。') }, ['projectId']],
  ['list_hub_events', 'list-hub-events', 'read', true,
    '查询项目协作事件流（任务状态、Agent 离线、阻塞、待验收成果、额度不足、新证据等）。',
    { projectId: id('可选：按项目筛选。'), type: text(60, '可选：按事件类型筛选。'),
      unacknowledgedOnly: { type: 'boolean' }, limit: { type: 'integer', minimum: 1, maximum: 200 } }, []],
  ['acknowledge_hub_event', 'acknowledge-hub-event', 'write', false,
    '确认已读或已处理的项目协作事件。',
    { eventId: id('事件 ID。') }, ['eventId']],
  ['get_secure_storage_policy', 'secure-policy', 'read', true,
    '查询 WouldBag 统一安全存储策略（L0-L4 分级、逻辑目录映射、同步/导出边界与 7 项细分能力）。',
    {}, []],
  ['list_protected_files', 'secure-list', 'read', true,
    '列出受保护资料与加密文件元数据（支持按项目、安全等级或隔离区筛选，不返回明文内容）。',
    { projectId: id('可选：按项目筛选。'), securityLevel: { enum: ['L0', 'L1', 'L2', 'L3', 'L4'] },
      quarantinedOnly: { type: 'boolean' }, limit: { type: 'integer', minimum: 1, maximum: 200 } }, []],
  ['get_protected_file_metadata', 'secure-metadata', 'read', true,
    '查看指定受保护文件的安全等级、加密格式、密文 SHA-256、密钥引用 ID、同步与导出策略。',
    { fileId: id('受保护文件 ID。') }, ['fileId']],
  ['import_protected_file', 'secure-import', 'write', false,
    '导入受保护科研文件或外部已加密原件（默认 AES-256-GCM 认证加密；外部密文原样保留不擅自解密；疑似明文凭证自动隔离）。',
    { projectId: id('可选：关联项目 ID。'), name: text(220, '文件名。'),
      contentText: text(60000, '文本内容（与 contentBase64 二选一）。'),
      contentBase64: text(80000, 'Base64 内容（与 contentText 二选一）。'),
      alreadyEncrypted: { type: 'boolean', description: '是否为外部已加密原件（true 时原样保留密文）。' },
      expectedSha256: digest, securityLevel: { enum: ['L0', 'L1', 'L2', 'L3', 'L4'] },
      syncPolicy: { enum: ['normal', 'ciphertext_only', 'local_only', 'nas_only', 'no_cloud', 'protected_backup_only', 'never_ordinary'] },
      hideMetadata: { type: 'boolean' } }, ['name']],
  ['request_protected_file_access', 'secure-request-access', 'read', false,
    '为指定任务申请受保护文件的解密或密文访问授权（记录审计日志并等待所有者审核，Agent 不可自行批准）。',
    { fileId: id('受保护文件 ID。'), taskId: id('可选：关联任务 ID。'),
      capabilities: { type: 'array', items: { enum: ['view_metadata', 'read_ciphertext', 'decrypt_content', 'export_protected'] } },
      reason: text(300, '申请理由。') }, ['fileId']],
  ['read_protected_file', 'secure-read', 'originals', true,
    '在已获得显式文件授权的前提下，读取受保护文件密文或内存解密正文（L3 凭证与外部自带密文禁止向外部 Agent 解密）。',
    { fileId: id('受保护文件 ID。'), mode: { enum: ['ciphertext', 'decrypt'] }, taskId: id('可选：关联任务 ID。') }, ['fileId']],
  ['revoke_protected_file_access', 'secure-revoke-access', 'manage', false,
    '撤销受保护文件的访问授权（仅所有者会话可执行）。',
    { grantId: id('授权 ID。'), fileId: id('受保护文件 ID。'), agentId: text(64), reason: text(300) }, []],
  ['preview_secure_export', 'secure-export-preview', 'package', true,
    '预览项目安全导出清单，注明被自动排除的 L3 凭证、隔离区、密钥库及 SecureTemp 类别与数量（不泄露秘密值）。',
    { projectId: id('项目 ID。'), includeProtectedCiphertext: { type: 'boolean' } }, ['projectId']],
  ['get_secure_storage_audit', 'secure-audit', 'read', true,
    '查询安全存储审计日志（加密导入、拦截明文凭证、访问申请、解密与撤销记录，不含秘密值）。',
    { projectId: id('可选：按项目筛选。'), targetAgentId: text(64), limit: { type: 'integer', minimum: 1, maximum: 200 } }, []],
  ['get_secure_storage_health', 'secure-health', 'read', true,
    '查询安全存储健康状态（活跃密钥数、撤销密钥数、受保护文件数、隔离区数、SecureTemp 活跃临时副本数）。',
    {}, []],
];

export const desktopHubAction = 'windows-hub-tool';
export const desktopHubProtocol = 'hub-tools-v1';

export function desktopHubPayload(raw) {
  const definition = hubMcpTools.find(([name]) => name === raw?.tool);
  if (!definition) throw Error('不支持此 AI Collaboration Hub 操作。');
  const input = raw.arguments ?? {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('Hub 操作参数无效。');
  const fields = definition[5], required = definition[6];
  if (required.some(key => !Object.hasOwn(input, key)) || Object.keys(input).some(key => !Object.hasOwn(fields, key))) {
    throw Error('Hub 操作包含缺失或未识别字段。');
  }
  if (new TextEncoder().encode(JSON.stringify(input)).length > 108000) {
    throw Error('此请求超过批次容量，请分次提交。');
  }
  if (raw.tool === 'call_model') modelCallInput(input);
  return { tool: raw.tool, arguments: input };
}
