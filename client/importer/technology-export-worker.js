/* global XLSX */
importScripts('vendor/xlsx-0.20.3.min.js');

self.onmessage = ({ data: view }) => {
  try {
    const workbook = XLSX.utils.book_new();
    const sheet = (name, columns, rows, widths) => {
      const output = XLSX.utils.aoa_to_sheet([columns, ...rows]);
      output['!cols'] = widths.map(wch => ({ wch }));
      if (rows.length) output['!autofilter'] = { ref: output['!ref'] };
      XLSX.utils.book_append_sheet(workbook, output, name);
    };
    sheet('技术评估', ['工作区', '灵感 ID', '修订', '旧编号', '技术', '类别', '版本', '官方来源', '等级', '评分 0–100', '评分依据', '建议动作', '评估日期', '原工作簿'],
      view.rows.map(({ entryId, revision, technology: t }) => [view.workspaceId, entryId, revision, t.legacyIds.join('、'),
        t.name, t.classification, t.version || '未记录', t.canonicalUrl, t.grade, t.overallScore, t.reason, t.action,
        t.workbook?.assessedOn, t.workbook?.version]),
      [37, 37, 8, 15, 36, 24, 17, 58, 10, 14, 60, 72, 15, 18]);
    const outcomes = { supported:'支持本次用途',rejected:'未支持本次用途',inconclusive:'证据不足' };
    const single = (trials, field) => trials.length > 1 ? '查看验证记录（'+trials.length+' 项）' : trials[0]?.[field] ?? '';
    sheet('项目用途', ['灵感 ID', '修订', '技术', '用途口径', '项目 ID 或历史名称', '适配分 0–5', '用途', '验证动作', '结论', '关联任务',
      '项目名称', '项目修订', '关系角色', '人工锁定', '关系说明', '评分状态'],
      view.rows.flatMap(({ entryId, revision, technology: t, projectUses }) => {
        const identity = [entryId, revision, t.name];
        const live = projectUses.map(a => [
          ...identity, '当前项目', a.projectId, a.score,
          a.purpose || single(a.validations,'purpose'),
          a.action || single(a.validations,'method'),
          a.conclusion || (a.validations.length>1?'查看验证记录（'+a.validations.length+' 项）':
            outcomes[a.validations[0]?.result?.outcome]??'待验证'),
          a.taskIds.join('、'), a.projectTitle, a.projectRevision, a.roleLabel ?? '未登记', a.locked, a.relationNote,
          a.score==null?'未评估':'已评估',
        ]);
        const history = t.legacyAssessments.map(a => [
          ...identity, '工作簿历史', a.target, a.score, a.purpose, a.action, a.conclusion, a.taskIds.join('、'),
          null,null,null,null,null,a.score==null?'未评估':'已评估',
        ]);
        return [...live, ...history];
      }), [37, 8, 36, 16, 38, 15, 40, 58, 45, 38, 30, 13, 16, 14, 52, 16]);
    const trials = view.rows.flatMap(({entryId,revision,projectUses})=>projectUses.flatMap(use=>use.validations.map(trial=>[
      entryId,revision,use.projectId,trial.taskId,trial.purpose,trial.method,trial.conditions,trial.acceptance,trial.stopCondition,
      outcomes[trial.result?.outcome]??'待验证',trial.result?.observations,trial.result?.conditions,trial.result?.verifiedAt,
      trial.result?.ref ? JSON.stringify(trial.result.ref) : null,
    ])));
    if(trials.length)sheet('验证记录',['灵感 ID','修订','项目 ID','任务 ID','用途','验证动作','试验条件','验收条件','停止条件',
      '结果','观察','适用范围','验证时间 UTC','固定证据'],trials,[37,8,37,38,40,50,38,40,40,16,60,50,26,65]);
    sheet('来源', ['灵感 ID', '修订', '旧来源编号', '原地址', '来源说明', '工作簿 SHA-256'],
      view.rows.flatMap(({ entryId, revision, technology: t }) =>
        t.sources.map(s => [entryId, revision, s.legacyId, s.url, s.note, t.workbook?.sha256])),
      [37, 8, 16, 65, 72, 67]);
    const adaptation = view.summary.legacyAdaptation.map(row => [row.target, ...row.thresholds, row.unscored]);
    if (view.summary.projectAdaptation) adaptation.unshift([view.filter.projectId, ...view.summary.projectAdaptation.thresholds,
      view.summary.projectAdaptation.unscored]);
    sheet('汇总', ['用途', '≥4', '≥3', '≥1', '未评分'], adaptation, [42, 10, 10, 10, 15]);
    sheet('生成口径', ['字段', '值'], [
      ['工作区', view.workspaceId], ['恢复代次', view.recoveryGeneration], ['生成时间 UTC', view.generatedAt],
      ['项目筛选', view.filter.projectId ?? '全部项目'], ['纳入范围', view.filter.included],
      ['实体', view.summary.entities], ['有总评', view.summary.overallScored],
      ['适配计数', '按项目用途评分累计阈值计数，空白与 0 分分别保留'],
    ], [24, 78]);
    const bytes = XLSX.write(workbook, { bookType: 'xlsx', type: 'array' });
    self.postMessage({ bytes }, [bytes]);
  } catch (error) {
    self.postMessage({ error: String(error.message || error) });
  }
};
