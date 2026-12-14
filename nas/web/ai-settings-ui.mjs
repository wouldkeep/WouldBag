import { dialogPage } from './navigation-history.mjs';
import { assistantMode, chatModes, saveAssistantMode } from './assistant-request.mjs';

const paperKey = 'wouldbag-paper-ai-preferences';
export const paperServices = Object.freeze({
  go: { title: 'OpenCode Go', model: 'deepseek-v4.1-flash' },
  deepseek: { title: 'DeepSeek', model: 'deepseek-flash' },
  vault: { title: '密钥库模型', model: '' },
  chatgpt: { title: 'ChatGPT 订阅', model: '' },
});

export function paperPreferences(native = false) {
  try {
    const fallback = native && assistantMode(true) === 'vault' ? 'vault' : 'go';
    const saved = JSON.parse(localStorage.getItem(paperKey) || '{}');
    return {
      provider: Object.hasOwn(paperServices, saved.provider) ? saved.provider : fallback,
      models: saved.models && typeof saved.models === 'object' && !Array.isArray(saved.models) ? saved.models : {},
    };
  } catch { return { provider: 'go', models: {} }; }
}

export function installAiSettings({ h, button, field, selectField, dialog, invoke, native, notice, chatGpt, openVault }) {
  const call = (operation, args = {}) => invoke('local_workspace', { operation, args });
  return async function openAiSettings({ paper = false } = {}) {
    const route = selectField('资料对话方式', Object.fromEntries(Object.entries(chatModes)
      .filter(([name]) => native || name === 'local' || name === 'cloud')), assistantMode(native));
    if (!native) {
      dialogPage(dialog, 'ai-settings', 'AI 设置', () => openAiSettings({paper}), route.el, button('保存设置', () => { saveAssistantMode(route.input.value); notice('AI 设置已保存。'); }, 'primary'));
      return;
    }

    await invoke('start_local_library');
    const [state, vault] = await Promise.all([
      call('settings.get'),
      call('vault.general.models').catch(() => ({ keys: [] })),
    ]);
    const choices = { '': '请选择密钥库模型', ...Object.fromEntries(vault.keys.map(item => [item.id,
      item.label + ' · ' + item.model + (item.mode === 'once' ? '（单次授权）' : '')])) };
    const vaultHelp = '这里只显示当前有通用授权且额度可用的模型。调用适用模型网关预算。';
    const vaultButton = () => button('打开项目密钥库', openVault, 'secondary');
    const modelField = (label, saved) => selectField(label, choices, Object.hasOwn(choices, saved) ? saved : '');
    const assistantModel = modelField('密钥库模型', state.settings.ai.vaultKeyId);
    const vaultPanel = h('div', {}, assistantModel.el, h('p', { class: 'muted' }, vaultHelp), vaultButton());
    async function requireModel(keyId) {
      const { keys } = await call('vault.general.models');
      if (!keys.some(item => item.id === keyId)) throw Error('请选择当前具有通用授权且额度可用的密钥库模型。');
      return keyId;
    }
    const endpoint = field('模型 API 地址', state.settings.ai.endpoint);
    const model = field('模型 ID', state.settings.ai.model);
    const key = field('API 密钥');
    key.input.type = 'password';
    key.input.autocomplete = 'new-password';
    const keyStatus = h('p', { class: 'muted', role: 'status' }, state.keyStored ? '已保存模型 API 密钥。' : '尚未保存模型 API 密钥。');
    async function save(test = false) {
      const useVault = route.input.value === 'vault';
      const vaultKeyId = useVault ? await requireModel(assistantModel.input.value) : undefined;
      const current = await call('settings.get');
      const ai = { ...current.settings.ai, endpoint: endpoint.input.value, model: model.input.value,
        ...(useVault ? { vaultKeyId } : {}) };
      await call('settings.save', { settings: { ...current.settings, ai } });
      if ((!useVault || test) && key.input.value.trim()) {
        await invoke('save_ai_key', { key: key.input.value.trim() });
        key.input.value = '';
      }
      saveAssistantMode(route.input.value);
      const stored = await call('settings.get');
      keyStatus.textContent = stored.keyStored ? '已保存模型 API 密钥。' : '尚未保存模型 API 密钥。';
      notice(test ? (await call('ai.test')).message : 'AI 设置已保存。');
    }
    const api = h('details', { class: 'review-row' }, h('summary', {}, '通用模型 API'), endpoint.el, model.el, key.el, keyStatus,
      button('保存并测试连接', () => save(true), 'secondary'),
      button('移除模型 API 密钥', async () => {
        await invoke('save_ai_key', { key: '' });
        key.input.value = '';
        keyStatus.textContent = '已移除模型 API 密钥。';
      }, 'quiet'));
    function showSource() {
      vaultPanel.hidden = route.input.value !== 'vault';
      if (route.input.value === 'api') api.open = true;
      if (route.input.value === 'vault') api.open = false;
    }
    api.open = Boolean(state.settings.ai.endpoint);
    showSource();
    route.input.addEventListener('change', showSource);

    const prefs = paperPreferences(native);
    const provider = selectField('论文问答服务', Object.fromEntries(Object.entries(paperServices)
      .map(([name, details]) => [name, details.title])), prefs.provider);
    const providerBody = h('div');
    const paperSection = h('details', { class: 'review-row' }, h('summary', {}, '论文问答'), provider.el, providerBody);
    paperSection.open = paper;
    function remember(name, value) {
      if (name !== 'chatgpt' && name !== 'vault' && !/^[a-z0-9_.\/-]{1,120}$/i.test(value)) throw Error('模型 ID 无效。');
      prefs.provider = name;
      prefs.models[name] = value;
      localStorage.setItem(paperKey, JSON.stringify(prefs));
    }
    async function refreshPaper() {
      const name = provider.input.value;
      const status = h('p', { class: 'muted', role: 'status' });
      if (name === 'vault') {
        const selected = modelField('论文问答的密钥库模型', state.settings.ai.paperVaultKeyId || state.settings.ai.vaultKeyId);
        providerBody.replaceChildren(selected.el, h('p', { class: 'muted' }, vaultHelp),
          button('保存论文问答', async () => {
            const paperVaultKeyId = await requireModel(selected.input.value);
            const current = await call('settings.get');
            await call('settings.save', { settings: { ...current.settings,
              ai: { ...current.settings.ai, paperVaultKeyId } } });
            state.settings.ai.paperVaultKeyId = paperVaultKeyId;
            remember(name, '');
            notice('论文问答已保存。');
          }, 'secondary'), vaultButton());
        return;
      }
      if (name === 'chatgpt') {
        const models = selectField('订阅模型', { '': '自动选择可用模型' }, '');
        providerBody.replaceChildren(models.el, status,
          button('保存论文问答', () => { remember(name, models.input.value); notice('论文问答已保存。'); }, 'secondary'));
        if (!paperSection.open) return;
        try {
          const available = (await chatGpt.call('models')).models;
          if (status.isConnected) {
            models.input.append(...available.map(item => h('option', { value: item.id }, item.label)));
            models.input.value = available.some(item => item.id === prefs.models[name]) ? prefs.models[name] : '';
          }
        } catch (error) { status.textContent = typeof error === 'string' ? error : error.message; }
        return;
      }
      const id = field('论文问答模型 ID', prefs.models[name] || paperServices[name].model);
      const secret = field('论文问答 API 密钥');
      secret.input.type = 'password';
      secret.input.autocomplete = 'new-password';
      providerBody.replaceChildren(id.el, secret.el, status,
        button('保存论文问答', async () => {
          const selected = id.input.value.trim();
          if (!/^[a-z0-9_.\/-]{1,120}$/i.test(selected)) throw Error('模型 ID 无效。');
          if (secret.input.value.trim()) await call('paper.key.save', { provider: name, key: secret.input.value.trim() });
          remember(name, selected);
          await refreshPaper();
          notice('论文问答已保存。');
        }, 'secondary'),
        button('从 TXT 导入论文问答密钥', async () => {
          await call('paper.key.import', { provider: name });
          await refreshPaper();
        }, 'quiet'),
        button('移除论文问答密钥', async () => {
          await call('paper.key.clear', { provider: name });
          await refreshPaper();
        }, 'quiet'));
      try { status.textContent = (await call('paper.key.status', { provider: name })).configured ? '已保存此服务的密钥。' : '尚未保存此服务的密钥。'; }
      catch (error) { status.textContent = typeof error === 'string' ? error : error.message; }
    }
    provider.input.addEventListener('change', refreshPaper);
    paperSection.addEventListener('toggle', () => { if (paperSection.open && provider.input.value === 'chatgpt') refreshPaper(); });
    dialogPage(dialog, 'ai-settings', 'AI 设置', () => openAiSettings({paper}), route.el, vaultPanel, api, paperSection,
      button('ChatGPT 订阅与账号授权', () => chatGpt.settings(), 'secondary'),
      button('保存资料对话设置', () => save(), 'primary'));
    await refreshPaper();
  };
}
