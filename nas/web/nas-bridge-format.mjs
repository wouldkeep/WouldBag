const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const digest = /^[0-9a-f]{64}$/;

function requireValue(ok, label) {
  if (!ok) throw new Error(label + '无效。');
}

export function bridgeId(value) {
  requireValue(typeof value === 'string' && uuid.test(value), '标识');
  return value;
}

export function bridgeDigest(value) {
  requireValue(typeof value === 'string' && digest.test(value), 'SHA-256');
  return value;
}

export function bridgeWorkspace(value) {
  return { workspaceId: bridgeId(value?.workspaceId), recoveryGeneration: bridgeId(value?.recoveryGeneration) };
}

export function bridgeTarget(value) {
  return { ...bridgeWorkspace(value), projectId: bridgeId(value?.projectId) };
}

export function bridgeDraft(value) {
  return { draftId: bridgeId(value?.draftId), draftSha256: bridgeDigest(value?.draftSha256) };
}

export const planDraftProtocol = 'windows-plan-drafts-v1';
export const planDraftAction = 'apply-plan-draft';
export const planDraftRequestId = id => 'apply-plan-draft/' + bridgeId(id);

export function bridgeDraftIds(values) {
  requireValue(Array.isArray(values) && values.length >= 1 && values.length <= 8, '草稿数量（每次 1 至 8 份）');
  const ids = values.map(bridgeId);
  requireValue(new Set(ids).size === ids.length, '草稿列表（含重复标识）');
  return ids;
}

export function bridgeReview(value) {
  const mode = value?.mode;
  requireValue(mode === 'append' || mode === 'revision', '审核草稿模式');
  const status = value?.status;
  requireValue(status === 'applied' || status === 'rejected', '审核结果');
  const baseRevision = value?.baseRevision;
  const appliedRevision = value?.appliedRevision;
  requireValue(Number.isSafeInteger(baseRevision) && baseRevision > 0, '基线修订');
  requireValue(status === 'applied' ? Number.isSafeInteger(appliedRevision) && appliedRevision === baseRevision + 1 : appliedRevision === null, '应用修订');
  const reviewedAt = value?.reviewedAt;
  requireValue(typeof reviewedAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(reviewedAt) && Number.isFinite(Date.parse(reviewedAt)), '审核时间');
  return { ...bridgeDraft(value), ...bridgeTarget(value), proposalId: bridgeId(value?.proposalId), mode, status, baseRevision, appliedRevision, reviewedAt };
}
