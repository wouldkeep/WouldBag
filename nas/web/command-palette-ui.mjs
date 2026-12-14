import { watchBackdrop } from './dialog-navigation.mjs';
import { icon } from './icons.mjs';
import { allEntries } from './entries-pages.mjs';

const RECENT_KEY = 'wouldbag-recent-jumps-v1';

export function installCommandPalette({
  h, button, request, openRecord, openProjectBacklog, goStudio, goProjects, goLibrary,
  goMatrix, goIdeas, goAiHub, openSettings, openImport, createProject, createNote,
  captureIdea, openAssistant, toggleTheme, filterTopic, getScope, accessCommands,
}) {
  let dialogEl = null;
  let items = [];
  let selectedIndex = 0;
  let cachedIndex = null;
  let cachedScope = '';

  function recentList() {
    try {
      const raw = JSON.parse(localStorage.getItem(RECENT_KEY + ':' + getScope()) || '[]');
      return Array.isArray(raw) ? raw.slice(0, 6) : [];
    } catch { return []; }
  }

  function rememberRecent(entry) {
    if (!entry?.id || !entry?.title) return;
    try {
      const key = RECENT_KEY + ':' + getScope();
      const prev = recentList().filter(x => x.id !== entry.id);
      prev.unshift({ id: entry.id, title: entry.title, kind: entry.kind || 'resource' });
      localStorage.setItem(key, JSON.stringify(prev.slice(0, 6)));
    } catch {}
  }

  async function loadCatalog() {
    const scope = getScope();
    if (cachedIndex && cachedScope === scope) return cachedIndex;
    const [entriesPage, ideasPage] = await Promise.all([
      allEntries(request, '/entries').catch(() => ({ records: [] })),
      allEntries(request, '/ideas').catch(() => ({ records: [] })),
    ]);
    const records = (entriesPage.records || []).filter(r => !r.deletedAt);
    const projects = records.filter(r => r.kind === 'project');
    const docs = records.filter(r => r.kind !== 'project' && r.kind !== 'idea');
    const ideas = (ideasPage.records || []).filter(r => !r.deletedAt);
    const topicCounts = new Map();
    for (const r of records) {
      for (const t of (r.tags || [])) topicCounts.set(t, (topicCounts.get(t) || 0) + 1);
    }
    const topics = [...topicCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 24);
    cachedScope = scope;
    cachedIndex = { projects, docs, ideas, topics };
    return cachedIndex;
  }

  function invalidate() {
    cachedIndex = null;
  }

  function close() {
    if (dialogEl?.open) dialogEl.close();
  }

  async function open() {
    if (!dialogEl) {
      dialogEl = h('dialog', { class: 'cmd-palette-dialog', 'aria-label': '全局快捷命令面板' });
      document.body.append(dialogEl);
      watchBackdrop(dialogEl, close);
      dialogEl.addEventListener('keydown', e => {
        if (e.isComposing || e.repeat) {
          if (e.key === 'Escape') e.preventDefault();
          return;
        }
        if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); close(); }
      });
    }
    invalidate();
    const input = h('input', {
      type: 'search',
      class: 'cmd-palette-input',
      placeholder: '搜索项目、资料、灵感、主题标签，或输入操作命令…',
      'aria-label': '命令与跨模块搜索',
      autocomplete: 'off',
    });
    const resultsHost = h('div', { class: 'cmd-palette-results', role: 'listbox', 'aria-label': '搜索结果' });
    const countLabel = h('span', {}, '正在索引工作空间…');

    const quickCommands = [
      ...(accessCommands?.() || []).map(item=>({group:'权限与密钥',icon:'shield',desc:'设置与系统',...item})),
      { group: '快捷操作', icon: 'add', title: '新建研究项目', desc: '创建新项目并初始化阶段与脉络', run: () => createProject() },
      { group: '快捷操作', icon: 'note', title: '新建科研笔记', desc: '记录判断、推导与固定来源引用', run: () => createNote() },
      { group: '快捷操作', icon: 'idea', title: '快速记录灵感', desc: '捕获技术线索或待验证假设（Ctrl+Shift+I）', run: () => captureIdea() },
      { group: '快捷操作', icon: 'import', title: '导入科研资料', desc: '导入 PDF、Office、Markdown 或文件夹归档', run: () => openImport() },
      { group: '快捷操作', icon: 'layers', title: '打开「项目 × 主题」知识矩阵', desc: '二维洞察跨项目与跨主题共享资料', run: () => goMatrix() },
      { group: '快捷操作', icon: 'ai', title: '打开 AI 助手对话', desc: '围绕当前资料或项目上下文提问', run: () => openAssistant() },
      { group: '快捷操作', icon: 'shield', title: '进入 AI 协同与待审队列', desc: '处理知识晋级、分类审核、脉络提案与 Outbox 回执', run: () => goAiHub('reviews') },
      { group: '快捷操作', icon: 'sun', title: '切换浅色纸墨 / 深色夜研主题', desc: '即时切换全局阅读主题', run: () => toggleTheme() },
      { group: '导航跳转', icon: 'home', title: '工作台首页', desc: '回到科研脉冲与聚焦项目', run: () => goStudio() },
      { group: '导航跳转', icon: 'project', title: '研究项目总览', desc: '浏览所有项目进度与脉络', run: () => goProjects() },
      { group: '导航跳转', icon: 'all', title: '科研资料库', desc: '多维检索全部资料、笔记、知识与成果', run: () => goLibrary() },
      { group: '导航跳转', icon: 'idea', title: '灵感与技术池', desc: '技术评估视图与项目验证闭环', run: () => goIdeas() },
      { group: '导航跳转', icon: 'settings', title: '设置与系统中心', desc: '资料库连接、备份同步、密钥库与外观', run: () => openSettings() },
    ];

    let catalog = { projects: [], docs: [], ideas: [], topics: [] };

    function buildEntries(term) {
      const q = term.trim().toLowerCase();
      const match = (...parts) => !q || parts.join(' ').toLowerCase().includes(q);
      const out = [];

      if (!q) {
        for (const rec of recentList()) {
          out.push({
            group: '最近访问',
            icon: rec.kind === 'project' ? 'project' : rec.kind === 'idea' ? 'idea' : 'clock',
            title: rec.title,
            desc: rec.kind === 'project' ? '打开项目脉络' : '回到上次阅读',
            run: () => rec.kind === 'project' ? openProjectBacklog(rec.id) : openRecord(rec.id),
          });
        }
      }

      for (const p of catalog.projects) {
        if (match(p.title, ...(p.tags || []))) {
          out.push({
            group: '研究项目',
            icon: 'project',
            title: p.title,
            desc: `进入项目脉络 · 修订 v${p.revision}${(p.tags || []).length ? ' · #' + p.tags.slice(0, 3).join(' #') : ''}`,
            run: () => openProjectBacklog(p.id),
          });
        }
      }

      for (const t of catalog.topics) {
        if (match(t[0], '#' + t[0])) {
          out.push({
            group: '主题标签',
            icon: 'topic',
            title: '#' + t[0],
            desc: `跨项目筛选 ${t[1]} 条关联内容`,
            run: () => filterTopic(t[0]),
          });
        }
      }

      const maxDocs = q ? 12 : 5;
      let addedDocs = 0;
      for (const d of catalog.docs) {
        if (addedDocs >= maxDocs) break;
        if (match(d.title, ...(d.tags || []), d.snippet || '')) {
          addedDocs++;
          out.push({
            group: '科研资料与笔记',
            icon: d.kind || 'resource',
            title: d.title,
            desc: `修订 v${d.revision}${(d.tags || []).length ? ' · #' + d.tags.slice(0, 3).join(' #') : ''}`,
            run: () => openRecord(d.id),
          });
        }
      }

      const maxIdeas = q ? 8 : 3;
      let addedIdeas = 0;
      for (const idea of catalog.ideas) {
        if (addedIdeas >= maxIdeas) break;
        if (match(idea.title, ...(idea.tags || []), idea.snippet || '')) {
          addedIdeas++;
          out.push({
            group: '灵感与技术',
            icon: 'idea',
            title: idea.title,
            desc: `灵感池 · 修订 v${idea.revision}`,
            run: () => openRecord(idea.id),
          });
        }
      }

      for (const cmd of quickCommands) {
        if (match(cmd.title, cmd.desc, cmd.group)) out.push(cmd);
      }
      return out.slice(0, 28);
    }

    function execute(item) {
      if (!item) return;
      close();
      Promise.resolve(item.run()).catch(() => {});
    }

    function renderResults() {
      items = buildEntries(input.value);
      selectedIndex = Math.min(selectedIndex, Math.max(0, items.length - 1));
      countLabel.textContent = items.length ? `匹配 ${items.length} 项` : '无匹配项';
      if (!items.length) {
        resultsHost.replaceChildren(h('p', { class: 'muted cmd-empty' }, '未找到匹配的项目、资料或命令，可尝试其他关键词。'));
        return;
      }
      const nodes = [];
      let lastGroup = '';
      items.forEach((item, idx) => {
        if (item.group !== lastGroup) {
          lastGroup = item.group;
          nodes.push(h('div', { class: 'cmd-group-label' }, lastGroup));
        }
        const row = h('button', {
          type: 'button',
          class: 'cmd-item' + (idx === selectedIndex ? ' selected' : ''),
          role: 'option',
          'aria-selected': String(idx === selectedIndex),
          onclick: () => execute(item),
          onmouseenter: () => {
            if (selectedIndex === idx) return;
            selectedIndex = idx;
            updateActiveHighlight();
          },
        },
          h('span', { class: 'cmd-item-main' },
            icon(item.icon),
            h('span', { class: 'cmd-item-text' },
              h('strong', {}, item.title),
              h('small', {}, item.desc))),
          h('kbd', { class: 'search-kbd cmd-enter-hint', 'aria-hidden': 'true' }, '↵'));
        row.dataset.cmdIndex = String(idx);
        nodes.push(row);
      });
      resultsHost.replaceChildren(...nodes);
    }

    function updateActiveHighlight() {
      resultsHost.querySelectorAll('.cmd-item').forEach(el => {
        const active = Number(el.dataset.cmdIndex) === selectedIndex;
        el.classList.toggle('selected', active);
        el.setAttribute('aria-selected', String(active));
        if (active) el.scrollIntoView({ block: 'nearest' });
      });
    }

    input.addEventListener('input', () => {
      selectedIndex = 0;
      renderResults();
    });

    input.addEventListener('keydown', e => {
      if (e.isComposing || (e.repeat && e.key === 'Escape')) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (items.length) { selectedIndex = (selectedIndex + 1) % items.length; updateActiveHighlight(); }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (items.length) { selectedIndex = (selectedIndex - 1 + items.length) % items.length; updateActiveHighlight(); }
      } else if (e.key === 'Enter') {
        e.preventDefault();
        execute(items[selectedIndex]);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        close();
      }
    });

    dialogEl.replaceChildren(
      h('div', { class: 'cmd-palette-search-row' },
        button('← 返回', close, 'quiet history-back'),
        icon('search'), input),
      resultsHost,
      h('footer', { class: 'cmd-palette-foot' },
        countLabel,
        h('span', {}, '↑↓ 选择 · Enter 打开 · Esc 关闭')));

    renderResults();
    if (!dialogEl.open) dialogEl.showModal();
    input.focus();

    try {
      catalog = await loadCatalog();
      if (dialogEl.open) renderResults();
    } catch {}
  }

  return { open, close, rememberRecent, invalidate };
}
