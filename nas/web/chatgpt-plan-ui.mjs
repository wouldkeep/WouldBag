export function installChatGptPlan({ h, button, dialog, invoke }) {
  const call = (operation, args = {}) => invoke('chatgpt_plan', { operation, args });

  async function settings() {
    const loading = h('p', { role: 'status' }, '正在读取 ChatGPT 连接…');
    dialog('ChatGPT 订阅', loading);
    try {
      const state = await call('status');
      if (loading.isConnected) render(state);
    } catch (error) { loading.textContent = error.message ?? String(error); }
  }

  function render(state, message = '') {
    const profile = state.accounts.find(account => account.id === state.activeId);
    const note = h('p', { role: 'status' }, message);
    const account = h('select', {}, state.accounts.map(item => h('option', { value: item.id },
      (item.email || item.name || 'ChatGPT') + (state.accounts.length > 1 ? ' · ' + item.id.slice(-6) : ''))));
    account.value = state.activeId ?? '';
    let waiting = false;
    const execute = (operation, args, started) => async () => {
      if (waiting) return;
      waiting = true;
      note.textContent = started || '';
      try {
        const result = await call(operation, args);
        if (!note.isConnected) return;
        render(result, operation === 'disconnect' ? result.remotelyRevoked ? '已退出此连接。' :
          '本机已退出。可到 ChatGPT 设置核对并撤销远端授权。' : '已更新连接。');
      } catch (error) { if (note.isConnected) note.textContent = error.message ?? String(error); }
      finally { waiting = false; }
    };
    account.onchange = () => execute('switch', { accountId: account.value })();
    const testConnection = async () => {
      if (waiting) return;
      waiting = true;
      note.textContent = '正在测试一条短消息…';
      try {
        const result = await call('respond', { prompt: 'Reply with exactly: WouldBag OK.', instructions: '' });
        if (note.isConnected) note.textContent = '订阅回答 · ' + result.model + ' · ' + result.answer.slice(0, 160);
      } catch (error) { if (note.isConnected) note.textContent = error.message ?? String(error); }
      finally { waiting = false; }
    };
    dialog('ChatGPT 订阅',
      h('p', {}, '可以用符合条件的 Plus 或 Pro 额度在本机提问。登录时由你选择账号和工作区，并授权使用订阅。'),
      profile ? h('label', { class: 'field' }, '当前账号', account) : null,
      h('p', {}, profile?.sharing ? '此账号已授权使用订阅额度。' : profile?.connected ? '已登录。订阅额度尚未授权。' : '当前没有可用的 ChatGPT 连接。'),
      note,
      h('div', { class: 'actions' },
        button(profile ? profile.sharing ? '重新连接此账号' : '授权使用订阅额度' : 'Continue with ChatGPT',
          execute('sign-in', profile ? { accountId: profile.id, consent: profile.connected && !profile.sharing } : {},
            '请在浏览器中完成账号登录与授权。'), 'primary'),
        profile ? button('连接另一账号或工作区', execute('sign-in', {}, '请在浏览器中选择账号和工作区。'), 'secondary') : null,
        profile?.sharing ? button('测试订阅回答', testConnection, 'secondary') : null,
        profile?.connected ? button('退出此连接', execute('disconnect', {}), 'quiet') : null,
        button('查看 ChatGPT 用量', () => call('usage'), 'quiet'),
        button('打开 ChatGPT 普通聊天', () => call('open-chat'), 'secondary')));
  }

  return { call, settings };
}
