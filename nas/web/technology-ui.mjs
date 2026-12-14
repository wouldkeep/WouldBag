export function technicalWorkbook(view) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./importer/technology-export-worker.js', import.meta.url));
    const finish = (error, bytes) => {
      clearTimeout(timer);
      worker.terminate();
      if (error) reject(Error(error));
      else resolve(new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
    };
    const timer = setTimeout(() => finish('Excel 生成超时，请重试'), 30000);
    worker.onmessage = event => finish(event.data.error, event.data.bytes);
    worker.onerror = () => finish('Excel 组件未能加载');
    worker.postMessage(view);
  });
}

export async function showTechnology(options) {
  const { h, button, selectField, dialog, request, download, notice, projectId, scope, journal, openIdea } = options;
  const at = scope();
  const search = projectId ? '?' + new URLSearchParams({ projectId }) : '';
  const view = await request('/technical-evaluations' + search);
  if (scope() !== at) return;
  const report = h('p', { class: 'muted' }, view.summary.entities + ' 项技术，' + view.summary.overallScored + ' 项有总评',
    projectId ? ' · 当前项目 ' + projectId : '');
  const status = h('p', { role: 'status' });
  const head = ['技术与编号', '评分', '建议动作', '来源', '正式项目用途'];
  const outcomes={supported:'支持本次用途',rejected:'未支持本次用途',inconclusive:'证据不足'};
  const projectUsage = use => h('div', {}, h('p', {}, use.projectTitle + ' · ' + (use.roleLabel ?? '角色未登记') +
    (use.locked ? ' · 已锁定' : '')),
    use.validations.length ? h('details', {}, h('summary',{},use.validations.length+' 项验证'),
      ...use.validations.map(trial=>h('p',{},trial.purpose+' · '+(outcomes[trial.result?.outcome]??'待验证'),
        trial.result?.ref ? h('small',{},' · 固定证据 '+trial.result.ref.id+(trial.result.ref.revision?' r'+trial.result.ref.revision:'')) : null))) : null);
  const rows = view.rows.map(row => h('tr', {},
      h('th', { scope: 'row' }, button(row.technology.name, () => openIdea(row.entryId, row.revision)),
        h('div', { class: 'muted' }, row.technology.legacyIds.join('、') + ' · 修订 ' + row.revision),
        h('div', { class: 'muted' }, '版本 ' + (row.technology.version || '未记录'))),
      h('td', {}, projectId ? row.assessment?.score ?? '未评分' : row.technology.overallScore ?? '未评分'),
      h('td', {}, (projectId ? row.assessment?.action : row.technology.action) || '待补'),
      h('td', {}, String(row.technology.sources.length)),
      h('td', {}, ...(row.projectUses.length ? row.projectUses.map(projectUsage) : ['—']))));
  const table = h('table', { class: 'office-table' },
    h('thead', {}, h('tr', {}, ...head.map(value => h('th', { scope: 'col' }, value)))),
    h('tbody', {}, ...rows));
  const scroll = h('div', { class: 'office-view', tabindex: '0', 'aria-label': '技术评估明细' }, table);
  const exportButton = button('导出当前视图 Excel', async () => {
    exportButton.disabled = true;
    try {
      const file = await technicalWorkbook(view);
      if (scope() === at) {
        const saved = await download('WouldBag-技术评估-' + view.generatedAt.slice(0, 10) + '.xlsx', file);
        status.textContent = saved ? '已保存到 ' + saved : 'Excel 已导出';
      }
    } catch (error) { notice(error.message, true); }
    finally { exportButton.disabled = false; }
  });
  const input = h('input', { type: 'file', accept: 'application/json,.json', 'aria-label': '技术评估迁移清单' });
  const preview = h('div', {});
  input.onchange = async () => {
    preview.replaceChildren();
    try {
      const file = input.files[0];
      if (!file) return;
      if (file.size > 4 * 1024 * 1024) throw Error('迁移清单超过 4 MiB');
      const plan = JSON.parse(await file.text());
      if (scope() !== at || !input.isConnected) return;
      const result = await request('/technical-evaluations/preview', { method: 'POST', data: plan });
      if (scope() !== at || !input.isConnected) return;
      const apply = button('应用已核对的技术评估', async () => {
        if (scope() !== at || !preview.isConnected) return;
        apply.disabled = true;
        try {
          const receipt = await journal().send('/technical-evaluations/apply', 'POST',
            { ...plan, previewDigest: result.previewDigest });
          if (scope() !== at) return;
          notice('已核对 ' + receipt.records.length + ' 项技术评估');
          await showTechnology(options);
        } catch (error) {
          status.textContent = error.message + '。迁移清单仍保留。';
          apply.disabled = false;
        }
      }, 'primary');
      preview.replaceChildren(h('p', {}, '工作区 ' + result.context.workspaceId),
        h('ul', {}, ...result.changes.map(row => h('li', {}, row.technology.legacyIds.join('、') + ' · ' +
          row.title + ' · 修订 ' + row.baseRevision + (row.unchanged ? ' · 已一致' : ' · 预览更新')))), apply);
      status.textContent = '已预览 ' + result.changes.length + ' 条现有灵感。';
    } catch (error) { status.textContent = error.message; }
  };
  let mergeControls;
  if (!projectId && view.rows.length > 1) {
    const merged = h('div', { role: 'status' });
    const rows = new Map(view.rows.map(row => [row.entryId, row]));
    const select = { '': '请选择', ...Object.fromEntries(view.rows.map(row => [row.entryId,
      row.technology.name + ' · ' + row.technology.legacyIds.join('、')])) };
    const target = selectField('主记录', select, '');
    const source = selectField('补充来源的记录', select, '');
    const showMerge = button('核对合并', async () => {
      merged.replaceChildren();
      try {
        const main = rows.get(target.input.value), other = rows.get(source.input.value);
        if (!main || !other) throw Error('请选择两条技术记录');
        const body = { context: { workspaceId: view.workspaceId, recoveryGeneration: view.recoveryGeneration },
          targetId: main.entryId, targetRevision: main.revision, sourceId: other.entryId, sourceRevision: other.revision };
        const result = await request('/technical-evaluations/merge-preview', { method: 'POST', data: body });
        if (scope() !== at || !merged.isConnected) return;
        merged.replaceChildren(h('p', {}, '合并后保留 ' + result.technology.sources.length + ' 个来源。主记录评分 ' +
          (main.technology.overallScore ?? '未评分') + '，另一条评分 ' + (other.technology.overallScore ?? '未评分') + '。'),
        button(result.conflicts.length ? '沿用主记录评估并合并来源' : '合并来源', async () => {
          if (scope() !== at || !merged.isConnected) return;
          await journal().send('/technical-evaluations/merge', 'POST', { ...body,
            previewDigest: result.previewDigest, keepTargetAssessment: result.conflicts.length > 0 });
          if (scope() === at) await showTechnology(options);
        }, 'primary'));
      } catch (error) { merged.textContent = error.message; }
    });
    mergeControls = h('details', {}, h('summary', {}, '核对技术记录合并'), target.el, source.el, showMerge, merged);
  }
  dialog(projectId ? '项目适配评估' : '技术评估', report, exportButton, status, scroll,
    projectId ? null : h('details', {}, h('summary', {}, '预览旧表数据迁移'), input, preview), mergeControls);
}
