import { LIBRARY_HEADER_BYTES, libraryManifestLength, normalizeLibraryManifest } from './library-transfer-format.mjs';

const labels = { imported: '已入库', duplicate: '已有相同原件', failed: '失败' };

export function installLibraryImport({ h, button, dialog, invoke, request, canImport, isNativeLibrary, reload, storeRef }) {
  const call = (operation, args) => invoke('local_workspace', { operation, args });
  const receiptType = 'library-import-receipt';
  const receiptContent = receipt => {
    const imported = receipt.files.filter(file => file.status === 'imported').length;
    const duplicate = receipt.files.filter(file => file.status === 'duplicate').length;
    const failed = receipt.files.length - imported - duplicate;
    return h('section', { class: 'review-row' }, h('h3', {}, 'Library 入库回执'),
      h('p', {}, '入库 ' + imported + ' 项 · 已有 ' + duplicate + ' 项 · 失败 ' + failed + ' 项'),
      h('p', { class: 'muted' }, '资料包编号 ' + receipt.transferId),
      h('ul', {}, receipt.files.map(file => h('li', {}, file.name + ' · ' + (labels[file.status] ?? '未确认')))));
  };
  async function lastReceipt(projectId) {
    const record = await storeRef()?.get(receiptType, projectId);
    return record ? receiptContent(record) : h('p', { class: 'muted' }, '此设备尚无该项目的 Library 入库回执。');
  }
  function openLibraryImport(project) {
    if (!canImport()) throw Error('请连接资料库并打开目标项目。');
    const local = isNativeLibrary();
    const store = storeRef();
    const error = h('p', { role: 'alert', class: 'error' });
    const input = local ? null : h('input', { type: 'file', accept: '.wblibrary' });
    dialog('导入 Library 资料', h('p', {}, '目标项目 · ' + project.title),
      h('p', { class: 'muted' }, '选择 WouldBag 插件下载的 .wblibrary 资料包，预览文件清单后确认入库。'),
      input ? h('label', { class: 'field' }, '选择资料包', input) : null,
      error, button(local ? '选择资料包' : '预览资料包', async () => {
        error.textContent = '';
        try {
          const file = input?.files?.[0];
          let preview;
          if (local) preview = await call('library.files.pick', { projectId: project.id });
          else {
            if (!file?.name.toLowerCase().endsWith('.wblibrary')) throw Error('请选择 .wblibrary 资料包。');
            const length = libraryManifestLength(new Uint8Array(await file.slice(0, LIBRARY_HEADER_BYTES).arrayBuffer()));
            const end = LIBRARY_HEADER_BYTES + length;
            const manifest = normalizeLibraryManifest(JSON.parse(await file.slice(LIBRARY_HEADER_BYTES, end).text()));
            if (file.size !== end + manifest.files.reduce((sum, item) => sum + item.size, 0)) throw Error('资料包大小与清单不符。');
            preview = { projectTitle: project.title, manifest };
          }
          const status = h('p', { role: 'status', class: 'muted' });
          const commit = button('校验并导入副本', async () => {
            if (commit.disabled) return;
            commit.disabled = true;
            status.textContent = '正在校验原件并复制入库…';
            try {
              if (!canImport() || local !== isNativeLibrary()) throw Error('当前资料库已切换，请重新打开目标项目。');
              const result = local ? await call('library.files.commit', { projectId: project.id, ticket: preview.ticket }) :
                await request('/projects/' + encodeURIComponent(project.id) + '/library-bundle', {
                  method: 'POST', raw: file, timeout: 10 * 60 * 1000, headers: { 'Content-Type': 'application/octet-stream' },
                });
              let recorded = true;
              try {
                await store?.put(receiptType, project.id, {
                  transferId: result.transferId, files: result.files.map(({ name, status }) => ({ name, status })),
                });
              } catch { recorded = false; }
              dialog('导入结果', h('p', {}, '目标项目 · ' + preview.projectTitle), receiptContent(result),
                recorded ? null : h('p', { class: 'muted' }, '本次回执已显示，未能保存到设备的历史记录。'),
                button('返回目标项目', reload, 'secondary'));
            } catch (failure) {
              status.textContent = failure.message ?? String(failure);
              commit.disabled = false;
            }
          }, 'primary');
          dialog('预览 Library 资料包', h('strong', {}, preview.manifest.title),
            h('p', {}, '目标项目 · ' + preview.projectTitle),
            h('ul', {}, preview.manifest.files.map(file => h('li', {}, file.originalName + ' · ' + Math.ceil(file.size / 1024) + ' KB'))),
            status, h('div', { class: 'backlog-actions' }, commit));
        } catch (failure) { error.textContent = failure.message ?? String(failure); }
      }, 'primary'));
  }
  return Object.assign(openLibraryImport, { lastReceipt });
}
