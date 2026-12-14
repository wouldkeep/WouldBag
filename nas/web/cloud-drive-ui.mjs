const providers = {
  baidu: { label:'百度网盘', guide:'在百度网盘客户端开启「同步空间」，选择它显示的本地同步文件夹。' },
  onedrive: { label:'OneDrive', guide:'选择文件资源管理器中的 OneDrive 文件夹或其中已同步的子文件夹。' },
};

function sizeText(bytes) {
  if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(2) + ' GiB';
  return (bytes / 1024 ** 2).toFixed(1) + ' MiB';
}

const dateText = value => new Date(value).toLocaleString();

export function installCloudDriveUi({ h, button, dialog, notice, invoke, canUse, openExisting }) {
  const call = (name, args = {}) => invoke('local_workspace', { operation:'cloud.drive.' + name, args });
  return async function openCloudDrive() {
    if (!canUse()) throw Error('请先打开 Windows 本地资料库。');
    const pane = h('div');
    const content = h('div');
    let selected = 'baidu', picture, timer, renderId = 0;
    const tab = name => button(providers[name].label, () => {
      selected = name;
      render(choice());
    }, 'secondary');
    const tabs = Object.fromEntries(Object.keys(providers).map(name => [name,tab(name)]));
    const heading = h('p', { class:'muted' }, '把当前资料库的版本写入已同步的文件夹。云端上传和下载进度可在对应网盘客户端查看。');
    pane.append(heading, h('div', { class:'backlog-actions' }, ...Object.values(tabs)), content);
    dialog('云盘同步', pane);

    function choice() {
      return picture?.providers.find(row => row.provider === selected);
    }

    async function refresh() {
      clearTimeout(timer);
      try {
        const snapshot = await call('status');
        if (!pane.isConnected) return;
        const active = snapshot.job?.state === 'running';
        picture = snapshot;
        render(choice());
        if (active) timer = setTimeout(refresh, 1400);
      } catch (error) {
        if (pane.isConnected) content.replaceChildren(h('p', { class:'error', role:'alert' }, typeof error === 'string' ? error : error.message));
      }
    }

    function render(config) {
      const generation = ++renderId;
      const provider = selected;
      const details = providers[provider];
      const job = picture?.job;
      const busy = job?.state === 'running';
      const versions = h('div', { class:'cloud-version-list' });
      const localPath = h('p', { class:'muted' }, config?.folder || '尚未选择同步文件夹。');
      const confirmRestore = h('div');
      for (const [name,element] of Object.entries(tabs)) element.setAttribute('aria-pressed',String(name === provider));

      const select = button('选择同步文件夹', async () => {
        await call('choose', { provider });
        await refresh();
      }, 'secondary');
      select.disabled = busy;
      const publish = button('同步当前资料库', async () => {
        await call('publish', { provider });
        await refresh();
      }, 'primary');
      publish.disabled = busy || !config?.folder;
      const auto = h('input', { type:'checkbox' });
      auto.checked = Boolean(config?.auto);
      auto.disabled = !config?.folder;
      auto.addEventListener('change', async () => {
        auto.disabled = true;
        try { await call('auto', { provider, enabled:auto.checked }); await refresh(); }
        catch (error) {
          auto.checked = !auto.checked;
          notice(typeof error === 'string' ? error : error.message, true);
          auto.disabled = false;
        }
      });

      const progress = h('div', { role:'status', 'aria-live':'polite' });
      if (job) {
        const place = providers[job.provider].label;
        if (job.state === 'running') progress.append(h('p', {}, place + '正在处理，已核对 ' + job.processed + ' 个文件。'));
        if (job.state === 'failed') progress.append(h('p', { class:'error' }, place + '未完成。' + (job.error || '请稍后重试。')));
        if (job.state === 'completed' && job.action === 'publish') {
          progress.append(h('p', {}, place + '同步文件夹已写入。新增 ' + job.result.newFiles + ' 个文件，复用 ' + job.result.reusedFiles + ' 个。'));
        }
        if (job.state === 'completed' && job.action === 'restore') {
          progress.append(h('p', {}, '已验证并恢复为一份新资料库。'), h('p', { class:'muted' }, job.result.path),
            button('查看并打开恢复库', async () => openExisting(await call('openRestored', {jobId:job.id})), 'secondary'));
        }
      }
      content.replaceChildren(h('section', { class:'review-row' }, h('h3', {}, details.label), h('p', {}, details.guide), localPath,
          config?.lastPublished ? h('p', { class:'muted' }, '上次写入同步文件夹 ' + dateText(config.lastPublished)) : null,
          h('label', { class:'check' }, auto, 'WouldBag 运行时每 6 小时自动同步当前资料库'),
          h('div', { class:'backlog-actions' }, select, publish)),
        progress, h('h3', {}, '云盘版本'), versions, confirmRestore);
      if (!config?.folder) { versions.textContent = '选择文件夹后可查看其中的资料库备份。'; return; }
      if (busy) { versions.textContent = '本次操作完成后可查看版本。'; return; }
      versions.textContent = '正在读取本机已同步的版本…';
      call('list', { provider }).then(rows => {
        if (renderId !== generation || !versions.isConnected) return;
        if (!rows.length) { versions.textContent = '此文件夹还没有资料库备份。'; return; }
        const count = 12;
        let shown = count;
        function showRows() {
          versions.replaceChildren(...rows.slice(0,shown).map(row =>
            h('div', { class:'review-row' }, h('strong', {}, dateText(row.createdAt)),
              button('预览并恢复', async () => {
                const preview = await call('preview', { provider, name:row.name });
                if (renderId !== generation || !confirmRestore.isConnected) return;
                const restore = button('恢复到新资料库', async () => {
                  await call('restore', { provider, name:row.name });
                  await refresh();
                }, 'primary');
                restore.disabled = busy;
                confirmRestore.replaceChildren(h('section', { class:'review-row' },
                  h('h3', {}, '恢复 ' + dateText(preview.createdAt) + ' 的备份'),
                  h('p', {}, (preview.sameLibrary ? '当前资料库的快照' : '另一个资料库的快照') + ' · ' +
                    preview.fileCount + ' 个文件 · ' + sizeText(preview.bytes)),
                  h('p', { class:'muted' }, '将校验文件并创建独立的本地库。完成后可以预览，再决定是否打开。'),
                  restore, button('取消恢复', () => confirmRestore.replaceChildren(), 'quiet')));
                restore.focus();
              }, 'secondary'))));
          if (shown < rows.length) versions.append(button('显示较早版本', () => { shown += count; showRows(); }, 'quiet'));
        }
        showRows();
      }).catch(error => {
        if (versions.isConnected) versions.textContent = typeof error === 'string' ? error : error.message;
      });
    }
    await refresh();
  };
}
