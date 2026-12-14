import { icon } from './icons.mjs';
import { allEntries } from './entries-pages.mjs';
import { plainExcerpt } from './studio-ui.mjs';
import { purposeLabels } from './project-relations-ui.mjs';

export function installProjectsHub({
  onVisit, h, button, request, flushEditor, leaveOthers, openProject, openStages, openDeliveries,
  createProject, canUseBacklog, importProjectTemplate, getScope,
}) {
  const workspace = document.querySelector('.workspace');
  const host = document.querySelector('#projects-hub');
  const navBtn = document.querySelector('#projects-nav');
  let active = false, generation = 0, purposeFilter = '', queryText = '';

  function leave() {
    active = false;
    ++generation;
    workspace.classList.remove('projects-view');
    if (host) host.hidden = true;
    navBtn?.classList.remove('active');
    navBtn?.setAttribute('aria-current', 'false');
  }

  function purposeBadge(purpose) {
    if (!purpose) return null;
    const cls = purpose === 'execution' ? 'info' : purpose === 'parent' ? 'warn' : '';
    return h('span', { class: 'wb-pill ' + cls }, purposeLabels[purpose] || purpose);
  }

  async function show() {
    await flushEditor();
    leaveOthers?.('projects');
    onVisit?.('projects', '项目总览', show, '#projects-hub');
    const ticket = ++generation;
    const scope = getScope();
    active = true;
    workspace.classList.add('projects-view');
    workspace.classList.remove('reading', 'home-view', 'idea-view', 'ai-view');
    host.hidden = false;
    navBtn?.classList.add('active');
    navBtn?.setAttribute('aria-current', 'page');
    document.querySelector('#view-title').textContent = '项目';
    host.setAttribute('aria-busy', 'true');
    host.replaceChildren(h('div', { class: 'wb-page-wrap' }, h('p', { class: 'muted', role: 'status' }, '正在读取项目总览…')));

    try {
      const [projectData, allData] = await Promise.all([
        allEntries(request, '/entries?kind=project'),
        allEntries(request, '/entries'),
      ]);
      if (!active || ticket !== generation || scope !== getScope()) return;

      const projects = projectData.records.filter(p => !p.deletedAt);
      const countEl = document.querySelector('#nav-projects-count');
      if (countEl) {
        countEl.textContent = String(projects.length);
        countEl.hidden = !projects.length;
      }

      const memberCounts = new Map();
      for (const r of allData.records) {
        if (r.deletedAt || r.kind === 'project') continue;
        for (const pid of (r.projectIds || [])) {
          memberCounts.set(pid, (memberCounts.get(pid) || 0) + 1);
        }
      }

      const searchInput = h('input', {
        type: 'search',
        value: queryText,
        placeholder: '按项目名称或标签筛选…',
        'aria-label': '筛选项目',
      });
      const grid = h('div', { class: 'wb-project-grid' });
      const statusText = h('p', { class: 'muted tabular' });

      const tabs = [['', '全部项目'], ['execution', '执行项目'], ['parent', '父项目'], ['archive', '资料档案']];
      const tabBar = h('div', { class: 'segmented-tabs', role: 'tablist', 'aria-label': '按项目用途筛选' });

      function renderTabs() {
        tabBar.replaceChildren(...tabs.map(([key, label]) => {
          const b = button(label, () => {
            purposeFilter = key;
            renderTabs();
            renderGrid();
          }, 'segmented-tab' + (purposeFilter === key ? ' active' : ''));
          b.setAttribute('role', 'tab');
          b.setAttribute('aria-selected', String(purposeFilter === key));
          return b;
        }));
      }

      function renderGrid() {
        const term = queryText.trim().toLowerCase();
        const filtered = projects.filter(p => {
          if (purposeFilter && (p.projectPurpose || '') !== purposeFilter) return false;
          if (!term) return true;
          const hay = [p.title, ...(p.tags || []), p.snippet || ''].join(' ').toLowerCase();
          return hay.includes(term);
        });

        statusText.textContent = `显示 ${filtered.length} / ${projects.length} 个在用项目`;

        if (!filtered.length) {
          grid.replaceChildren(h('section', { class: 'wb-card' },
            h('h2', {}, projects.length ? '没有匹配的项目' : '尚未建立研究项目'),
            h('p', { class: 'muted' }, projects.length ? '尝试切换用途筛选或清空关键词。' : '把相关资料、阶段、工作包和研究版本组织到同一个项目中，随时接续。'),
            h('div', { class: 'wb-header-actions' },
              projects.length ? button('清除筛选', () => { purposeFilter = ''; queryText = ''; searchInput.value = ''; renderTabs(); renderGrid(); }, 'secondary') : null,
              button('新建项目', createProject, 'primary'))));
          return;
        }

        const cards = filtered.map(p => {
          const members = memberCounts.get(p.id) || 0;
          const progressHost = h('div', { class: 'wb-project-progress-row' },
            h('span', { class: 'tabular' }, `${members} 份关联资料`),
            h('span', { class: 'muted' }, '·'),
            h('span', { class: 'tabular' }, `修订 v${p.revision}`));

          const card = h('article', { class: 'wb-project-card' },
            h('div', { class: 'wb-project-card-head' },
              h('h2', {}, p.title),
              purposeBadge(p.projectPurpose)),
            h('p', { class: 'wb-project-excerpt' }, plainExcerpt(p.snippet || p.body || '').slice(0, 140) || '点击进入项目脉络，规划研究阶段、任务与验收依据。'),
            (p.tags && p.tags.length) ? h('div', { class: 'record-chips-row' }, ...p.tags.slice(0, 4).map(t => h('span', { class: 'wb-tag-chip' }, '#' + t))) : null,
            progressHost,
            h('div', { class: 'wb-project-card-footer' },
              button(canUseBacklog() ? '进入项目脉络' : '打开项目', () => openProject(p.id, true), 'primary'),
              button('概览', () => openProject(p.id, false), 'secondary'),
              button('阶段与版本', () => openStages(p), 'quiet'),
              button('交付回执', () => openDeliveries(p), 'quiet')));

          if (canUseBacklog()) {
            request('/project-backlog/' + encodeURIComponent(p.id)).then(snap => {
              if (!active || ticket !== generation || !progressHost.isConnected) return;
              const { done, total } = snap.progress || { done: 0, total: 0 };
              const pct = total ? Math.round((done / total) * 100) : 0;
              const stageCount = snap.plan?.stages?.length || 0;
              const barFill = h('div', { class: 'wb-project-progress-fill' });
              barFill.style.width = pct + '%';
              progressHost.replaceChildren(...[
                h('span', { class: 'tabular' }, total ? `${done}/${total} 已验收` : `${stageCount} 个阶段`),
                total ? h('div', { class: 'wb-project-progress-bar', 'aria-hidden': 'true' }, barFill) : null,
                h('span', { class: 'tabular' }, `${members} 份资料`),
              ].filter(Boolean));
            }).catch(() => {});
          }
          return card;
        });

        grid.replaceChildren(...cards);
      }

      searchInput.addEventListener('input', () => {
        queryText = searchInput.value;
        renderGrid();
      });

      renderTabs();
      renderGrid();

      const headerActions = h('div', { class: 'wb-header-actions' },
        importProjectTemplate ? importProjectTemplate() : null,
        button('新建项目', createProject, 'primary'));

      host.replaceChildren(h('div', { class: 'wb-page-wrap' },
        h('header', { class: 'wb-page-header' },
          h('div', {},
            h('h1', {}, '研究项目'),
            h('p', {}, '按总目标 → 阶段 → 工作包 → 任务管理科研进程，并直接关联资料、研究版本与交付回执。')),
          headerActions),
        h('section', { class: 'idea-toolbar-card' },
          h('div', { class: 'idea-quick-bar' },
            tabBar,
            h('div', { class: 'idea-search-inline' }, searchInput)),
          statusText),
        grid));
    } catch (error) {
      if (ticket !== generation) return;
      host.replaceChildren(h('div', { class: 'wb-page-wrap' },
        h('section', { class: 'wb-card' },
          h('h2', {}, '项目列表暂时未能读取'),
          h('p', { class: 'error' }, error.message),
          button('重新读取', show, 'primary'))));
    } finally {
      if (ticket === generation) host.setAttribute('aria-busy', 'false');
    }
  }

  navBtn?.addEventListener('click', () => show());
  return { show, leave, isActive: () => active };
}
