import { icon } from './icons.mjs';
import { allEntries } from './entries-pages.mjs';
import { backlogProgress, taskPriorities, taskStates } from './backlog-model.mjs';

export const plainExcerpt = text => String(text || '')
  .split(/\r?\n/)
  .filter(line => !/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line))
  .map(line => line.split('|').length > 2 ? line.replace(/\|/g, ' ') : line)
  .join(' ')
  .replace(/(?:^|\s)#{1,6}\s+/g, ' ')
  .replace(/[*_`]+/g, '')
  .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  .replace(/\s+/g, ' ')
  .trim();

const stageLabels = { active: '进行中', paused: '已暂停', completed: '已完成' };
const kinds = { inbox: '收件箱', resource: '资料', note: '笔记', knowledge: '知识', project: '项目', output: '成果', idea: '灵感' };
const versionState = v => v.state === 'sealed' ? '已封存' : '草稿';

export function installStudio({
  h, button, request, notice, flushEditor, openRecord, openProjectBacklog, openProjectTask, openStages, openVersion,
  createProject, createNote, importFiles, welcomeCallout, goKind, goProjects, goMatrix, goIdeas, goAiHub, openClassification,
  onVisit, onEnter, captureIdea, canUseBacklog, onContextSync, getScope, getDraftCount,
}) {
  const root = document.querySelector('.workspace');
  const host = document.querySelector('#studio-home');
  const navHome = document.querySelector('#studio-nav');
  const shortcuts = document.querySelector('#project-shortcuts');
  let generation = 0, initial = true, active = false, contextScope = '';
  let contexts = new Map(), projectIndex = new Map(), projectStages = new Map(), contextScans = new Map();

  function scope() {
    const next = getScope();
    if (next !== contextScope) {
      contexts.clear();
      projectIndex.clear();
      projectStages.clear();
      contextScans.clear();
      contextScope = next;
    }
    return next;
  }

  async function collectContexts(project, stages, versions, recommended) {
    const currentScope = scope();
    projectIndex.set(project.id, project);
    projectStages.set(project.id, stages);
    for (const [key, value] of contexts) if (value.projectId === project.id) contexts.delete(key);
    const ordered = [...versions]
      .filter(v => !v.deletedAt)
      .sort((a, b) => Number(a.id === recommended) - Number(b.id === recommended) || (Date.parse(a.updatedAt) || 0) - (Date.parse(b.updatedAt) || 0) || a.id.localeCompare(b.id));
    const scan = { total: ordered.length, loaded: 0, failed: 0 };
    contextScans.set(project.id, scan);
    for (const meta of ordered) {
      try {
        const full = await request('/research-versions/' + meta.id);
        if (getScope() !== currentScope || contextScans.get(project.id) !== scan) return;
        for (const m of full.members) {
          const key = m.entryId + ':' + m.revision;
          contexts.set(key, {
            entryId: m.entryId, memberRevision: m.revision, projectId: project.id, projectTitle: project.title,
            stageId: full.stageId, stageName: stages.find(s => s.id === full.stageId)?.name || '研究阶段',
            versionId: full.id, versionName: full.name, state: full.state, parentVersionId: full.parentVersionId,
          });
        }
        scan.loaded++;
      } catch {
        scan.failed++;
      }
    }
  }

  function contextWarning(projectId) {
    const scan = contextScans.get(projectId);
    return scan?.failed
      ? h('p', { class: 'muted', role: 'status' }, `版本内容已读取 ${scan.loaded} / ${scan.total} 个；${scan.failed} 个版本暂不可读，请打开相应版本核对。`)
      : null;
  }

  function contextFor(id, revision) {
    scope();
    return contexts.get(id + ':' + revision) || null;
  }

  function projectContextFor(record) {
    scope();
    if (record.kind === 'project') return null;
    const p = (record.projectIds || []).map(id => projectIndex.get(id)).find(Boolean);
    if (!p) return null;
    const stages = projectStages.get(p.id) || [];
    const activeStage = stages.find(s => s.state === 'active' && !s.deletedAt);
    return {
      projectId: p.id, projectTitle: p.title,
      stageName: activeStage ? '进行中阶段：' + activeStage.name : '尚未指定阶段',
      projectOnly: true, memberRevision: record.revision,
    };
  }

  function contextBar(c, revision) {
    return h('section', { class: 'research-context', 'aria-label': '当前研究上下文' },
      h('div', { class: 'context-path' },
        button(c.projectTitle, () => open(c.projectId, c.projectId), 'text-button'),
        h('span', {}, '/'),
        h('span', {}, c.stageName)),
      h('div', { class: 'context-version' },
        h('span', { class: 'context-version-icon', 'aria-hidden': 'true' }, icon(c.projectOnly ? 'project' : 'output')),
        c.projectOnly
          ? button('选择研究版本', () => openStages({ id: c.projectId, title: c.projectTitle, kind: 'project' }), 'text-button')
          : button(c.versionName, () => openVersion(c.versionId), 'text-button'),
        h('span', { class: 'context-fixed tabular' }, c.projectOnly ? `当前修订 v${revision}` : c.contextOnly ? '正在核对引用来源' : `固定修订 v${c.memberRevision}`),
        !c.projectOnly ? h('span', { class: 'state-pill ' + (c.state === 'sealed' ? 'sealed' : 'draft') }, c.state === 'sealed' ? '已封存' : '草稿') : null));
  }

  function leave() {
    active = false;
    ++generation;
    root.classList.remove('home-view');
    host.hidden = true;
    navHome.classList.remove('active');
    navHome.setAttribute('aria-current', 'false');
  }

  function context(title) {
    const el = document.querySelector('#view-title');
    if (el) el.textContent = title;
  }

  const prefKey = () => 'wouldbag-studio-project-v2:' + getScope();
  function remember(id) { localStorage.setItem(prefKey(), id); }

  async function open(id, projectId) {
    if (projectId) remember(projectId);
    leave();
    return openRecord(id);
  }

  function updateProjects(projects) {
    scope();
    for (const p of projects) projectIndex.set(p.id, p);
    const countBadge = document.querySelector('#nav-projects-count');
    if (countBadge) {
      countBadge.textContent = String(projects.length);
      countBadge.hidden = !projects.length;
    }
    shortcuts.replaceChildren(...projects.slice(0, 6).map(p => {
      const b = button('', () => open(p.id, p.id), 'project-shortcut');
      b.dataset.projectId = p.id;
      b.append(h('span', { class: 'project-dot', 'aria-hidden': 'true' }), h('span', {}, p.title));
      b.title = p.title;
      return b;
    }));
  }

  function recentRow(r, projects) {
    const ctx = contextFor(r.id, r.revision);
    const projectNames = (r.projectIds || []).map(id => projects.find(p => p.id === id)?.title).filter(Boolean);
    const tags = (r.tags || []).slice(0, 2);
    const b = button('', () => open(r.id, r.projectIds?.[0]), 'recent-row');
    b.dataset.id = r.id;
    b.append(
      h('span', { class: 'recent-file' },
        h('span', { class: 'file-icon kind-' + r.kind }, icon(r.kind)),
        h('span', {},
          h('strong', {}, r.title),
          h('small', {}, ctx ? ctx.stageName + ' · ' + ctx.versionName : (kinds[r.kind] || r.kind) + (tags.length ? ' · #' + tags.join(' #') : '')))),
      h('span', { class: 'recent-project' },
        projectNames.length
          ? projectNames.slice(0, 2).map(name => h('span', { class: 'wb-project-chip' }, name))
          : h('span', { class: 'muted' }, '未关联项目')),
      h('span', { class: 'recent-revision tabular' }, 'v' + r.revision));
    return b;
  }

  function stagePath(stages) {
    const live = stages.filter(s => !s.deletedAt).sort((a, b) => a.order - b.order);
    return h('ol', { class: 'stage-path' }, ...(live.length
      ? live.slice(0, 5).map(s => h('li', { class: 'stage-' + s.state },
        h('span', { class: 'stage-node', 'aria-hidden': 'true' }, s.state === 'completed' ? '✓' : ''),
        h('span', {}, s.name, h('small', {}, stageLabels[s.state] || s.state))))
      : [h('li', { class: 'stage-empty' },
        h('span', { class: 'stage-node', 'aria-hidden': 'true' }),
        h('span', {}, '尚未建立阶段', h('small', {}, '在项目中规划研究阶段与工作包')))]));
  }

  function versionRow(v, versions) {
    const parent = versions.find(p => p.id === v.parentVersionId);
    const b = button('', () => openVersion(v.id), 'studio-version-row');
    b.append(
      h('span', { class: 'version-symbol', 'aria-hidden': 'true' }, icon(v.state === 'sealed' ? 'output' : 'note')),
      h('span', {},
        h('strong', {}, v.name),
        h('small', {}, parent ? '接续自 ' + parent.name : '初始研究版本')),
      h('span', { class: 'state-pill ' + (v.state === 'sealed' ? 'sealed' : 'draft') }, versionState(v)));
    return b;
  }

  function projectSpotlight(project, stages, versions, records) {
    const live = versions.filter(v => !v.deletedAt);
    const members = records.filter(r => r.projectIds?.includes(project.id));
    return h('section', { class: 'project-folder' },
      h('div', { class: 'folder-body' },
        h('span', { class: 'wb-spotlight-eyebrow' }, '当前聚焦项目'),
        h('div', { class: 'folder-head' },
          h('div', {},
            h('h2', {}, project.title),
            h('p', {}, plainExcerpt(project.body || project.snippet).slice(0, 130) || '把目标、阶段、工作包、资料与研究版本组织在同一处。')),
          h('div', { class: 'wb-spotlight-actions' },
            button('打开项目脉络', () => openProjectBacklog ? openProjectBacklog(project.id) : open(project.id, project.id), 'primary'),
            button('阶段与版本', () => openStages(project), 'secondary'))),
        stagePath(stages),
        contextWarning(project.id),
        h('div', { class: 'folder-meta tabular' },
          h('span', {}, `${members.length} 份关联资料`),
          h('span', {}, `${live.filter(v => v.state === 'sealed').length} 个已封存版本`),
          h('span', {}, `修订 v${project.revision}`),
          h('span', { class: 'unverified-label' }, '科研验收记录独立追踪')),
        h('div', { class: 'folder-versions' },
          h('div', { class: 'section-title' },
            h('h3', {}, '近期研究版本'),
            button('管理阶段与版本', () => openStages(project), 'text-button')),
          ...(live.length ? live.slice(0, 3).map(v => versionRow(v, live)) : [h('p', { class: 'muted' }, '尚无研究版本。先建立阶段，再固定资料修订。')]))));
  }

  function pulseTile(label, value, sub, iconName, onClick) {
    const tile = button('', onClick, 'wb-pulse-tile');
    tile.append(
      h('span', { class: 'wb-pulse-top' }, h('span', {}, label), icon(iconName)),
      h('strong', { class: 'wb-pulse-value' }, String(value)),
      h('span', { class: 'wb-pulse-sub' }, sub));
    return tile;
  }

  async function show() {
    await flushEditor();
    onEnter?.();
    onVisit?.('studio', '工作台', show, '#studio-home');
    const task = ++generation;
    active = true;
    initial = false;
    root.dispatchEvent(new Event('wouldbag-layout-home'));
    root.classList.add('home-view');
    root.classList.remove('reading', 'projects-view', 'ai-view', 'idea-view');
    host.hidden = false;
    navHome.classList.add('active');
    navHome.setAttribute('aria-current', 'page');
    document.querySelectorAll('#projects-nav, #library-nav, #ai-hub-nav, #idea-nav, #navigation .active').forEach(x => {
      x.classList.remove('active');
      x.setAttribute('aria-current', 'false');
    });
    context('工作台');
    host.setAttribute('aria-busy', 'true');
    host.replaceChildren(h('div', { class: 'wb-page-wrap' }, h('div', { class: 'studio-loading', role: 'status' }, '正在读取研究工作空间…')));

    try {
      const [all, projectData, proposals] = await Promise.all([
        allEntries(request),
        allEntries(request, '/entries?kind=project'),
        request('/proposals').catch(() => []),
      ]);
      if (task !== generation || !active) return;

      const records = all.records;
      const projects = projectData.records.filter(p => !p.deletedAt);
      updateProjects(projects);

      const saved = localStorage.getItem(prefKey());
      const project = projects.find(p => p.id === saved) || projects.find(p => p.revision > 1) || projects[0];
      let stages = [], versions = [];
      if (project) {
        const data = await Promise.all([
          request('/projects/' + project.id + '/stages'),
          request('/projects/' + project.id + '/research-versions'),
        ]);
        stages = data[0].stages;
        versions = data[1].versions;
        await collectContexts(project, stages, versions, data[1].recommendedVersionId);
      }
      if (task !== generation || !active) return;

      const inbox = records.filter(r => r.kind === 'inbox');
      const ideasCount = records.filter(r => r.kind === 'idea').length;
      const pendingReviews = proposals.filter(p => p.state === 'pending').length;
      const recent = records
        .filter(r => r.kind !== 'project')
        .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))
        .slice(0, 8);
      const drafts = await getDraftCount();
      if (task !== generation || !active) return;

      const reviewBadge = document.querySelector('#nav-review-count');
      if (reviewBadge) {
        reviewBadge.textContent = String(pendingReviews);
        reviewBadge.hidden = pendingReviews === 0;
      }
      onContextSync?.({
        view: 'studio',
        title: '工作台',
        kind: '',
        projectId: project?.id || '',
        projectTitle: project?.title || '',
        pendingReviews,
      });

      // Collect cross-project active Backlog tasks across up to 8 active projects
      const activeTasks = [];
      if (projects.length && (!canUseBacklog || canUseBacklog())) {
        const snapshots = await Promise.allSettled(
          projects.slice(0, 8).map(p => request('/project-backlog/' + encodeURIComponent(p.id)).then(data => ({ project: p, data })))
        );
        if (task !== generation || !active) return;
        const statusRank = { blocked: 0, review: 1, doing: 2, todo: 3 };
        const prioRank = { high: 0, medium: 1, low: 2, '': 3 };
        for (const res of snapshots) {
          if (res.status !== 'fulfilled' || !res.value?.data?.plan?.stages?.length) continue;
          const { project: proj, data } = res.value;
          const progress = backlogProgress(data.plan);
          for (const stage of data.plan.stages) {
            for (const leaf of progress.leaves(stage)) {
              const st = progress.status(leaf);
              if (st === 'done') continue;
              const doneChecks = (leaf.checks || []).filter(c => c.done).length;
              const totalChecks = (leaf.checks || []).length;
              activeTasks.push({
                id: leaf.id,
                title: leaf.title,
                state: st,
                priority: leaf.priority || '',
                dueDate: leaf.dueDate || '',
                doneChecks,
                totalChecks,
                stageTitle: stage.title,
                projectId: proj.id,
                projectTitle: proj.title,
                rank: statusRank[st] ?? 4,
                prio: prioRank[leaf.priority || ''] ?? 3,
              });
            }
          }
        }
        activeTasks.sort((a, b) =>
          a.rank - b.rank ||
          (a.dueDate && b.dueDate ? a.dueDate.localeCompare(b.dueDate) : a.dueDate ? -1 : b.dueDate ? 1 : 0) ||
          a.prio - b.prio ||
          a.title.localeCompare(b.title, 'zh-CN'));
      }

      const taskPillClass = st => st === 'blocked' ? 'wb-pill danger' : st === 'review' ? 'wb-pill warn' : st === 'doing' ? 'wb-pill info' : 'wb-pill';
      const tasksFeedSection = activeTasks.length
        ? h('section', { class: 'wb-tasks-feed', 'aria-label': '跨项目待推进任务' },
          h('div', { class: 'section-title' },
            h('h2', {}, `跨项目待推进任务（${activeTasks.length}）`),
            button('查看全部项目 →', () => goProjects ? goProjects() : goKind('project'), 'text-button')),
          ...activeTasks.slice(0, 6).map(item => {
            const row = button('', () => openProjectTask
              ? openProjectTask(item.projectId, item.id)
              : openProjectBacklog ? openProjectBacklog(item.projectId) : open(item.projectId, item.projectId),
              'wb-task-feed-row');
            row.append(
              h('div', { class: 'wb-task-feed-main' },
                h('strong', {}, item.title),
                h('div', { class: 'wb-task-feed-meta' },
                  h('span', { class: 'wb-project-chip' }, item.projectTitle),
                  h('span', {}, item.stageTitle),
                  item.totalChecks ? h('span', { class: 'tabular' }, `清单 ${item.doneChecks}/${item.totalChecks}`) : null,
                  item.priority ? h('span', {}, `优先级·${taskPriorities[item.priority] || item.priority}`) : null,
                  item.dueDate ? h('span', { class: 'tabular' }, `截止 ${item.dueDate}`) : null)),
              h('span', { class: taskPillClass(item.state) }, taskStates[item.state] || item.state));
            return row;
          }))
        : null;

      const pulseGrid = h('section', { class: 'wb-pulse-grid', 'aria-label': '科研空间概览' },
        pulseTile('研究项目', projects.length, '进入项目总览与脉络', 'project', () => goProjects ? goProjects() : goKind('project')),
        pulseTile('待审与 AI 建议', pendingReviews, pendingReviews ? '有待审核的候选或改动' : '当前无积压审核', 'shield', () => goAiHub ? goAiHub('reviews') : goKind('review')),
        pulseTile('收件箱待整理', inbox.length, inbox.length ? '待分类与关联项目' : '收件箱已清空', 'inbox', () => goKind('inbox')),
        pulseTile('灵感与技术池', ideasCount, '跨项目技术评估与验证', 'idea', () => goIdeas ? goIdeas() : goKind('')));

      const aside = h('aside', { class: 'attention-rail', 'aria-label': '待处理队列' },
        h('div', { class: 'section-title' }, h('h2', {}, '待处理与协同')),
        h('div', { class: 'attention-summary' },
          h('span', { class: 'inbox-symbol' }, icon('inbox')),
          h('div', {},
            h('strong', {}, '收件箱'),
            h('p', {}, inbox.length ? `${inbox.length} 条新线索待整理归档` : '新导入或收集的线索会先汇总于此')),
          button('查看', () => goKind('inbox'), 'text-button')),
        ...inbox.slice(0, 2).map(r => button(r.title, () => open(r.id), 'inbox-preview')),
        h('div', { class: 'attention-links' },
          (() => {
            const b = button('', () => goAiHub ? goAiHub('reviews') : goKind('review'), 'attention-action-card');
            b.append(h('strong', {}, `AI 协同与待审（${pendingReviews}）`), h('span', {}, '审核候选晋级、分类建议、脉络提案与 Outbox 回执'));
            return b;
          })(),
          openClassification ? (() => {
            const b = button('', openClassification, 'attention-action-card');
            b.append(h('strong', {}, '语义分类审核'), h('span', {}, '逐项复核文档角色、主题与人工锁定'));
            return b;
          })() : null,
          (() => {
            const b = button('', () => document.querySelector('#drafts').click(), 'attention-action-card');
            b.append(h('strong', {}, `本机草稿（${drafts}）`), h('span', {}, '未提交修改实时保存在本地，冲突可独立另存'));
            return b;
          })()),
        h('div', { class: 'workspace-note' },
          icon('shield'),
          h('p', {}, '原件哈希、修订与来源独立保留。AI 建议须经人工审核方可写入正式记录。')));

      const projectContent = project
        ? projectSpotlight(project, stages, versions, records)
        : h('section', { class: 'wb-card' },
          h('h2', {}, '从一个研究项目开始'),
          h('p', { class: 'muted' }, '把科研资料、实验记录、阶段与固定版本收敛到同一个项目脉络中。'),
          h('div', { class: 'wb-header-actions' },
            button('新建项目', createProject, 'primary'),
            button('导入资料', importFiles, 'secondary')));

      const otherProjects = projects.filter(p => p.id !== project?.id).slice(0, 4);

      host.replaceChildren(h('div', { class: 'wb-page-wrap' },
        h('header', { class: 'studio-heading' },
          h('div', {},
            h('h1', {}, '工作台'),
            h('p', {}, '从当前研究项目、多维资料库与 AI 协同队列继续上次的工作。')),
          h('div', { class: 'wb-header-actions' },
            goMatrix ? button('项目 × 主题矩阵', goMatrix, 'secondary') : null,
            captureIdea ? button('记录灵感', captureIdea, 'secondary') : null,
            button('新建项目', createProject, 'primary'))),
        welcomeCallout?.(),
        pulseGrid,
        h('div', { class: 'studio-top' },
          h('div', { class: 'research-area' },
            h('div', { class: 'section-title' },
              h('h2', {}, '活跃研究项目'),
              button('全部项目 →', () => goProjects ? goProjects() : goKind('project'), 'text-button')),
            projectContent,
            otherProjects.length ? h('div', { class: 'wb-other-projects' }, ...otherProjects.map(p => {
              const b = button('', () => open(p.id, p.id), 'secondary-project');
              b.append(icon('project'), h('strong', {}, p.title), h('span', {}, '打开'));
              return b;
            })) : null),
          aside),
        tasksFeedSection,
        h('section', { class: 'recent-register' },
          h('div', { class: 'section-title' },
            h('h2', {}, '最近更新内容'),
            button('进入资料库 →', () => goKind(''), 'text-button')),
          h('div', { class: 'register-head' }, h('span', {}, '名称与主题'), h('span', {}, '关联项目'), h('span', {}, '修订')),
          ...(recent.length ? recent.map(r => recentRow(r, projects)) : [h('div', { class: 'register-empty' },
            h('p', {}, '还没有资料或笔记。'),
            button('导入资料', importFiles, 'primary'),
            button('写一则笔记', createNote, 'secondary'))]))));
    } catch (error) {
      if (task !== generation) return;
      host.replaceChildren(h('div', { class: 'wb-page-wrap' },
        h('div', { class: 'wb-card' },
          h('h2', {}, '工作台暂时未能读取'),
          h('p', { class: 'error' }, error.message),
          h('div', { class: 'wb-header-actions' },
            button('重新读取', show, 'primary'),
            button('进入资料库', () => goKind(''), 'secondary')))));
    } finally {
      if (task === generation) host.setAttribute('aria-busy', 'false');
    }
  }

  function overview(record) {
    const area = h('section', { class: 'project-overview', 'aria-label': '项目阶段与版本' },
      h('p', { class: 'muted', role: 'status' }, '正在读取阶段与研究版本…'));
    request('/projects/' + record.id + '/stages').then(async ({ stages }) => {
      const { versions } = await request('/projects/' + record.id + '/research-versions');
      if (!area.isConnected) return;
      await collectContexts(record, stages, versions, null);
      const live = versions.filter(v => !v.deletedAt);
      area.replaceChildren(...[
        h('div', { class: 'section-title' },
          h('h3', {}, '阶段与研究版本'),
          button('管理阶段与版本', () => openStages(record), 'text-button')),
        stagePath(stages),
        contextWarning(record.id),
        h('div', { class: 'overview-versions' },
          ...(live.length ? live.map(v => versionRow(v, live)) : [h('p', { class: 'muted' }, '尚无研究版本')])),
      ].filter(Boolean));
    }).catch(() => {
      if (area.isConnected) area.replaceChildren(h('p', { class: 'muted' }, '阶段信息暂未读取，可重开项目重试。'));
    });
    return area;
  }

  return {
    show, leave, context, updateProjects, overview, contextFor, contextBar, projectContextFor,
    get initialHomeWanted() { return initial; },
  };
}
