const entrypoints = Object.freeze({
  gateway: '模型网关',
  'desktop-general': '桌面通用 AI 任务',
  'desktop-assistant-vault': '资料对话 · 密钥库',
  'desktop-paper-vault': '论文问答 · 密钥库',
  'mcp-project': 'MCP 项目模型',
});

const states = Object.freeze({
  metered: '用量已核算，计入适用预算',
  estimated: '按估算计入适用预算',
  pending: '缺少可用价格或用量，费用待核算',
  replay: '已重放原回复，无新增费用',
});

export function describeModelBilling(billing) {
  return [entrypoints[billing?.entrypoint], states[billing?.budgetAccounting]].filter(Boolean).join(' · ');
}

export function describeCostSnapshot(snapshot) {
  const amount = snapshot.actual_cost ?? snapshot.estimated_cost;
  const budgetAccounting = snapshot.cache_hit ? 'replay' : amount == null ? 'pending'
    : snapshot.cost_status !== 'ACTUAL' || snapshot.price_status !== 'VERIFIED_CURRENT' ? 'estimated' : 'metered';
  return describeModelBilling(snapshot.state === 'completed'
    ? { entrypoint: snapshot.entrypoint, budgetAccounting } : { entrypoint: snapshot.entrypoint });
}
