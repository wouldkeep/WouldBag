const terminal = {
  CRATE_CANCELLED: '导出已取消。',
  CRATE_INTERRUPTED: '上次导出中断，未保存 ZIP。',
  CRATE_PREVIEW_CHANGED: '预览或权限已变化，请重新预览。',
  CRATE_PRIVATE_CONFIRMATION_REQUIRED: 'L1 资料尚未获得本次分享确认。',
  CRATE_PROTECTED: '资料政策禁止对外导出。',
  SOURCE_OBJECT_MISSING: '固定原件缺失。',
  SOURCE_OBJECT_CORRUPT: '固定原件未通过 SHA-256 校验。',
  SOURCE_OBJECT_UNSAFE: '固定原件路径或类型不安全。',
  UNAUTHORIZED: '会话已失效。',
  ENOSPC: '磁盘空间不足。',
};

export function installROCrate({ h, button, field, dialog, request }) {
  return function openExport(version, identity) {
    const { id, projectId, revision, manifestHash: manifestSha256 } = version;
    const { workspaceId, recoveryGeneration } = identity;
    const endpoint = '/research-versions/' + id + '/ro-crate';
    const now = new Date();
    const date = field('分享日期', [now.getFullYear(), now.getMonth() + 1, now.getDate()]
      .map(value => String(value).padStart(2, '0')).join('-'));
    date.input.type = 'date';
    const license = h('select', {},
      h('option', { value: 'restricted' }, '保留权利，仅按已有授权使用'),
      h('option', { value: 'CC0-1.0' }, 'CC0 1.0'),
      h('option', { value: 'CC-BY-4.0' }, 'CC BY 4.0'));
    const privateFiles = h('input', { type: 'checkbox' });
    const previewStatus = h('p', { role: 'status' });
    const previewButton = button('生成预览', async () => {
      previewButton.disabled = true;
      previewStatus.textContent = '正在核对固定修订、分享权限及原件 SHA-256…';
      try {
        const preview = await request(endpoint + '/preview', {
          method: 'POST',
          data: {
            pin: { projectId, workspaceId, recoveryGeneration, revision, manifestSha256 },
            release: { mode: 'local-zip', datePublished: date.input.value, license: license.value, allowPrivate: privateFiles.checked },
          },
        });
        if (previewStatus.isConnected) confirmPreview(preview);
      } catch (error) {
        previewStatus.textContent = error.message;
      } finally {
        previewButton.disabled = false;
      }
    }, 'primary');
    dialog('导出 RO-Crate', h('p', {}, version.name + ' · 修订 ' + revision), date.el,
      h('label', { class: 'field' }, '使用许可', license),
      h('label', {}, privateFiles, '本次允许具备分享授权的 L1 资料'),
      previewStatus, previewButton);

    function confirmPreview(preview) {
      const job = endpoint + '/' + preview.id;
      const status = h('p', { role: 'status' });
      const confirmed = h('input', { type: 'checkbox' });
      const location = h('input', { type: 'text', readonly: '', 'aria-label': 'RO-Crate ZIP 保存路径' });
      const saved = h('div', {}, h('label', { class: 'field' }, '保存路径', location));
      saved.hidden = true;
      let running = false;
      const cancel = button('取消导出', async () => {
        cancel.disabled = true;
        await request(job + '/cancel', { method: 'POST', data: {} });
      });
      cancel.setAttribute('data-dialog-interrupt', '');
      cancel.hidden = true;
      const start = button('导出 ZIP', async () => {
        if (!confirmed.checked || running) return;
        running = true;
        start.disabled = true;
        status.textContent = '正在创建 ZIP…';
        try {
          let receipt = await request(job + '/start', { method: 'POST', data: { digest: preview.digest, reviewed: true } });
          cancel.hidden = receipt.state !== 'writing';
          while (receipt.state === 'writing' && status.isConnected) {
            status.textContent = '已写入 ' + receipt.copied.toLocaleString() + ' 字节';
            await new Promise(resolve => setTimeout(resolve, 250));
            receipt = await request(job);
          }
          if (receipt.state === 'finished') {
            location.value = receipt.path;
            saved.hidden = false;
            status.textContent = 'ZIP 已保存。SHA-256 ' + receipt.sha256;
          } else if (receipt.state !== 'writing') {
            status.textContent = (terminal[receipt.reason] ?? '未完成导出。') + ' ' + receipt.reason;
          }
        } catch (error) {
          status.textContent = error.message;
          running = false;
          start.disabled = !confirmed.checked;
        } finally {
          cancel.hidden = true;
        }
      }, 'primary');
      start.disabled = true;
      confirmed.addEventListener('change', () => { start.disabled = !confirmed.checked || running; });
      const inventory = h('details', { open: '' }, h('summary', {}, '文件清单 · ' + preview.files.length + ' 项'),
        h('ul', {}, preview.files.map(file => h('li', {}, file.path + ' · ' + file.size.toLocaleString() + ' B'))));
      const metadata = h('details', {}, h('summary', {}, '拟导出元数据与 SHA-256'),
        h('pre', {}, JSON.stringify(preview.metadata, null, 2)));
      dialog('核对 RO-Crate 预览', h('p', {}, preview.version.name + ' · 修订 ' + preview.revision),
        h('p', {}, '回执编号 ' + preview.id), inventory, metadata,
        h('label', {}, confirmed, '我已核对实际文件、元数据与本次分享权利'),
        status, saved, h('div', { class: 'backlog-actions' }, cancel, start));
    }
  };
}
