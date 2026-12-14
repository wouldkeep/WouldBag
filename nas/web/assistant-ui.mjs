import { watchBackdrop } from './dialog-navigation.mjs';
import { assistantMode, assistantRouteDescription, chatModes, externalMode } from './assistant-request.mjs';
import { copyMarkdownText } from './markdown-copy.mjs';
import { renderMarkdown } from './markdown-preview.mjs';
import {
  createAssistantAvatarHost,
  getAssistantAvatarPreference,
  useAssistantAvatar,
} from './assistant-avatar-host.mjs';
import './avatars/hexagram-avatar.mjs';
import './avatars/line-avatar.mjs';

const DOCK_PREF_KEY = 'wouldbag-orb-dock-v1';

const STATE_LABELS = {
  idle: '待命',
  hover: '就绪',
  active: '对话中',
  thinking: '思考中',
  streaming: '正在输出',
  waiting: '等待处理',
  completed: '已完成',
  error: '发生异常',
};

/**
 * Assistant Core:
 * Strictly owns state machine, dialogue turns, jobs, panel lifecycle, drag/dock,
 * quick actions, context starters, and error handling.
 * Delegates ALL visual identity rendering to Assistant Avatar Host + registered Adapter.
 */
export function installAssistant({
  h, button, answer, jobs, scope, getSources, openRecord, openSettings, native, fullscreenWindow,
  onOpenPalette, onOpenReviews, openWorkspaceTools,
}) {
  let view = 'ball', edge = 'right', dockY = null, position = null, drag = null, suppressBallClick = false;
  let library, sources = [], turns = [], mode, busy = false, pollTimer, pollCount = 0;
  let fullscreenBefore = false, changingView = false;

  // Real runtime state tracking for the 8 AI states (strictly driven by live events)
  let isHovered = false;
  let hasError = false;
  let jobPhase = ''; // '' | 'queued' | 'leased'
  let completedTimer = null;
  let recentlyCompleted = false;
  let currentState = 'idle';
  let appContext = { view: 'studio', title: '工作台', kind: '', projectId: '', projectTitle: '', pendingReviews: 0 };

  try {
    const savedDock = JSON.parse(localStorage.getItem(DOCK_PREF_KEY) || 'null');
    if (savedDock && (savedDock.edge === 'left' || savedDock.edge === 'right')) edge = savedDock.edge;
    if (typeof savedDock?.dockY === 'number' && Number.isFinite(savedDock.dockY)) dockY = savedDock.dockY;
  } catch {}

  function saveDockPrefs() {
    try { localStorage.setItem(DOCK_PREF_KEY, JSON.stringify({ edge, dockY })); } catch {}
  }

  // --- Dock Trigger Shell & Decoupled Avatar Host Slot ---
  const avatarSlot = h('span', { class: 'assistant-avatar-slot', 'aria-hidden': 'true' });
  const badge = h('span', { class: 'avatar-status-badge', hidden: '' });
  const stateTag = h('span', { class: 'avatar-state-tag', hidden: '', role: 'status' });
  const ball = h('button', {
    type: 'button',
    class: 'assistant-ball avatar-trigger',
    title: 'AI 助手 · 点击展开对话，拖动可停靠边缘',
    'aria-label': '打开 AI 助手',
  }, avatarSlot, badge, stateTag);

  const popoverHeadTitle = h('strong', {}, 'AI 助手');
  const popoverStatePill = h('span', { class: 'assistant-state-pill' }, '待命');
  const popoverContext = h('p', { class: 'avatar-quick-context' }, '当前位于：工作台');
  const popoverActions = h('div', { class: 'avatar-quick-actions' });
  const popover = h('div', { class: 'avatar-quick-popover', role: 'region', 'aria-label': 'AI 快捷操作' },
    h('div', { class: 'avatar-quick-head' }, popoverHeadTitle, popoverStatePill),
    popoverContext,
    popoverActions);

  const dock = h('div', { class: 'assistant-avatar-dock', 'data-edge': edge, 'data-ai-state': 'idle' }, popover, ball);

  // --- Panel Header with Synced Mini Avatar Host & Live State Pill ---
  const miniAvatarSlot = h('span', { class: 'assistant-mini-avatar', 'data-ai-state': 'idle', 'aria-hidden': 'true' });
  const title = h('h2', { id: 'assistant-title' }, 'AI 助手');
  const headerStatePill = h('span', { class: 'assistant-state-pill', 'data-ai-state': 'idle' }, '待命');
  const headerBrand = h('div', { class: 'assistant-header-brand' }, miniAvatarSlot, title, headerStatePill);
  const controls = h('div', { class: 'assistant-controls' });
  const back = button('← 返回', () => switchView(view === 'full' ? 'panel' : 'ball'), 'quiet history-back');
  const header = h('header', { class: 'assistant-header' }, back, headerBrand, controls);
  const context = h('div', { class: 'assistant-context' });
  const starters = h('div', { class: 'assistant-starters', 'aria-label': '上下文快捷问题' });
  const transcript = h('div', { class: 'assistant-transcript', role: 'log', 'aria-label': '对话记录', tabindex: 0 });
  const status = h('p', { class: 'assistant-status', role: 'status' });
  const compose = h('form', { class: 'assistant-compose' });
  const queryLabel = h('label', { for: 'assistant-query', class: 'sr-only' }, '输入问题或追问');
  const query = h('textarea', { id: 'assistant-query', rows: 3, maxlength: 4000, placeholder: '输入问题（Ctrl+Enter 发送）' });
  const allow = h('input', { type: 'checkbox' });
  const privacy = h('label', { class: 'check assistant-consent' }, allow, '同意本次发送所选私密资料');
  const send = h('button', { type: 'submit', class: 'primary' }, '发送');
  const actions = h('div', { class: 'assistant-actions' }, privacy, send);
  const panel = h('aside', { class: 'assistant-panel', 'aria-labelledby': 'assistant-title' }, header, context, starters, transcript, status, compose);
  const shield = h('div', { class: 'assistant-shield', 'aria-hidden': 'true' });
  const overlay = h('div', { class: 'assistant-overlay' }, dock, shield, panel);
  const resetGesture = watchBackdrop(shield, () => {
    if (view === 'panel' && !drag) switchView('ball').catch(showError);
  }, panel);

  function iconControl(symbol, label, action) {
    const node = button(symbol, action, 'quiet assistant-icon');
    node.setAttribute('aria-label', label);
    node.title = label;
    return node;
  }
  const shrink = iconControl('–', '收起 AI 助手', () => switchView('ball'));
  const expand = iconControl('⛶', '全屏 AI 对话', () => switchView(view === 'full' ? 'panel' : 'full'));
  const settings = iconControl('⚙', 'AI 设置', openSettings);
  controls.append(settings, shrink, expand);
  const workspaceTools=button('管理工作区',openWorkspaceTools,'secondary assistant-workspace-tools');
  workspaceTools.hidden=true;
  compose.append(workspaceTools,queryLabel, query, actions);
  document.body.append(overlay);

  // Mount decoupled pluggable Avatar Hosts (dock trigger + panel header)
  const dockAvatarHost = createAssistantAvatarHost({
    container: avatarSlot,
    surface: 'dock',
    size: innerWidth <= 650 ? 32 : 36,
    avatarId: getAssistantAvatarPreference(),
    onAvatarChange({ descriptor }) {
      ball.dataset.frameless = descriptor?.capabilities?.frameless ? 'true' : 'false';
      ball.dataset.avatarKind = descriptor?.kind || 'custom';
      dock.dataset.avatarId = descriptor?.id || 'line';
    },
  });

  const headerAvatarHost = createAssistantAvatarHost({
    container: miniAvatarSlot,
    surface: 'header',
    size: 22,
    avatarId: getAssistantAvatarPreference(),
    onAvatarChange({ descriptor }) {
      miniAvatarSlot.dataset.frameless = descriptor?.capabilities?.frameless ? 'true' : 'false';
    },
  });

  // --- Real 8-State Derivation (NEVER faked) ---
  function computeAiState() {
    const last = turns.at(-1);
    if (hasError) return 'error';
    if (jobPhase === 'leased') return 'streaming';
    if (busy || Boolean(last?.jobId)) return 'thinking';
    if (recentlyCompleted) return 'completed';
    if (view !== 'ball') return 'active';
    if (Boolean(last?.manual) || appContext.pendingReviews > 0) return 'waiting';
    if (isHovered) return 'hover';
    return 'idle';
  }

  function refreshAvatarState() {
    const next = computeAiState();
    currentState = next;
    dock.dataset.aiState = next;
    miniAvatarSlot.dataset.aiState = next;
    headerStatePill.dataset.aiState = next;
    popoverStatePill.dataset.aiState = next;

    const metaPayload = {
      pendingCount: appContext.pendingReviews,
      contextTitle: appContext.title || '',
      contextKind: appContext.kind || '',
      hasError,
    };
    const interactionPatch = {
      hovered: isHovered,
      panelOpen: view !== 'ball',
    };
    dockAvatarHost.setInteraction(interactionPatch);
    headerAvatarHost.setInteraction(interactionPatch);
    dockAvatarHost.updateState(next, metaPayload);
    headerAvatarHost.updateState(next, metaPayload);

    const label = next === 'waiting' && appContext.pendingReviews > 0
      ? `待审核 ${appContext.pendingReviews}`
      : STATE_LABELS[next] || '待命';
    headerStatePill.textContent = label;
    popoverStatePill.textContent = label;

    // Status rim badge (real pending count or real error alert)
    if (next === 'error') {
      badge.textContent = '!';
      badge.hidden = false;
    } else if (appContext.pendingReviews > 0) {
      badge.textContent = appContext.pendingReviews > 99 ? '99+' : String(appContext.pendingReviews);
      badge.hidden = false;
    } else {
      badge.textContent = '';
      badge.hidden = true;
    }

    // Live floating tag only for active runtime phases while minimized
    const tagMap = {
      thinking: '正在思考…',
      streaming: '正在输出回答…',
      completed: '回答已完成',
      error: '任务未完成，点击查看',
    };
    if (view === 'ball' && tagMap[next]) {
      stateTag.textContent = tagMap[next];
      stateTag.hidden = false;
    } else {
      stateTag.hidden = true;
    }
    renderPopover();
  }

  function triggerCompletedPulse() {
    clearTimeout(completedTimer);
    recentlyCompleted = true;
    refreshAvatarState();
    completedTimer = setTimeout(() => {
      recentlyCompleted = false;
      refreshAvatarState();
    }, 3200);
  }

  function shortLabel(str, limit = 16) {
    const s = String(str || '').trim();
    return s.length > limit ? s.slice(0, limit - 1) + '…' : s;
  }

  function renderPopover() {
    const ctxText = appContext.projectTitle && appContext.kind !== 'project'
      ? `当前：${shortLabel(appContext.title, 18)} · ${shortLabel(appContext.projectTitle, 12)}`
      : `当前上下文：${shortLabel(appContext.title || '工作台', 22)}`;
    popoverContext.textContent = ctxText;

    const btns = [];
    const currentSources = getSources().filter(item => typeof item?.id === 'string');
    if (currentSources.length) {
      btns.push(button(`就「${shortLabel(currentSources[0].title, 12)}」提问`, () => open(currentSources), 'avatar-quick-btn'));
    } else {
      btns.push(button('打开 AI 协同对话', () => open(), 'avatar-quick-btn'));
    }
    if (appContext.pendingReviews > 0 && onOpenReviews) {
      btns.push(button(`审核 ${appContext.pendingReviews} 项待审 AI 建议`, () => {
        dock.classList.remove('popover-open');
        return onOpenReviews();
      }, 'avatar-quick-btn'));
    }
    if (onOpenPalette) {
      btns.push(button('全局命令面板（Ctrl+K）', () => {
        dock.classList.remove('popover-open');
        return onOpenPalette();
      }, 'avatar-quick-btn'));
    }
    if (currentSources.length) {
      btns.push(button('新建通用研究对话', () => open([]), 'avatar-quick-btn'));
    }
    popoverActions.replaceChildren(...btns);
  }

  function renderStarters() {
    if (turns.length > 0 || busy) {
      starters.hidden = true;
      return;
    }
    starters.hidden = false;
    const isProject = appContext.kind === 'project' || Boolean(sources[0]?.kind === 'project');
    const hasDoc = sources.length > 0 && !isProject;
    const prompts = isProject
      ? ['梳理当前项目最关键的阻塞与下一步任务', '检查本项目验收边界与待补数据来源', '总结本阶段风险清单与验证建议']
      : hasDoc
        ? ['提炼这份资料的核心方法、参数与结论', '列出文中的关键假设与需要复核的依据', '将本文要点转化为可执行的项目任务清单']
        : ['帮我梳理当前最优先推进的科研事项', '总结跨项目共享资料的整理与引用规范', '如何让 AI 产出经过 Outbox 与审核进入正式库'];

    starters.replaceChildren(...prompts.map(text =>
      button(text, () => {
        if (query.disabled) return;
        query.value = text;
        query.focus();
      }, 'assistant-starter-chip')));
  }

  dock.addEventListener('pointerenter', () => { isHovered = true; refreshAvatarState(); });
  dock.addEventListener('pointerleave', () => { isHovered = false; dock.classList.remove('popover-open'); refreshAvatarState(); });
  ball.addEventListener('focus', () => dockAvatarHost.setInteraction({ focused: true }));
  ball.addEventListener('blur', () => dockAvatarHost.setInteraction({ focused: false }));

  const clamp = (value, lower, upper) => Math.max(lower, Math.min(value, Math.max(lower, upper)));
  function renderPosition() {
    panel.hidden = view === 'ball';
    shield.hidden = view !== 'panel';
    dock.hidden = view !== 'ball';
    panel.classList.toggle('assistant-full', view === 'full');
    expand.title = view === 'full' ? '还原 AI 对话' : '全屏 AI 对话';
    expand.setAttribute('aria-label', expand.title);
    dock.dataset.edge = edge;
    ball.dataset.edge = edge;
    dockAvatarHost.setSize(innerWidth <= 650 ? 32 : 36);

    if (dockY !== null) {
      const clampedTop = clamp(dockY - 25, 64, innerHeight - 72);
      dock.style.top = clampedTop + 'px';
      dock.style.bottom = 'auto';
      dock.dataset.valign = clampedTop < 260 ? 'top' : 'bottom';
    } else {
      dock.style.removeProperty('top');
      dock.style.removeProperty('bottom');
      dock.dataset.valign = 'bottom';
    }

    if (view === 'panel' && position) {
      const { width, height } = panel.getBoundingClientRect();
      panel.style.left = clamp(position.x, 8, innerWidth - width - 8) + 'px';
      panel.style.top = clamp(position.y, 8, innerHeight - height - 8) + 'px';
      panel.style.right = panel.style.bottom = 'auto';
    } else {
      for (const property of ['left', 'top', 'right', 'bottom']) panel.style.removeProperty(property);
    }
    refreshAvatarState();
  }

  async function switchView(next) {
    if (changingView || view === next) return;
    changingView = true;
    try {
      if (view === 'full' && native) await fullscreenWindow(fullscreenBefore);
      if (next === 'full' && native) fullscreenBefore = await fullscreenWindow(true);
      resetGesture();
      view = next;
      if (view !== 'ball') {
        isHovered = false;
        dock.classList.remove('popover-open');
      }
      renderPosition();
      if (view === 'ball') ball.focus({ preventScroll: true });
      else query.focus({ preventScroll: true });
    } finally { changingView = false; }
  }

  function beginDrag(event, surface) {
    if (!event.isPrimary || event.button !== 0 || (surface === 'panel' && event.target.closest('button'))) return;
    if (surface === 'panel' && view !== 'panel') return;
    const target = event.currentTarget;
    const box = (surface === 'panel' ? panel : ball).getBoundingClientRect();
    drag = { surface, id: event.pointerId, startX: event.clientX, startY: event.clientY, dx: event.clientX - box.left, dy: event.clientY - box.top, moved: false };
    target.setPointerCapture(event.pointerId);
  }
  function dragTo(event) {
    if (drag?.id !== event.pointerId) return;
    if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) >= 5) drag.moved = true;
    if (!drag.moved) return;
    if (drag.surface === 'panel') {
      position = { x: event.clientX - drag.dx, y: event.clientY - drag.dy };
      overlay.dataset.dock = event.clientX <= innerWidth * .1 ? 'left' : event.clientX >= innerWidth * .9 ? 'right' : '';
    } else {
      edge = event.clientX < innerWidth / 2 ? 'left' : 'right';
      dockY = event.clientY;
    }
    renderPosition();
  }
  function endDrag(event, cancelled = false) {
    if (drag?.id !== event.pointerId) return;
    const finished = drag;
    drag = null;
    const zone = overlay.dataset.dock;
    delete overlay.dataset.dock;
    if (cancelled || !finished.moved) return;
    if (finished.surface === 'ball') {
      suppressBallClick = true;
      saveDockPrefs();
      setTimeout(() => { suppressBallClick = false; }, 0);
    } else if (zone) {
      edge = zone;
      dockY = event.clientY;
      position = null;
      saveDockPrefs();
      switchView('ball');
    }
  }
  for (const [element, surface] of [[header, 'panel'], [ball, 'ball']]) {
    element.addEventListener('pointerdown', event => beginDrag(event, surface));
    element.addEventListener('pointermove', dragTo);
    element.addEventListener('pointerup', endDrag);
    element.addEventListener('pointercancel', event => endDrag(event, true));
  }
  function returnFromPanel(event) {
    if (view === 'ball' || event.defaultPrevented || event.isComposing ||
        document.querySelector('dialog[open]') || drag) return;
    if (event.key !== 'Escape' && !(event.altKey && event.key === 'ArrowLeft')) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) switchView(view === 'full' ? 'panel' : 'ball').catch(showError);
  }
  document.addEventListener('keydown', returnFromPanel, true);
  ball.addEventListener('click', () => { if (!suppressBallClick) open().catch(showError); });
  const onResize = () => renderPosition();
  const onScopeChanged = () => { reset([]); render(); };
  window.addEventListener('resize', onResize);
  window.addEventListener('wouldbag-chat-scope-changed', onScopeChanged);

  const sourceKey = list => JSON.stringify(list.map(({ id, revision }) => [id, revision]));
  function reset(nextSources) {
    clearTimeout(pollTimer);
    clearTimeout(completedTimer);
    library = scope();
    sources = nextSources;
    turns = [];
    query.value = '';
    allow.checked = false;
    mode = undefined;
    hasError = false;
    jobPhase = '';
    recentlyCompleted = false;
    status.textContent = '';
    status.classList.remove('error');
    refreshAvatarState();
  }

  async function open(selection) {
    const explicit = Array.isArray(selection);
    const next = (explicit ? selection : getSources()).filter(item => typeof item?.id === 'string').slice(0, 24);
    if (library !== scope() || (explicit && sourceKey(next) !== sourceKey(sources))) {
      if (busy) throw Error('当前问题正在处理，请稍候。');
      reset(next);
    }
    if (view === 'ball') await switchView('panel');
    render();
    query.focus({ preventScroll: true });
  }

  function syncAppContext(patch = {}) {
    appContext = { ...appContext, ...patch };
    refreshAvatarState();
    if (view !== 'ball') renderStarters();
  }

  function showError(error) {
    hasError = true;
    jobPhase = '';
    status.classList.add('error');
    status.textContent = typeof error === 'string' ? error : error.message || '本次操作未完成。';
    refreshAvatarState();
  }

  function updateStatus(text) {
    hasError = false;
    status.classList.remove('error');
    status.textContent = text;
    refreshAvatarState();
  }

  function render() {
    const route = mode || assistantMode(native);
    context.replaceChildren(
      h('div', {}, h('strong', {}, chatModes[route]),
        h('p', { class: 'muted' }, assistantRouteDescription(route)),
        h('p', {}, sources.length ? sources.map(item => item.title).join('、') : '当前对话未附指定资料')),
      button('新对话', () => {
        if (busy) return;
        reset(getSources().filter(item => item?.id).slice(0, 24));
        render();
        query.focus();
      }, 'quiet'),
    );
    renderStarters();
    const last = turns.at(-1);
    send.disabled = busy || Boolean(last?.jobId || last?.manual);
    query.disabled = send.disabled;
    query.placeholder = turns.some(turn => turn.answer) ? '继续追问（Ctrl+Enter 发送）…' : '输入问题（Ctrl+Enter 发送）';
    privacy.hidden = !externalMode(route) || !sources.length;

    transcript.replaceChildren(...turns.map(turn => {
      const question = h('p', { class: 'assistant-question' }, turn.question);
      const reply = h('article', { class: 'assistant-answer markdown-body' }, turn.answer || '');
      const footer = h('div', { class: 'assistant-answer-actions' });
      if (turn.route) footer.append(h('span', { class: 'muted' },
        chatModes[turn.route] + ' · ' + assistantRouteDescription(turn.route)));
      if (turn.answer) {
        renderMarkdown(reply, turn.answer, undefined, { isCurrent: () => reply.isConnected }).catch(() => {});
        if (turn.model) footer.append(h('span', { class: 'muted' }, turn.model));
        footer.append(button('复制回答', () => copyMarkdownText(turn.answer), 'quiet'));
      }
      if (turn === last && !busy && !turn.jobId) {
        footer.append(button(turn.answer || turn.manual ? '重新生成' : '重试', () => submit(turn, Boolean(turn.answer || turn.manual)), 'quiet'));
        if (turn.answer) footer.append(button('继续追问', () => query.focus(), 'quiet'));
      }
      if (turn === last && turn.jobId) footer.append(button('刷新任务状态', () => checkJob(turn), 'quiet'));
      const paste = turn.manual ? h('textarea', { rows: 3, maxlength: 24000, 'aria-label': '从 ChatGPT 粘贴回答' }) : null;
      const pasteForm = paste ? h('div', { class: 'assistant-paste' }, h('label', {}, '从 ChatGPT 粘贴回答', paste),
        button('保存为本次回答', () => {
          const text = paste.value.trim();
          if (!text) throw Error('请粘贴回答。');
          turn.answer = text;
          turn.manual = false;
          updateStatus('回答已保存。');
          triggerCompletedPulse();
          render();
          query.focus();
        }, 'secondary')) : null;
      const referenceLinks = (turn.references || []).map((record, index) =>
        button('S' + (index + 1) + ' · ' + record.title, async () => {
          if (library !== scope()) throw Error('请先切回这段对话所用的资料库。');
          await switchView('ball');
          return openRecord(record.id, record.revision);
        }, 'quiet'));
      return h('section', { class: 'assistant-turn' }, question, turn.answer ? reply : null,
        referenceLinks.length ? h('div', { class: 'assistant-references' }, referenceLinks) : null, pasteForm, footer);
    }));
    transcript.scrollTop = transcript.scrollHeight;
    refreshAvatarState();
  }

  async function checkJob(turn) {
    clearTimeout(pollTimer);
    if (!turns.includes(turn) || library !== scope() || !turn.jobId) return;
    try {
      const currentJobs = await jobs();
      if (!turns.includes(turn) || library !== scope() || !turn.jobId) return;
      const job = currentJobs.find(item => item.id === turn.jobId);
      if (job?.result?.claims?.length) {
        turn.answer = job.result.claims.map(claim => claim.text).join('\n\n');
        turn.jobId = null;
        jobPhase = '';
        updateStatus('回答已返回，可继续追问。');
        triggerCompletedPulse();
        render();
        return;
      }
      if (job && ['failed', 'cancelled'].includes(job.state)) {
        turn.jobId = null;
        turn.requestKey = undefined;
        jobPhase = '';
        showError(Error(job.failure || '工作进程未完成回答。'));
        render();
        return;
      }
      jobPhase = job?.state === 'leased' ? 'leased' : 'queued';
      updateStatus(jobPhase === 'leased' ? '工作进程正在生成回答…' : '任务已排队，等待工作进程领取。');
    } catch (error) { showError(error); }
    if (++pollCount < 60) pollTimer = setTimeout(() => checkJob(turn), 2500);
  }

  async function submit(turn, regenerate = false) {
    if (busy) return;
    if (library !== scope()) return showError(Error('资料库已切换。请点击「新对话」后继续。'));
    if (regenerate) turn.requestKey = undefined;
    mode ||= assistantMode(native);
    turn.route = mode;
    const agreed = allow.checked;
    allow.checked = false;
    busy = true;
    hasError = false;
    jobPhase = '';
    const submittedLibrary = library;
    updateStatus(regenerate ? '正在重新生成…' : '正在处理问题…');
    render();
    try {
      const result = await answer({ turn, earlier: turns.slice(0, turns.indexOf(turn)), sources, mode, agreed, library });
      if (library !== submittedLibrary || !turns.includes(turn)) return;
      Object.assign(turn, result);
      if (turn.jobId) {
        pollCount = 0;
        jobPhase = 'queued';
        updateStatus('任务已提交，等待工作进程回答。');
        pollTimer = setTimeout(() => checkJob(turn), 1200);
      } else if (turn.manual) {
        updateStatus('问题已复制。在 ChatGPT 发送后，可将回答粘贴回来。');
      } else {
        updateStatus('回答已完成。');
        triggerCompletedPulse();
      }
    } catch (error) {
      if (library === submittedLibrary && turns.includes(turn)) {
        if (!turns.some(item => item.answer || item.jobId)) mode = undefined;
        showError(error);
      }
    } finally {
      busy = false;
      render();
      if (view !== 'ball' && !query.disabled) query.focus({ preventScroll: true });
    }
  }

  compose.addEventListener('submit', event => {
    event.preventDefault();
    const value = query.value.trim();
    if (!value || send.disabled) return;
    const turn = { question: value };
    turns.push(turn);
    if (turns.length > 12) turns.shift();
    query.value = '';
    submit(turn);
  });
  query.addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      compose.requestSubmit();
    }
  });

  renderPosition();

  return {
    toggleWorkspaceTools:visible=>{workspaceTools.hidden=!visible;},
    async minimizeForGuide(){if(view==='panel')await switchView('ball');},
    open,
    syncAppContext,
    getState: () => currentState,
    switchAvatar: id => useAssistantAvatar(id),
    getAvatarInfo: () => ({
      activeId: dockAvatarHost.getActiveAvatarId(),
      requestedId: dockAvatarHost.getRequestedAvatarId(),
      fallback: dockAvatarHost.isFallbackActive(),
      descriptor: dockAvatarHost.getActiveDescriptor(),
    }),
    destroy() {
      clearTimeout(pollTimer);
      clearTimeout(completedTimer);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('wouldbag-chat-scope-changed', onScopeChanged);
      dockAvatarHost.destroy();
      headerAvatarHost.destroy();
      document.removeEventListener('keydown', returnFromPanel, true);
      overlay.remove();
    },
  };
}
