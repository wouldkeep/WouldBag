import { createHash } from 'node:crypto';
import { must, owner } from './core.mjs';
import { ProjectBacklog } from './project-backlog.mjs';
import { MAX_PACKET_BYTES, normalizeChatPacket } from './web/chat-plan-packet.mjs';
import { bridgeDraft, bridgeId, bridgeReview, bridgeWorkspace, planDraftRequestId } from './web/nas-bridge-format.mjs';

const titleKey = title => title.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();

export function applyCloudPlanDraft(lib, actor, command, delivery) {
  owner(actor);
  const handoff = bridgeDraft(command.payload);
  const context = bridgeWorkspace(command);
  const guard = () => must(context.workspaceId === lib.setting('workspaceId') &&
    context.recoveryGeneration === lib.setting('recoveryGeneration'),
    'WORKSPACE_CHANGED', '资料库已经切换或恢复，请重新审核草稿。', 409);
  guard();
  const supplied = bridgeDraft(delivery);
  must(bridgeId(delivery.operationId) === command.id && supplied.draftId === handoff.draftId &&
    supplied.draftSha256 === handoff.draftSha256,
    'PLAN_DRAFT_CHANGED', '收到的草稿与批准的草稿不同。', 409);
  const bytes = JSON.stringify(delivery.packet);
  must(typeof bytes === 'string' && Buffer.byteLength(bytes) <= MAX_PACKET_BYTES &&
    createHash('sha256').update(bytes).digest('hex') === handoff.draftSha256,
    'PLAN_DRAFT_CHANGED', '草稿内容校验未通过。', 409);
  const packet = normalizeChatPacket(delivery.packet);
  must(packet.mode === 'append', 'PLAN_DRAFT_MODE', '此入口用于新立项。', 409);
  return lib.once(actor, planDraftRequestId(handoff.draftId), { ...context, ...handoff }, () => {
    must(Date.parse(delivery.expiresAt) > Date.now(), 'PLAN_DRAFT_EXPIRED', '立项请求已到期，请重新提交。', 409);
    const name = titleKey(packet.title);
    const duplicate = [false, true].some(trash => lib.search(actor, { kind: 'project', trash })
      .some(project => titleKey(project.title) === name));
    must(!duplicate, 'PROJECT_ALREADY_EXISTS', '已有同名项目，请核对现有档案。', 409);
    const project = lib.create(actor, { kind: 'project', type: 'project', title: packet.title,
      privacy: 'private', body: packet.plan.goal || packet.summary, provenance: { cloudPlanDraftId: handoff.draftId } });
    const backlog = new ProjectBacklog(lib);
    const { proposalId, baseRevision } = backlog.propose(actor, project.id, {
      context, baseRevision: project.revision, summary: packet.summary, plan: packet.plan,
    }, { source: 'cloud-plan-draft' });
    backlog.review(actor, project.id, proposalId, { context, decision: 'approve' });
    const applied = backlog.receipt(actor, project.id, proposalId);
    const review = bridgeReview({ ...handoff, ...context, projectId: project.id, proposalId, mode: 'append',
      status: 'applied', baseRevision, appliedRevision: applied.appliedRevision, reviewedAt: applied.reviewedAt });
    return { projectId: project.id, title: project.title, revision: applied.appliedRevision, review };
  }, guard);
}
