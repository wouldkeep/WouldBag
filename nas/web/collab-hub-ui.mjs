import { dialogPage } from './navigation-history.mjs';
import { icon } from './icons.mjs';
import { describeCostSnapshot } from './model-billing.mjs';

const agentStatusBadge = {
  online: ['在线空闲', 'success'],
  idle: ['在线空闲', 'success'],
  busy: ['执行任务中', 'info'],
  offline: ['已离线', 'warn'],
  paused: ['已暂停', 'danger'],
  not_connected: ['未接入', ''],
};

const taskStatusBadge = {
  queued: ['排队中', ''],
  assigned: ['已指派', 'info'],
  running: ['执行中', 'info'],
  paused: ['已暂停', 'warn'],
  review: ['待验收', 'warn'],
  completed: ['已验收完成', 'success'],
  blocked: ['已阻塞', 'danger'],
  failed: ['失败', 'danger'],
  cancelled: ['已取消', ''],
};

const externalSubscriptionRoute = '/hub/external-codex-subscriptions';
const externalAttemptLabel = {
  started: '执行器已启动',
  submitted: '成果已提交',
  failed: '执行异常',
  interrupted: '客户端关闭或运行中断',
};

const projectAgentPermissions = {
  read: '读取项目',
  write: '写入项目',
  propose: '提交变更提案',
  package: '打包项目',
  manage: '管理项目资料',
  dispatch: '派发任务',
  models: '调用项目模型',
  deliverables: '提交成果',
  originals: '读取原件',
};

export function installCollabHubUI({ h, button, dialog, request, notice, getProjects, openProjectBacklog, openVault }) {
  function projectAgentEditor(projects, agents) {
    const project = h('select', {},
      h('option', { value: '' }, '选择项目'),
      ...projects.map(p => h('option', { value: p.id }, p.title)));
    const agent = h('select', {},
      h('option', { value: '' }, '选择 Agent'),
      ...agents.map(a => h('option', { value: a.id }, a.name)));
    const message = h('p', { class: 'muted', role: 'status' }, '请选择项目和 Agent。');
    const editor = h('div', {});
    let loadId = 0;

    function renderPolicy(url, initial) {
      let policy = initial;
      const inputs = Object.entries(projectAgentPermissions).map(([key, label]) => ({
        key, label, input: h('input', { type: 'checkbox' }),
      }));
      const automatic = h('input', { type: 'checkbox' });
      const selectAll = button('全选（含自动操作）', () => {
        inputs.forEach(({ input }) => { input.checked = true; });
        automatic.checked = true;
        message.textContent = '已选中全部权限。确认目标后保存。';
      }, 'secondary');
      const save = button('确认保存授权', async () => {
        const permissions = Object.fromEntries(inputs.map(({ key, input }) => [key, input.checked]));
        const automaticOperations = automatic.checked;
        const selection = loadId;
        project.disabled = agent.disabled = save.disabled = fields.disabled = true;
        message.textContent = '正在保存授权…';
        try {
          policy = await request(url, {
            method: 'POST',
            data: { permissions, automaticOperations, revision: policy.revision },
          });
          if (selection !== loadId) return;
          message.textContent = '授权已保存。';
          notice('项目 Agent 授权已保存');
        } catch (error) {
          if (selection !== loadId) return;
          message.textContent = error.message;
          if (error.code === 'AI_PROJECT_AGENT_POLICY_CHANGED' || error.code === 'AI_PROJECT_AGENT_POLICY_BLOCKED') {
            editor.replaceChildren(button('重新载入授权', loadPolicy, 'secondary'));
          }
        } finally {
          if (selection === loadId) project.disabled = agent.disabled = save.disabled = fields.disabled = false;
        }
      }, 'primary');
      const fields = h('fieldset', { class: 'wb-settings-group wb-project-agent-policy' },
        h('legend', {}, '项目权限'),
        h('div', { class: 'wb-header-actions' },
          ...inputs.map(({ label, input }) => h('label', { class: 'check' }, input, label))),
        h('label', { class: 'check' }, automatic, '允许自动操作'),
        h('div', { class: 'wb-header-actions' }, selectAll));
      inputs.forEach(({ key, input }) => { input.checked = policy.permissions[key] === true; });
      automatic.checked = policy.automaticOperations === true;
      editor.replaceChildren(fields, h('div', { class: 'wb-header-actions' }, save));
    }

    async function loadPolicy() {
      const selection = ++loadId;
      editor.replaceChildren();
      if (!project.value || !agent.value) {
        message.textContent = '请选择项目和 Agent。';
        return;
      }
      const url = `/hub/permissions/projects/${encodeURIComponent(project.value)}/agents/${encodeURIComponent(agent.value)}`;
      message.textContent = '正在载入授权…';
      try {
        const policy = await request(url);
        if (selection !== loadId) return;
        message.textContent = policy.blockedReason || '此处的授权只应用于所选项目和 Agent。';
        if (!policy.blockedReason) renderPolicy(url, policy);
      } catch (error) {
        if (selection !== loadId) return;
        message.textContent = error.message;
        editor.replaceChildren(button('重新载入授权', loadPolicy, 'secondary'));
      }
    }

    project.addEventListener('change', loadPolicy);
    agent.addEventListener('change', loadPolicy);
    return h('section', { class: 'wb-settings-group' },
      h('h3', {}, '按项目编辑 Agent 权限'),
      h('div', { class: 'wb-header-actions wb-project-agent-target' },
        h('label', { class: 'field' }, '项目', project),
        h('label', { class: 'field' }, 'Agent', agent)),
      message, editor);
  }

  function scopedTokenSection(projects, agents) {
    const host = h('section', { class: 'wb-settings-group' },
      h('h3', {}, '单项目短时接入令牌（仅所有者签发）'),
      h('p', { class: 'muted' }, '固定最小范围：仅开放项目读取、指定原件读取和测试笔记写入，不继承全库权限、自动操作、模型或其他项目范围，可随时撤销。'));
    const agentSelect = h('select', { 'aria-label': '选择令牌绑定 Agent' },
      ...agents.map(a => h('option', { value: a.id, selected: a.id === 'hermes' }, `${a.name} (${a.id})`)));
    const projectSelect = h('select', { 'aria-label': '选择令牌绑定项目' },
      h('option', { value: '' }, '选择单个项目…'),
      ...projects.map(p => h('option', { value: p.id }, p.title)));
    const ttlSelect = h('select', { 'aria-label': '选择令牌有效期' },
      h('option', { value: '30' }, '30 分钟'),
      h('option', { value: '60', selected: true }, '60 分钟'),
      h('option', { value: '120' }, '2 小时'),
      h('option', { value: '240' }, '4 小时'));
    const labelInput = h('input', { type: 'text', placeholder: '用途标签（如：示例助手 Hermes 临时验收）', value: '示例助手 Hermes 临时验收' });
    const recordInput = h('input', { type: 'text', placeholder: '可选：限定原件条目 UUID（留空则限该项目内原件）' });
    const issuedBox = h('div', {});
    const listBox = h('div', {});

    async function loadTokens() {
      try {
        const res = await request('/hub/permissions/tokens?limit=20');
        const items = res.tokens || [];
        if (!items.length) {
          listBox.replaceChildren(h('p', { class: 'muted' }, '当前尚未签发单项目临时令牌。'));
          return;
        }
        listBox.replaceChildren(...items.map(t => {
          const proj = projects.find(p => p.id === t.projectId);
          const statusLabel = t.revoked ? ['已撤销', ''] : t.expired ? ['已过期', 'warn'] : t.staleGeneration ? ['代次失效', 'warn'] : ['有效', 'success'];
          const recHint = t.scope?.allowedRecordIds?.length ? ` · 限原件 ${t.scope.allowedRecordIds.map(x => x.slice(0, 8)).join(',')}` : '';
          return h('div', { class: 'wb-settings-row' },
            h('div', { class: 'wb-settings-row-info' },
              h('strong', {}, `${t.label} [${t.tokenId}]`),
              h('small', {}, `Agent: ${t.agentId} · 项目: ${proj ? proj.title : t.projectId}${recHint} · 到期: ${new Date(t.expiresAt).toLocaleString('zh-CN')}`)),
            h('div', { class: 'wb-header-actions' },
              h('span', { class: 'wb-pill ' + statusLabel[1] }, statusLabel[0]),
              t.active ? button('撤销', async () => {
                await request(`/hub/permissions/tokens/${encodeURIComponent(t.tokenId)}/revoke`, { method: 'POST', data: {} });
                notice(`已撤销临时令牌 ${t.tokenId}`, true);
                await loadTokens();
              }, 'quiet') : null));
        }));
      } catch (err) {
        listBox.replaceChildren(h('p', { class: 'muted' }, err.message));
      }
    }

    const issueBtn = button('签发单项目临时令牌', async () => {
      if (!projectSelect.value) { notice('请先选择单个目标项目', true); return; }
      const recId = recordInput.value.trim();
      issueBtn.disabled = true;
      try {
        const issued = await request('/hub/permissions/tokens', {
          method: 'POST',
          data: {
            agentId: agentSelect.value,
            projectId: projectSelect.value,
            label: labelInput.value.trim() || `${agentSelect.value} 临时验收`,
            ttlMinutes: Number(ttlSelect.value) || 60,
            permissions: { read: true, originals: true, write: true },
            allowedRecordIds: recId ? [recId] : [],
          },
        });
        const tokenField = h('input', { type: 'text', readonly: true, value: issued.token });
        issuedBox.replaceChildren(h('div', { class: 'wb-settings-group' },
          h('strong', {}, `已签发一次性令牌 [${issued.tokenId}]（仅显示一次，请妥善交接并在验收后撤销）`),
          h('div', { class: 'wb-header-actions' },
            tokenField,
            button('复制令牌', async () => {
              try { await navigator.clipboard.writeText(issued.token); notice('已复制临时令牌'); }
              catch { tokenField.select(); notice('请手动复制输入框中的令牌'); }
            }, 'secondary')),
          h('small', { class: 'muted' }, `绑定 Agent: ${issued.agentId} · 项目: ${issued.projectTitle} · 到期: ${new Date(issued.expiresAt).toLocaleString('zh-CN')}`)));
        notice(`已签发单项目临时令牌 ${issued.tokenId}`);
        await loadTokens();
      } catch (err) {
        notice(err.message, true);
      } finally {
        issueBtn.disabled = false;
      }
    }, 'primary');

    host.append(
      h('div', { class: 'wb-header-actions' }, agentSelect, projectSelect, ttlSelect),
      h('div', { class: 'wb-header-actions' }, labelInput, recordInput, issueBtn),
      issuedBox,
      listBox);
    loadTokens();
    return host;
  }

  async function openPermissionCenter() {
    const content = h('div', { class: 'wb-settings-shell' }, h('p', { class: 'muted' }, '正在加载统一 AI 权限中心…'));
    dialogPage(dialog, 'permissions', '统一 AI 权限中心', openPermissionCenter, content);

    async function refresh() {
      try {
        const [status, audit] = await Promise.all([
          request('/hub/permissions'),
          request('/hub/permissions/audit?limit=30').catch(() => ({ logs: [] })),
        ]);
        const projects = getProjects?.() || [];
        const wd = status.workspaceDefaults || {};

        // 1. Emergency Pause Banner
        const emergencyBtn = status.emergencyPaused
          ? button('解除全局紧急暂停', async () => {
            await request('/hub/permissions/emergency-pause', { method: 'POST', data: { paused: false } });
            notice('已解除全局 AI 紧急暂停');
            await refresh();
          }, 'primary')
          : button('紧急暂停全部 AI 访问', async () => {
            await request('/hub/permissions/emergency-pause', { method: 'POST', data: { paused: true, reason: '用户在权限中心触发紧急暂停' } });
            notice('已立即暂停全部外部 AI 访问', true);
            await refresh();
          }, 'danger');

        const emergencySection = h('section', { class: 'wb-settings-group' },
          h('div', { class: 'wb-settings-row' },
            h('div', { class: 'wb-settings-row-info' },
              h('strong', {}, status.emergencyPaused ? '状态：全局 AI 访问已紧急暂停' : '状态：全局 AI 权限中心运行中'),
              h('small', {}, status.emergencyPaused
                ? (status.emergencyPauseReason || '所有外部 Agent 调用均被拦截')
                : '高风险操作（永久删除、整库覆盖、扩大系统目录、提高消费额度）始终需要所有者独立确认。')),
            h('div', { class: 'wb-header-actions' }, emergencyBtn)));

        // 2. Global Default Policy
        const chkFull = h('input', { type: 'checkbox' }); chkFull.checked = wd.defaultFullAccess !== false;
        const chkAuto = h('input', { type: 'checkbox' }); chkAuto.checked = wd.automaticOperations !== false;
        const chkExist = h('input', { type: 'checkbox' }); chkExist.checked = wd.autoInheritExisting !== false;
        const chkNew = h('input', { type: 'checkbox' }); chkNew.checked = wd.autoInheritNew !== false;

        const newAgents = h('input', {type:'checkbox'});
        newAgents.checked = wd.grantNewAgents === true;
        const newFiles = h('input', {type:'checkbox'});
        newFiles.checked = wd.grantNewProtectedFiles === true;
        const applyAll = button('补齐所有 Agent 和项目授权', () => {
          const save = button('确认应用工作区授权', async () => {
            save.disabled = true;
            try {
              const result = await request('/hub/permissions/workspace-access', {method:'POST',
                data:{confirmed:true,revision:status.inheritanceRevision}});
              await openPermissionCenter();
              notice(`已授权 ${result.agents} 个身份、${result.projects} 个项目，新增 ${result.fileGrants} 条文件授权。`);
            } finally { save.disabled = false; }
          }, 'primary');
          (dialog.protected ?? dialog)('应用工作区授权', h('p',{},'为现有 Agent 开启九项业务权限、三个模型范围和自动操作。现有项目的只读、排除和单独限制将改为完整业务授权。'),
            h('p',{},'以后登记或批准的 Agent 继承完整业务权限。受保护文件按安全等级授予可用操作，凭据明文仍由所有者在本机查看。'),
            save);
        }, 'primary');
        const inheritGrants = button('沿用已授权能力，启用项目默认', () => {
          const apply = button('应用到现有和新建项目', async () => {
            apply.disabled = true;
            try {
              const result = await request('/hub/permissions/inherit-grants', { method: 'POST',
                data: { confirmed: true, revision: status.inheritanceRevision } });
              notice(result.changed ? '已保存项目默认授权' : '项目已采用默认授权');
              await openPermissionCenter();
            } catch (error) {
              notice(error.message || '授权保存失败', true);
              await openPermissionCenter();
            }
          }, 'primary');
          (dialog.protected ?? dialog)('统一已有业务授权', h('p', {}, '每个已启用身份在各项目单独获授的业务能力，将用于此资料库现有和新建项目。日常操作将自动执行。'),
            h('p', {}, '明确排除、项目级限制、暂停、密钥和预算继续由各自的控制项管理。'),
            h('div', { class: 'wb-header-actions' }, button('返回', openPermissionCenter, 'quiet'), apply));
        }, 'secondary');
        const defaultsSection = h('section', { class: 'wb-settings-group' },
          h('h3', {}, '工作区默认授权'),
          h('div',{class:'wb-header-actions'}, applyAll, openVault ? button('管理模型密钥授权',openVault,'secondary') : null),
          h('label',{class:'check'},newAgents,'新登记或批准的 Agent 默认获得完整业务权限'),
          h('label',{class:'check'},newFiles,'为新纳入的受保护文件按等级授予 Agent 访问权'),
          h('label', { class: 'check' }, chkFull, '默认开启完整业务操作权限（读/写/提案/打包/管理/调度/模型/原件/成果）'),
          h('label', { class: 'check' }, chkAuto, '日常操作直接执行（跳过重复人工审核确认）'),
          h('label', { class: 'check' }, chkExist, '已有项目自动继承默认授权（显式排除项除外）'),
          h('label', { class: 'check' }, chkNew, '新建项目自动继承默认授权'),
          h('div', { class: 'wb-header-actions' },
            button('保存全局默认策略', async () => {
              await request('/hub/permissions/defaults', {
                method: 'POST',
                data: {
                  grantNewAgents: newAgents.checked, grantNewProtectedFiles: newFiles.checked,
                  defaultFullAccess: chkFull.checked,
                  automaticOperations: chkAuto.checked,
                  autoInheritExisting: chkExist.checked,
                  autoInheritNew: chkNew.checked,
                },
              });
              notice('全局默认 AI 授权策略已保存');
              await refresh();
            }, 'primary')));

        // 3. Per-Agent Independent Permissions
        const agentRows = (status.agents || []).map(a => {
          const inheritedFull = a.autoInheritExisting && a.autoInheritNew
            && Object.keys(projectAgentPermissions).every(key => a.permissions?.[key] === true);
          const badge = a.paused ? ['已暂停', 'danger'] : a.enabled ? (a.fullAccess || inheritedFull ? ['完整权限', 'success'] : ['受限授权', 'info']) : ['未授权', ''];
          return h('div', { class: 'wb-settings-row' },
            h('div', { class: 'wb-settings-row-info' },
              h('strong', {}, `${a.name} (${a.id})`),
              h('small', {}, `现有/未来项目继承 ${a.autoInheritExisting ? '是' : '否'}/${a.autoInheritNew ? '是' : '否'} · 自动操作 ${a.automaticOperations ? '开启' : '关闭'} · 模型范围 ${(a.modelScopes || []).join('/') || '无'}`)),
            h('div', { class: 'wb-header-actions' },
              h('span', { class: 'wb-pill ' + badge[1] }, badge[0]),
              button('开启完整业务权限', async () => {
                await request('/hub/permissions/agents/'+encodeURIComponent(a.id), {method:'POST', data:{
                  enabled:true, paused:false, fullAccess:true, automaticOperations:true,
                  autoInheritExisting:true, autoInheritNew:true, modelScopes:['project','workspace','general'],
                }});
                await refresh();
                notice('已更新 '+a.name+' 的工作区权限');
              }, 'secondary'),
              a.id === 'codex' ? button('设置项目默认授权', () => {
                const save = button('确认对现有及未来项目启用', async () => {
                  save.disabled = true;
                  try {
                    await request('/hub/permissions/agents/codex/project-defaults', {
                      method: 'POST', data: { confirmed: true },
                    });
                    notice('Codex 项目默认授权已保存');
                    await openPermissionCenter();
                  } finally {
                    save.disabled = false;
                  }
                }, 'primary');
                (dialog.protected ?? dialog)('Codex 项目默认授权', h('div', { class: 'wb-settings-group' },
                  h('p', {}, '为现有及未来项目开启 Codex 的全部项目权限和自动操作。设置会保存在当前工作区。'),
                  h('p', { class: 'muted' }, 'Codex 现有的单独授权将改为继承此默认值。项目级限制、禁用和紧急暂停仍优先执行。'),
                  h('div', { class: 'wb-header-actions' },
                    button('返回权限中心', openPermissionCenter, 'quiet'), save)));
              }, 'secondary') : null,
              !a.enabled
                ? button('授权只读', async () => {
                  await request(`/hub/permissions/agents/${encodeURIComponent(a.id)}`, {
                    method: 'POST',
                    data: { enabled: true, paused: false, autoInheritExisting: true, autoInheritNew: true, permissions: { read: true, originals: true } },
                  });
                  notice(`已为 ${a.name} 开启只读授权`);
                  await refresh();
                }, 'secondary')
                : null,
              a.paused
                ? button('恢复', async () => {
                  await request(`/hub/permissions/agents/${encodeURIComponent(a.id)}/resume`, { method: 'POST', data: {} });
                  notice(`已恢复 ${a.name}`);
                  await refresh();
                }, 'secondary')
                : button('暂停', async () => {
                  await request(`/hub/permissions/agents/${encodeURIComponent(a.id)}/pause`, { method: 'POST', data: { reason: '手动暂停' } });
                  notice(`已暂停 ${a.name}`);
                  await refresh();
                }, 'quiet'),
              button('一键撤销', async () => {
                await request(`/hub/permissions/agents/${encodeURIComponent(a.id)}/revoke`, { method: 'POST', data: { reason: '一键撤销权限' } });
                notice(`已一键撤销 ${a.name} 全部权限`, true);
                await refresh();
              }, 'quiet')));
        });

        const agentsSection = h('section', { class: 'wb-settings-group' },
          h('h3', {}, '各 Agent 的工作区权限'),
          ...agentRows);

        // 4. Project Exceptions
        const projSelect = h('select', { 'aria-label': '选择项目设置授权例外' },
          h('option', { value: '' }, '选择项目…'),
          ...projects.map(p => h('option', { value: p.id }, p.title)));
        const modeSelect = h('select', { 'aria-label': '选择例外模式' },
          h('option', { value: 'restricted' }, '仅限只读（覆盖默认权限）'),
          h('option', { value: 'excluded' }, '完全禁止 AI 访问（撤销继承）'),
          h('option', { value: 'inherit' }, '恢复继承并清除项目及 Agent 例外'));
        const overrideList = (status.projectOverrides || []).map(ov => {
          const p = projects.find(x => x.id === ov.projectId);
          return h('div', { class: 'wb-settings-row' },
            h('div', { class: 'wb-settings-row-info' },
              h('strong', {}, p ? p.title : ov.projectId),
              h('small', {}, `模式：${ov.mode}${ov.reason ? ' · ' + ov.reason : ''}`)),
            button(Object.keys(ov.agentOverrides || {}).length ? '清除项目及 Agent 例外' : '恢复继承', async () => {
              await request(`/hub/permissions/projects/${encodeURIComponent(ov.projectId)}`, { method: 'POST', data: { mode: 'inherit' } });
              notice('已恢复继承全局默认权限');
              await refresh();
            }, 'quiet'));
        });

        const projectSection = h('section', { class: 'wb-settings-group' },
          h('h3', {}, '项目授权例外'),
          h('div', { class: 'wb-header-actions' },
            projSelect, modeSelect,
            button('应用例外', async () => {
              if (!projSelect.value) { notice('请先选择项目', true); return; }
              const mode = modeSelect.value;
              const payload = mode === 'restricted'
                ? { mode: 'restricted', permissions: { read: true, write: false, propose: false, package: false, manage: false, dispatch: false, models: false, deliverables: false, originals: true }, automaticOperations: false, reason: '项目级只读限制' }
                : mode === 'excluded'
                  ? { mode: 'excluded', excluded: true, reason: '项目级禁止访问' }
                  : { mode: 'inherit' };
              await request(`/hub/permissions/projects/${encodeURIComponent(projSelect.value)}`, { method: 'POST', data: payload });
              notice('项目授权例外已生效');
              await refresh();
            }, 'secondary')),
          ...(overrideList.length ? overrideList : [h('p', { class: 'muted' }, '当前没有单独受限或排除的项目，所有项目均按默认策略继承。')]));

        // 5. Audit Log
        const logItems = (audit.logs || []).slice(0, 15).map(l =>
          h('div', { class: 'wb-settings-row' },
            h('div', { class: 'wb-settings-row-info' },
              h('strong', {}, `[${l.decision}] ${l.agentId} · ${l.action}`),
              h('small', {}, `${l.reason} · ${new Date(l.at).toLocaleString('zh-CN')}`))));

        const auditSection = h('details', { class: 'wb-settings-group' },
          h('summary', {}, `授权与拦截审计日志（最近 ${(audit.logs || []).length} 条）`),
          ...(logItems.length ? logItems : [h('p', { class: 'muted' }, '暂无审计日志。')]));

        const projectAgentSection = projectAgentEditor(projects, status.agents || []);
        const tokenSection = scopedTokenSection(projects, status.agents || []);
        const sections = [defaultsSection, agentsSection, emergencySection];
        const reports=await request('/hub/permissions/storage-owner-report').catch(()=>({available:false}));
        if(reports.available){
          let requestId=reports.resumeRequestId||null;
          const result=h('p',{class:'muted'});
          const launch=button(reports.resumeRequestId?'续办已确认的报表':'采集一次性只读报表',async()=>{
            launch.disabled=true;
            requestId??=crypto.randomUUID();
            result.textContent=reports.resumeRequestId?'正在完成已确认报表的原件登记。':'请在本机窗口逐项选择，并通过 Windows Hello 验证。';
            try{
              const receipt=await request('/hub/permissions/storage-owner-report',{method:'POST',data:{requestId}});
              result.textContent='本次报表入口已关闭。专项资料 '+receipt.recordId+' · Revision '+receipt.revision+' · SHA-256 '+receipt.sha256;
              requestId=null;
            }catch{result.textContent='尚未取得交付回执。重试将沿用本次编号。';}
            finally{launch.disabled=requestId===null;}
          },'secondary');
          sections.unshift(h('section',{class:'wb-settings-group'},h('h3',{},'Windows Storage 设备所有者报表'),launch,result));
        }else if(reports.state==='pending-original-owner-session'){
          sections.unshift(h('section',{class:'wb-settings-group'},h('h3',{},'Windows Storage 设备所有者报表'),
            h('p',{class:'muted'},'已有本人确认的报表等待原会话续办。当前会话不能重新采集或替代原会话。')));
        }
        if (status.companionPairingAvailable && status.canModifyPolicy) {
          const paired = status.agents.some(row => row.id === 'sample-companion-id' && row.enabled && row.fullAccess);
          const connect = button(paired ? '核对并恢复连接' : '授权现有和新项目并连接', async () => {
            connect.disabled = true;
            try {
              const result=await request('/hub/permissions/paired-companion',{method:'POST',data:{confirmed:true}});
              notice(result.alreadyPaired ? '示例助手 NAS 的正式连接已核对。' : '已配对示例助手 NAS，专属凭据已加密保存在此 Windows 账户。');
              await refresh();
            } catch (err) {
              notice(err.message || '示例助手 NAS 配对失败。',true);
            } finally {connect.disabled=false;}
          },'primary');
          sections.push(h('section',{class:'wb-settings-group'},
            h('h3',{},'示例助手 NAS 正式连接'),
            h('p',{},'授予示例助手的独立 Hermes 身份完整业务权限和自动操作，适用于现有及未来项目。项目单独排除、暂停与预算继续生效。'),
            h('p',{class:'muted'},'凭据保存在 Windows 本机。可在外部 Agent 注册中心撤销该设备。'),connect));
        }
        content.replaceChildren(...sections, projectAgentSection, projectSection, inheritGrants, tokenSection, auditSection);
      } catch (err) {
        content.replaceChildren(h('p', { class: 'error' }, err.message));
      }
    }

    await refresh();
  }

  async function renderCommandCenter(panelHost, onRefresh) {
    const ov = await request('/hub/overview');
    const s = ov.summary || {};

    const kpiBar = h('section', { class: 'wb-ai-section-grid' },
      h('article', { class: 'wb-ai-card' },
        h('div', { class: 'wb-ai-card-head' }, h('span', { class: 'wb-ai-icon-box' }, icon('branch')), h('h3', {}, `在用项目 (${s.totalProjects || 0})`)),
        h('p', {}, `共 ${s.totalEntries || 0} 条资料 · ${s.unverifiedHypotheses || 0} 个待验证假设`)),
      h('article', { class: 'wb-ai-card' },
        h('div', { class: 'wb-ai-card-head' }, h('span', { class: 'wb-ai-icon-box' }, icon('ai')), h('h3', {}, `Agent 状态 (${s.workingAgents || 0} 执行中)`)),
        h('p', {}, `已连接 ${s.connectedAgents || 0} / ${s.totalRegisteredAgents || 0} 个注册 Agent`)),
      h('article', { class: 'wb-ai-card' },
        h('div', { class: 'wb-ai-card-head' }, h('span', { class: 'wb-ai-icon-box' }, icon('shield')), h('h3', {}, `待验收 ${s.pendingReviews || 0} · 暂停 ${s.pausedTasks || 0} · 阻塞 ${s.blockedTasks || 0}`)),
        h('p', {}, s.emergencyPaused ? '警告：全局 AI 已紧急暂停' : `本月模型调用 ${ov.resourceAndQuota?.totalCallsThisMonth || 0} 次`)));

    const projRows = (ov.projects || []).map(p => {
      const pctText = p.progress?.total ? `${p.progress.done}/${p.progress.total} (${p.progress.percent}%)` : '尚无工作项';
      return h('article', { class: 'wb-review-item' },
        h('div', { class: 'wb-review-item-head' },
          h('div', {},
            h('strong', {}, p.title),
            h('p', { class: 'muted' }, `当前阶段：${p.currentStage?.title || '未分阶段'} · 资料 ${p.entryCount} 份 · 真实进度：${pctText}`)),
          h('div', { class: 'wb-header-actions' },
            p.agentTasks?.paused ? h('span', { class: 'wb-pill warn' }, `${p.agentTasks.paused} 暂停`) : null,
            p.agentTasks?.blocked ? h('span', { class: 'wb-pill danger' }, `${p.agentTasks.blocked} 阻塞`) : null,
            p.agentTasks?.review ? h('span', { class: 'wb-pill warn' }, `${p.agentTasks.review} 待验收`) : null,
            openProjectBacklog ? button('进入脉络', () => openProjectBacklog(p.id), 'quiet') : null)));
    });

    const nextRows = (ov.priorityNextActions || []).slice(0, 8).map(item =>
      h('div', { class: 'wb-settings-row' },
        h('div', { class: 'wb-settings-row-info' },
          h('strong', {}, item.summary),
          h('small', {}, `项目：${item.projectTitle}`))));

    panelHost.replaceChildren(
      kpiBar,
      h('section', { class: 'wb-card' },
        h('div', { class: 'section-title' },
          h('h2', {}, '优先推进事项'),
          button('刷新总览', onRefresh, 'quiet')),
        ...(nextRows.length ? nextRows : [h('p', { class: 'muted' }, '当前没有紧急阻塞或待验收事项。')])),
      h('section', { class: 'wb-card' },
        h('div', { class: 'section-title' },
          h('h2', {}, `全项目真实进展（${(ov.projects || []).length}）`),
          h('span', { class: 'muted' }, '按真实工作项与验收证据计算')),
        ...(projRows.length ? projRows : [h('p', { class: 'muted' }, '暂无项目。')])));
  }

  function externalSubscriptionsCard(subscriptions, projects, onRefresh) {
    if (!subscriptions.available) return null;
    const update = async data => {
      await request(externalSubscriptionRoute, { method: 'POST', data });
      await onRefresh();
    };
    const chat = subscriptions.chatAutoClaim;
    const chatControl = chat && h('article', { class: 'wb-review-item' },
      h('div', { class: 'wb-review-item-head' },
        h('strong', {}, 'ChatGPT 派发到 Codex'),
        h('span', { class: 'wb-pill ' + (chat.enabled ? 'success' : 'warn') },
          chat.enabled ? '已启用' : '已暂停')),
      h('p', {}, '自动领取经配对 Windows 通道派发给 Codex 的任务。适用范围由项目权限决定。外部任务缺少适用执行器时会暂停并注明原因。'),
      chat.lastRun && h('p', { class: 'muted' }, '最近任务 ' + chat.lastRun.taskId +
        ' · ' + (taskStatusBadge[chat.lastRun.status]?.[0] || chat.lastRun.status)),
      button(chat.enabled ? '暂停 Chat 自动领取' : '启用 Chat 自动领取',
        () => update({ action: 'chat-auto-claim', enabled: !chat.enabled }), 'secondary'));
    const add = button('添加自动领取规则', () => {
      const project = h('select', {}, h('option', { value: '' }, '请选择项目'),
        ...projects.map(p => h('option', { value: p.id }, p.title)));
      const mode = h('select', {}, h('option', { value: 'taskId' }, '指定任务 ID'),
        h('option', { value: 'titlePrefix' }, '匹配任务标题前缀'), h('option',{value:'projectDefault'},'项目默认工程执行器'));
      const match = h('input', { type: 'text', required: true, autocomplete: 'off' });
      const fields = [
        ['worktree', '独立 Git worktree 路径'],
        ['launcher', '本机执行器路径（.mjs）'],
        ['config', '本机运行参数路径（.json）'],
      ].map(([key, label]) => ({ key, label, input: h('input', { type: 'text', required: true, autocomplete: 'off' }) }));
      const message = h('p', { class: 'muted', role: 'status' });
      const save = button('保存并启用自动领取', async () => {
        save.disabled = true;
        try {
          await request(externalSubscriptionRoute, { method: 'POST', data: {
            action: 'add', confirmed: true, projectId: project.value, ...(mode.value==='projectDefault'?{projectDefault:true}:{[mode.value]:match.value.trim()}),
            ...Object.fromEntries(fields.map(({ key, input }) => [key, input.value.trim()])),
          } });
          document.querySelector('#dialog')?.close();
          notice('已保存外部 Codex 自动领取规则');
          await onRefresh();
        } catch (error) {
          message.textContent = error.message;
        } finally {
          save.disabled = false;
        }
      }, 'primary');
      dialog('设置外部 Codex 自动领取', h('div', { class: 'wb-settings-group' },
        h('p', {}, '规则保存后，匹配的外部代码任务可自动启动这里指定的本机程序。请只选择你认可的执行器和参数。'),
        h('label', { class: 'field' }, '项目', project),
        h('label', { class: 'field' }, '匹配方式', mode),
        h('label', { class: 'field' }, '任务 ID 或标题前缀', match),
        ...fields.map(({ label, input }) => h('label', { class: 'field' }, label, input)),
        save, message));
    }, 'secondary');
    const rows = subscriptions.profiles.map(profile => {
      const attempt = profile.lastAttempt;
      return h('article', { class: 'wb-review-item' },
        h('div', { class: 'wb-review-item-head' },
          h('strong', {}, projects.find(p => p.id === profile.projectId)?.title || profile.projectTitle || profile.projectId),
          h('span', { class: 'wb-pill ' + (profile.enabled ? 'success' : 'warn') }, profile.enabled ? '已启用' : '已暂停')),
        h('p', {}, profile.taskId ? `任务 ID · ${profile.taskId}` : profile.projectDefault?'项目默认工程执行器':`标题前缀 · ${profile.titlePrefix}`),
        h('p', { class: 'muted' }, [
          profile.enabled ? profile.reason || '等待首次轮询' : '已暂停领取新任务',
          profile.lastPollAt && '最近轮询 ' + new Date(profile.lastPollAt).toLocaleString('zh-CN'),
        ].filter(Boolean).join(' · ')),
        h('details', {}, h('summary', {}, '执行器和最近启动记录'),
          h('p', {}, `工作树 · ${profile.worktree}`),
          h('p', {}, `执行器 · ${profile.launcher}`),
          h('p', {}, `运行参数 · ${profile.config}`),
          attempt && h('p', {}, [externalAttemptLabel[attempt.status], attempt.taskId,
            taskStatusBadge[attempt.taskStatus]?.[0],
            Number.isInteger(attempt.exitCode) && `退出码 ${attempt.exitCode}`].filter(Boolean).join(' · ')),
          attempt && h('p', {}, `启动日志 · ${attempt.logPath}`)),
        h('div', { class: 'wb-header-actions' },
          profile.enabled && profile.taskId && attempt?.taskStatus === 'paused' &&
            ['failed', 'interrupted'].includes(attempt.status) ? button('重试中断任务', () => {
              const save = button('确认重试原任务', async () => {
                save.disabled = true;
                try {
                  await update({ action: 'retry-stopped-launch', id: profile.id, confirmed: true });
                  document.querySelector('#dialog')?.close();
                } catch (error) {
                  notice(error.message);
                  save.disabled = false;
                }
              }, 'primary');
              dialog('重试中断任务', h('div', { class: 'wb-settings-group' },
                h('p', {}, '先核对启动日志及此前可能产生的改动。确认后会再次执行同一任务，并保留原启动记录。'), save));
            }, 'secondary') : null,
          button(profile.enabled ? '暂停领取' : '恢复领取', () =>
            update({ action: 'toggle', id: profile.id, enabled: !profile.enabled }), 'secondary'),
          button('移除规则', () => {
            (dialog.protected ?? dialog)('移除自动领取规则', h('div', { class: 'wb-settings-group' },
              h('p', {}, '移除后停止领取新任务。可以在任务列表查看已经启动的任务。'),
              button('确认移除规则', async () => {
                document.querySelector('#dialog')?.close();
                await update({ action: 'remove', id: profile.id });
              }, 'primary')));
          }, 'quiet')));
    });
    return h('section', { class: 'wb-card' },
      h('div', { class: 'section-title' }, h('h2', {}, '外部 Codex 自动领取'), add),
      h('p', { class: 'muted' }, `Windows 客户端打开时每 ${subscriptions.pollSeconds} 秒检查一次队列。暂停规则只影响后续领取。`),
      chatControl,
      ...rows);
  }

  async function renderAgentCenter(panelHost, onRefresh) {
    const [{ agents }, { tasks }, subscriptions] = await Promise.all([
      request('/hub/agents'),
      request('/hub/tasks?limit=50'),
      request(externalSubscriptionRoute).catch(error => {
        if (error.status === 404) return { available: false };
        throw error;
      }),
    ]);
    const projects = getProjects?.() || [];

    const agentCards = agents.map(a => {
      const [label, cls] = agentStatusBadge[a.status] || [a.status, ''];
      return h('article', { class: 'wb-ai-card' },
        h('div', { class: 'wb-ai-card-head' },
          h('h3', {}, a.name),
          h('span', { class: 'wb-pill ' + cls }, label)),
        h('p', { class: 'muted' }, `执行接入：${a.executionTransport || '待确认'} · 文本任务：${(a.textTaskTypes || []).join(', ') || '无'}`),
        h('p', { class: 'muted' }, a.lastHeartbeatAt ? `最近心跳：${new Date(a.lastHeartbeatAt).toLocaleString('zh-CN')}` : '尚未收到实时心跳（未接入）'));
    });

    // Quick task dispatch bar
    const pSel = h('select', {}, h('option', { value: '' }, '选择目标项目…'), ...projects.map(p => h('option', { value: p.id }, p.title)));
    const aSel = h('select', {}, ...agents.map(a => h('option', { value: a.id }, `${a.name} (${a.status})`)));
    const tSel = h('select', { 'aria-label': '文本任务类型' });
    const titleInput = h('input', { type: 'text', placeholder: '任务标题（如：核对样例目录）' });
    const instInput = h('input', { type: 'text', placeholder: '执行说明与验收标准…' });
    const markerInput = h('input', { type: 'text', placeholder: '大写字母、数字和下划线组成的回声标记' });
    const dispatchButton = button('派发任务', async () => {
      if (!pSel.value || !tSel.value || !titleInput.value.trim()) return;
      const result = await request('/hub/tasks', {
        method: 'POST',
        data: {
          requestId: crypto.randomUUID(),
          projectId: pSel.value,
          agentId: aSel.value,
          taskType: tSel.value,
          executionMode: tSel.value==='coding'&&aSel.value==='codex'?'external':'text',
          title: titleInput.value.trim(),
          instructions: instInput.value.trim() || titleInput.value.trim(),
          expectedOutputs: tSel.value === 'cli-smoke' ? [markerInput.value.trim()] : [],
        },
      });
      notice(result.task.status === 'blocked' ? '任务已记录，等待依赖或授权' : '任务已加入队列');
      await onRefresh();
    }, 'primary');
    const updateDispatch = () => {
      const smoke = tSel.value === 'cli-smoke';
      markerInput.hidden = !smoke;
      dispatchButton.disabled = !pSel.value || !tSel.value || !titleInput.value.trim() ||
        (smoke && !/^[A-Z0-9_]{1,80}$/.test(markerInput.value.trim()));
    };
    const updateTypes = () => {
      const available = [...(agents.find(agent => agent.id === aSel.value)?.textTaskTypes ?? [])];
      if(aSel.value==='codex'&&subscriptions.available)available.push('coding');
      tSel.replaceChildren(...available.map(type => h('option', { value: type }, type==='coding'?'本机工程任务':type)));
      updateDispatch();
    };
    aSel.addEventListener('change', updateTypes);
    for (const field of [pSel,tSel,titleInput,markerInput]) field.addEventListener('input', updateDispatch);
    updateTypes();

    const dispatchCard = h('section', { class: 'wb-card' },
      h('h2', {}, '派发 Agent 任务'),
      h('div', { class: 'wb-header-actions' }, pSel, aSel, tSel, titleInput, instInput, markerInput, dispatchButton));

    const taskRows = tasks.map(t => {
      const [label, cls] = taskStatusBadge[t.status] || [t.status, ''];
      const reviewNotes = h('input', { type: 'text', 'aria-label': '验收证据或核对说明', placeholder: '填写验收证据或核对说明' });
      const approve = button('通过验收', async () => {
        const notes = reviewNotes.value.trim();
        if (!notes) return;
        await request(`/hub/tasks/${encodeURIComponent(t.id)}/review`, { method: 'POST', data: { decision: 'approve', notes } });
        notice('任务已通过验收');
        await onRefresh();
      }, 'primary');
      approve.disabled = true;
      reviewNotes.addEventListener('input', () => { approve.disabled = !reviewNotes.value.trim(); });
      return h('article', { class: 'wb-review-item' },
        h('div', { class: 'wb-review-item-head' },
          h('div', {},
            h('strong', {}, t.title),
            h('p', { class: 'muted' }, `Agent: ${t.agentId} · 类型: ${t.taskType} · 尝试 ${t.attemptCount} 次${t.blockedReason || t.routingReason ? ' · ' + (t.blockedReason || t.routingReason) : ''}`)),
          h('span', { class: 'wb-pill ' + cls }, label)),
        t.output?.summary ? h('p', {}, `成果摘要：${t.output.summary.slice(0, 240)}`) : null,
        h('div', { class: 'wb-header-actions' },
          t.externalCodexTicketSupported && t.status === 'queued' ? button('准备外部 Codex 接入', () => {
            const path = h('input', { type: 'text', autocomplete: 'off' });
            const prepare = button('签发单任务凭据', async () => {
              prepare.disabled = true;
              try {
                const ticket = await request(`/hub/tasks/${encodeURIComponent(t.id)}/prepare-external-codex`, {
                  method: 'POST', data: { projectId: t.projectId, worktree: path.value.trim(), confirmed: true },
                });
                (dialog.protected ?? dialog)('外部 Codex 接入已准备', h('div', { class: 'wb-settings-group' },
                  h('strong', {}, t.title),
                  h('p', {}, '本机任务凭据已加密保存。外部执行器可使用这个文件领取原任务。'),
                  h('code', {}, ticket.ticketPath),
                  h('p', { class: 'muted' }, `请在 ${new Date(ticket.expiresAt).toLocaleString()} 前领取。运行期间由有效任务心跳续期。`)));
              } finally {
                prepare.disabled = false;
              }
            }, 'primary');
            dialog('准备外部 Codex 接入', h('div', { class: 'wb-settings-group' },
              h('strong', {}, t.title),
              h('p', { class: 'muted' }, t.id),
              h('label', { class: 'field' }, '独立 Git worktree 绝对路径', path),
              prepare));
          }, 'secondary') : null,
          t.status === 'review' ? reviewNotes : null,
          t.status === 'review' ? approve : null,
          t.status === 'review' && t.attemptCount < Math.max(1,t.maxRetries) ? button('退回修改', async () => {
            await request(`/hub/tasks/${encodeURIComponent(t.id)}/review`, { method: 'POST', data: { decision: 'request_changes', notes: '需补充验证证据' } });
            notice('已退回修改');
            await onRefresh();
          }, 'secondary') : null,
          ['queued', 'assigned', 'running', 'blocked', 'paused'].includes(t.status) ? button('取消任务', async () => {
            await request(`/hub/tasks/${encodeURIComponent(t.id)}/cancel`, { method: 'POST', data: { reason: '用户手动取消' } });
            notice('任务已取消');
            await onRefresh();
          }, 'quiet') : null));
    });

    panelHost.replaceChildren(
      h('section', { class: 'wb-ai-section-grid' }, ...agentCards),
      ...[externalSubscriptionsCard(subscriptions, projects, onRefresh)].filter(Boolean),
      dispatchCard,
      h('section', { class: 'wb-card' },
        h('div', { class: 'section-title' },
          h('h2', {}, `Agent 调度任务列表（${tasks.length}）`),
          button('刷新', onRefresh, 'quiet')),
        ...(taskRows.length ? taskRows : [h('p', { class: 'muted' }, '当前尚无派发的 Agent 任务。')])));
  }

  async function renderEventsCenter(panelHost, onRefresh) {
    const [{ events }, subData] = await Promise.all([
      request('/hub/events?limit=50'),
      request('/hub/events/subscriptions'),
    ]);

    const channelCards = (subData.channels || []).map(ch =>
      h('article', { class: 'wb-ai-card' },
        h('div', { class: 'wb-ai-card-head' },
          h('h3', {}, ch.name),
          h('span', { class: 'wb-pill ' + (ch.connected ? 'success' : '') }, ch.connected ? '已就绪' : '预留未接入')),
        h('p', { class: 'muted' }, ch.note || '实时接收 WouldBag 项目协作事件。')));
    const mcp = subData.mcpFeedback;
    if (mcp) {
      const label = mcp.state === 'online' ? `${mcp.subscriptions} 个有效订阅` :
        mcp.state === 'retrying' ? '正在重连' : '等待 Windows 连接';
      channelCards.unshift(h('article', { class: 'wb-ai-card' },
        h('div', { class: 'wb-ai-card-head' },
          h('h3', {}, 'ChatGPT MCP Events'),
          h('span', { class: 'wb-pill ' + (mcp.state === 'online' ? 'success' : 'warn') }, label)),
        h('p', { class: 'muted' }, mcp.syncedAt ? '最近同步 ' + new Date(mcp.syncedAt).toLocaleString('zh-CN') :
          '在 ChatGPT Work 云端对话中订阅 WouldBag 的任务状态。')));
    }

    const eventRows = events.map(ev =>
      h('article', { class: 'wb-review-item' },
        h('div', { class: 'wb-review-item-head' },
          h('div', {},
            h('strong', {}, ev.title),
            h('p', { class: 'muted' }, `${ev.type} · ${new Date(ev.createdAt).toLocaleString('zh-CN')}${ev.summary ? ' · ' + ev.summary : ''}`)),
          h('div', { class: 'wb-header-actions' },
            h('span', { class: 'wb-pill ' + (ev.severity === 'critical' ? 'danger' : ev.severity === 'warn' ? 'warn' : 'info') }, ev.acknowledged ? '已确认' : ev.severity),
            !ev.acknowledged ? button('标记已读', async () => {
              await request(`/hub/events/${encodeURIComponent(ev.id)}/ack`, { method: 'POST', data: {} });
              await onRefresh();
            }, 'quiet') : null))));

    panelHost.replaceChildren(
      h('section', { class: 'wb-ai-section-grid' }, ...channelCards),
      h('section', { class: 'wb-card' },
        h('div', { class: 'section-title' },
          h('h2', {}, `项目协作事件流（${events.length}）`),
          button('刷新事件', onRefresh, 'quiet')),
        ...(eventRows.length ? eventRows : [h('p', { class: 'muted' }, '暂无项目协作事件。')])));
  }

  async function renderSecureStorageCenter(panelHost, onRefresh) {
    const [policy, health, filesRes, auditRes] = await Promise.all([
      request('/hub/secure/policy'),
      request('/hub/secure/health'),
      request('/hub/secure/files?limit=50'),
      request('/hub/secure/audit?limit=25').catch(() => ({ logs: [] })),
    ]);

    const summaryCards = h('section', { class: 'wb-ai-section-grid' },
      h('article', { class: 'wb-ai-card' },
        h('div', { class: 'wb-ai-card-head' }, h('span', { class: 'wb-ai-icon-box' }, icon('shield')), h('h3', {}, `受保护与加密文件 (${health.totalProtectedFiles || 0})`)),
        h('p', {}, `算法：${health.encryptionAlgorithm || 'aes-256-gcm'} (${health.envelopeVersion || 'wb-enc-v1'}) · 活跃密钥 ${health.activeKeys || 0} 个`)),
      h('article', { class: 'wb-ai-card' },
        h('div', { class: 'wb-ai-card-head' }, h('span', { class: 'wb-ai-icon-box' }, icon('vault')), h('h3', {}, `隔离区待分类 (${health.quarantinedFiles || 0})`)),
        h('p', {}, '疑似含明文凭证的文件自动进入隔离区，不会进入普通成果包或项目导出。')),
      h('article', { class: 'wb-ai-card' },
        h('div', { class: 'wb-ai-card-head' }, h('span', { class: 'wb-ai-icon-box' }, icon('settings')), h('h3', {}, `SecureTemp 活跃副本 (${health.activeSecureTempFiles || 0})`)),
        h('p', {}, policy.rules?.ssdPhysicalErasureNote || '任务结束后自动清理限时临时明文副本。'),
        h('div', { class: 'wb-ai-card-actions' },
          button('清理过期临时副本', async () => {
            const res = await request('/hub/secure/temp/cleanup', { method: 'POST', data: { expiredOnly: true } });
            notice(`已清理 ${res.cleanedCount || 0} 个临时明文副本`);
            await onRefresh();
          }, 'secondary'))));

    const fileRows = (filesRes.files || []).map(f =>
      h('article', { class: 'wb-review-item' },
        h('div', { class: 'wb-review-item-head' },
          h('div', {},
            h('strong', {}, `🔒 [${f.securityLevel}] ${f.displayName}`),
            h('p', { class: 'muted' }, `逻辑区：${f.logicalZone} · 格式：${f.encryptionFormat} · 同步：${f.syncPolicy} · SHA256：${f.ciphertextSha256.slice(0, 14)}…`)),
          h('div', { class: 'wb-header-actions' },
            f.quarantined ? h('span', { class: 'wb-pill danger' }, '隔离区') : h('span', { class: 'wb-pill info' }, f.securityLevel),
            button('设置文件授权', async () => {
              const {agents} = await request('/hub/permissions');
              const selected = h('select', {'aria-label':'授权给 Agent'}, ...agents.map(a=>h('option',{value:a.id},a.name)));
              const save = button('授权所选 Agent', async () => {
                save.disabled = true;
                try {
                  await request('/hub/secure/files/'+encodeURIComponent(f.id)+'/share', {method:'POST', data:{agentId:selected.value}});
                  document.querySelector('#dialog').close();
                  notice('已保存此文件的访问授权');
                  await onRefresh();
                } finally { save.disabled = false; }
              }, 'primary');
              (dialog.protected ?? dialog)('设置文件授权', h('p',{},f.displayName+' · '+f.securityLevel),
                h('p',{class:'muted'},'按文件安全等级授予持续访问权，可随时撤销。'),selected,save);
            }, 'secondary'),
            button('撤销全部访问', async () => {
              await request('/hub/secure/grants/revoke', { method: 'POST', data: { fileId: f.id, reason: '安全存储面板一键撤销' } });
              notice('已撤销该受保护文件的外部访问授权');
              await onRefresh();
            }, 'quiet')))));

    const auditRows = (auditRes.logs || []).slice(0, 15).map(l =>
      h('div', { class: 'wb-settings-row' },
        h('div', { class: 'wb-settings-row-info' },
          h('strong', {}, `[${l.decision}] ${l.agentId} · ${l.action}`),
          h('small', {}, `${l.reason} · ${new Date(l.at).toLocaleString('zh-CN')}`))));

    panelHost.replaceChildren(
      summaryCards,
      h('section', { class: 'wb-card' },
        h('div', { class: 'section-title' },
          h('h2', {}, `受保护与加密资料清单（${(filesRes.files || []).length}）`),
          h('div',{class:'wb-header-actions'},
            button('导入受保护文件',() => {
              const file=h('input',{type:'file','aria-label':'选择文件'});
              const target=h('select',{'aria-label':'关联项目'},h('option',{value:''},'工作区'),
                ...(getProjects?.() || []).map(p=>h('option',{value:p.id},p.title)));
              const level=h('select',{'aria-label':'安全等级'},h('option',{value:'L2'},'L2 受保护资料'),h('option',{value:'L3'},'L3 身份凭据'));
              const encrypted=h('input',{type:'checkbox'});
              const save=button('保存到安全存储',async () => {
                const selected=file.files[0];
                if (!selected) throw Error('请选择文件。');
                // The JSON request includes base64 and must fit the server’s 4 MiB limit.
                if (4*Math.ceil(selected.size/3)+8192 > 4*1024*1024) throw Error('此文件超过当前安全导入接口的单次大小上限（约 3 MiB）。');
                save.disabled=true;
                try {
                  const bytes = new Uint8Array(await selected.arrayBuffer());
                  const chunks = [];
                  for (let i=0;i<bytes.length;i+=16384) chunks.push(String.fromCharCode(...bytes.subarray(i,i+16384)));
                  const result=await request('/hub/secure/files',{method:'POST',data:{name:selected.name,projectId:target.value||null,
                    securityLevel:level.value,alreadyEncrypted:encrypted.checked,contentBase64:btoa(chunks.join(''))}});
                  document.querySelector('#dialog').close();
                  notice(result.quarantined ? '已放入隔离区，等待核对' : '已保存受保护文件');
                  await onRefresh();
                } finally { save.disabled=false; }
              },'primary');
              dialog('导入受保护文件',h('label',{class:'field'},'文件（约 3 MiB 以内）',file),
                h('label',{class:'field'},'关联项目',target),h('label',{class:'field'},'安全等级',level),
                h('label',{class:'check'},encrypted,'原件已经加密，保留外部密文'),save);
            },'secondary'),button('刷新', onRefresh, 'quiet'))),
        ...(fileRows.length ? fileRows : [h('p', { class: 'muted' }, '当前尚无登记的 L2–L4 受保护加密文件。')])),
      h('details', { class: 'wb-card' },
        h('summary', { class: 'muted' }, `安全存储审计日志（最近 ${(auditRes.logs || []).length} 条，不含秘密值）`),
        ...(auditRows.length ? auditRows : [h('p', { class: 'muted' }, '暂无安全存储审计日志。')])));
  }

  function showOneTimeCredentialDialog(agentId, rawCredential, onClose) {
    let secretRef = String(rawCredential || '');
    const inp = h('input', {
      type: 'text',
      readonly: true,
      autocomplete: 'off',
      spellcheck: 'false',
      class: 'wb-one-time-credential-input',
      'data-testid': 'one-time-credential-input',
      'aria-label': '一次性签发的 Agent 专属凭证',
    });
    inp.value = secretRef;

    const dlgEl = document.querySelector('#dialog');
    let wiped = false;
    const wipeSecret = () => {
      if (wiped) return;
      wiped = true;
      secretRef = '';
      inp.value = '';
      inp.defaultValue = '';
      inp.removeAttribute('value');
      if (inp.parentNode) inp.remove();
      dlgEl?.removeEventListener('close', onDialogExit);
      dlgEl?.removeEventListener('wouldbag-dialog-change', onDialogExit);
    };
    const onDialogExit = () => {
      wipeSecret();
    };

    const copyBtn = button('复制专属凭证', async () => {
      if (!secretRef) { notice('凭证已从界面销毁，无法再次查看', true); return; }
      try {
        await navigator.clipboard.writeText(secretRef);
        // Never include credential text in notice/toast!
        notice(`已复制 ${agentId} 的专属受限凭证至剪贴板（绝非所有者令牌）`);
      } catch {
        inp.focus();
        inp.select();
        notice('请手动全选复制上方凭证（不会写入通知栏或日志）');
      }
    }, 'primary');
    copyBtn.dataset.testid = 'one-time-credential-copy';

    const closeBtn = button('我已保存，返回注册中心', () => {
      wipeSecret();
      onClose?.();
    }, 'secondary');
    closeBtn.dataset.testid = 'one-time-credential-close';

    const panel = h('div', { class: 'wb-settings-shell', 'data-testid': 'one-time-credential-panel' },
      h('p', { class: 'muted' }, '安全提示：此为绑定至该 Agent 的专属受限凭证（绝非所有者令牌）。服务端仅保存加盐哈希，关闭此对话框后将立即从 DOM 与内存清空，无法再次查看！'),
      inp,
      h('div', { class: 'wb-header-actions' }, copyBtn, closeBtn));

    dialog(`一次性签发凭证 · ${agentId}`, panel);
    dialog.guard?.({protected:true, warning:'此凭证仅显示一次。确认已安全保存并退出吗？'});
    dlgEl?.addEventListener('close', onDialogExit, { once: true });
    dlgEl?.addEventListener('wouldbag-dialog-change', onDialogExit, { once: true });
  }

  async function openAgentRegistrationCenter() {
    const content = h('div', { class: 'wb-settings-shell', 'data-testid': 'agent-registration-center' }, h('p', { class: 'muted' }, '正在加载外部 Agent 注册中心…'));
    dialogPage(dialog, 'registry', '外部 Agent 注册中心（v0.2.8）', openAgentRegistrationCenter, content);
    async function refresh() {
      const [data, policy] = await Promise.all([request('/hub/registry/agents'), request('/hub/permissions')]);
      const auto = policy.workspaceDefaults.grantNewAgents === true;
      const custom = button('登记自定义 Agent', () => {
        const id = h('input', {type:'text', required:'', maxlength:'64', placeholder:'例如 lab-assistant'});
        const name = h('input', {type:'text', maxlength:'100'});
        const submit = button('登记 Agent', async () => {
          if (!id.reportValidity()) return;
          submit.disabled = true;
          try {
            await request('/hub/registry/agents',{method:'POST',data:{agent_id:id.value.trim(),display_name:name.value.trim()}});
            await openAgentRegistrationCenter();
          } finally { submit.disabled = false; }
        },'primary');
        dialog('登记自定义 Agent',h('label',{class:'field'},'Agent ID',id),h('label',{class:'field'},'显示名称',name),submit);
      }, 'secondary');
      const presetBtns = (data.presets || []).map(p => {
        const b = button(`注册 ${p.display_name}`, async () => {
          try {
            await request('/hub/registry/agents', { method: 'POST', data: { agent_id: p.agent_id } });
            notice(`已登记 ${p.agent_id}（待所有者批准）`);
            await refresh();
          } catch (e) { notice(e.message, true); }
        }, 'secondary');
        b.dataset.testid = `register-preset-${p.agent_id}`;
        return b;
      });
      const rows = (data.agents || []).map(a => {
        const approveBtn = a.status === 'pending_approval'
          ? button(auto ? '按工作区默认批准并签发凭证' : '批准并签发专属凭证', async () => {
            const res = await request(`/hub/registry/agents/${encodeURIComponent(a.agent_id)}/approve`, {
              method: 'POST',
              data: {},
            });
            const raw = res.issued_credential?.agent_credential || '';
            if (raw) showOneTimeCredentialDialog(a.agent_id, raw, () => openAgentRegistrationCenter());
            else await refresh();
          }, 'primary') : null;
        if (approveBtn) approveBtn.dataset.testid = `approve-agent-${a.agent_id}`;

        const edit = a.has_active_credential ? button('编辑模型范围', () => {
          const scopes = ['project','workspace','general'];
          const names = {project:'项目', workspace:'工作区', general:'通用'};
          const checks = scopes.map(s => { const input=h('input',{type:'checkbox'}); input.checked=a.allowed_scopes.includes(s); return input; });
          const all = h('input',{type:'checkbox'});
          all.checked = a.allowed_projects.includes('*');
          const projects = h('select',{multiple:'','aria-label':'选择授权项目'});
          for (const project of getProjects?.() || []) {
            const option = h('option',{value:project.id},project.title);
            option.selected = a.allowed_projects.includes(project.id);
            projects.append(option);
          }
          const toggle = () => { projects.disabled = all.checked; };
          all.onchange=toggle; toggle();
          const save = button('保存模型范围',async () => {
            save.disabled = true;
            try {
              await request('/hub/registry/agents/'+encodeURIComponent(a.agent_id)+'/permissions',{method:'POST',data:{
                allowed_scopes:scopes.filter((_,i)=>checks[i].checked),
                allowed_projects:all.checked ? ['*'] : [...projects.selectedOptions].map(o=>o.value),
              }});
              await openAgentRegistrationCenter();
            } finally { save.disabled=false; }
          }, 'primary');
          dialog('编辑模型范围', h('p',{},a.display_name), ...scopes.map((s,i)=>h('label',{class:'check'},checks[i],names[s])),
            h('label',{class:'check'},all,'全部现有和未来项目'),projects,save);
        }, 'secondary') : null;
        const rotateBtn = ['authorized', 'online'].includes(a.status)
          ? button('轮换凭证', async () => {
            const res = await request(`/hub/registry/agents/${encodeURIComponent(a.agent_id)}/rotate`, { method: 'POST', data: {} });
            const raw = res.issued_credential?.agent_credential || '';
            if (raw) showOneTimeCredentialDialog(a.agent_id, raw, () => openAgentRegistrationCenter());
            else await refresh();
          }, 'secondary') : null;
        if (rotateBtn) rotateBtn.dataset.testid = `rotate-agent-${a.agent_id}`;

        const revokeBtn = a.status !== 'revoked'
          ? button('撤销', async () => {
            await request(`/hub/registry/agents/${encodeURIComponent(a.agent_id)}/revoke`, { method: 'POST', data: { reason: '所有者手动撤销' } });
            notice(`已撤销 ${a.agent_id}`, true);
            await refresh();
          }, 'quiet') : null;
        if (revokeBtn) revokeBtn.dataset.testid = `revoke-agent-${a.agent_id}`;

        return h('div', { class: 'wb-settings-row', 'data-testid': `agent-row-${a.agent_id}` },
          h('div', { class: 'wb-settings-row-info' },
            h('strong', {}, `${a.display_name} (${a.agent_id}) · [${a.status}]`),
            h('small', {}, `范围：${(a.allowed_scopes || []).join('/') || '无'} · 项目：${a.allowed_projects.includes('*')?'全部（含未来项目）':a.allowed_projects.length+' 个'} · 心跳：${a.last_heartbeat || '无'} · 租约到期：${a.lease_expires_at || '无'}`)),
          h('div', { class: 'wb-header-actions' }, approveBtn, edit, rotateBtn, revokeBtn));
      });
      content.replaceChildren(
        h('section', { class: 'wb-settings-group' },
          h('h3', {}, '登记外部 Agent'),
          h('p',{class:'muted'}, auto ? '批准后继承工作区授权，可在列表中调整范围。' : '批准后可在列表中选择模型范围和项目。'),
          h('div', { class: 'wb-header-actions' }, ...presetBtns, custom)),
        h('section', { class: 'wb-settings-group' },
          h('h3', {}, `已登记外部 Agent（${(data.agents || []).length}）`),
          ...(rows.length ? rows : [h('p', { class: 'muted' }, '尚无外部 Agent 注册记录。')])));
    }
    await refresh();
  }

  function editBudget(targets, budgets) {
    const type = h('select',{},...Object.entries({workspace:'工作区',agent:'Agent',project:'项目'})
      .map(([id,name])=>h('option',{value:id},name)));
    const target = h('select',{'aria-label':'预算对象'});
    const limit = h('input',{type:'number',min:'0',step:'any',required:'',placeholder:'月度金额'});
    const currency = h('input',{type:'text',required:'',pattern:'[A-Za-z]{3}',maxlength:'3'});
    const percent = h('input',{type:'number',required:'',min:'0.01',max:'100',step:'any'});
    const block = h('input',{type:'checkbox'});
    function values() {
      const current = budgets.find(b=>b.target_type===type.value && b.target_id===target.value);
      limit.value = current?.monthly_budget_limit ?? '';
      currency.value = current?.currency || 'USD';
      percent.value = 100*(current?.warn_threshold_ratio ?? 0.8);
      block.checked = current ? Boolean(current.hard_block) : true;
    }
    function selectTarget() {
      target.replaceChildren(...targets[type.value].map(([id,name])=>h('option',{value:id},name)));
      values();
    }
    type.onchange = selectTarget; target.onchange = values; selectTarget();
    const save = button('确认保存预算',async () => {
      if (!target.value || ![limit,currency,percent].every(input=>input.reportValidity())) return;
      save.disabled = true;
      try {
        await request('/hub/costs/budgets',{method:'POST',data:{target_type:type.value,target_id:target.value,
          monthly_budget_limit:Number(limit.value),currency:currency.value.toUpperCase(),
          warn_threshold_ratio:Number(percent.value)/100,hard_block:block.checked}});
        await openCostStatisticsCenter();
        notice('月度预算已保存');
      } finally {save.disabled=false;}
    },'primary');
    dialog('编辑月度预算',h('label',{class:'field'},'适用范围',type),h('label',{class:'field'},'预算对象',target),
      h('label',{class:'field'},'月度金额上限',limit),h('label',{class:'field'},'币种',currency),
      h('label',{class:'field'},'提醒阈值（%）',percent),h('label',{class:'check'},block,'达到上限时拦截调用'),save);
  }

  async function openCostStatisticsCenter() {
    const content = h('div', { class: 'wb-settings-shell', 'data-testid': 'cost-statistics-center' }, h('p', { class: 'muted' }, '正在加载统一模型计费与成本统计中心…'));
    dialogPage(dialog, 'costs', '统一模型计费与成本统计中心（v0.2.8）', openCostStatisticsCenter, content);
    const [pricingRes, stats] = await Promise.all([
      request('/hub/pricing'),
      request('/hub/costs/summary'),
    ]);
    const t = stats.totals || {};
    const agentRows = Object.entries(stats.by_agent || {}).map(([k, v]) =>
      h('div', { class: 'wb-settings-row' },
        h('strong', {}, k),
        h('small', {}, `调用 ${v.calls} · 实际 ${v.actual_cost} · 估算 ${v.estimated_cost} · 缓存节省 ${v.cache_saved_amount} · 未知价 ${v.unknown_price_calls}`)));
    const projRows = Object.entries(stats.by_project || {}).map(([k, v]) =>
      h('div', { class: 'wb-settings-row' },
        h('strong', {}, k),
        h('small', {}, `调用 ${v.calls} · 实际 ${v.actual_cost} · 待核算 ${v.pending_usage_calls} · 未知价 ${v.unknown_price_calls}`)));
    const priceRows = (pricingRes.pricing || []).map(p =>
      h('div', { class: 'wb-settings-row' },
        h('strong', {}, `${p.provider} / ${p.model_id} (${p.pricing_version}) · [${p.effective_price_status || p.price_status || 'VERIFIED_CURRENT'}]`),
        h('small', {}, `输入 ${p.input_price} · 缓存读 ${p.cached_input_price ?? '不支持'} · 缓存写 ${p.cache_write_price ?? '无'} · 输出 ${p.output_price} ${p.currency}/${p.price_unit} · 来源：${p.price_source}`)));
    const budgetRows = (stats.budget_status?.budgets || []).map(b =>
      h('div', { class: 'wb-settings-row' },
        h('strong', {}, `${b.target_type}:${b.target_id} (${b.month})`),
        h('small', {}, `已用 ${b.current_spend} / 上限 ${b.monthly_budget_limit} ${b.currency} · 硬拦截：${b.hard_block ? '开启' : '关闭'}`)));
    const recentRows = (stats.recent_snapshots || []).slice(0, 10).map(row =>
      h('div', { class: 'wb-settings-row' },
        h('strong', {}, `${row.provider} / ${row.model_id}`),
        h('small', {}, [describeCostSnapshot(row), row.state === 'failed' ? '调用结果待核对' : null,
          row.request_id && `WouldBag ${row.request_id}`,
          row.provider_request_id && `服务商 ${row.provider_request_id}`].filter(Boolean).join(' · '))));
    content.replaceChildren(
      h('section', { class: 'wb-settings-group' },
        h('h3', {}, '成本总览（严格区分实际费用 / 估算费用 / PRICE_UNKNOWN / 缓存节省）'),
        h('p', {}, `总调用：${t.calls || 0} · 实际费用：${t.actual_cost || 0} · 待核算估算：${t.estimated_cost || 0} · 未知价格调用(PRICE_UNKNOWN)：${t.unknown_price_calls || 0} · 缓存节省：${t.cache_saved_amount || 0} · 失败请求：${t.failed_calls || 0}`)),
      h('section', { class: 'wb-settings-group' },
        h('h3', {}, '按 Agent 费用统计'),
        ...(agentRows.length ? agentRows : [h('p', { class: 'muted' }, '暂无调用成本快照。')])),
      h('section', { class: 'wb-settings-group' },
        h('h3', {}, '按项目费用统计'),
        ...(projRows.length ? projRows : [h('p', { class: 'muted' }, '暂无项目费用统计。')])),
      h('section', { class: 'wb-settings-group' },
        h('h3', {}, '月度预算与硬拦截规则（绝不自动提高预算）'),
        button('编辑月度预算',async () => {
          const {agents} = await request('/hub/permissions');
          const projectTargets=(getProjects?.()||[]).map(p=>[p.id,p.title]);
          editBudget({workspace:[['default','整个工作区']],agent:agents.map(a=>[a.id,a.name]),project:projectTargets},stats.budget_status?.budgets || []);
        },'secondary'),
        ...(budgetRows.length ? budgetRows : [h('p', { class: 'muted' }, '当前未配置额外月度预算告警规则。')])),
      recentRows.length ? h('section', { class: 'wb-settings-group' },
        h('h3', {}, '近期调用与预算回执'), ...recentRows) : null,
      h('section', { class: 'wb-settings-group' },
        h('h3', {}, `Model Pricing Registry（${(pricingRes.pricing || []).length} 条版本化价目）`),
        ...(priceRows.length ? priceRows : [h('p', { class: 'muted' }, '暂无已验证价目，未配置价目的模型调用将诚实显示 PRICE_UNKNOWN。')])));
  }

  return {
    openPermissionCenter,
    openAgentRegistrationCenter,
    openCostStatisticsCenter,
    renderCommandCenter,
    renderAgentCenter,
    renderEventsCenter,
    renderSecureStorageCenter,
  };
}
