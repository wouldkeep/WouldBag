import { ClientStore } from './storage.mjs';
import { backlogChanges, indexBacklog, newBacklogNode, nodeLabels } from './backlog-model.mjs';
import { appendBacklogItems, freshBacklogCopy, itemPath, moveBacklogItem, parentOptions, restoreBacklogItem } from './backlog-structure.mjs';
import { backlogCsv, backlogMarkdown } from './backlog-report.mjs';
import { CHAT_PLAN_FORMAT, normalizeChatPacket } from './chat-plan-packet.mjs';

const draftType = 'backlog-draft';
const templateType = 'backlog-template';

export function createBacklogTools({
  h, button, dialog, closeDialog, request, download, notice, getSnapshot, getStageId, isCurrent, path, commit, resumeDraft, openProjectPackage, openMcpImportSettings, showMcpImportSettings, openLibraryImport, openPlanImport, showNasBridge,
}) {
  const stores = new Map();
  function store(anchor, projectScoped) {
    const { workspaceId, recoveryGeneration } = anchor.context;
    const namespace = JSON.stringify(['project-backlog', workspaceId, recoveryGeneration, projectScoped ? anchor.projectId : 'templates']);
    if (!stores.has(namespace)) stores.set(namespace, new ClientStore(namespace));
    return stores.get(namespace);
  }
  function draftAccess(anchor, key) {
    const local = store(anchor, true);
    return {
      get: () => local.get(draftType, key),
      put: value => local.put(draftType, key, value),
      clear: () => local.remove(draftType, key),
    };
  }

  const text = content => h('p', { class: 'backlog-muted' }, content);
  const field = (label, input) => h('label', { class: 'field' }, label, input);
  const options = items => items.map(({ id, title }) => h('option', { value: id }, title));
  const back = action => button('返回', action, 'secondary');

  function form(title, content, label, submit, goBack) {
    const error = h('p', { class: 'error', role: 'alert' });
    const save = button(label, async () => {
      if (save.disabled) return;
      save.disabled = true;
      error.textContent = '';
      try {
        await submit();
      } catch (failure) {
        error.textContent = failure.message || '操作未完成。';
      } finally {
        save.disabled = false;
      }
    }, 'primary');
    dialog(title, ...content, h('div', { class: 'backlog-actions' }, error, back(goBack), save));
  }

  function destination(select, plan, kind, preferred, movingId) {
    const parents = parentOptions(plan, kind, movingId);
    select.replaceChildren(...options(parents.length ? parents : [{ id: '', title: '暂无可用的上级工作项' }]));
    if (parents.some(item => item.id === preferred)) select.value = preferred;
    select.disabled = parents.length <= 1;
  }

  function itemActions(id) {
    const anchor = getSnapshot();
    const index = indexBacklog(anchor.plan);
    const entry = index.get(id);
    if (!entry) throw Error('此工作项已不存在。');
    dialog('工作项操作', text(itemPath(index, id)),
      h('div', { class: 'backlog-tool-list' },
        button('调整位置', () => editPosition(anchor, index, entry), 'secondary'),
        button('复制此项', () => insertCopy(anchor, entry.node, '复制工作项', entry.parent?.id, () => itemActions(id)), 'secondary'),
        button('存为模板', () => saveTemplate(anchor, entry.node), 'secondary')));
  }

  function editPosition(anchor, index, { node, parent }) {
    const parentId = parent?.id ?? '';
    const target = h('select', {});
    const order = h('select', {});
    destination(target, anchor.plan, node.kind, parentId, node.id);
    function refreshOrder() {
      const selected = index.get(target.value)?.node;
      const siblings = (selected?.children ?? anchor.plan.stages).filter(item => item.id !== node.id);
      order.replaceChildren(...options([...siblings.map(item => ({ id: item.id, title: '放在「' + item.title + '」之前' })),
        { id: '', title: '放在末尾' }]));
      if (target.value === parentId) {
        const origin = parent?.children ?? anchor.plan.stages;
        order.value = origin[origin.indexOf(node) + 1]?.id ?? '';
      }
    }
    refreshOrder();
    target.addEventListener('change', refreshOrder);
    form('调整位置', [text(node.title), field('目标位置', target), field('同级顺序', order)],
      '保存位置', async () => {
        const next = moveBacklogItem(anchor.plan, node.id, target.value, order.value);
        await commit(anchor, next, node.id, '工作项位置已更新。');
      }, () => itemActions(node.id));
  }

  function insertCopy(anchor, node, title, preferred, goBack) {
    const name = h('input', { type: 'text', maxlength: 240, value: node.title.slice(0, 237) + (title === '复制工作项' ? ' 副本' : '') });
    const target = h('select', {});
    destination(target, anchor.plan, node.kind, preferred);
    form(title, [field('名称', name), field('添加到', target),
      text('沿用结构、清单和判据。新工作项的进度和验收从头开始。')],
    '添加到项目', async () => {
      const copy = freshBacklogCopy(node);
      copy.title = name.value;
      const next = appendBacklogItems(anchor.plan, target.value, [copy]);
      await commit(anchor, next, copy.id, '已添加「' + copy.title.trim() + '」。');
    }, goBack);
  }

  function bulkAdd() {
    const anchor = getSnapshot();
    const suggested = getStageId();
    const kind = h('select', {}, ...options(Object.entries(nodeLabels).map(([id, title]) => ({ id, title }))));
    const target = h('select', {});
    const titles = h('textarea', { rows: 8, placeholder: '每行一个名称' });
    kind.value = parentOptions(anchor.plan, 'task').length ? 'task' : suggested ? 'branch' : 'stage';
    function selectTarget() {
      const index = indexBacklog(anchor.plan);
      const preferred = kind.value === 'task' ? index.get(suggested)?.node.children[0]?.id : suggested;
      destination(target, anchor.plan, kind.value, preferred);
    }
    selectTarget();
    kind.addEventListener('change', selectTarget);
    form('批量新增工作项', [field('工作项类型', kind), field('添加到', target), field('名称清单（每行一项）', titles)],
      '批量添加', async () => {
        const lines = titles.value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
        if (lines.length > 600) throw Error('工作项数量超过单项目限制。');
        const nodes = lines.map(title => ({ ...newBacklogNode(kind.value, crypto.randomUUID()), title }));
        const next = appendBacklogItems(anchor.plan, target.value, nodes);
        await commit(anchor, next, nodes[0].id, '已添加 ' + nodes.length + ' 个工作项。');
      }, menu);
  }

  function saveTemplate(anchor, node) {
    const name = h('input', { type: 'text', maxlength: 120, value: node.title.slice(0, 120) });
    form('存为工作项模板', [field('模板名称', name), text('模板可在当前资料库的项目中重复使用。')],
      '保存模板', async () => {
        const label = name.value.trim();
        if (!label) throw Error('请填写模板名称。');
        const local = store(anchor, false);
        const rows = await local.list(templateType);
        if (rows.some(({ value }) => value.name === label)) throw Error('已有同名模板，请更换名称。');
        await local.put(templateType, crypto.randomUUID(), { name: label, node: freshBacklogCopy(node) });
        closeDialog();
        notice('工作项模板已保存。');
      }, () => itemActions(node.id));
  }

  async function templates() {
    const anchor = getSnapshot();
    const local = store(anchor, false);
    const rows = await local.list(templateType);
    if (!isCurrent()) return;
    dialog('工作项模板',
      rows.length ? h('div', { class: 'backlog-tool-list' }, rows.map(({ id, value }) =>
        h('div', { class: 'backlog-tool-row' },
          h('span', {}, h('strong', {}, value.name), text(nodeLabels[value.node.kind])),
          h('div', { class: 'backlog-actions' },
            button('套用', () => insertCopy(getSnapshot(), value.node, '套用模板', getStageId(), templates), 'secondary'),
            button('删除模板', () => form('删除模板', [text('删除「' + value.name + '」？')], '确认删除', async () => {
              await local.remove(templateType, id);
              await templates();
            }, templates), 'quiet'))))) : text('从任一工作项的「操作」进入「存为模板」。'),
      back(menu));
  }

  async function drafts() {
    const anchor = getSnapshot();
    const local = store(anchor, true);
    const rows = (await local.list(draftType)).sort((a, b) => b.value.savedAt.localeCompare(a.value.savedAt));
    if (!isCurrent()) return;
    dialog('本机草稿',
      rows.length ? h('div', { class: 'backlog-tool-list' }, rows.map(({ id, value }) =>
        h('div', { class: 'backlog-tool-row' },
          h('span', {}, h('strong', {}, value.fields.title || (value.kind ? '未命名' + nodeLabels[value.kind] : '项目目标')),
            text(new Date(value.savedAt).toLocaleString())),
          h('div', { class: 'backlog-actions' },
            button('继续编辑', () => resumeDraft(value), 'secondary'),
            button('放弃草稿', () => form('放弃草稿', [text('确认移除这份本机草稿？')], '确认放弃', async () => {
              await local.remove(draftType, id);
              await drafts();
            }, drafts), 'quiet'))))) : text('编辑目标或工作项时，未提交的内容会保存在这里。'),
      back(menu));
  }

  async function history(before = null) {
    const result = await request(path + '/history' + (before ? '?before=' + before : ''));
    if (!isCurrent()) return;
    const list = h('div', { class: 'backlog-tool-list' }, result.versions.map(version =>
      h('div', { class: 'backlog-tool-row' },
        h('span', {}, h('strong', {}, '修订 ' + version.revision), text(new Date(version.savedAt).toLocaleString())),
        button('查看与恢复', () => versionView(version.revision), 'secondary'))));
    dialog('历史与恢复',
      result.versions.length ? list : text('还没有可恢复的早期脉络版本。'),
      h('div', { class: 'backlog-actions' }, back(before ? () => history() : menu),
        !before && result.versions[0] ? button('撤销上次脉络变更', () => versionView(result.versions[0].revision, true), 'secondary') : null,
        result.nextBefore ? button('更早的版本', () => history(result.nextBefore), 'secondary') : null));
  }

  async function versionView(revision, undo = false) {
    const anchor = getSnapshot();
    const version = await request(path + '/history/' + revision);
    if (!isCurrent()) return;
    const current = indexBacklog(anchor.plan);
    const prior = indexBacklog(version.plan);
    const diff = backlogChanges(version.plan, anchor.plan);
    const restorable = prior.size ? [...prior.values()].filter(({ node, parent }) =>
      current.has(node.id) || !parent || current.has(parent.id)) : [];
    const select = h('select', {}, ...options(restorable.map(({ node }) => ({
      id: node.id,
      title: (current.has(node.id) ? '恢复字段 · ' : '找回已删除 · ') + itemPath(prior, node.id),
    }))));
    const removed = diff.removed.map(({ id }) => h('li', {}, itemPath(prior, id)));
    (dialog.protected ?? dialog)(undo ? '撤销上次脉络变更' : '恢复修订 ' + revision,
      text('从修订 ' + revision + ' 到当前版本，新增 ' + diff.added.length + ' 项、移除 ' + diff.removed.length + ' 项、修改 ' + diff.edited.length + ' 项。'),
      removed.length ? h('details', { open: '' }, h('summary', {}, '被移除的工作项'), h('ul', {}, removed)) : null,
      restorable.length ? field('单独恢复工作项', select) : null,
      h('div', { class: 'backlog-actions' }, back(() => history()),
        restorable.length ? button('恢复选中项…', () => {
          const id = select.value;
          form('恢复工作项', [text(itemPath(prior, id)),
            text(current.has(id) ? '用此修订的字段更新当前工作项。' : '把该工作项及其下级放回原有位置。')],
            '确认恢复', () => commit(anchor, restoreBacklogItem(anchor.plan, version.plan, id), id, '工作项已恢复。'),
            () => versionView(revision, undo));
        }, 'secondary') : null,
        button('恢复整版…', () => form('恢复整个项目脉络',
          [text('确认用修订 ' + revision + ' 替换当前项目脉络？')],
          '确认恢复整版', () => commit(anchor, version.plan, null, '项目脉络已恢复为所选版本。'),
          () => versionView(revision, undo)), 'secondary')));
  }

  function exports() {
    const { plan, title } = getSnapshot();
    const filename = 'WouldBag-' + title.replace(/[<>:"/\\|?*\u0000-\u001F]/g, '-').slice(0, 100) + '-项目进度';
    const save = (extension, content, type) => download(filename + extension, new Blob([content], { type }));
    dialog('导出项目进度', text('导出当前项目的完整工作项和验收进度。'),
      h('div', { class: 'backlog-tool-list' },
        button('导出 Markdown 汇报', () => save('.md', backlogMarkdown(title, plan), 'text/markdown;charset=utf-8'), 'secondary'),
        button('导出 CSV 清单', () => save('.csv', backlogCsv(plan), 'text/csv;charset=utf-8'), 'secondary')),
      back(menu));
  }

  function menu() {
    dialog('项目脉络工具', h('div', { class: 'backlog-tool-list' },
      button('批量新增', bulkAdd, 'secondary'), button('工作项模板', templates, 'secondary'),
      button('本机草稿', drafts, 'secondary'), button('历史与恢复', () => history(), 'secondary'),
      button('导出项目进度', exports, 'secondary'),
      button('打包项目 ZIP', openProjectPackage, 'secondary'),
      button('导出跨库计划', async () => {
        const { plan, title } = getSnapshot();
        const packet = normalizeChatPacket({ format: CHAT_PLAN_FORMAT, mode: 'append', title: title.slice(0, 240),
          summary: '从 WouldBag 项目复制工作项结构和验收判据。新项目从待办开始。', plan });
        const filename = 'WouldBag-' + title.replace(/[<>:"/\\|?*\u0000-\u001F]/g, '-').slice(0, 80) + '-跨库计划.json';
        await download(filename, new Blob([JSON.stringify(packet)], { type: 'application/json' }));
      }, 'secondary'),
      button('导入交接计划', openPlanImport, 'secondary'),
      button('导入 Library 资料', openLibraryImport, 'secondary'),
      showNasBridge() ? button('复制 NAS 同步目标', () => {
        const snapshot = getSnapshot();
        const target = JSON.stringify({ ...snapshot.context, projectId: snapshot.projectId });
        const value = h('textarea', { readonly: '', rows: 3, value: target });
        dialog('NAS 同步目标', text(snapshot.title), text('将此目标交给 Chat 中的 WouldBag 插件，并选定要同步的 Library 原件。'),
          field('同步目标', value), button('复制同步目标', async () => {
            await navigator.clipboard.writeText(target);
            notice('NAS 同步目标已复制。');
          }, 'primary'));
        value.select();
      }, 'secondary') : null,
      showMcpImportSettings() ? button('MCP 项目授权', openMcpImportSettings, 'secondary') : null));
  }

  return { draftAccess, itemActions, menu };
}
