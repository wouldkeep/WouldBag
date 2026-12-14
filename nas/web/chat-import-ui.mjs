export function installChatImport({ h, button, selectField, dialog, projects, currentProject, canImport,
  openPlan, openReceipts, openLibrary, newProject, openChat, installCodex, cloudPlan, canUseCloudPlan, refreshProjects }) {
  async function showCloudPlans() {
    if (!canImport()) throw Error('请在 Windows 本地库中审核云端草稿。');
    const { drafts } = await cloudPlan('list');
    const feedback = h('div', { role: 'status', 'aria-live': 'polite' });
    const selected = new Set();
    const inputs = [];
    const apply = button('审核并应用所选草稿', async () => {
      apply.disabled = true;
      for (const input of inputs) input.disabled = true;
      feedback.textContent = '正在提交到 Windows 本地库…';
      try {
        const { applications } = await cloudPlan('apply', { draftIds: [...selected], confirmed: true });
        const render = () => feedback.replaceChildren(h('ul', {}, ...applications.map(row => {
          const result = row.result?.data;
          const text = row.status === 'completed' || row.status === 'applied' ? '已立项' :
            row.status === 'queued' ? '后台待处理' : row.result?.message || row.message || '请核对应用结果';
          return h('li', {}, row.title || row.draftId, ' · ', text,
            result?.revision ? ' · 修订 ' + result.revision : '');
        })));
        render();
        for (let check = 0; check < 12 && feedback.isConnected; check++) {
          const operationIds = applications.filter(row => row.status === 'queued' && row.operationId).map(row => row.operationId);
          if (!operationIds.length) break;
          await new Promise(resolve => setTimeout(resolve, 2000));
          if (!feedback.isConnected) break;
          const update = await cloudPlan('status', { operationIds });
          for (const item of update.applications) {
            const row = applications.find(application => application.operationId === item.operationId);
            if (row) Object.assign(row, item);
          }
          render();
        }
        if (applications.some(row => row.status === 'completed')) await refreshProjects?.();
      } catch (error) {
        feedback.textContent = typeof error === 'string' ? error : error.message;
      } finally {
        for (const input of inputs) input.disabled = false;
        apply.disabled = selected.size === 0;
      }
    }, 'primary');
    apply.disabled = true;
    const rows = drafts.map(draft => {
      const check = h('input', { type: 'checkbox' });
      inputs.push(check);
      check.onchange = () => {
        if (check.checked && selected.size >= 8) {
          check.checked = false;
          feedback.textContent = '每批最多应用 8 份草稿。';
          return;
        }
        if (check.checked) selected.add(draft.id);
        else selected.delete(draft.id);
        apply.disabled = selected.size === 0;
      };
      return h('section', { class: 'review-row' },
        h('label', { class: 'check' }, check, h('strong', {}, draft.title)),
        h('p', { class: 'muted' }, draft.summary));
    });
    dialog('云端立项草稿', h('p', {}, '目标资料库 · Windows 本地库'),
      ...(rows.length ? [...rows, apply, feedback] : [h('p', {}, '没有待审核的云端立项草稿。')]));
  }

  return function showChatImport() {
    const available = projects();
    const choices = Object.fromEntries(available.map(project => [project.id, project.title]));
    const target = selectField('目标项目', { '': '请选择目标项目', ...choices }, currentProject() || '');
    const section = (title, detail, action) => h('section', { class: 'review-row' }, h('h3', {}, title),
      h('p', { class: 'muted' }, detail), action);
    const withProject = handler => async () => {
      if (!canImport()) throw Error('请在可编辑的资料库里打开此功能。');
      const project = projects().find(item => item.id === target.input.value);
      if (!project) { target.input.focus(); throw Error('先选择目标项目，或新建一个项目。'); }
      await handler(project);
    };
    const connect = h('details', { class: 'review-row' }, h('summary', {}, '在 ChatGPT 中核对连接'),
      h('p', {}, '连接已获授权的 WouldBag 应用后，在 Chat 中请它列出 WouldBag 资料库。核对库名称和在线状态，再生成计划或暂存所选文件。'),
      openChat ? button('打开 ChatGPT', openChat, 'secondary') : null,
      installCodex ? h('p', { class: 'muted' }, 'Codex 本机插件可访问已授权的 Windows 项目。ChatGPT 网页使用另行连接的远程应用。') : null,
      installCodex ? button('安装 Codex 本机插件', installCodex, 'secondary') : null);
    dialog('从 ChatGPT 导入',
      cloudPlan && canUseCloudPlan() ? button('云端立项草稿', showCloudPlans, 'primary') : null,
      h('p', {}, '导入本机计划文件或资料包时，请先选择目标项目。'),
      target.el, canImport() ? button('新建项目', newProject, 'quiet') : null,
      h('div', { class: 'handoff-import-options' },
        section('项目计划', '选文件或粘贴计划，预览改动后提交。提交后显示待审核，通过审核才会写入正式项目。',
          button('选择或粘贴计划', withProject(openPlan), 'primary')),
        section('Library 原件', '选择从 Chat 下载的 .wblibrary 文件。核对清单并确认后，回执会逐个显示原件结果。',
          button('导入 Library 资料包', withProject(openLibrary), 'secondary')),
        section('确认导入结果', '按目标项目查看计划的审核状态和最近的 Library 入库回执。',
          button('查看导入回执', withProject(openReceipts), 'secondary'))),
      connect);
  };
}
