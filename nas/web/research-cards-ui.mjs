const names = { literature:'文献证据',conditions:'实验与仿真条件',conclusion:'结论卡',media:'音视频资料' };
const states = { candidate:'提取候选',checked:'已核对',conflict:'来源冲突','missing-fulltext':'待补全文',
  unknown:'未知','not-applicable':'不适用' };

export async function showResearchCards({ h, button, field, selectField, dialog, request, download,
  record, isCurrent, openSource, refresh }) {
  const path = '/entries/' + record.id + '/research-cards';
  const [data, catalogue] = await Promise.all([request(path), request('/research-card-templates')]);
  if (!isCurrent()) return;
  const rows = data.cards.map(card => h('section', { class: 'review-row' },
    h('h3', {}, card.title || names[card.template]),
    card.lastReviewedAt ? h('p', { class: 'muted' }, '最近复核 ' + new Date(card.lastReviewedAt).toLocaleString()) : null,
    card.sourceUpdates.length ? h('p', { role: 'status' }, card.sourceUpdates.length + ' 个字段的来源需复核') : null,
    h('dl', {}, ...card.fields.flatMap(row => [
      h('dt', {}, row.label + ' · ' + states[row.status]),
      h('dd', {}, [row.value, row.unit].filter(Boolean).join(' ') || '—', row.note ? h('p', {}, row.note) : null,
        ...row.references.map(ref => button((ref.locator || '固定来源') + ' · 修订 ' + ref.revision +
          (ref.page ? ' · PDF 第 ' + ref.page + ' 页' : ''), () => openSource(ref)))),
    ]))));
  const type = selectField('模板', names, 'literature');
  const input = field('结构化记录 JSON', '', 'textarea');
  input.input.rows = 12;
  const confirmed = h('input', { type: 'checkbox' });
  const status = h('p', { role: 'status' });
  const fill = button('填入空白模板', () => {
    input.input.value = JSON.stringify({ id: crypto.randomUUID(), template: type.input.value, title: '',
      fields: catalogue.templates[type.input.value].map(label => ({ label, value: '', unit: '', status: 'unknown', references: [] })) }, null, 2);
  });
  const save = button('保存结构化记录', async () => {
    if (!isCurrent()) return;
    save.disabled = true;
    try {
      await request(path, { method: 'POST', key: crypto.randomUUID(), data: { baseRevision: data.revision,
        confirmed: confirmed.checked, card: JSON.parse(input.input.value) } });
      if (isCurrent()) await refresh();
    } catch (error) { status.textContent = error.message; }
    finally { save.disabled = false; }
  }, 'primary');
  dialog('结构化研究记录', ...rows, data.cards.length ? button('导出 JSON', () =>
    download('WouldBag-研究记录-' + record.id + '.json', new Blob([JSON.stringify(data, null, 2) + '\n'], { type:'application/json' }))) : null,
    h('details', {}, h('summary', {}, '新增或更新'), type.el, fill, input.el,
      h('label', { class: 'check' }, confirmed, '已按固定原件核对所填结论'), status, save));
}
