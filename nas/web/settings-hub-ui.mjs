import { dialogPage } from './navigation-history.mjs';
import {
  getAssistantAvatarPreference,
  listAssistantAvatars,
  useAssistantAvatar,
} from './assistant-avatar-host.mjs';

export function installSettingsHub({
  h, button, field, dialog, closeDialog, notice,
  getState, onSaveNasServer, openLocalWorkspace, openLocalSettings, openDevices,
  openAutomation, openLogin, openBackup, openCloudDrive, openLegacyMigration, openWelcome, openPractice,
  openExportData, openAiSettings, openVault, openGeneralAi, openMcpSettings, openPermissionCenter,
  openAgentRegistrationCenter, openCostStatisticsCenter,
  openAppearance, openDaily, openRuntimeStatus, installCodex,
  onLogout, onForgetLogin, onExitDesktop,
}) {
  let activeTab = 'connection';

  function row(title, desc, ...actions) {
    return h('div', { class: 'wb-settings-row' },
      h('div', { class: 'wb-settings-row-info' },
        h('strong', {}, title),
        desc ? h('small', {}, desc) : null),
      h('div', { class: 'wb-header-actions' }, ...actions.filter(Boolean)));
  }

  function render(tab = activeTab) {
    activeTab = tab;
    const s = getState();
    const localOwner = s.nativeRemember && s.windowsLocal && s.projectOwner;
    const tabs = [
      ['connection', '连接与资料库'],
      ['storage', '存储、备份与同步'],
      ['ai', 'AI、模型与授权'],
      ['interface', '外观与效率'],
    ];

    const tabBar = h('div', { class: 'segmented-tabs', role: 'tablist', 'aria-label': '设置分组' },
      ...tabs.map(([id, label]) => {
        const b = button(label, () => { if (id !== activeTab && dialog.mayLeave?.() !== false) render(id); }, 'segmented-tab' + (activeTab === id ? ' active' : ''));
        b.setAttribute('role', 'tab');
        b.setAttribute('aria-selected', String(activeTab === id));
        return b;
      }));

    const content = h('div', { class: 'wb-settings-shell' });

    const addNodes = (...items) => content.append(...items.filter(Boolean));

    if (activeTab === 'connection') {
      if(s.welcomeAvailable&&openWelcome){
        const guide=button('新手教程 / 任选章节',openWelcome,'primary');
        guide.id='welcome-settings';
        addNodes(h('section',{class:'wb-settings-group'},
          h('h3',{},'学习 WouldBag'),
          row('新手教程','重新观看、选模块或从上次暂停的地方继续。',guide),
          openPractice?row('入门动手练习','用合成文件完成一次项目、导入、搜索和关联笔记。可在这里继续上次练习。',
            (()=>{const p=button('打开入门动手练习',openPractice,'secondary');p.id='welcome-practice-settings';return p;})()):null));
      }
      const server = field('NAS 主库服务地址', s.serverValue);
      server.input.placeholder = 'https://nas.example.invalid';
      const saveNas = button('保存并连接 NAS', () => onSaveNasServer(server.input.value), 'primary');

      saveNas.setAttribute('data-commit-address', '');
      addNodes(
        h('section', { class: 'wb-settings-group' },
          h('h3', {}, '当前工作区与运行身份'),
          row('运行与资料库核对', `当前模式：${s.windowsLocal ? 'Windows 本地库' : s.isOnline ? '已连接资料库' : '离线缓存'}`,
            button('查看运行与库身份', openRuntimeStatus, 'secondary')),
          s.nativeRemember ? row('Windows 本地库', '直接打开或切换本机独立资料库，不自动合并远端 NAS 数据。',
            button(s.windowsLocal ? '重新载入本地库' : '切换到 Windows 本地库', openLocalWorkspace, 'secondary')) : null),
        s.localPreview ? h('section', { class: 'wb-settings-group' },
          h('h3', {}, '本机预览'),
          h('p', { class: 'muted' }, '仅连接当前预览库。请使用示例资料，不要接入生产库、真实账号或密钥。')) :
        h('section', { class: 'wb-settings-group' },
          h('h3', {}, 'NAS 主库连接'),
          server.el,
          h('div', { class: 'wb-header-actions' }, saveNas),
          h('p', { class: 'muted' }, s.nativeRemember
            ? '客户端连接 NAS 主库。选择记住登录后，可在凭据有效期内自动恢复登录。'
            : '客户端连接 NAS 的 wouldbag 服务。账户密码在服务端验证。')),
        s.identity && !s.windowsLocal ? h('section', { class: 'wb-settings-group' },
          h('h3', {}, '账户与设备授权'),
          row('登录会话与设备管理', s.rememberedLogin
            ? '本机已记住登录，有效期至 ' + new Date(s.rememberedLogin.expiresAt).toLocaleString('zh-CN')
            : '查看、撤销已授权设备或重新登录。',
            button('已授权设备', openDevices, 'secondary'),
            button('登录 / 切换账号', openLogin, 'quiet')),
          s.nativeRemember ? row('本机保存的登录凭据', '清除 Windows 加密保存的自动登录凭据。',
            button('清除记住的登录', async () => { await onForgetLogin(); render('connection'); }, 'quiet')) : null,
          row('退出当前会话', '退出后，本机已下载缓存与未提交草稿仍安全保留。',
            button('退出登录', onLogout, 'secondary'))) : null,
        s.nativeRemember ? h('section', { class: 'wb-settings-group' },
          h('h3', {}, '桌面应用'),
          row('完全退出 WouldBag', '保存当前编辑草稿并关闭本地运行时服务。',
            button('退出 WouldBag', onExitDesktop, 'quiet'))) : null);
    }

    if (activeTab === 'storage') {
      addNodes(
        h('section', { class: 'wb-settings-group' },
          h('h3', {}, '备份与云盘同步'),
          s.identity ? row('完整备份与恢复检查', '生成含数据库、修改历史和原件的一致性备份，并查看内建隔离恢复检查状态。',
            (() => {const b=button('备份与恢复状态',openBackup,'primary');b.id='welcome-backup-status';return b;})()) : null,
          s.nativeRemember && s.windowsLocal && s.identity?.role === 'owner' && !s.cacheOnly
            ? row('云盘同步 · 百度网盘 / OneDrive', '定期将当前本地库快照发布至本机云盘同步目录或从快照恢复。',
              button('配置云盘同步', openCloudDrive, 'secondary')) : null,
          row('结构化知识导出（JSON）', '导出当前可访问条目的结构化 JSON；原件字节与历史请使用完整备份。',
            button('导出 JSON', openExportData, 'secondary'))),
        s.nativeRemember ? h('section', { class: 'wb-settings-group' },
          h('h3', {}, '本机存储路径与缓存'),
          row('本地库位置、搬迁与版本清理', '查看存储根目录、打开已有本地库、搬迁至新目录及清理旧版安装包。',
            button('打开本地存储设置', openLocalSettings, 'secondary'))) : null,
        s.identity && s.windowsLocal && s.nativeRemember ? h('details', { class: 'wb-settings-group' },
          h('summary', {}, '高级迁移工具（旧版完整备份导入）'),
          row('导入旧版完整备份（候选）', '仅用于独立候选库验证旧版 V2 JSON 包，操作前自动创建可校验备份。',
            button('打开旧版迁移向导', openLegacyMigration, 'secondary'))) : null);
    }

    if (activeTab === 'ai') {
      const hubOwner = Boolean(s.isOwner || s.projectOwner);
      const agentRegBtn = button('打开 Agent 注册中心', openAgentRegistrationCenter, 'secondary');
      agentRegBtn.dataset.testid = 'settings-open-agent-registry-btn';
      const costCenterBtn = button('打开成本统计中心', openCostStatisticsCenter, 'secondary');
      costCenterBtn.dataset.testid = 'settings-open-cost-center-btn';
      addNodes(
        h('section', { class: 'wb-settings-group' },
          h('h3', {}, '模型接入与密钥安全'),
          row('AI 对话与论文问答设置', '选择资料对话方式、配置通用 API 地址与论文伴读模型。',
            button('打开 AI 设置', openAiSettings, 'primary')),
          localOwner ? row('项目密钥库与月度额度', '加密保管模型 API 密钥，分别设置项目级、工作区级与通用授权及月度上限。',
            button('打开项目密钥库', openVault, 'secondary'),
            button('通用 AI 任务', openGeneralAi, 'quiet')) : null),
        h('section', { class: 'wb-settings-group' },
          h('h3', {}, 'Agent、MCP 与自动化边界'),
          hubOwner && openPermissionCenter ? row('统一 AI 权限中心', '管理全局默认完整授权、新建项目自动继承、各 Agent 独立权限、项目例外、授权审计日志与紧急暂停开关。',
            button('打开统一 AI 权限中心', openPermissionCenter, 'primary')) : null,
          hubOwner && openAgentRegistrationCenter ? row('外部 Agent 注册中心（v0.2.8）', '登记并批准 file-reviewer / Hermes / 示例助手 独立身份，一次性签发专属凭证（绝不外发所有者令牌）。',
            agentRegBtn) : null,
          hubOwner && openCostStatisticsCenter ? row('统一模型计费与成本统计中心（v0.2.8）', '管理版本化模型价目表、查看按 Agent/项目/模型费用与缓存节省、配置预算硬拦截。',
            costCenterBtn) : null,
          localOwner ? row('MCP 默认授权与通用源目录', '管理本机 Agent 对项目的默认读/写/提案权限与安全迁移目录。',
            button('配置 MCP 授权', openMcpSettings, 'secondary')) : null,
          s.nativeRemember ? row('Codex 本机插件', '安装或更新本地 Codex 集成插件。',
            button('安装插件', installCodex, 'secondary')) : null,
          s.identity && !s.windowsLocal ? row('自动整理与外部模型预算', '设置 NAS 本地摘要规则、自动归档及外部工作进程预算上限。',
            button('配置规则与预算', openAutomation, 'secondary')) : null,
          s.identity && !location.hostname.includes('tauri') ? row('电脑工作进程与项目交接', '为外部工作进程或受限项目 Agent 签发 7 天可撤销授权文件。',
            h('a', { class: 'text-button', href: s.base + '/connections.html', target: '_blank', rel: 'noopener noreferrer' }, '打开接入页 →')) : null));
    }

    if (activeTab === 'interface') {
      const avatars = listAssistantAvatars();
      let avatarRow = null;
      if (avatars.length > 1) {
        const currentAvatar = getAssistantAvatarPreference();
        const select = h('select', {
          'aria-label': '选择 AI 助手形象',
          onchange: () => { useAssistantAvatar(select.value).catch(() => {}); },
        }, ...avatars.map(item => h('option', { value: item.id }, item.name)));
        select.value = avatars.some(item => item.id === currentAvatar) ? currentAvatar : avatars[0].id;
        avatarRow = row('AI 助手形象', '切换已注册的 AI 助手视觉形象，无需重启对话或修改数据。', select);
      }
      addNodes(
        h('section', { class: 'wb-settings-group' },
          h('h3', {}, '视觉外观与阅读舒适度'),
          row('背景、字体与配色方案', '自定义背景底色、阅读字号、字体家族与高对比度护眼方案。',
            button('打开外观设置', openAppearance, 'primary')),
          avatarRow,
          s.nativeRemember ? row('每日公开来源简报', '查看或手动刷新你配置的 RSS / Atom 每日摘要。',
            button('查看每日简报', openDaily, 'secondary')) : null),
        h('section', { class: 'wb-settings-group' },
          h('h3', {}, '常用快捷键'),
          h('p', { class: 'muted' }, '/ 或 Ctrl+K 聚焦全局搜索 · Ctrl+Shift+I 快速记录灵感 · Alt+1 切导航 · Alt+2 切列表 · Alt+3 专注阅读 · Alt+← 返回上一界面 · Esc 返回上一层。点弹窗外或“关闭”回到工作区。')));
    }

    // A change of section must not silently discard an edited server address.
    content.addEventListener('click', event => {
      const target = event.target.closest('button');
      if (target && !target.matches('[data-commit-address]') && dialog.mayLeave?.() === false) {
        event.preventDefault(); event.stopImmediatePropagation();
      }
    }, true);
    dialogPage(dialog, 'settings:'+activeTab, '设置与系统', () => render(tab), tabBar, content);
  }

  return { open: render };
}
