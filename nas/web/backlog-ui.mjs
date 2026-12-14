import { icon } from './icons.mjs';
import {
  assumptionStates, backlogChanges, backlogProgress, indexBacklog, MAX_BACKLOG_BYTES, newBacklogNode,
  prepareBacklogRemoval, taskPriorities, taskStates, validateBacklog, verdicts,
} from './backlog-model.mjs';
import { openBacklogEditor } from './backlog-editor.mjs';
import { openAcceptance } from './backlog-acceptance-ui.mjs';
import { createBacklogTools } from './backlog-tools-ui.mjs';
import { backlogSearch } from './backlog-search-ui.mjs';
import { taskFilters, taskSchedule } from './backlog-report.mjs';
import { createChatProposal, describeChatPacket, MAX_PACKET_BYTES, parseChatImport } from './chat-plan-packet.mjs';
import { bridgeDraft } from './nas-bridge-format.mjs';
import { stageSummarySVG } from './stage-summary-svg.mjs';

const endpoint = '/project-backlog';
const importPath = endpoint + '/import/project-seed';
const typeNames = { entry: '资料修订', version: '研究版本', receipt: '交付回执' };
const tally = ({ done, total }) => total ? done + ' / ' + total + ' 项已验收' : '未登记验收任务';
const finished = ({ done, total }) => total > 0 && done === total;

export function installProjectBacklog({
  h, button, dialog, closeDialog, request, download, notice, getBase, isLocalOwner, isProjectOwner, openProject, openProjectPackage, openMcpImportSettings, openLibraryImport,
  openStages, openDeliveries, openEvidence, bindEntryFolder, loadReferences, hasNasBridge = () => false,
}) {
  let activeImport;
  function control(label, fn, { className = 'secondary', glyph, title } = {}) {
    const node = button(label, fn, className);
    if (glyph) node.prepend(icon(glyph));
    if (title) node.title = title;
    return node;
  }

  const write = (path, data, method = 'POST') => request(path, { data, method, key: crypto.randomUUID() });
  const text = (value, className = 'backlog-muted') => h('p', { class: className }, value);
  const multiline = (value, className = 'backlog-muted') => text(value, className + ' backlog-multiline');
  const progressBar = ({ done, total }) => total ? h('progress', { max: total, value: done, 'aria-label': tally({ done, total }) }) : null;

  function buttonForImport() {
    return control('导入项目种子', openImport, { glyph: 'import' });
  }

  async function openImport() {
    if (!isLocalOwner()) return;
    let preview;
    try {
      preview = await request(importPath);
    } catch (error) {
      notice(error.message || '本库没有配置项目种子。');
      return;
    }
    if (!isLocalOwner()) return;
    const items = preview.projects;
    const select = h('select', {}, h('option', { value: '' }, '创建或匹配「' + preview.title + '」'),
      items.map(project => h('option', { value: project.id },
        project.title + (project.alreadyImported ? ' · 已导入' : project.initialized ? ' · 已有脉络' : ''))));
    if (preview.matchingProjects.length === 1) select.value = preview.matchingProjects[0];
    const submit = control('确认导入', async () => {
      if (submit.disabled || !isLocalOwner()) return;
      submit.disabled = true;
      try {
        const result = await write(importPath, { context: preview.context, projectId: select.value || null });
        closeDialog();
        notice(result.alreadyImported ? '项目种子已导入。' : '项目种子及原件已入库。');
        await openProject(result.projectId);
      } finally {
        submit.disabled = false;
      }
    }, { className: 'primary' });
    dialog('导入项目种子', text('导入安装时配置的项目结构及其原件。'),
      text(preview.filename), h('label', { class: 'field' }, '导入到项目', select),
      h('div', { class: 'backlog-actions' }, submit));
  }

  function mount({ record, overview, showBacklog = false, focusTaskId, restoredView = null, openProjectModel, isCurrent, reloadOverview }) {
    const path = endpoint + '/' + encodeURIComponent(record.id);
    const overviewArea = h('div', { class: 'backlog-project-overview' }, overview);
    const panel = h('section', { class: 'project-backlog-panel', 'aria-label': '项目脉络' });
    const opened = new Set(restoredView?.opened);
    let snapshot;
    let stageId = restoredView?.stageId;
    let activeTask = restoredView?.activeTask;
    let onlyOpen = restoredView?.onlyOpen ?? false;
    let busy = false;
    let selection = 'overview';
    let loadSeq = 0;
    let editorSeq = 0;
    const filters = { ...taskFilters, ...restoredView?.filters };
    if (restoredView) showBacklog = restoredView.selection === 'backlog';
    const usable = () => isCurrent() && isProjectOwner() && panel.isConnected;
    activeImport = { projectId: record.id, usable, open: chatProposal, receipts: reviewReceipts };
    const tools = createBacklogTools({
      h, button, dialog, closeDialog, request, download, notice, path, resumeDraft,
      openProjectPackage: () => openProjectPackage(record.id),
      openMcpImportSettings: () => openMcpImportSettings(record),
      showMcpImportSettings: isLocalOwner,
      showNasBridge: hasNasBridge,
      openLibraryImport: () => openLibraryImport(record),
      openPlanImport: () => chatProposal(),
      getSnapshot: () => snapshot, getStageId: () => stageId, isCurrent: () => usable() && selection === 'backlog',
      commit: async (anchor, plan, id, message) => {
        await savePlan(plan, id, anchor, true);
        closeDialog();
        focusNode(id);
        notice(message);
      },
    });

    function activate(tab) {
      selection = tab;
      panel.hidden = tab !== 'backlog';
      overviewArea.hidden = tab !== 'overview';
      overviewTab.setAttribute('aria-pressed', String(tab === 'overview'));
      backlogTab.setAttribute('aria-pressed', String(tab === 'backlog'));
    }

    async function load(taskId = null) {
      if (!usable()) return;
      const seq = ++loadSeq;
      panel.replaceChildren(text('正在读取项目脉络…'));
      try {
        const data = await request(path);
        if (!usable() || seq !== loadSeq) return;
        snapshot = data;
        const progress = backlogProgress(snapshot.plan);
        if (taskId && progress.index.has(taskId)) moveToTask(taskId, false);
        else {
          const stage = snapshot.plan.stages.find(item => item.id === stageId) ||
            snapshot.plan.stages.find(item => !finished(progress.count([item]))) || snapshot.plan.stages[0];
          stageId = stage?.id;
          if (!restoredView && stage?.children[0]) opened.add(stage.children[0].id);
          render();
        }
      } catch (error) {
        if (!usable() || seq !== loadSeq) return;
        panel.replaceChildren(text(error.message, 'error'), control('重试', () => load(taskId)));
      }
    }

    function moveToTask(taskId, focus = true) {
      const index = indexBacklog(snapshot.plan);
      const item = index.get(taskId);
      if (!item) return;
      stageId = item.stage.id;
      onlyOpen = false;
      activeTask = item.node.kind === 'task' ? taskId : null;
      if (item.node.kind === 'branch') opened.add(taskId);
      let parent = item.parent;
      while (parent) {
        opened.add(parent.id);
        parent = index.get(parent.id)?.parent;
      }
      render(focus ? taskId : null);
    }

    async function savePlan(next, focusId, anchor = snapshot, reveal = false) {
      if (!usable() || selection !== 'backlog') throw Error('请回到项目脉络后保存。');
      if (busy) throw Error('上一项修改正在保存。');
      if (anchor !== snapshot) throw Object.assign(Error('项目已更新，请重新打开编辑。'), { code: 'BACKLOG_REVISION_CONFLICT' });
      const plan = validateBacklog(next);
      busy = true;
      try {
        const result = await write(path, { context: anchor.context, baseRevision: anchor.revision, plan }, 'PATCH');
        if (!usable()) return;
        snapshot = result;
        if (reveal && focusId) moveToTask(focusId);
        else render(focusId);
      } finally {
        busy = false;
      }
    }

    function resumeDraft(saved) {
      if (!saved.kind) return edit(snapshot.plan, null, null);
      const index = indexBacklog(snapshot.plan);
      const node = index.get(saved.targetId)?.node;
      const parent = index.get(saved.parentId)?.node;
      if (saved.targetId && !node || !saved.targetId && saved.parentId && !parent) {
        throw Error('草稿所在位置已移除。请先在「历史与恢复」中恢复对应工作项。');
      }
      return edit(node, parent, saved.kind);
    }

    async function edit(node, parent, kind) {
      const stored = snapshot;
      const seq = ++editorSeq;
      const projectEdit = !kind;
      const index = indexBacklog(stored.plan);
      const key = projectEdit ? 'project' : node ? 'edit:' + node.id : 'new:' + kind + ':' + (parent?.id ?? 'root');
      const local = tools.draftAccess(stored, key);
      let recovered;
      try { recovered = await local.get(); }
      catch { notice('本机草稿暂时不可用。'); }
      if (!usable() || selection !== 'backlog' || seq !== editorSeq) return;
      if (stored !== snapshot) throw Error('项目已更新，请重新打开编辑窗口。');
      if (!node && recovered && index.has(recovered.nodeId)) {
        throw Error('此前的新建已保存。请打开该工作项，或在本机草稿中放弃已提交的草稿。');
      }
      const draft = { ...(node ?? newBacklogNode(kind, recovered?.nodeId ?? crypto.randomUUID())), ...recovered?.fields };
      const subtask = kind === 'task' && (parent ?? index.get(draft.id)?.parent)?.kind === 'task';
      const removal = node && kind ? prepareBacklogRemoval(stored.plan, node.id) : null;
      openBacklogEditor({
        h, button, dialog, closeDialog, draft, adding: !node, subtask, index, notice,
        loadReferences: () => loadReferences(record.id),
        recoveryMessage: recovered ? recovered.baseRevision === stored.revision ? '已载入本机草稿。' :
          '草稿来自修订 ' + recovered.baseRevision + '，当前修订为 ' + stored.revision + '。请核对后保存。' : '',
        draftAccess: {
          put: fields => local.put({
            fields, kind, targetId: projectEdit ? null : node?.id ?? null,
            parentId: parent?.id ?? null, nodeId: draft.id ?? null,
            baseRevision: recovered?.baseRevision ?? stored.revision, savedAt: new Date().toISOString(),
          }),
          clear: local.clear,
        },
        removal: removal && {
          descendants: removal.descendants,
          dependents: removal.dependents,
          apply: async () => {
            await savePlan(removal.plan, removal.parentId, stored);
            notice('已删除「' + node.title + '」。');
          },
        },
        save: async value => {
          const plan = structuredClone(stored.plan);
          const index = indexBacklog(plan);
          if (projectEdit) Object.assign(plan, value);
          else if (node) Object.assign(index.get(node.id).node, value);
          else {
            const siblings = parent ? index.get(parent.id).node.children : plan.stages;
            siblings.push(value);
          }
          await savePlan(plan, value.id, stored, !node);
          notice('项目脉络已保存。');
        },
      });
    }

    function phaseMap(progress) {
      const current = snapshot.plan.stages.find(stage => !finished(progress.count([stage])) &&
        progress.leaves(stage).some(task => progress.status(task) !== 'todo')) ||
        snapshot.plan.stages.find(stage => !finished(progress.count([stage])));
      return h('section', { class: 'backlog-card backlog-map' },
        h('div', { class: 'backlog-head' }, h('h3', {}, '项目阶段'), control('新增阶段', () => edit(null, null, 'stage'), { glyph: 'add' })),
        snapshot.plan.stages.length ? h('ol', { class: 'backlog-stage-list' }, snapshot.plan.stages.map((stage, i) => {
          const count = progress.count([stage]);
          const selected = stage.id === stageId;
          const status = finished(count) ? '已验收' : current?.id === stage.id ? '当前推进' : '待开始';
          const switchStage = control('', () => {
            stageId = stage.id;
            activeTask = null;
            if (stage.children[0]) opened.add(stage.children[0].id);
            render(stage.id);
          }, { className: 'backlog-stage-choice' });
          switchStage.id = 'backlog-node-' + stage.id;
          switchStage.setAttribute('aria-pressed', String(selected));
          switchStage.append(
            h('span', { class: 'backlog-stage-meta' }, h('span', { class: 'backlog-stage-number' }, String(i + 1)),
              h('span', { class: 'backlog-stage-state' }, status)),
            h('strong', {}, stage.title), h('span', { class: 'backlog-stage-foot' }, tally(count), progressBar(count)));
          return h('li', {}, switchStage);
        })) : text('从第一个研究阶段开始。'));
    }

    function nodeDisclosure(label, id, open, toggle) {
      const item = control('', toggle, { className: 'backlog-node-toggle' });
      item.id = 'backlog-node-' + id;
      item.setAttribute('aria-expanded', String(open));
      item.append(h('span', { class: 'backlog-caret', 'aria-hidden': 'true' }), h('span', { class: 'backlog-node-title' }, label));
      return item;
    }

    function contract(node) {
      return node.output || node.boundary ? h('details', { class: 'backlog-contract' },
        h('summary', {}, '交付与验收边界'),
        node.output ? multiline('交付物　' + node.output) : null,
        node.boundary ? multiline('验收边界　' + node.boundary) : null) : null;
    }

    function tree(nodes, progress, root = false) {
      const children = nodes.filter(node => !onlyOpen || !finished(progress.count([node])));
      if (!children.length) return text(nodes.length ? '当前分支已全部验收。' : '暂未添加工作项。');
      return h('ul', { class: 'backlog-branches' + (root ? ' root' : '') }, children.map(node =>
        node.kind === 'task' ? taskRow(node, progress) : branchRow(node, progress)));
    }

    function branchRow(node, progress) {
      const open = opened.has(node.id);
      const toggle = nodeDisclosure(node.title, node.id, open, () => {
        if (open) opened.delete(node.id);
        else opened.add(node.id);
        render(node.id);
      });
      toggle.append(h('small', {}, tally(progress.count([node]))));
      return h('li', {},
        h('div', { class: 'backlog-branch-line' }, toggle,
          control('编辑', () => edit(node, null, 'branch'), { className: 'quiet', title: '编辑工作包' }),
          control('新增任务', () => edit(null, node, 'task'), { className: 'quiet' }),
          control('操作', () => tools.itemActions(node.id), { className: 'quiet', title: '工作包操作' })),
        open ? h('div', { class: 'backlog-branch-content' },
          node.goal ? multiline(node.goal) : null, contract(node), tree(node.children, progress)) : null);
    }

    function taskRow(node, progress) {
      const detailOpen = activeTask === node.id;
      const state = progress.status(node);
      const toggle = nodeDisclosure(node.title, node.id, detailOpen, () => {
        activeTask = detailOpen ? null : node.id;
        if (!detailOpen) opened.add(node.id);
        render(node.id);
      });
      const done = node.checks.filter(check => check.done).length;
      const schedule = taskSchedule(node);
      if (node.archived) toggle.querySelector('.backlog-node-title').append(h('small',{class:'backlog-task-schedule'},'已归档（可恢复）'));
      if (schedule) toggle.querySelector('.backlog-node-title').append(h('small', { class: 'backlog-task-schedule' }, schedule));
      toggle.append(h('small', { class: 'backlog-inline-checks' }, node.children.length ? tally(progress.count([node])) : done + '/' + node.checks.length + ' 已勾选'),
        h('span', { class: 'backlog-status ' + state }, taskStates[state]));
      const childrenOpen = opened.has(node.id);
      return h('li', { class: 'backlog-task' + (detailOpen ? ' expanded' : '') },
        h('div', { class: 'backlog-task-line' }, toggle, node.children.length ?
          control(childrenOpen ? '收起子任务' : '展开子任务', () => {
            if (childrenOpen) opened.delete(node.id);
            else opened.add(node.id);
            render(node.id);
          }, { className: 'quiet' }) : null),
        detailOpen ? taskDetails(node, progress) : null,
        childrenOpen && node.children.length ? tree(node.children, progress) : null);
    }

    function changeCheck(task, type, key, value) {
      const plan = structuredClone(snapshot.plan);
      const item = indexBacklog(plan).get(task.id).node[type][key];
      item[type === 'checks' ? 'done' : 'ready'] = value;
      return savePlan(plan, task.id);
    }

    function checkControl(task, type, index, label, checked) {
      const control = h('input', { type: 'checkbox', onchange: async () => {
        const value = control.checked;
        control.disabled = true;
        try {
          await changeCheck(task, type, index, value);
        } catch (error) {
          control.checked = !value;
          notice(error.message, true);
        } finally {
          control.disabled = false;
        }
      } });
      control.checked = checked;
      return h('label', { class: 'backlog-check' }, control, h('span', {}, label));
    }

    function referenceButton(ref, node) {
      if (!ref) return null;
      const label = ref.page ? '打开 PDF 第 ' + ref.page + ' 页' : ref.asset ? '打开固定原件' : '查看' + typeNames[ref.type];
      const link = control(label, () => openEvidence(ref, record.id, node.id),
        { className: 'text-button' });
      if (ref.type === 'entry') bindEntryFolder?.(link, ref.id, ref.revision, { hash: ref.asset });
      return link;
    }

    function editAcceptance(node, index) {
      const anchor = snapshot;
      return openAcceptance({ h, button, dialog, criterion: node.acceptance[index], task: node,
        isCurrent: () => usable() && selection === 'backlog' && anchor === snapshot,
        loadReferences: () => loadReferences(record.id),
        loadFiles: ref => request(path + '/evidence/' + encodeURIComponent(ref.id) + '?revision=' + ref.revision),
        save: async row => {
          const next = structuredClone(anchor.plan);
          indexBacklog(next).get(node.id).node.acceptance[index] = row;
          await savePlan(next, node.id, anchor, true);
          closeDialog();
          notice('验收记录已保存。');
        },
      });
    }

    function detailCell(title, rows, empty, extra = null) {
      return h('section', { class: 'backlog-detail-cell' }, h('h4', {}, title),
        rows.length ? h('ul', { class: 'backlog-detail-list' }, rows) : text(empty), extra);
    }

    function taskDetails(node, progress) {
      const checks = node.checks.map((check, i) => h('li', {}, checkControl(node, 'checks', i, check.text, check.done)));
      const inputs = node.inputs.map((item, i) => h('li', {},
        checkControl(node, 'inputs', i, item.name, item.ready), item.source ? text(item.source) : null,
        referenceButton(item.ref, node)));
      const acceptance = node.acceptance.map((item, index) => h('li', {},
        h('div', { class: 'backlog-criterion' }, item.text, h('span', { class: 'backlog-status ' + item.result }, verdicts[item.result])),
        item.evidence ? multiline(item.evidence) : null, referenceButton(item.ref, node),
        snapshot.quickAcceptance ? control('登记验收', () => editAcceptance(node, index), { className: 'text-button' }) : null));
      const assumptions = node.assumptions.map(item => h('li', {},
        h('div', { class: 'backlog-criterion' }, item.text, h('span', { class: 'backlog-status ' + item.state }, assumptionStates[item.state])),
        item.test ? text('验证方法　' + item.test) : null));
      const blockers = progress.blockers(node);
      const followers = progress.dependents(node.id);
      const jump = task => control(task.title + ' · ' + taskStates[progress.status(task)],
        () => moveToTask(task.id), { className: 'text-button' });
      return h('article', { class: 'backlog-task-detail', 'aria-label': node.title + ' 执行详情' },
        h('div', { class: 'backlog-head' }, h('h4', {}, '怎么做'),
          h('div', { class: 'backlog-actions' }, control('编辑任务', () => edit(node, null, 'task')),
            control('新增子任务', () => edit(null, node, 'task'), { glyph: 'add' }),
            control('操作', () => tools.itemActions(node.id)))),
        multiline(node.method || node.goal || '待填写实施方法。', 'backlog-method'),
        node.output ? multiline('交付物　' + node.output) : null,
        node.risk ? text('待解决　' + node.risk) : null,
        h('div', { class: 'backlog-detail-grid' },
          detailCell('执行清单', checks, '尚无执行步骤。'),
          detailCell('所需数据与来源', inputs, '尚未登记输入数据。'),
          detailCell('验收判据与边界', acceptance, '尚未登记判据。', h('div', {},
            multiline('边界　' + (node.boundary || '待填写')),
            snapshot.quickAcceptance ? control('新增验收判据', () => editAcceptance(node, node.acceptance.length), { className: 'text-button' }) : null)),
          detailCell('前提假设与验证', assumptions, '尚未登记假设。')),
        blockers.length ? h('details', { class: 'backlog-review-reasons', open: '' },
          h('summary', {}, '待验收条件'), h('ul', {}, blockers.map(line => h('li', {}, line)))) : null,
        node.depends.length ? h('div', { class: 'backlog-actions backlog-dependencies' }, '前置依赖',
          node.depends.map(id => jump(progress.index.get(id).node))) : null,
        followers.length ? h('div', { class: 'backlog-actions backlog-dependencies' }, '依赖此任务', followers.map(jump)) : null);
    }

    function stageTree(stage, progress) {
      if (!stage) return null;
      return h('section', { class: 'backlog-card backlog-tree' },
        h('div', { class: 'backlog-head' }, h('div', {}, h('h3', {}, stage.title), text(tally(progress.count([stage])))),
          h('div', { class: 'backlog-actions' }, control('编辑阶段', () => edit(stage, null, 'stage'), { className: 'quiet' }),
            control('新增工作包', () => edit(null, stage, 'branch'), { glyph: 'add' }),
            control('操作', () => tools.itemActions(stage.id), { title: '阶段操作' }))),
        stage.goal ? multiline(stage.goal) : null, contract(stage),
        h('div', { class: 'backlog-filter' }, ...[[false, '全部工作项'], [true, '仅待推进']].map(([filter, name]) => {
          const item = control(name, () => { onlyOpen = filter; render(); }, { className: 'quiet' });
          item.setAttribute('aria-pressed', String(onlyOpen === filter));
          return item;
        })),
        tree(stage.children, progress, true));
    }

    async function reviewList() {
      if (!usable()) return;
      const result = await request(path + '/proposals');
      if (!usable()) return;
      dialog('AI 写入建议', text('建议按提交时的项目修订进行审核。应用后会写入正式项目脉络。'),
        result.proposals.length ? h('div', { class: 'backlog-review-list' }, result.proposals.map(proposal =>
          h('div', { class: 'review-row' },
            h('strong', {}, proposal.summary), text(proposal.submittedBy + ' · 项目修订 ' + proposal.baseRevision),
            control('查看改动', () => reviewProposal(proposal.id))))) : text('目前没有待审核的建议。'),
        h('div', { class: 'backlog-actions' }, control('从 JSON 提交建议', () => jsonProposal()),
          control('粘贴 Chat 计划', () => chatProposal()), snapshot.quickAcceptance ? control('查看操作回执', reviewReceipts) : null));
    }

    async function reviewReceipts(extra = null) {
      const { receipts } = await request(path + '/receipts');
      if (!usable()) return;
      const states = { pending: '待审', approved: '已生效', rejected: '已驳回' };
      dialog(extra ? '导入回执' : '操作回执', h('strong', {}, record.title), text(isLocalOwner() ? 'Windows 本地库' : 'NAS 主库'), extra,
        extra ? h('h3', {}, '计划审核状态') : null,
        ...receipts.map(receipt => h('div', { class: 'review-row' },
        h('strong', {}, (states[receipt.state] ?? receipt.state) + ' · ' + receipt.summary),
        text((receipt.source === 'local-mcp' ? '本机 AI · ' : '') + '提交时修订 ' + receipt.baseRevision +
          (receipt.appliedRevision ? ' · 生效于修订 ' + receipt.appliedRevision : '')),
        text('新增 ' + receipt.changes.added + ' 项，修改 ' + receipt.changes.edited + ' 项，移除 ' + receipt.changes.removed + ' 项'),
        receipt.workItems.length ? h('details', {}, h('summary', {}, '受影响的工作项'),
          h('ul', {}, receipt.workItems.map(item => h('li', {}, ({ added: '新增', edited: '修改', removed: '移除' })[item.type] + ' · ' + item.title)))) : null,
        text('回执编号 ' + receipt.proposalId),
        receipt.state === 'pending' ? control('查看改动', () => reviewProposal(receipt.proposalId)) : null)),
      receipts.length ? null : text('当前项目暂无提案回执。'), control('返回待审建议', reviewList));
    }

    function jsonProposal() {
      const file = h('input', { type: 'file', accept: '.json,application/json' });
      const error = h('p', { class: 'error', role: 'alert' });
      const submit = control('提交审核', async () => {
        if (!usable() || submit.disabled) return;
        submit.disabled = true;
        try {
          const selected = file.files?.[0];
          if (!selected || selected.size > MAX_BACKLOG_BYTES + 32 * 1024) throw Error('请选择符合大小限制的 JSON 文件。');
          const payload = JSON.parse((await selected.text()).replace(/^\uFEFF/, ''));
          if (payload.projectId !== record.id) throw Error('此建议文件属于另一个项目。');
          await write(path + '/proposals', payload);
          await reviewList();
        } catch (reason) {
          error.textContent = reason.message;
        } finally {
          submit.disabled = false;
        }
      }, { className: 'primary' });
      dialog('从 JSON 提交建议',
        text('在项目的 AI 写入接口中导出当前项目 JSON，将它交给 AI 生成建议文件。'),
        h('label', { class: 'field' }, '选择建议文件', file), error, submit);
    }

    function chatProposal(initialText = '') {
      const field = h('textarea', { rows: 10, value: initialText });
      const upload = h('input', { type: 'file', accept: '.json,.md,.txt' });
      const updateGoal = h('input', { type: 'checkbox' });
      const error = h('p', { class: 'error', role: 'alert' });
      const preview = control('预览计划', async () => {
        if (!usable() || preview.disabled) return;
        preview.disabled = true;
        try {
          const file = upload.files?.[0];
          if (file && file.size > MAX_PACKET_BYTES) throw Error('计划文件超过导入上限。');
          const raw = field.value.trim() ? field.value : file ? await file.text() : '';
          const packet = parseChatImport(raw);
          const current = await request(path);
          if (!usable()) return;
          const proposal = await createChatProposal(packet, current, { updateGoal: updateGoal.checked });
          if (hasNasBridge() && raw.replace(/^\uFEFF/, '').trim().startsWith('{')) {
            const origin = JSON.parse(raw.replace(/^\uFEFF/, '').trim()).handoff;
            if (origin) {
              const handoff = bridgeDraft(origin);
              const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(packet)));
              const digest = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
              if (digest !== handoff.draftSha256) throw Error('这份计划与云端原件不一致，请重新下载草稿。');
              proposal.handoff = { ...handoff, mode: packet.mode, title: packet.title };
            }
          }
          const stats = describeChatPacket(packet);
          const diff = backlogChanges(current.plan, proposal.plan);
          const submitError = h('p', { class: 'error', role: 'alert' });
          const submit = control('提交审核', async () => {
            if (!usable() || submit.disabled) return;
            submit.disabled = true;
            try {
              const bytes = new TextEncoder().encode(JSON.stringify({ projectId: record.id, proposal }));
              const digest = await crypto.subtle.digest('SHA-256', bytes);
              const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
              const result = await request(path + '/proposals', { method: 'POST', data: proposal, key: 'chat-plan-' + hash });
              notice('计划已提交，当前待审核。通过审核后会写入项目。');
              await reviewProposal(result.proposalId);
            } catch (reason) {
              submitError.textContent = reason.message;
            } finally { submit.disabled = false; }
          }, { className: 'primary' });
          dialog('预览 Chat 计划', h('strong', {}, stats.title), text('目标项目 ' + current.title + ' · 当前修订 ' + current.revision),
            multiline(stats.summary), text(stats.phaseNames.length + ' 个阶段 · ' + stats.packages + ' 个工作包 · ' + stats.tasks + ' 个任务'),
            stats.phaseNames.length ? h('ul', {}, stats.phaseNames.map(name => h('li', {}, name))) : null,
            text('新增 ' + diff.added.length + ' 项 · 修改 ' + diff.edited.length + ' 项 · 移除 ' + diff.removed.length + ' 项'),
            proposal.handoff ? text('计划来自私有草稿，NAS 审核完成后自动回传审核回执。') : null,
            diff.projectEdited ? text('涉及项目目标、交付物或验收边界。') : null,
            submitError, h('div', { class: 'backlog-actions' }, control('返回编辑', () => chatProposal(raw)), submit));
        } catch (reason) {
          error.textContent = reason.message;
        } finally { preview.disabled = false; }
      }, { className: 'primary' });
      dialog('粘贴 Chat 计划', text('支持插件生成的计划文件、已有的修订建议 JSON，以及用二级标题分阶段的 Markdown。'),
        h('label', { class: 'field' }, '计划文本', field),
        h('label', { class: 'field' }, '从文件读取（可选）', upload),
        h('label', { class: 'field' }, updateGoal, '新增阶段时同步计划中的项目目标、交付物和验收边界'),
        error, h('div', { class: 'backlog-actions' }, control('返回建议', reviewList), preview));
    }

    async function reviewProposal(id) {
      const proposal = await request(path + '/proposals/' + encodeURIComponent(id));
      if (!usable()) return;
      const current = await request(path);
      if (!usable()) return;
      const stale = proposal.baseRevision !== current.revision ||
        proposal.context.recoveryGeneration !== current.context.recoveryGeneration;
      const { before, after, added, removed, edited, projectEdited, stageOrderChanged } = proposal.diff;
      const nextNodes = indexBacklog(proposal.plan);
      const prevNodes = indexBacklog(current.plan);
      function withoutChildren(node) { const { children, ...fields } = node; return fields; }

      const fieldLabels = {
        title: '标题',
        goal: '目标',
        method: '执行方法',
        output: '交付物',
        boundary: '验收边界',
        state: '任务状态',
        priority: '优先级',
        assignee: '负责人',
        dueDate: '截止日期',
        risk: '风险与阻塞',
        checks: '执行清单',
        inputs: '所需数据与来源',
        acceptance: '验收判据',
        assumptions: '前提假设',
        depends: '前置依赖',
      };

      function formatFieldValue(key, val) {
        if (val == null || val === '') return '';
        if (key === 'state') return taskStates[val] || String(val);
        if (key === 'priority') return taskPriorities[val] || String(val);
        if (Array.isArray(val)) {
          if (!val.length) return '';
          if (key === 'checks') return val.map(c => (c.done ? '☑ ' : '☐ ') + c.text).join('\n');
          if (key === 'inputs') return val.map(i => `${i.name}${i.source ? '（' + i.source + '）' : ''}${i.ready ? ' · 已就绪' : ' · 待补'}`).join('\n');
          if (key === 'acceptance') return val.map(a => `${a.text} [${verdicts[a.result] || a.result}]${a.evidence ? ' · ' + a.evidence : ''}`).join('\n');
          if (key === 'assumptions') return val.map(a => `${a.text} [${assumptionStates[a.state] || a.state}]${a.test ? ' · 验证：' + a.test : ''}`).join('\n');
          if (key === 'depends') return val.map(depId => nextNodes.get(depId)?.node?.title || prevNodes.get(depId)?.node?.title || depId).join('、');
          return JSON.stringify(val);
        }
        return String(val);
      }

      function renderFieldDiff(prevNode, nextNode) {
        const rows = [];
        for (const [key, label] of Object.entries(fieldLabels)) {
          const oldStr = prevNode ? formatFieldValue(key, prevNode[key]) : '';
          const newStr = nextNode ? formatFieldValue(key, nextNode[key]) : '';
          if (oldStr === newStr) continue;
          rows.push(h('div', { class: 'wb-diff-field' },
            h('span', { class: 'wb-diff-field-label' }, label),
            oldStr ? h('div', { class: 'wb-diff-old' }, oldStr) : null,
            newStr ? h('div', { class: 'wb-diff-new' }, newStr) : null));
        }
        return rows.length
          ? h('div', { class: 'wb-diff-card' }, ...rows)
          : h('p', { class: 'muted' }, '层级或位置发生调整，核心字段无文本差异。');
      }

      function details(title, badgeClass, items, prior, next) {
        if (!items.length) return null;
        return h('section', { class: 'backlog-review-section' },
          h('h4', {}, title + '（' + items.length + '）'),
          items.map((item, idx) => {
            const pNode = prior?.get(item.id)?.node || null;
            const nNode = next?.get(item.id)?.node || null;
            const rawJson = h('details', { class: 'wb-diff-raw' },
              h('summary', {}, '查看原始 JSON（审计用）'),
              pNode ? h('pre', {}, JSON.stringify(withoutChildren(pNode), null, 2)) : null,
              nNode ? h('pre', {}, JSON.stringify(withoutChildren(nNode), null, 2)) : null);
            return h('details', idx < 3 ? { open: '' } : {},
              h('summary', {}, h('span', { class: 'wb-pill ' + badgeClass }, title), ' ', item.title),
              renderFieldDiff(pNode, nNode),
              rawJson);
          }));
      }

      const projectDiffRows = [];
      if (projectEdited) {
        for (const [key, label] of [['goal', '项目总目标'], ['output', '项目交付物'], ['boundary', '项目验收边界']]) {
          if (current.plan[key] !== proposal.plan[key]) {
            projectDiffRows.push(h('div', { class: 'wb-diff-field' },
              h('span', { class: 'wb-diff-field-label' }, label),
              current.plan[key] ? h('div', { class: 'wb-diff-old' }, current.plan[key]) : null,
              proposal.plan[key] ? h('div', { class: 'wb-diff-new' }, proposal.plan[key]) : null));
          }
        }
      }

      let reviewing = false;
      const decide = async decision => {
        if (reviewing || !usable()) return;
        reviewing = true;
        try {
          const result = await write(path + '/proposals/' + encodeURIComponent(id), { context: current.context, decision });
          if (result.updated) snapshot = result.updated;
          closeDialog();
          render();
          notice(decision === 'approve' ? '写入建议已应用。' : '写入建议已驳回。');
        } finally {
          reviewing = false;
        }
      };
      const approve = control('应用到项目', () => decide('approve'), { className: 'primary' });
      approve.disabled = stale || proposal.state !== 'pending';
      (dialog.protected ?? dialog)('审核项目写入建议',
        h('h3', {}, proposal.summary),
        text(proposal.submittedBy),
        h('div', { class: 'wb-diff-summary' },
          h('span', { class: 'wb-pill info tabular' }, '验收进度 ' + tally(before) + ' → ' + tally(after)),
          added.length ? h('span', { class: 'wb-pill success tabular' }, `新增 ${added.length}`) : null,
          edited.length ? h('span', { class: 'wb-pill warn tabular' }, `修改 ${edited.length}`) : null,
          removed.length ? h('span', { class: 'wb-pill danger tabular' }, `移除 ${removed.length}`) : null),
        stageOrderChanged ? text('阶段新顺序　' + proposal.plan.stages.map(stage => stage.title).join(' → ')) : null,
        projectDiffRows.length ? h('section', { class: 'backlog-review-section' }, h('h4', {}, '项目目标或边界变更'),
          h('div', { class: 'wb-diff-card' }, ...projectDiffRows)) : null,
        details('新增', 'success', added, null, nextNodes),
        details('修改', 'warn', edited, prevNodes, nextNodes),
        details('移除', 'danger', removed, prevNodes, null),
        stale ? text('此建议基于旧项目修订或恢复代际。请让提交者按当前计划重提。', 'error') : null,
        h('div', { class: 'backlog-actions' }, control('驳回', () => decide('reject')), approve));
    }

    function snapshotDownload() {
      const payload = { projectId: record.id, context: snapshot.context, baseRevision: snapshot.revision, summary: '', plan: snapshot.plan };
      return download('WouldBag_Backlog_Proposal_Seed.json', new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
    }

    async function writerSettings() {
      if (!usable()) return;
      const current = await request(path);
      const data = await request(path + '/writers');
      if (!usable()) return;
      if (current.revision !== snapshot.revision) {
        snapshot = current;
        render();
      }
      const name = h('input', { type: 'text', maxlength: 80, placeholder: '例如本机 Codex' });
      const issue = control('创建项目写入令牌', async () => {
        if (!usable() || issue.disabled) return;
        issue.disabled = true;
        try {
          const connection = await request(path + '/writers', {
            method: 'POST', data: { context: current.context, name: name.value },
          });
          if (!usable()) return;
          const addr = getBase() + '/api/v1' + path;
          const address = h('input', { type: 'text', value: addr, readonly: '' });
          const token = h('input', { type: 'text', value: connection.token, readonly: '', autocomplete: 'off', spellcheck: 'false' });
          dialog('项目写入连接', text('此令牌有效期 24 小时。桌面窗口重开后使用新的本机地址。'),
            h('label', { class: 'field' }, 'API 地址', address),
            h('label', { class: 'field' }, '仅此处显示的令牌', token),
            text('只把令牌交给你选定的本机工具。建议由你审核后写入。'),
            control('完成', closeDialog, { className: 'primary' }));
          token.select();
        } finally {
          issue.disabled = false;
        }
      }, { className: 'primary' });
      dialog('AI 写入接口',
        text('本机工具可读取本项目脉络并提交建议。其他 AI 可通过 JSON 建议文件交接。'),
        control('导出当前项目 JSON', snapshotDownload), h('label', { class: 'field' }, '连接名称', name),
        issue, ...data.writers.map(writer => h('section', { class: 'review-row' },
          h('strong', {}, writer.name), text('有效期至 ' + new Date(writer.expires).toLocaleString()),
          control('撤销连接', async () => {
            if (!usable()) return;
            await write(path + '/writers/' + encodeURIComponent(writer.id), { context: current.context }, 'DELETE');
            await writerSettings();
          }))));
    }

    function focusNode(id) {
      if (!id) return;
      const target = document.getElementById('backlog-node-' + id);
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: 'nearest' });
    }

    async function continueProject() {
      const state = await request(path + '/continuation');
      if (!usable()) return;
      const task = state.next;
      const references = task?.sourceRefs.map(ref => control(typeNames[ref.type] + ' · ' + ref.id +
        (ref.revision ? ' · 修订 ' + ref.revision : ''), () => openEvidence(ref, record.id, task.id)));
      dialog('继续项目', h('h3', {}, state.project.title),
        text('项目修订 ' + state.project.revision + ' · 截至 ' + new Date(state.cutoff).toLocaleString()),
        multiline(state.project.goal || '项目目标待补'),
        text(state.baseline ? '推荐基线 · ' + state.baseline.title + ' · 修订 ' + state.baseline.revision : '尚未指定推荐基线'),
        text(tally(state.progress) + ' · ' + state.candidates.length + ' 个候选版本 · ' +
          state.archived.length + ' 个归档回执 · ' + state.deliveries.length + ' 个待回填交付'),
        task ? h('section', { class: 'review-row' }, h('h3', {}, task.title), multiline(task.method || '执行方法待补'),
          task.nextCheck ? text(task.nextCheck) : null, ...task.missingInputs.map(input =>
            text('待补 ' + input.name + (input.source ? ' · ' + input.source : ''))),
          ...task.acceptance.map(item => text('验收 · ' + item.text)), ...references,
          control('打开工作项', async () => { closeDialog(); activate('backlog'); await load(task.id); })) :
          text(state.pending.length ? '先检查阻碍和前置任务' : '当前没有待办任务'),
        control('导出继续项目 JSON', () => download('WouldBag-项目快照-' + record.id + '.json',
          new Blob([JSON.stringify(state, null, 2) + '\n'], { type: 'application/json' }))));
    }

    function render(focusId) {
      if (!usable() || !snapshot) return;
      const plan = snapshot.plan;
      const progress = backlogProgress(plan);
      const count = progress.count();
      const stage = plan.stages.find(item => item.id === stageId) || plan.stages[0];
      stageId = stage?.id;
      if (activeTask && !progress.index.has(activeTask)) activeTask = undefined;
      for (const id of opened) if (!progress.index.has(id)) opened.delete(id);
      const controls = [
        control('编辑目标', () => edit(plan, null, null), { className: 'quiet' }),
        control('AI 写入建议', reviewList),
        ...(isLocalOwner() ? [control('AI 写入接口', writerSettings)] : []),
        control('脉络工具', tools.menu),
        ...(stage ? [control('导出本阶段 SVG', async () => {
          if (!usable()) return;
          const current = await request(path);
          if (!usable()) return;
          const svg = stageSummarySVG(current, stage.id);
          await download('WouldBag-阶段-' + stage.id + '.svg', new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
        })] : []),
      ];
      panel.replaceChildren(
        h('header', { class: 'backlog-card backlog-goal' },
          h('div', { class: 'backlog-head' }, h('h3', {}, '项目总目标'), h('div', { class: 'backlog-actions' }, controls)),
          multiline(plan.goal || '先填写项目总目标和预期交付。', 'backlog-method'), contract(plan),
          h('div', { class: 'backlog-progress-line' },
            h('strong', {}, count.total ? tally(count) : record.projectPurpose === 'archive' ? '资料档案' :
              record.projectPurpose === 'parent' ? '父项目 · 查看子项目进度' : tally(count)), progressBar(count))),
        backlogSearch({ h, button, progress, filters, openTask: moveToTask }),
        phaseMap(progress), ...(stage ? [stageTree(stage, progress)] : []),
        h('p', { class: 'backlog-footnote' }, '已验收统计仅覆盖末级任务。计入进度需要清单、必要输入及前置任务齐备，并通过有证据的验收。'));
      focusNode(focusId);
    }

    const overviewTab = control('概览', () => {
      if (snapshot && snapshot.revision !== record.revision) return reloadOverview();
      activate('overview');
    }, { className: 'backlog-tab' });
    const backlogTab = control('项目脉络', () => {
      activate('backlog');
      return load();
    }, { className: 'backlog-tab' });
    const nav = h('nav', { class: 'backlog-project-nav', 'aria-label': '项目内导航' },
      overviewTab, backlogTab, control('继续项目', continueProject, { className: 'backlog-tab' }),
      control('阶段与研究版本', () => openStages(record), { className: 'backlog-tab' }),
      control('交付批次', () => openDeliveries(record), { className: 'backlog-tab' }),
      openProjectModel ? control('项目模型问答', openProjectModel, {className:'backlog-tab'}) : null);
    activate(showBacklog ? 'backlog' : 'overview');
    const body = h('div', { class: 'backlog-project-root' }, nav, overviewArea, panel);
    return { body, start: () => showBacklog ? load(restoredView ? null : focusTaskId) : undefined,
      getView: () => ({selection,stageId,activeTask,onlyOpen,opened:[...opened],filters:{...filters}}) };
  }

  function openChatImport(projectId, receipt = null) {
    if (activeImport?.projectId !== projectId || !activeImport.usable()) throw Error('请先打开可编辑的目标项目。');
    return receipt ? activeImport.receipts(receipt) : activeImport.open();
  }
  return { mount, buttonForImport, openChatImport };
}
