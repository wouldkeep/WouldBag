export const modules = Object.freeze([
 ['desk','工作台与项目',6], ['files','资料：导入、查看、筛选与搜索',4],
 ['notes','笔记：创建、编辑与版本',5], ['tasks','任务：创建、归档与恢复',2],
 ['assistant','AI 助手：本机读取与确认',4], ['trust','信任与权限',2],
 ['backup','备份与恢复',3], ['manual','手册与 MCP 合成演练',2],
].map(([id,title,steps])=>Object.freeze({id,title,steps})));
export const first = modules[0].id;
export const phases = Object.freeze(['ready','paused','complete','skipped']);
export const example = Object.freeze({
 label:'合成示例｜样品记录演练',
 sheet:'示例资料 · 样品 A 与 B 的观察记录',
 note:'示例笔记 · 比较两组虚构读数',
 task:'示例任务 · 复核读数与下一步',
});
export function cursor(raw) {
 if(!raw || Array.isArray(raw) || Object.keys(raw).length!==3 || !phases.includes(raw.phase))return null;
 const m=modules.find(x=>x.id===raw.module);
 return m&&Number.isInteger(raw.step)&&raw.step>=0&&raw.step<m.steps?{phase:raw.phase,module:m.id,step:raw.step}:null;
}
