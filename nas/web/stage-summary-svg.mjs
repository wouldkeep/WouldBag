import { backlogProgress } from './backlog-model.mjs';

const escape = value => String(value).replace(/[&<>"']/g, character =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[character]);
const labels = { done:'已验收', review:'待核验', doing:'进行中', blocked:'受阻', todo:'待办' };
const crop = (value, limit) => Array.from(value).length > limit ? Array.from(value).slice(0, limit - 1).join('') + '…' : value;

export function stageSummarySVG(snapshot, stageId) {
  const stage = snapshot.plan.stages.find(node => node.id === stageId);
  if (!stage) throw Error('请选择一个在用阶段');
  const progress = backlogProgress(snapshot.plan);
  const tasks = progress.leaves(stage);
  const height = 172 + Math.max(tasks.length, 1) * 52;
  const heading = crop(stage.title, 36);
  const line = (x, y, value, extra = '') => '<text x="' + x + '" y="' + y + '"' + extra + '>' + escape(value) + '</text>';
  const meta = { ...snapshot.context, projectId: snapshot.projectId, projectRevision: snapshot.revision, stageId,
    tasks: tasks.map(task => ({ id: task.id, executionState: task.state, acceptanceState: progress.status(task),
      inputs: task.inputs.flatMap(row => row.ref ? [row.ref] : []), evidence: task.acceptance.flatMap(row => row.ref ? [row.ref] : []) })) };
  const { done, total } = progress.count([stage]);
  return '<svg xmlns="http://www.w3.org/2000/svg" width="1050" height="' + height + '" viewBox="0 0 1050 ' + height +
    '" role="img" aria-labelledby="title desc"><title id="title">' + escape(stage.title) +
    '</title><desc id="desc">' + escape(snapshot.title + '，阶段修订 ' + snapshot.revision) +
    '</desc><metadata>' + escape(JSON.stringify(meta)) + '</metadata><rect width="1050" height="' + height +
    '" fill="#f4f6f8"/><g font-family="system-ui, Microsoft YaHei, sans-serif" font-size="16" fill="#223548">' +
    line(32, 40, crop(snapshot.title, 42) + ' · 项目修订 ' + snapshot.revision) +
    line(32, 82, heading, ' font-size="29" font-weight="700"') +
    line(32, 117, total ? done + ' / ' + total + ' 项已验收' : '本阶段未登记验收任务') +
    line(32, 143, '工作区 ' + snapshot.context.workspaceId + ' · 阶段 ' + stage.id, ' font-size="12"') +
    tasks.map((task, index) => {
      const y = 157 + index * 52;
      const sourceCount = [...task.inputs,...task.acceptance].filter(row => row.ref).length;
      return '<g><title>' + escape(task.title) + '</title><rect x="24" y="' + y +
        '" width="1002" height="43" rx="5" fill="' + (index % 2 ? '#e9edf2' : '#ffffff') + '"/>' +
        line(32, y + 18, crop(task.title, 46)) + line(32, y + 35, task.id, ' font-size="11"') +
        line(790, y + 26, labels[progress.status(task)] + ' · ' + sourceCount + ' 条固定引用') + '</g>';
    }).join('') + '</g></svg>';
}
