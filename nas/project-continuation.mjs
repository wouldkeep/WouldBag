import { must, now } from './core.mjs';
import { backlogProgress } from './web/backlog-model.mjs';

const inputReady = input => input.ready && (input.source || input.ref);
const referenceKey = ref => JSON.stringify([ref.type, ref.id, ref.revision ?? null, ref.asset ?? null, ref.page ?? null]);
const summaryVersion = version => ({ id: version.id, revision: version.revision, title: version.name, state: version.state,
  sourcePolicy: version.sourcePolicy, manifestSha256: version.manifestHash ?? null, sealedAt: version.sealedAt ?? null });

export function projectContinuation(service, actor, id, pinnedRevision) {
  const { lib } = service;
  const active = service.get(actor, id);
  const revision = pinnedRevision == null ? active.revision : Number(pinnedRevision);
  must(Number.isSafeInteger(revision) && revision > 0 && revision <= active.revision,
    'INVALID_REVISION', '请选择存在的项目修订');
  const fixed = pinnedRevision != null;
  const record = lib.get(actor, id, revision);
  const plan = fixed && revision < active.revision ? service.historicalPlan(actor, id, revision).plan : active.plan;
  const progress = backlogProgress(plan);
  const leafTasks = plan.stages.flatMap(progress.leaves);
  const tasks = leafTasks.map(task => {
    const accepted = progress.status(task) === 'done';
    const missing = task.inputs.filter(input => !inputReady(input));
    const blockedBy = task.depends.flatMap(dependencyId => {
      const dependency = progress.index.get(dependencyId).node;
      return progress.status(dependency) === 'done' ? [] : [{ id: dependencyId, title: dependency.title }];
    });
    return {
      id: task.id, title: task.title, executionState: task.state,
      acceptanceState: accepted ? 'accepted' : task.acceptance.some(check => check.result === 'fail') ? 'failed' : 'pending',
      blockers: progress.blockers(task), blockedBy,
      missingInputs: missing.map(({ name, source, ref }) => ({ name, source, ref })),
      method: task.method, nextCheck: task.checks.find(check => !check.done)?.text ?? null,
      inputs: task.inputs, acceptance: task.acceptance, dueDate: task.dueDate ?? null,
    };
  });
  const pending = tasks.filter(task => task.acceptanceState !== 'accepted');
  const next = pending.find(task => task.executionState !== 'blocked' && task.acceptanceState !== 'failed' && !task.blockedBy.length) ?? null;
  const sourceRefs = next ? [...new Map([...next.inputs, ...next.acceptance].flatMap(row => row.ref ? [[referenceKey(row.ref), row.ref]] : [])).values()] : [];
  const cutoff = now();
  let baseline = null, candidates = [], deliveries = [], archived = [];
  if (!fixed) {
    const versions = lib.research.versions(actor, id);
    const published = versions.versions.filter(version => !version.deletedAt);
    const selection = published.find(version => version.id === versions.recommendedVersionId);
    baseline = selection ? summaryVersion(selection) : null;
    candidates = published.filter(version => version.id !== versions.recommendedVersionId).map(summaryVersion);
    const rows = lib.db.prepare(`SELECT id,state,manifest_hash,created_at,version_id
      FROM deliveries WHERE project_id=? ORDER BY created_at DESC,id DESC`).all(id);
    deliveries = rows.filter(row => row.state !== 'committed').map(row => ({
      id: row.id, state: row.state, createdAt: row.created_at, versionId: row.version_id, manifestSha256: row.manifest_hash,
    }));
    archived = rows.filter(row => row.state === 'committed').map(row => {
      const { receipt, requiresReconciliation, reconciliationReason } = lib.deliveries.receiptMetadata(actor, row.id);
      return { id: row.id, receiptId: receipt.id, committedAt: receipt.committedAt,
        manifestSha256: receipt.manifestSha256, archivalVerification: receipt.archivalVerification,
        requiresReconciliation, reconciliationReason };
    });
  }
  return { format: 'wouldbag.project-continuation.v1', cutoff, context: active.context,
    policy: fixed ? 'pinned-plan-and-references' : 'current-plan-and-current-recommendation',
    project: { id, title: record.title, revision, purpose: record.projectPurpose ?? null,
      goal: plan.goal, output: plan.output, boundary: plan.boundary },
    accepted: tasks.filter(task => task.acceptanceState === 'accepted').map(({ id: taskId, title, acceptance }) => ({ id: taskId, title, acceptance })),
    progress: progress.count(), baseline, candidates, archived, deliveries, pending,
    next: next ? { ...next, sourceRefs } : null };
}
