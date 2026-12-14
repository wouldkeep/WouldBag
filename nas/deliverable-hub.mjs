import { existsSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Fault, must, now, sha, uuid } from './core.mjs';
import { assertPlainDirectory } from './safe-object.mjs';
import { scanForSecrets } from './secure-storage.mjs';

import { ProjectBacklog } from './project-backlog.mjs';
import { indexBacklog } from './web/backlog-model.mjs';

export const ARTIFACT_CATEGORIES = Object.freeze([
  'source_code',
  'experiment_data',
  'simulation_result',
  'report',
  'figure',
  'config',
  'log',
  'test_result',
  'checksum_manifest',
]);

export class DeliverableHub {
  constructor(lib, { agentHub = null, eventBus = null, secureStorage = null, clock = () => new Date() } = {}) {
    this.lib = lib;
    this.agentHub = agentHub;
    this.eventBus = eventBus;
    this.secureStorage = secureStorage;
    this.clock = clock;

    this.lib.db.exec(`
      CREATE TABLE IF NOT EXISTS hub_deliverables (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        manifest_sha256 TEXT NOT NULL,
        project_id TEXT NOT NULL,
        stage_id TEXT,
        work_item_id TEXT,
        task_id TEXT,
        agent_id TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        conclusions TEXT NOT NULL,
        limitations TEXT NOT NULL,
        data_origin TEXT NOT NULL,
        artifacts TEXT NOT NULL,
        status TEXT NOT NULL,
        record_id TEXT,
        record_revision INTEGER,
        research_version_id TEXT,
        review TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS hub_deliverables_ws_req
        ON hub_deliverables(workspace_id, request_id);
      CREATE INDEX IF NOT EXISTS hub_deliverables_ws_proj_manifest
        ON hub_deliverables(workspace_id, project_id, manifest_sha256);
      CREATE TABLE IF NOT EXISTS hub_acceptance_evidence (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        deliverable_id TEXT,
        task_id TEXT,
        work_item_id TEXT,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        citation TEXT,
        verification_status TEXT NOT NULL,
        recorded_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS hub_evidence_task_time
        ON hub_acceptance_evidence(workspace_id, project_id, task_id, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS hub_evidence_ws_proj
        ON hub_acceptance_evidence(workspace_id, project_id, created_at DESC);
    `);
  }

  wsId() {
    return this.lib.setting('workspaceId') || 'uninitialized';
  }

  nowIso() {
    return this.clock().toISOString();
  }

  formatDeliverable(row) {
    return {
      id: row.id,
      requestId: row.request_id,
      manifestSha256: row.manifest_sha256,
      projectId: row.project_id,
      stageId: row.stage_id,
      workItemId: row.work_item_id,
      taskId: row.task_id,
      agentId: row.agent_id,
      title: row.title,
      summary: row.summary,
      conclusions: row.conclusions,
      limitations: row.limitations,
      dataOrigin: row.data_origin,
      artifacts: JSON.parse(row.artifacts || '[]'),
      status: row.status,
      recordId: row.record_id,
      recordRevision: row.record_revision,
      researchVersionId: row.research_version_id,
      review: row.review ? JSON.parse(row.review) : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /**
   * Unified deliverable ingestion:
   * - Validates SHA-256 of every artifact (never trusts unverified hashes)
   * - Detects duplicate submission (idempotent by requestId; conflict by manifestSha256 unless allowDuplicate)
   * - Detects project version conflict if expectedProjectRevision is supplied
   * - Stores managed objects atomically with rollback on failure
   * - NEVER overwrites existing formal research records (always creates a new candidate output record)
   */
  submitDeliverable(actor, input = {}) {
    const ws = this.wsId();
    const requestId = String(input.requestId || uuid());
    must(typeof input.projectId === 'string' && input.projectId.length === 36, 'DELIVERABLE_PROJECT_REQUIRED', '必须指定有效的项目 ID。');
    const project = this.lib.get(actor, input.projectId);
    must(project.kind === 'project' && !project.deletedAt, 'DELIVERABLE_PROJECT_INVALID', '目标项目不存在或已回收。', 404);

    if (input.expectedProjectRevision != null) {
      must(project.revision === input.expectedProjectRevision, 'DELIVERABLE_VERSION_CONFLICT',
        `项目版本冲突：期望修订 v${input.expectedProjectRevision}，当前为 v${project.revision}。`, 409);
    }

    const title = String(input.title || '').trim();
    const summary = String(input.summary || '').trim();
    const conclusions = String(input.conclusions || '').trim();
    const limitations = String(input.limitations || '').trim();
    const agentId = String(input.agentId || 'chatgpt').toLowerCase();
    const dataOrigin = ['raw_data', 'processed_data', 'ai_generated', 'human_reviewed'].includes(input.dataOrigin)
      ? input.dataOrigin
      : 'ai_generated';
    must(title.length >= 1 && title.length <= 240, 'DELIVERABLE_TITLE', '请提供成果标题。');
    must(summary.length >= 1 && summary.length <= 16000, 'DELIVERABLE_SUMMARY', '请提供成果摘要。');
    must(Array.isArray(input.artifacts) && input.artifacts.length >= 1 && input.artifacts.length <= 50,
      'DELIVERABLE_ARTIFACTS', '成果包须包含 1 至 50 个校验构件。');

    // Validate & verify every artifact BEFORE mutating DB or objects
    const stagedArtifacts = [];
    for (const item of input.artifacts) {
      must(item && typeof item.name === 'string' && item.name.trim().length > 0 && item.name.length <= 220,
        'DELIVERABLE_ARTIFACT_NAME', '成果构件名称无效。');
      const category = ARTIFACT_CATEGORIES.includes(item.category) ? item.category : 'report';
      let bytes = null;
      let hash = item.sha256;
      if (typeof item.contentBase64 === 'string') {
        bytes = Buffer.from(item.contentBase64, 'base64');
        const computed = sha(bytes);
        if (hash) {
          must(computed === hash.toLowerCase(), 'DELIVERABLE_CHECKSUM_MISMATCH',
            `构件「${item.name}」SHA-256 校验失败（期望 ${hash}，实际 ${computed}）。`, 409);
        }
        hash = computed;
      } else if (typeof item.contentText === 'string') {
        bytes = Buffer.from(item.contentText, 'utf8');
        const computed = sha(bytes);
        if (hash) {
          must(computed === hash.toLowerCase(), 'DELIVERABLE_CHECKSUM_MISMATCH',
            `构件「${item.name}」SHA-256 校验失败。`, 409);
        }
        hash = computed;
      } else {
        must(typeof hash === 'string' && /^[a-f0-9]{64}$/i.test(hash), 'DELIVERABLE_HASH_REQUIRED',
          `构件「${item.name}」缺少内容或有效的 SHA-256。`);
        hash = hash.toLowerCase();
        // Verify existing managed object exists
        this.lib.assetMetadata(actor, hash);
      }
      // Secret scan before allowing ordinary deliverable ingestion
      if (bytes) {
        const scan = scanForSecrets(bytes);
        if (scan.hasSecrets) {
          this.secureStorage?.audit({
            actor: actor?.id || 'system',
            agentId,
            projectId: input.projectId,
            action: 'deliverable_secret_blocked',
            decision: 'deny',
            reason: `成果构件「${item.name}」检测到疑似明文凭证（${scan.findings.map(f => f.rule).join(', ')}），已阻止进入普通成果包。`,
            details: { artifactName: item.name, rules: scan.findings.map(f => f.rule), count: scan.count },
          });
          throw new Fault('DELIVERABLE_SECRET_DETECTED',
            `构件「${item.name}」检测到疑似明文凭证或密钥，禁止进入普通成果包；请移入 Vault 或受保护存储区。`, 403);
        }
      }
      stagedArtifacts.push({
        name: item.name.trim(),
        category,
        sha256: hash,
        size: bytes ? bytes.length : this.lib.assetMetadata(actor, hash).size,
        mimeType: item.mimeType || 'application/octet-stream',
        bytes,
      });
    }

    const manifestPayload = {
      projectId: input.projectId,
      stageId: input.stageId ?? null,
      workItemId: input.workItemId ?? null,
      taskId: input.taskId ?? null,
      title,
      artifacts: stagedArtifacts.map(({ name, category, sha256, size }) => ({ name, category, sha256, size })),
    };
    const manifestSha256 = sha(JSON.stringify(manifestPayload));

    // Idempotency by requestId
    const existingReq = this.lib.db.prepare(
      'SELECT * FROM hub_deliverables WHERE workspace_id=? AND request_id=?',
    ).get(ws, requestId);
    if (existingReq) {
      must(existingReq.project_id === input.projectId && existingReq.agent_id === agentId,
        'DELIVERABLE_SCOPE_MISMATCH', '此提交编号不属于当前 Agent 和项目。', 403);
      must(existingReq.manifest_sha256 === manifestSha256, 'DELIVERABLE_IDEMPOTENCY_CONFLICT',
        '相同的 requestId 已用于不同的成果包。', 409);
      return { deliverable: this.formatDeliverable(existingReq), deduplicated: true };
    }

    // Duplicate manifest check
    if (input.allowDuplicate !== true) {
      const dup = this.lib.db.prepare(
        "SELECT id, status FROM hub_deliverables WHERE workspace_id=? AND project_id=? AND manifest_sha256=? AND status!='rolled_back'",
      ).get(ws, input.projectId, manifestSha256);
      must(!dup, 'DELIVERABLE_DUPLICATE', `相同的成果包清单已提交过（${dup?.id}，状态：${dup?.status}）。`, 409);
    }

    // Stage binary objects on disk with rollback tracking
    const writtenTemps = [];
    const writtenObjects = [];
    let committed = false;
    const objectsDir = this.lib.objectsDir;
    assertPlainDirectory(objectsDir);

    try {
      for (const art of stagedArtifacts) {
        if (!art.bytes) continue;
        const canonical = join(objectsDir, art.sha256);
        if (!existsSync(canonical)) {
          const tempPath = join(objectsDir, `.deliverable-${uuid()}`);
          writeFileSync(tempPath, art.bytes);
          writtenTemps.push(tempPath);
          renameSync(tempPath, canonical);
          writtenTemps.pop();
          writtenObjects.push(canonical);
        }
      }

      const id = uuid();
      const ts = this.nowIso();
      const assetHashes = [...new Set(stagedArtifacts.map(a => a.sha256))];
      const bodyParts = [
        `## 成果摘要\n${summary}`,
        conclusions ? `## 研究结论\n${conclusions}` : '',
        limitations ? `## 局限性与未验证项\n${limitations}` : '',
        `## 校验清单（Manifest SHA-256: \`${manifestSha256}\`）\n` +
          stagedArtifacts.map(a => `- **${a.name}** (${a.category}) · ${a.size} bytes · \`${a.sha256.slice(0, 16)}…\``).join('\n'),
      ].filter(Boolean).join('\n\n');

      const stored = this.lib.transaction(() => {
        for (const art of stagedArtifacts) {
          this.lib.db.prepare('INSERT OR IGNORE INTO assets VALUES(?,?,?,?,?,?)')
            .run(art.sha256, art.size, art.name, art.mimeType, ts, actor.id);
          this.lib.db.prepare('INSERT OR IGNORE INTO asset_grants VALUES(?,?)')
            .run(art.sha256, actor.principalId || actor.id);
        }
        // Always create a NEW candidate output entry — never overwrite formal research data!
        const record = this.lib.create(actor, {
          kind: 'output',
          type: 'output',
          title,
          body: bodyParts,
          privacy: 'private',
          lifecycle: 'candidate',
          verification: 'unverified',
          projectIds: [input.projectId],
          assets: assetHashes,
          provenance: {
            deliverableId: id,
            manifestSha256,
            agentId,
            taskId: input.taskId ?? null,
            stageId: input.stageId ?? null,
            workItemId: input.workItemId ?? null,
            dataOrigin,
            aiGenerated: dataOrigin === 'ai_generated',
          },
        });

        const artifactRecords = stagedArtifacts.map(({ bytes: _b, ...meta }) => meta);
        this.lib.db.prepare(`
          INSERT INTO hub_deliverables(
            id, workspace_id, request_id, manifest_sha256, project_id, stage_id, work_item_id,
            task_id, agent_id, title, summary, conclusions, limitations, data_origin,
            artifacts, status, record_id, record_revision, research_version_id, review,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_review', ?, ?, ?, NULL, ?, ?)
        `).run(
          id, ws, requestId, manifestSha256, input.projectId, input.stageId ?? null, input.workItemId ?? null,
          input.taskId ?? null, agentId, title, summary, conclusions, limitations, dataOrigin,
          JSON.stringify(artifactRecords), record.id, record.revision, input.researchVersionId ?? null, ts, ts,
        );
        if (input.taskId && this.agentHub) {
          this.agentHub.assertWorkerTask(input.taskId, {agentId,projectId:input.projectId});
          this.agentHub.assertLease(input.taskId, agentId, input.leaseId);
          this.agentHub.submitOutput(input.taskId, {leaseId:input.leaseId,agentId,submissionId:requestId,summary,
            artifacts:artifactRecords,conclusions,limitations,deliverableId:id});
        }
        return { id, record };
      });
      committed = true;

      this.eventBus?.emit({
        type: 'deliverable.pending_review',
        projectId: input.projectId,
        agentId,
        deliverableId: stored.id,
        title: '新成果待验收',
        summary: '成果包已封存，等待人工验收。',
        dedupeKey: `deliverable-review:${stored.id}`,
      });

      return {
        deliverable: this.getDeliverable(stored.id),
        record: { id: stored.record.id, revision: stored.record.revision },
        deduplicated: false,
      };
    } catch (error) {
      for (const tmp of writtenTemps) {
        try { unlinkSync(tmp); } catch { /* ignore */ }
      }
      for (const obj of committed ? [] : writtenObjects) {
        try { unlinkSync(obj); } catch { /* ignore */ }
      }
      throw error;
    }
  }

  registerEvidence(actor, input = {}) {
    const ws = this.wsId();
    must(typeof input.projectId === 'string' && input.projectId.length === 36, 'EVIDENCE_PROJECT_REQUIRED', '必须指定有效的项目 ID。');
    const title = String(input.title || '').trim();
    const description = String(input.description || '').trim();
    const project = this.lib.get(actor, input.projectId);
    must(project.kind === 'project' && !project.deletedAt, 'EVIDENCE_PROJECT_INVALID', '目标项目不可用。', 404);
    if (input.taskId != null) {
      const task = this.lib.db.prepare('SELECT 1 FROM ai_agent_tasks WHERE workspace_id=? AND project_id=? AND id=?')
        .get(ws, project.id, input.taskId);
      must(task, 'EVIDENCE_TASK_SCOPE', '目标项目中找不到该任务。', 404);
    }
    if (input.deliverableId != null) {
      const deliverable = this.lib.db.prepare('SELECT task_id FROM hub_deliverables WHERE workspace_id=? AND project_id=? AND id=?')
        .get(ws, project.id, input.deliverableId);
      must(deliverable && (!input.taskId || !deliverable.task_id || deliverable.task_id === input.taskId),
        'EVIDENCE_DELIVERABLE_SCOPE', '成果包与项目或任务不匹配。', 404);
    }
    if (input.workItemId != null) {
      const backlog = new ProjectBacklog(this.lib).get(actor, project.id);
      must(indexBacklog(backlog.plan).has(input.workItemId), 'EVIDENCE_ITEM_SCOPE', '目标项目中找不到该工作项。', 404);
    }
    const kind = String(input.kind || 'verification').slice(0, 60);
    const verificationStatus = ['pending', 'verified', 'failed'].includes(input.verificationStatus)
      ? input.verificationStatus
      : 'pending';
    must(title.length >= 1 && title.length <= 240, 'EVIDENCE_TITLE', '请提供证据标题。');
    must(description.length >= 1 && description.length <= 8000, 'EVIDENCE_DESC', '请提供证据说明。');

    const id = uuid();
    const ts = this.nowIso();
    this.lib.db.prepare(`
      INSERT INTO hub_acceptance_evidence(
        id, workspace_id, project_id, deliverable_id, task_id, work_item_id,
        kind, title, description, citation, verification_status, recorded_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, ws, input.projectId, input.deliverableId ?? null, input.taskId ?? null, input.workItemId ?? null,
      kind, title, description, input.citation ? JSON.stringify(input.citation) : null,
      verificationStatus, actor?.id || 'owner', ts,
    );

    this.eventBus?.emit({
      type: 'evidence.discovered',
      projectId: input.projectId,
      title: `新验收证据：${title}`,
      summary: description.slice(0, 200),
      dedupeKey: `evidence:${id}`,
    });

    return {
      id,
      projectId: input.projectId,
      deliverableId: input.deliverableId ?? null,
      taskId: input.taskId ?? null,
      workItemId: input.workItemId ?? null,
      kind,
      title,
      description,
      citation: input.citation ?? null,
      verificationStatus,
      createdAt: ts,
    };
  }

  reviewDeliverable(actor, deliverableId, { decision, notes = '', promoteRecord = false } = {}) {
    const ws = this.wsId();
    const row = this.lib.db.prepare('SELECT * FROM hub_deliverables WHERE id=? AND workspace_id=?').get(deliverableId, ws);
    must(row, 'DELIVERABLE_NOT_FOUND', '找不到指定成果包。', 404);
    must(row.status === 'pending_review', 'DELIVERABLE_STATE_INVALID', `成果当前状态「${row.status}」不可验收。`, 409);
    must(['approve', 'reject'].includes(decision), 'REVIEW_DECISION_INVALID', '审查结论须为 approve 或 reject。');

    const nextStatus = decision === 'approve' ? 'approved' : 'rejected';
    const review = {
      decision,
      notes: String(notes || '').slice(0, 4000),
      reviewedBy: actor?.id || 'owner',
      reviewedAt: this.nowIso(),
    };
    const ts = this.nowIso();

    this.lib.transaction(() => {
      this.lib.db.prepare('UPDATE hub_deliverables SET status=?, review=?, updated_at=? WHERE id=?')
        .run(nextStatus, JSON.stringify(review), ts, deliverableId);

      // Update output record verification status on approval (new revision, never losing history!)
      if (decision === 'approve' && row.record_id) {
        const rec = this.lib.get(actor, row.record_id);
        this.lib.edit(actor, rec.id, rec.revision, { verification: 'verified' });
        if (promoteRecord) {
          const req = this.lib.requestReview(actor, rec.id);
          if (req?.proposalId) {
            this.lib.review(actor, req.proposalId, 'approve');
          }
        }
      }
    });

    // Sync linked agent task if in review
    if (row.task_id && this.agentHub) {
      try {
        const t = this.agentHub.getTaskStatus(row.task_id);
        if (t.status === 'review') {
          this.agentHub.reviewOutput(actor, row.task_id, {
            decision,
            notes: review.notes || `成果包 ${deliverableId} 验收：${decision}`,
            verifiedEvidence: [{ type: 'deliverable', id: deliverableId, recordId: row.record_id }],
          });
        }
      } catch { /* ignore if task already transitioned */ }
    }

    return this.getDeliverable(deliverableId);
  }

  getDeliverable(deliverableId) {
    const row = this.lib.db.prepare('SELECT * FROM hub_deliverables WHERE id=? AND workspace_id=?').get(deliverableId, this.wsId());
    must(row, 'DELIVERABLE_NOT_FOUND', '找不到指定成果包。', 404);
    const evidence = this.lib.db.prepare(
      'SELECT * FROM hub_acceptance_evidence WHERE workspace_id=? AND project_id=? AND deliverable_id=? ORDER BY created_at DESC',
    ).all(this.wsId(), row.project_id, deliverableId).map(e => ({
      id: e.id,
      kind: e.kind,
      title: e.title,
      description: e.description,
      citation: e.citation ? JSON.parse(e.citation) : null,
      verificationStatus: e.verification_status,
      createdAt: e.created_at,
    }));
    return { ...this.formatDeliverable(row), evidence };
  }

  listDeliverables({ projectId = null, status = null, limit = 50 } = {}) {
    const lim = Math.min(200, Math.max(1, Number(limit) || 50));
    const rows = this.lib.db.prepare(`
      SELECT * FROM hub_deliverables
      WHERE workspace_id = ?
        AND (? IS NULL OR project_id = ?)
        AND (? IS NULL OR status = ?)
      ORDER BY created_at DESC
      LIMIT ?
    `).all(this.wsId(), projectId, projectId, status, status, lim);
    return { deliverables: rows.map(r => this.formatDeliverable(r)) };
  }

  listResearchVersions(actor, projectId) {
    must(typeof projectId === 'string' && projectId.length === 36, 'PROJECT_ID_REQUIRED', '必须指定有效的项目 ID。');
    const versions = this.lib.research.versions(actor, projectId);
    const stages = this.lib.research.stages(actor, projectId);
    const deliverables = this.listDeliverables({ projectId, limit: 50 }).deliverables;
    return { projectId, stages, ...versions, deliverables };
  }
}
