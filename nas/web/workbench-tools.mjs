
export const trustModes = Object.freeze({
  minimal: { label: '最小权限（推荐）', description: '仅本机助手可读所选项目；管理写入和其他模型均关闭。' },
  allowlist: { label: '仅名单受信', description: '由管理员逐个授权模型；不自动授权新模型。' },
  high: { label: '高信任', description: '已验证且有项目授权的现有和新模型，本机工作区内默认可读写常规条目。所有写入仍需逐次确认。' },
});
export const tools = Object.freeze({
  search: { label:'搜索项目内资料', inputs:['query'] },
  read: { label:'读取资料', inputs:['target'] },
  project: { label:'新建私密项目', inputs:['title','text'] },
  note: { label:'新建笔记', inputs:['title','text'] },
  resource: { label:'登记资料（只登记文字和来源）', inputs:['title','text','url'] },
  update: { label:'更新标题或正文', inputs:['target','title','text'] },
  tag: { label:'添加标签', inputs:['target','tag'] },
  archive: { label:'归档资料（可恢复）', inputs:['target'] },
  restore: { label:'恢复已归档资料', inputs:['target'] },
  tasks: { label:'查看项目任务', inputs:[] },
  task: { label:'新建任务', inputs:['title','text'] },
  taskUpdate: { label:'更新任务', inputs:['target','title','text','state'] },
  taskArchive: { label:'归档任务（可恢复）', inputs:['target'] },
  taskRestore: { label:'恢复已归档任务', inputs:['target'] },
});
export const readTools = Object.freeze(['search','read','tasks']);
export const taskStates = Object.freeze({todo:'待开始',doing:'进行中',review:'待验收',blocked:'受阻'});
export const offlineModel = 'offline';
export const fields = Object.freeze({
  query:{label:'搜索词', limit:160},
  target:{label:'目标名称或编号（完整匹配）', limit:240},
  title:{label:'标题',limit:240},
  text:{label:'正文 / 任务说明',limit:4000},
  url:{label:'来源网址（可选，不会访问）',limit:2048},
  tag:{label:'标签',limit:80},
  state:{label:'任务状态',limit:16},
});
