import { icon } from './icons.mjs';
import { allEntries } from './entries-pages.mjs';
import { installCollabHubUI } from './collab-hub-ui.mjs';

const jobStateLabels = {
  queued: ['排队等待', 'warn'],
  leased: ['执行中', 'info'],
  completed: ['已完成', 'success'],
  failed: ['失败', 'danger'],
  cancelled: ['已取消', ''],
};

const deliveryStateLabels = {
  committed: ['原件已归档', 'success'],
  receiving: ['接收校验中', 'info'],
  failed: ['交付失败', 'danger'],
};

const proposalKindLabels = {
  promote: '知识晋级申请',
  conflict: '编辑修订冲突',
  ai: 'AI 候选建议',
};

export function installAiHub({
  onVisit, h, button, dialog, request, notice, flushEditor, leaveOthers, openRecord, openProjectBacklog,
  openClassification, openDrafts, openAssistant, openChatImport, openAiSettings,
  openVault, openGeneralAi, openMcpSettings, openAutomation, openReceipt,
  installCodex, getProjects, getBase, isNative, isLocal, isOwner, getDraftCount, getScope, onPendingChange,
}) {
  const collabUI = installCollabHubUI({ h, button, dialog, request, notice, getProjects, openProjectBacklog,
    openVault: isNative() ? () => { if (!isLocal()) throw Error('请切换到 Windows 本地库管理模型密钥。'); return openVault(); } : null });
  const workspace = document.querySelector('.workspace');
  const host = document.querySelector('#ai-hub');
  const navBtn = document.querySelector('#ai-hub-nav');
  let active = false, generation = 0, activeTab = 'reviews';

  function leave() {
    active = false;
    ++generation;
    workspace.classList.remove('ai-view');
    if (host) host.hidden = true;
    navBtn?.classList.remove('active');
    navBtn?.setAttribute('aria-current', 'false');
  }

  function pipelineBanner() {
    const step = (text, accent = false) => h('span', { class: 'wb-step-node' + (accent ? ' accent' : '') }, text);
    const arrow = () => h('span', { class: 'wb-step-arrow', 'aria-hidden': 'true' }, '→');
    return h('section', { class: 'wb-pipeline-grid', 'aria-label': 'AI 与 Agent 工作流程' },
      h('div', { class: 'wb-pipeline-card' },
        h('div', { class: 'wb-pipeline-title' }, icon('outbox'), 'Agent 交付与回执链'),
        h('div', { class: 'wb-pipeline-steps' },
          step('Agent 工作区'), arrow(), step('封存'), arrow(), step('Outbox'), arrow(),
          step('校验入库'), arrow(), step('长期 Receipt', true), arrow(), step('项目与研究版本'))),
      h('div', { class: 'wb-pipeline-card' },
        h('div', { class: 'wb-pipeline-title' }, icon('shield'), 'AI 修改正式内容审核链'),
        h('div', { class: 'wb-pipeline-steps' },
          step('AI 建议'), arrow(), step('候选 / 草稿'), arrow(), step('用户审核', true), arrow(), step('正式应用与留痕'))));
  }

  async function refreshBadge() {
    try {
      const proposals = await request('/proposals');
      const pending = proposals.filter(p => p.state === 'pending').length;
      const badge = document.querySelector('#nav-review-count');
      if (badge) {
        badge.textContent = String(pending);
        badge.hidden = pending === 0;
      }
      onPendingChange?.(pending);
      return proposals;
    } catch {
      return [];
    }
  }

  async function show(tab = activeTab) {
    await flushEditor();
    leaveOthers?.('ai');
    activeTab = tab;
    onVisit?.('ai:'+tab, 'AI 协同中心', () => show(tab), '#ai-hub');
    const ticket = ++generation;
    const scope = getScope();
    active = true;
    workspace.classList.add('ai-view');
    workspace.classList.remove('reading', 'home-view', 'idea-view', 'projects-view');
    host.hidden = false;
    navBtn?.classList.add('active');
    navBtn?.setAttribute('aria-current', 'page');
    document.querySelector('#view-title').textContent = 'AI 协同中心';
    host.setAttribute('aria-busy', 'true');

    const tabs = [
      ['command', '全项目指挥中心'],
      ['agents', 'Agent 调度中心'],
      ['reviews', '待审与草稿'],
      ['deliveries', '成果与验收'],
      ['tasks', 'AI 对话与任务'],
      ['models', '模型与权限中心'],
      ['secure', '安全存储'],
      ['events', '事件通知'],
    ];
    const tabBar = h('div', { class: 'segmented-tabs', role: 'tablist', 'aria-label': 'AI 协同模块' },
      ...tabs.map(([id, label]) => {
        const b = button(label, () => show(id), 'segmented-tab' + (activeTab === id ? ' active' : ''));
        b.setAttribute('role', 'tab');
        b.setAttribute('aria-selected', String(activeTab === id));
        return b;
      }));

    const panelHost = h('div', { class: 'wb-hub-panel' }, h('p', { class: 'muted', role: 'status' }, '正在同步 AI 协同状态…'));
    host.replaceChildren(h('div', { class: 'wb-page-wrap' },
      h('header', { class: 'wb-page-header' },
        h('div', {},
          h('h1', {}, 'AI 协同中心'),
          h('p', {}, '集中查看 AI 写入审核、Agent Outbox 交付回执、对话任务与模型密钥授权。')),
        h('div', { class: 'wb-header-actions' },
          button('从 ChatGPT 导入', openChatImport, 'secondary'),
          button('向资料提问', () => openAssistant(), 'primary'))),
      pipelineBanner(),
      tabBar,
      panelHost));

    try {
      if (activeTab === 'command') await collabUI.renderCommandCenter(panelHost, () => show('command'));
      else if (activeTab === 'agents') await collabUI.renderAgentCenter(panelHost, () => show('agents'));
      else if (activeTab === 'secure') await collabUI.renderSecureStorageCenter(panelHost, () => show('secure'));
      else if (activeTab === 'events') await collabUI.renderEventsCenter(panelHost, () => show('events'));
      else if (activeTab === 'reviews') await renderReviews(panelHost, ticket, scope);
      else if (activeTab === 'deliveries') await renderDeliveries(panelHost, ticket, scope);
      else if (activeTab === 'tasks') await renderTasks(panelHost, ticket, scope);
      else await renderModels(panelHost, ticket, scope);
    } catch (error) {
      if (ticket === generation) {
        panelHost.replaceChildren(h('section', { class: 'wb-card' },
          h('h3', {}, '读取未完成'),
          h('p', { class: 'error' }, error.message),
          button('重试', () => show(activeTab), 'primary')));
      }
    } finally {
      if (ticket === generation) host.setAttribute('aria-busy', 'false');
    }
  }

  async function renderReviews(panelHost, ticket, scope) {
    const [proposals, entriesPage, draftCount] = await Promise.all([
      refreshBadge(),
      allEntries(request, '/entries').catch(() => ({ records: [] })),
      getDraftCount().catch(() => 0),
    ]);
    if (!active || ticket !== generation || scope !== getScope()) return;

    const entryMap = new Map(entriesPage.records.map(r => [r.id, r]));
    const projects = getProjects();
    const pendingProposals = proposals.filter(p => p.state === 'pending');
    const resolvedProposals = proposals.filter(p => p.state !== 'pending').slice(0, 6);

    const projectSelect = h('select', { 'aria-label': '选择项目查看脉络 AI 建议' },
      h('option', { value: '' }, '选择项目进入脉络审核…'),
      ...projects.map(p => h('option', { value: p.id }, p.title)));

    const quickChannels = h('section', { class: 'wb-ai-section-grid' },
      h('article', { class: 'wb-ai-card' },
        h('div', { class: 'wb-ai-card-head' }, h('span', { class: 'wb-ai-icon-box' }, icon('topic')), h('h3', {}, '语义分类审核')),
        h('p', {}, '逐项核对 AI 或规则生成的文档角色、主题与标签建议，独立于正文与封存版本。'),
        h('div', { class: 'wb-ai-card-actions' }, button('打开分类审核队列', openClassification, 'secondary'))),
      h('article', { class: 'wb-ai-card' },
        h('div', { class: 'wb-ai-card-head' }, h('span', { class: 'wb-ai-icon-box' }, icon('branch')), h('h3', {}, '项目脉络 AI 建议与云端草稿')),
        h('p', {}, '审核 Agent / Chat 提交的阶段、工作包与任务改动建议，或应用云端立项草稿。'),
        projectSelect,
        h('div', { class: 'wb-ai-card-actions' },
          button('打开项目脉络', () => {
            if (!projectSelect.value) { notice('请先选择一个项目', true); return; }
            return openProjectBacklog(projectSelect.value);
          }, 'secondary'),
          button('云端草稿 / Chat 导入', openChatImport, 'quiet'))),
      h('article', { class: 'wb-ai-card' },
        h('div', { class: 'wb-ai-card-head' }, h('span', { class: 'wb-ai-icon-box' }, icon('note')), h('h3', {}, '本机草稿箱')),
        h('p', {}, `当前共有 ${draftCount} 份本机未提交编辑。冲突时同时保留服务器与本机副本。`),
        h('div', { class: 'wb-ai-card-actions' }, button('管理本机草稿', openDrafts, 'secondary'))));

    const renderProposalCard = p => {
      const target = p.data.targetId ? entryMap.get(p.data.targetId) : null;
      const title = p.data.proposed?.title || target?.title || proposalKindLabels[p.data.kind] || '待审项目';
      const stateCls = p.state === 'pending' ? 'warn' : p.state === 'approved' ? 'success' : 'danger';
      const stateText = { pending: '待审核', approved: '已通过', rejected: '已驳回' }[p.state] || p.state;
      const bodyText = p.data.proposed?.body || (target ? `关联条目「${target.title}」 · 基于修订 v${p.data.baseRevision}` : `目标标识 ${p.data.targetId || '—'} · 修订 v${p.data.baseRevision || 1}`);
      return h('article', { class: 'wb-review-item' },
        h('div', { class: 'wb-review-item-head' },
          h('div', {},
            h('strong', {}, title),
            h('p', { class: 'muted' }, `${proposalKindLabels[p.data.kind] || p.data.kind} · 提交时间 ${p.createdAt ? new Date(p.createdAt).toLocaleString('zh-CN') : '—'}`)),
          h('span', { class: 'wb-pill ' + stateCls }, stateText)),
        h('pre', {}, bodyText),
        h('div', { class: 'wb-header-actions' },
          target ? button('查看原条目', () => openRecord(target.id, p.data.baseRevision), 'quiet') : null,
          p.state === 'pending' ? button(p.data.kind === 'conflict' ? '另存这份修改' : '审核通过', async () => {
            await request('/proposals/' + p.id, { method: 'POST', data: { decision: 'approve' }, key: crypto.randomUUID() });
            notice('审核已通过并生效');
            await show('reviews');
          }, 'primary') : null,
          p.state === 'pending' ? button('驳回', async () => {
            await request('/proposals/' + p.id, { method: 'POST', data: { decision: 'reject' }, key: crypto.randomUUID() });
            notice('已驳回该建议');
            await show('reviews');
          }, 'secondary') : null));
    };

    panelHost.replaceChildren(...[
      quickChannels,
      h('section', { class: 'wb-card' },
        h('div', { class: 'section-title' },
          h('h2', {}, `知识晋级与内容审核（${pendingProposals.length} 项待审）`),
          h('span', { class: 'muted' }, '所有 AI 生成与晋级写入均需明确确认')),
        pendingProposals.length
          ? h('div', { class: 'wb-hub-panel' }, ...pendingProposals.map(renderProposalCard))
          : h('p', { class: 'muted' }, '当前没有待审核的知识晋级或修订冲突。')),
      resolvedProposals.length ? h('details', { class: 'wb-card' },
        h('summary', { class: 'muted' }, `最近已处理的审核记录（${resolvedProposals.length}）`),
        h('div', { class: 'wb-hub-panel' }, ...resolvedProposals.map(renderProposalCard))) : null,
    ].filter(Boolean));
  }

  async function renderDeliveries(panelHost, ticket, scope) {
    const projects = getProjects();
    const perProject = await Promise.all(projects.map(p =>
      request('/deliveries?projectId=' + encodeURIComponent(p.id))
        .then(res => (res.deliveries || []).map(d => ({ ...d, projectId: p.id, projectTitle: p.title })))
        .catch(() => [])));
    if (!active || ticket !== generation || scope !== getScope()) return;
    const deliveries = perProject.flat();

    const rows = deliveries.map(d => {
      const [label, cls] = d.requiresReconciliation ? ['恢复后待对账', 'warn'] : (deliveryStateLabels[d.state] || [d.state, '']);
      return h('article', { class: 'wb-review-item' },
        h('div', { class: 'wb-review-item-head' },
          h('div', {},
            h('strong', {}, `${d.source} / ${d.sourceDeliveryId}`),
            h('p', { class: 'muted' }, `项目：${d.projectTitle || d.projectId || '未指定'}`)),
          h('span', { class: 'wb-pill ' + cls }, label)),
        h('div', { class: 'wb-header-actions' },
          d.receipt ? button('查看长期 Receipt 回执', () => openReceipt(d.id), 'secondary') : h('span', { class: 'muted' }, '所有必要对象校验并提交后生成长期回执'),
          d.projectId ? button('打开关联项目', () => openProjectBacklog(d.projectId), 'quiet') : null));
    });

    panelHost.replaceChildren(...[
      h('section', { class: 'wb-ai-section-grid' },
        h('article', { class: 'wb-ai-card' },
          h('div', { class: 'wb-ai-card-head' }, h('span', { class: 'wb-ai-icon-box' }, icon('import')), h('h3', {}, '从 ChatGPT / Library 接收交付')),
          h('p', {}, '导入 .wblibrary 资料包或结构化项目计划，逐项预览清单并保存校验回执。'),
          h('div', { class: 'wb-ai-card-actions' }, button('打开导入向导', openChatImport, 'primary'))),
        !location.hostname.includes('tauri') ? h('article', { class: 'wb-ai-card' },
          h('div', { class: 'wb-ai-card-head' }, h('span', { class: 'wb-ai-icon-box' }, icon('external')), h('h3', {}, '电脑工作进程与 Agent 交接')),
          h('p', {}, '为本机 OpenCode Go 工作进程或受限项目 Agent 生成 7 天可撤销授权文件。'),
          h('div', { class: 'wb-ai-card-actions' }, h('a', { class: 'text-button', href: getBase() + '/connections.html', target: '_blank', rel: 'noopener noreferrer' }, '打开工作进程接入页 →'))) : null),
      h('section', { class: 'wb-card' },
        h('div', { class: 'section-title' },
          h('h2', {}, `Agent Outbox 交付批次（${deliveries.length}）`),
          button('刷新列表', () => show('deliveries'), 'quiet')),
        rows.length
          ? h('div', { class: 'wb-hub-panel' }, ...rows)
          : h('p', { class: 'muted' }, '尚未收到 Agent Outbox 交付批次。独立 Agent 封存并校验入库后，长期回执会显示在这里。')),
    ].filter(Boolean));
  }

  async function renderTasks(panelHost, ticket, scope) {
    const jobs = await request('/jobs').catch(() => []);
    if (!active || ticket !== generation || scope !== getScope()) return;

    const rows = jobs.slice(0, 20).map(j => {
      const [label, cls] = jobStateLabels[j.state] || [j.state, ''];
      return h('article', { class: 'wb-review-item' },
        h('div', { class: 'wb-review-item-head' },
          h('strong', {}, (j.query || j.kind || '模型任务').slice(0, 120)),
          h('span', { class: 'wb-pill ' + cls }, label)),
        h('p', { class: 'muted' }, `通道：${j.route || 'local'} · 编号 ${j.id?.slice(0, 12) || '—'}${j.failure ? ' · ' + j.failure : ''}`));
    });

    panelHost.replaceChildren(...[
      h('section', { class: 'wb-ai-section-grid' },
        h('article', { class: 'wb-ai-card' },
          h('div', { class: 'wb-ai-card-head' }, h('span', { class: 'wb-ai-icon-box' }, icon('ask')), h('h3', {}, '基于资料库的 AI 对话')),
          h('p', {}, '围绕当前阅读文档或选定多份资料提问，自动保留固定版本与段落引用，私密资料外发需逐次确认。'),
          h('div', { class: 'wb-ai-card-actions' }, button('打开 AI 对话面板', () => openAssistant(), 'primary'))),
        isNative() && isLocal() && isOwner() ? h('article', { class: 'wb-ai-card' },
          h('div', { class: 'wb-ai-card-head' }, h('span', { class: 'wb-ai-icon-box' }, icon('ai')), h('h3', {}, '通用 AI 任务（密钥库授权）')),
          h('p', {}, '与科研项目资料隔离的独立模型调用窗口，受密钥库月度额度与撤销策略保护。'),
          h('div', { class: 'wb-ai-card-actions' }, button('启动通用 AI 任务', openGeneralAi, 'secondary'))) : null),
      h('section', { class: 'wb-card' },
        h('div', { class: 'section-title' },
          h('h2', {}, `后台任务队列（${jobs.length}）`),
          button('刷新状态', () => show('tasks'), 'quiet')),
        rows.length
          ? h('div', { class: 'wb-hub-panel' }, ...rows)
          : h('p', { class: 'muted' }, '当前没有排队或执行中的后台模型任务。')),
    ].filter(Boolean));
  }

  async function renderModels(panelHost, ticket, scope) {
    if (!active || ticket !== generation || scope !== getScope()) return;
    const localOwner = isNative() && isLocal() && isOwner();
    const agentRegBtn = isOwner() && dialog ? button('外部 Agent 注册中心', () => collabUI.openAgentRegistrationCenter(), 'secondary') : null;
    if (agentRegBtn) agentRegBtn.dataset.testid = 'aihub-agent-registry-btn';
    const costBtn = isOwner() && dialog ? button('统一模型计费与成本统计', () => collabUI.openCostStatisticsCenter(), 'secondary') : null;
    if (costBtn) costBtn.dataset.testid = 'aihub-cost-center-btn';

    panelHost.replaceChildren(
      h('section', { class: 'wb-ai-section-grid' },
        h('article', { class: 'wb-ai-card' },
          h('div', { class: 'wb-ai-card-head' }, h('span', { class: 'wb-ai-icon-box' }, icon('settings')), h('h3', {}, '日常对话与论文问答模型')),
          h('p', {}, '配置资料对话路由（本地 / 云端队列 / 通用 API / ChatGPT 订阅）与 PDF 论文伴读问答服务。'),
          h('div', { class: 'wb-ai-card-actions' }, button('打开 AI 模型设置', openAiSettings, 'primary'))),
        h('article', { class: 'wb-ai-card' },
          h('div', { class: 'wb-ai-card-head' }, h('span', { class: 'wb-ai-icon-box' }, icon('vault')), h('h3', {}, '模型密钥库与调用额度')),
          h('p', {}, localOwner
            ? '采用 Windows DPAPI 本机加密存储 API 密钥，按项目级 / 工作区级 / 通用级隔离授权并强制月度调用上限与日志审计。'
            : '密钥库与项目级配额管理仅在 Windows 本地库所有者会话中启用。'),
          h('div', { class: 'wb-ai-card-actions' },
            localOwner ? button('打开项目密钥库', openVault, 'primary') : null,
            localOwner ? button('通用 AI 任务', openGeneralAi, 'secondary') : null)),
        h('article', { class: 'wb-ai-card' },
          h('div', { class: 'wb-ai-card-head' }, h('span', { class: 'wb-ai-icon-box' }, icon('shield')), h('h3', {}, 'MCP、插件与外部工作进程')),
          h('p', {}, '控制本机 AI Agent（如 Codex）对项目资料、脉络提案与 Office 副本的访问边界，及 NAS 模型预算策略。'),
          h('div', { class: 'wb-ai-card-actions' },
            isOwner() && dialog ? button('统一 AI 权限中心', () => collabUI.openPermissionCenter(), 'primary') : null,
            agentRegBtn,
            costBtn,
            localOwner ? button('MCP 默认授权', openMcpSettings, 'secondary') : null,
            isNative() ? button('安装 Codex 本机插件', installCodex, 'secondary') : null,
            !isLocal() ? button('自动整理与模型预算', openAutomation, 'secondary') : null))));
  }

  navBtn?.addEventListener('click', () => show('reviews'));
  return {
    show,
    leave,
    refreshBadge,
    openPermissionCenter: () => collabUI.openPermissionCenter(),
    openAgentRegistrationCenter: () => collabUI.openAgentRegistrationCenter(),
    openCostStatisticsCenter: () => collabUI.openCostStatisticsCenter(),
    isActive: () => active,
  };
}
