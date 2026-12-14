function displaySize(bytes) {
  if (bytes < 1024 * 1024) return Math.ceil(bytes / 1024) + ' KB';
  if (bytes < 1024 ** 3) return (bytes / 1024 ** 2).toFixed(1) + ' MB';
  return (bytes / 1024 ** 3).toFixed(2) + ' GB';
}

export function installProjectPackage({ h, button, dialog, closeDialog, invoke, notice, request, getBase, isNativeLibrary, canExport }) {
  const call = (operation, args) => invoke('local_workspace', { operation: 'project.package.' + operation, args });

  return async function openProjectPackage(projectId) {
    if (!canExport()) throw Error('请连接资料库并打开项目后导出。');
    if (!isNativeLibrary()) {
      const base = getBase();
      const endpoint = '/projects/' + encodeURIComponent(projectId) + '/package-';
      const preview = await request(endpoint + 'preview');
      const fromBrowser = location.origin === base;
      const link = h('a', { class: 'secondary', rel: 'noopener noreferrer',
        href: fromBrowser ? base + '/api/v1' + endpoint + 'download?' + new URLSearchParams({revision:String(preview.project.revision),...(preview.snapshot?{snapshot:preview.snapshot}:{})}) : base + '/',
        ...(fromBrowser ? { download: '' } : { target: '_blank' }),
      }, fromBrowser ? '下载 ZIP' : '打开 NAS 网页下载');
      dialog('打包项目 ZIP', h('strong', {}, preview.project.title),
        h('p', {}, preview.recordCount + ' 份资料修订 · ' + preview.originalCount + ' 个原件 · 预计 ' + displaySize(preview.bytes)),
        preview.subprojectCount ? h('p', {}, '包含 '+preview.subprojectCount+' 个下级项目及其关联资料。') : null,
        preview.issueCount ? h('p', { class: 'error' }, preview.issueCount + ' 项不可用，详情随 ZIP 导出。') : null,
        !fromBrowser ? h('p', { class: 'muted' }, '在 NAS 网页登录后，打开同一项目并选择「打包项目 ZIP」。') : null,
        h('div', { class: 'backlog-actions' }, button('关闭', closeDialog, 'quiet'), button('重新预览',()=>openProjectPackage(projectId),'secondary'),link));
      return;
    }
    const preview = await call('preview', { projectId });
    const status = h('p', { class: 'muted', role: 'status' });
    const progress = h('progress', { max: Math.max(1, preview.originalBytes), value: 0, 'aria-label': '已打包的原件' });
    progress.hidden = true;
    const path = h('input', { type: 'text', readonly: '', 'aria-label': '项目 ZIP 保存路径' });
    const saved = h('label', { class: 'field' }, '保存路径', path);
    saved.hidden = true;
    const cancel = button('取消打包', async () => {
      await call('cancel', { id: preview.id });
      cancel.disabled = true;
      status.textContent = '正在取消打包…';
    }, 'secondary');
    cancel.setAttribute('data-dialog-interrupt', '');
    cancel.hidden = true;
    let restart=false;
    const begin = button('导出 ZIP', async () => {
      if(restart)return openProjectPackage(projectId);
      begin.disabled = true;
      status.textContent = '正在准备 ZIP…';
      try {
        let job = await call('start', { id: preview.id });
        progress.hidden = false;
        cancel.hidden = false;
        while (job.state === 'writing') {
          progress.value = job.copied;
          status.textContent = '已写入原件 ' + displaySize(job.copied) + ' / ' + displaySize(job.total);
          await new Promise(resolve => setTimeout(resolve, 500));
          job = await call('status', { id: preview.id });
        }
        if (job.state === 'finished') {
          progress.value = progress.max;
          path.value = job.path;
          saved.hidden = false;
          status.textContent = '项目 ZIP 已保存。';
          notice(status.textContent);
        } else {
          status.textContent = job.state === 'cancelled' ? '已取消打包。' : job.message;
          restart=true;
        }
      } catch (error) {
        status.textContent = error.message ?? String(error);
        restart=true;
      } finally {
        cancel.hidden = true;
        if(restart){begin.textContent='重新预览';begin.disabled=false;}
      }
    }, 'primary');

    dialog('打包项目 ZIP', h('strong', {}, preview.project.title),
      h('p', {}, '项目及关联资料共 ' + preview.recordCount + ' 份修订，库内原件 ' + preview.originalCount + ' 个。预计 ' + displaySize(preview.bytes) + '。'),
      preview.subprojectCount ? h('p', {}, '包含 '+preview.subprojectCount+' 个下级项目及其关联资料。') : null,
      h('p', { class: 'muted' }, '包内包含项目说明、关联资料、研究版本和导出清单。打包时请保持 WouldBag 运行。'),
      preview.externalCount ? h('p', { class: 'muted' }, preview.externalCount + ' 条仅存网址的资料会写入清单。') : null,
      preview.issueCount ? h('p', { class: 'error' }, preview.issueCount + ' 项原件或引用不可用。包内会附缺失清单。') : null,
      status, progress, saved, h('div', { class: 'backlog-actions' }, button('关闭', closeDialog, 'quiet'), cancel, begin));
  };
}
