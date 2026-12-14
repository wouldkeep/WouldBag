import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { Fault, must, now, owner, sha, uuid } from './core.mjs';
import { assertPlainDirectory } from './safe-object.mjs';

export const SECURITY_LEVELS = Object.freeze({
  L0: { id: 'L0', name: '公开资料', logicalZone: 'Library/Resources', defaultSync: 'normal', defaultExport: 'allow' },
  L1: { id: 'L1', name: '普通私人资料', logicalZone: 'Projects/{projectId}/Research', defaultSync: 'normal', defaultExport: 'allow' },
  L2: { id: 'L2', name: '受保护私人与科研资料', logicalZone: 'Projects/{projectId}/Protected', defaultSync: 'ciphertext_only', defaultExport: 'encrypted_only' },
  L3: { id: 'L3', name: '密钥与身份凭证', logicalZone: 'Vault/ProtectedConfigs', defaultSync: 'never_ordinary', defaultExport: 'exclude' },
  L4: { id: 'L4', name: '系统恢复与安全备份', logicalZone: 'Backups/Protected', defaultSync: 'protected_backup_only', defaultExport: 'exclude' },
});

export const PROTECTED_CAPABILITIES = Object.freeze([
  'view_metadata',
  'read_ciphertext',
  'decrypt_content',
  'use_credential_service',
  'read_plaintext_credential',
  'send_to_external_model',
  'export_protected',
]);

export const SYNC_POLICIES = Object.freeze([
  'normal',
  'ciphertext_only',
  'local_only',
  'nas_only',
  'no_cloud',
  'protected_backup_only',
  'never_ordinary',
]);

export const LOGICAL_DIRECTORY_MAP = Object.freeze({
  'Library/Resources': 'entries(kind=resource, L0/L1) + objects/<sha256>',
  'Library/Notes': 'entries(kind=note, L0/L1)',
  'Library/Ideas': 'entries(kind=idea, L0/L1)',
  'Projects/{projectId}/Sources': 'entries(projectIds contains projectId, kind=resource, L0/L1)',
  'Projects/{projectId}/Protected': 'secure_storage_files(level=L2, project_id) + objects/<ciphertext_sha256>',
  'Vault/ModelCredentials': 'project-key-vault/<scope>.sqlite (DPAPI encrypted keys)',
  'Vault/ServiceCredentials': 'project-key-vault/<scope>.sqlite (DPAPI encrypted credentials)',
  'Vault/EncryptionKeys': 'secure_storage_keys (wrapped DEKs, separated from ciphertext)',
  'Vault/ProtectedConfigs': 'secure_storage_files(level=L3) + Vault',
  'Backups/Protected': 'recovery-snapshots/ & encrypted cross-device recovery bundles (L4)',
  'AgentWorkspace/{taskId}': 'ai_agent_tasks + controlled read/deliverable pipeline',
  'SecureTemp': '<bootstrap>/secure-temp/<leaseId> (TTL-bound, auto-cleaned)',
  'Quarantine': '<bootstrap>/quarantine/ + secure_storage_files(quarantined=1)',
});

const SECRET_PATTERNS = [
  { rule: 'private_key_pem', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/ },
  { rule: 'openai_api_key', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/ },
  { rule: 'github_pat', re: /\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,}\b/ },
  { rule: 'aws_access_key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { rule: 'wouldbag_agent_token', re: /\bwba_[A-Za-z0-9_-]{32,}\b/ },
  { rule: 'wouldbag_registry_token', re: /\bwbag_[A-Za-z0-9_-]+_[a-f0-9]{48}\b/i },
  { rule: 'bearer_header', re: /\bBearer\s+[A-Za-z0-9_./+=-]{12,}/i },
  { rule: 'cookie_header', re: /\b(?:set-cookie|cookie)\s*:\s*[^;\s=]+=[^;\s]{8,}/i },
  { rule: 'session_cookie', re: /\bwouldbag_session=[A-Za-z0-9_./+=-]{12,}/i },
  { rule: 'env_secret_assignment', re: /^\s*(?:API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|DEEPSEEK_API_KEY|DB_PASSWORD|DATABASE_PASSWORD|SECRET_KEY|ACCESS_TOKEN|PRIVATE_KEY)\s*=\s*['"]?[A-Za-z0-9_./+:-]{12,}['"]?\s*$/m },
];

/**
 * Scans text/buffer for suspected plaintext credentials without ever returning raw secret values.
 */
export function scanForSecrets(input) {
  const text = Buffer.isBuffer(input) ? input.toString('utf8') : String(input || '');
  const findings = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const { rule, re } of SECRET_PATTERNS) {
      if (re.test(line)) {
        findings.push({
          rule,
          line: i + 1,
          // Strictly redacted — never emit secret material!
          redactedHint: `${rule} detected at line ${i + 1} [REDACTED]`,
        });
        break;
      }
    }
    if (findings.length >= 20) break;
  }
  return { hasSecrets: findings.length > 0, count: findings.length, findings };
}

/**
 * AES-256-GCM authenticated encryption envelope (wb-enc-v1).
 * Format: JSON header + newline + base64/binary or binary framing:
 * Magic "WBENC1\0\0" (8B) | ivLen (1B=12) | tagLen (1B=16) | iv (12B) | tag (16B) | ciphertext
 */
const MAGIC = Buffer.from('WBENC1\0\0', 'ascii');

export function encryptAes256Gcm(plaintextBuffer, keyBuffer) {
  must(Buffer.isBuffer(keyBuffer) && keyBuffer.length === 32, 'CRYPTO_KEY_INVALID', 'AES-256-GCM 密钥必须为 32 字节。');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyBuffer, iv);
  const encrypted = Buffer.concat([cipher.update(plaintextBuffer), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([MAGIC, Buffer.from([iv.length, tag.length]), iv, tag, encrypted]);
}

export function decryptAes256Gcm(envelopeBuffer, keyBuffer) {
  must(Buffer.isBuffer(keyBuffer) && keyBuffer.length === 32, 'CRYPTO_KEY_INVALID', 'AES-256-GCM 密钥必须为 32 字节。');
  must(Buffer.isBuffer(envelopeBuffer) && envelopeBuffer.length >= 38 && envelopeBuffer.subarray(0, 8).equals(MAGIC),
    'CRYPTO_ENVELOPE_INVALID', '密文封装格式无效或已损坏。', 409);
  const ivLen = envelopeBuffer[8];
  const tagLen = envelopeBuffer[9];
  must(ivLen === 12 && tagLen === 16, 'CRYPTO_ENVELOPE_INVALID', '密文认证参数无效。', 409);
  const iv = envelopeBuffer.subarray(10, 22);
  const tag = envelopeBuffer.subarray(22, 38);
  const ciphertext = envelopeBuffer.subarray(38);
  const decipher = createDecipheriv('aes-256-gcm', keyBuffer, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export class SecureStorageService {
  constructor(lib, { bootstrap = null, permissionCenter = null, clock = () => new Date() } = {}) {
    this.lib = lib;
    this.bootstrap = bootstrap;
    this.permissionCenter = permissionCenter;
    this.clock = clock;

    this.lib.db.exec(`
      CREATE TABLE IF NOT EXISTS secure_storage_keys (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        algorithm TEXT NOT NULL DEFAULT 'aes-256-gcm',
        wrapped_key TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        rotated_at TEXT,
        revoked_at TEXT
      );
      CREATE TABLE IF NOT EXISTS secure_storage_files (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        record_id TEXT,
        record_revision INTEGER,
        project_id TEXT,
        security_level TEXT NOT NULL,
        logical_zone TEXT NOT NULL,
        encrypted INTEGER NOT NULL DEFAULT 1,
        encryption_format TEXT NOT NULL,
        encryption_version TEXT NOT NULL,
        ciphertext_sha256 TEXT NOT NULL,
        key_ref_id TEXT,
        display_name TEXT NOT NULL,
        hide_metadata INTEGER NOT NULL DEFAULT 0,
        access_policy TEXT NOT NULL,
        sync_policy TEXT NOT NULL,
        export_policy TEXT NOT NULL,
        quarantined INTEGER NOT NULL DEFAULT 0,
        quarantine_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_accessed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS secure_files_ws_proj
        ON secure_storage_files(workspace_id, project_id, security_level);
      CREATE TABLE IF NOT EXISTS secure_storage_grants (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        file_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        project_id TEXT,
        task_id TEXT,
        capabilities TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        expires_at TEXT,
        granted_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );
      CREATE INDEX IF NOT EXISTS secure_grants_ws_file_agent
        ON secure_storage_grants(workspace_id, file_id, agent_id, status);
      CREATE TABLE IF NOT EXISTS secure_storage_temp (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        file_id TEXT NOT NULL,
        task_id TEXT,
        agent_id TEXT NOT NULL,
        temp_path TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        cleaned INTEGER NOT NULL DEFAULT 0,
        cleaned_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS secure_storage_audit (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        at TEXT NOT NULL,
        actor TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        project_id TEXT,
        file_id TEXT,
        action TEXT NOT NULL,
        decision TEXT NOT NULL,
        reason TEXT NOT NULL,
        details TEXT
      );
      CREATE INDEX IF NOT EXISTS secure_audit_ws_at
        ON secure_storage_audit(workspace_id, at DESC);
    `);

    this.ensureWorkspaceMasterWrapKey();
  }

  wsId() {
    return this.lib.setting('workspaceId') || 'uninitialized';
  }

  nowIso() {
    return this.clock().toISOString();
  }

  /**
   * Derives a workspace-scoped key-encryption key (KEK) from a workspace salt stored in settings.
   * For cross-device recovery, exportRecoveryBundle() wraps DEKs under a user-supplied passphrase.
   */
  ensureWorkspaceMasterWrapKey() {
    const existing = this.lib.setting('secureStorageKekMaterial');
    if (existing && /^[a-f0-9]{64}$/.test(existing)) {
      return Buffer.from(existing, 'hex');
    }
    const fresh = randomBytes(32).toString('hex');
    this.lib.setSetting('secureStorageKekMaterial', fresh);
    return Buffer.from(fresh, 'hex');
  }

  wrapDek(dekBuffer) {
    const kek = this.ensureWorkspaceMasterWrapKey();
    return encryptAes256Gcm(dekBuffer, kek).toString('base64');
  }

  unwrapDek(wrappedBase64) {
    const kek = this.ensureWorkspaceMasterWrapKey();
    return decryptAes256Gcm(Buffer.from(wrappedBase64, 'base64'), kek);
  }

  ensureActiveKey() {
    const ws = this.wsId();
    const row = this.lib.db.prepare(
      "SELECT * FROM secure_storage_keys WHERE workspace_id=? AND status='active' ORDER BY version DESC LIMIT 1",
    ).get(ws);
    if (row) return row;
    const id = uuid();
    const dek = randomBytes(32);
    const wrapped = this.wrapDek(dek);
    dek.fill(0);
    const ts = this.nowIso();
    this.lib.db.prepare(
      `INSERT INTO secure_storage_keys(id, workspace_id, version, algorithm, wrapped_key, status, created_at)
       VALUES (?, ?, 1, 'aes-256-gcm', ?, 'active', ?)`,
    ).run(id, ws, wrapped, ts);
    return this.lib.db.prepare('SELECT * FROM secure_storage_keys WHERE id=?').get(id);
  }

  rotateKey(actor) {
    owner(actor);
    const ws = this.wsId();
    const current = this.ensureActiveKey();
    const ts = this.nowIso();
    const nextId = uuid();
    const dek = randomBytes(32);
    const wrapped = this.wrapDek(dek);
    dek.fill(0);
    this.lib.transaction(() => {
      this.lib.db.prepare("UPDATE secure_storage_keys SET status='rotated', rotated_at=? WHERE id=?").run(ts, current.id);
      this.lib.db.prepare(
        `INSERT INTO secure_storage_keys(id, workspace_id, version, algorithm, wrapped_key, status, created_at)
         VALUES (?, ?, ?, 'aes-256-gcm', ?, 'active', ?)`,
      ).run(nextId, ws, current.version + 1, wrapped, ts);
    });
    this.audit({
      actor: actor.id || 'owner',
      agentId: 'owner',
      action: 'rotate_encryption_key',
      decision: 'allow',
      reason: `加密密钥已轮换至版本 v${current.version + 1}。`,
      details: { previousKeyId: current.id, newKeyId: nextId },
    });
    return { keyId: nextId, version: current.version + 1, previousKeyId: current.id };
  }

  revokeKey(actor, keyId, reason = '') {
    owner(actor);
    const ts = this.nowIso();
    const res = this.lib.db.prepare(
      "UPDATE secure_storage_keys SET status='revoked', revoked_at=? WHERE id=? AND workspace_id=?",
    ).run(ts, keyId, this.wsId());
    must(res.changes === 1, 'KEY_NOT_FOUND', '找不到指定的加密密钥。', 404);
    this.audit({
      actor: actor.id || 'owner',
      agentId: 'owner',
      action: 'revoke_encryption_key',
      decision: 'policy_updated',
      reason: reason || `密钥 ${keyId} 已被撤销。`,
      details: { keyId },
    });
    return { keyId, status: 'revoked', revokedAt: ts };
  }

  audit({ actor = 'system', agentId = 'chatgpt', projectId = null, fileId = null, action, decision, reason, details = null }) {
    this.lib.db.prepare(
      `INSERT INTO secure_storage_audit(id, workspace_id, at, actor, agent_id, project_id, file_id, action, decision, reason, details)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      uuid(), this.wsId(), this.nowIso(), String(actor).slice(0, 120), String(agentId).slice(0, 80),
      projectId ?? null, fileId ?? null, String(action).slice(0, 100), String(decision).slice(0, 40),
      String(reason || '').slice(0, 400), details ? JSON.stringify(details).slice(0, 4000) : null,
    );
  }

  getPolicy() {
    const ws = this.wsId();
    const raw = this.lib.setting('secureStoragePolicyV1');
    const saved = raw ? JSON.parse(raw) : {};
    return {
      version: 1,
      workspaceId: ws,
      levels: SECURITY_LEVELS,
      logicalDirectoryMap: LOGICAL_DIRECTORY_MAP,
      capabilities: PROTECTED_CAPABILITIES,
      projectPolicies: saved.projectPolicies || {},
      rules: {
        preserveExternalCiphertext: true,
        forbidPlaintextCredentialsInDeliverables: true,
        excludeSecretsFromOrdinaryProjectZip: true,
        requireExplicitGrantForDecryption: true,
        ssdPhysicalErasureNote: '普通文件删除不等同于 SSD 物理介质不可恢复擦除，敏感明文应优先在内存中处理并尽量避免落盘。',
      },
    };
  }

  setProjectSecurityPolicy(actor, projectId, { securityLevel = 'L2', syncPolicy = 'ciphertext_only', confidential = false } = {}) {
    owner(actor);
    must(Object.hasOwn(SECURITY_LEVELS, securityLevel), 'INVALID_SECURITY_LEVEL', '安全等级须为 L0–L4。');
    must(SYNC_POLICIES.includes(syncPolicy), 'INVALID_SYNC_POLICY', '同步策略无效。');
    const raw = this.lib.setting('secureStoragePolicyV1');
    const saved = raw ? JSON.parse(raw) : { projectPolicies: {} };
    saved.projectPolicies = saved.projectPolicies || {};
    saved.projectPolicies[projectId] = {
      projectId,
      securityLevel,
      syncPolicy,
      confidential: confidential === true,
      updatedAt: this.nowIso(),
    };
    this.lib.setSetting('secureStoragePolicyV1', JSON.stringify(saved));
    this.audit({
      actor: actor.id || 'owner',
      agentId: 'owner',
      projectId,
      action: 'set_project_security_policy',
      decision: 'policy_updated',
      reason: `项目安全策略更新为 ${securityLevel} / ${syncPolicy}。`,
    });
    return saved.projectPolicies[projectId];
  }

  /**
   * Import a protected/encrypted file into WouldBag's content-addressed storage with full metadata.
   * - If alreadyEncrypted=true: preserves exact external ciphertext bytes untouched!
   * - If encrypt=true: encrypts with AES-256-GCM using active wrapped DEK (never Base64/obfuscation).
   * - If content contains suspected plaintext secrets and securityLevel < L3 without explicit override: places into Quarantine!
   */
  importProtectedFile(actor, input = {}) {
    const ws = this.wsId();
    const projectId = input.projectId ?? null;
    if (projectId) {
      const p = this.lib.get(actor, projectId);
      must(p.kind === 'project' && !p.deletedAt, 'PROTECTED_PROJECT_INVALID', '目标项目不存在。', 404);
    }
    const name = String(input.name || '').trim();
    must(name.length >= 1 && name.length <= 220, 'PROTECTED_FILE_NAME', '文件名无效。');

    let rawBytes;
    if (typeof input.contentBase64 === 'string') rawBytes = Buffer.from(input.contentBase64, 'base64');
    else if (typeof input.contentText === 'string') rawBytes = Buffer.from(input.contentText, 'utf8');
    else throw new Fault('PROTECTED_CONTENT_REQUIRED', '必须提供文件内容。');

    const alreadyEncrypted = input.alreadyEncrypted === true;
    const requestedLevel = input.securityLevel && Object.hasOwn(SECURITY_LEVELS, input.securityLevel)
      ? input.securityLevel
      : 'L2';
    const secretScan = alreadyEncrypted ? { hasSecrets: false, findings: [] } : scanForSecrets(rawBytes);

    // Auto-quarantine if suspected plaintext credentials are imported into non-L3 ordinary level without explicit owner L3 classification
    const shouldQuarantine = !alreadyEncrypted && secretScan.hasSecrets && requestedLevel !== 'L3' && input.quarantineOverride !== true;

    let finalBytes = rawBytes;
    let encryptedFlag = alreadyEncrypted ? 1 : 0;
    let encryptionFormat = alreadyEncrypted ? (input.encryptionFormat || 'external-ciphertext') : 'none';
    let encryptionVersion = alreadyEncrypted ? (input.encryptionVersion || 'external') : 'none';
    let keyRefId = null;

    if (!alreadyEncrypted && (input.encrypt !== false)) {
      const activeKey = this.ensureActiveKey();
      const dek = this.unwrapDek(activeKey.wrapped_key);
      try {
        finalBytes = encryptAes256Gcm(rawBytes, dek);
      } finally {
        dek.fill(0);
      }
      encryptedFlag = 1;
      encryptionFormat = 'aes-256-gcm';
      encryptionVersion = 'wb-enc-v1';
      keyRefId = activeKey.id;
    }

    const ciphertextSha256 = sha(finalBytes);
    if (alreadyEncrypted && input.expectedSha256) {
      must(ciphertextSha256 === String(input.expectedSha256).toLowerCase(), 'CIPHERTEXT_HASH_MISMATCH',
        '外部加密原件 SHA-256 校验失败，已拒绝导入。', 409);
    }

    // Store ciphertext in WouldBag's content-addressed objects directory
    assertPlainDirectory(this.lib.objectsDir);
    const objPath = join(this.lib.objectsDir, ciphertextSha256);
    if (!existsSync(objPath)) {
      writeFileSync(objPath, finalBytes);
    }

    const levelMeta = SECURITY_LEVELS[requestedLevel];
    const logicalZone = shouldQuarantine
      ? 'Quarantine'
      : projectId && requestedLevel === 'L2'
        ? `Projects/${projectId}/Protected`
        : levelMeta.logicalZone;
    const syncPolicy = input.syncPolicy && SYNC_POLICIES.includes(input.syncPolicy)
      ? input.syncPolicy
      : levelMeta.defaultSync;
    const exportPolicy = input.exportPolicy || levelMeta.defaultExport;
    const hideMetadata = input.hideMetadata === true;
    const displayName = hideMetadata ? `protected-${ciphertextSha256.slice(0, 12)}` : name;

    const id = uuid();
    const ts = this.nowIso();

    const record = this.lib.transaction(() => {
      this.lib.db.prepare('INSERT OR IGNORE INTO assets VALUES(?,?,?,?,?,?)')
        .run(ciphertextSha256, finalBytes.length, displayName, 'application/octet-stream', ts, actor.id);
      this.lib.db.prepare('INSERT OR IGNORE INTO asset_grants VALUES(?,?)')
        .run(ciphertextSha256, actor.principalId || actor.id);

      let entry = null;
      if (projectId && requestedLevel !== 'L3' && !shouldQuarantine) {
        entry = this.lib.create(actor, {
          kind: 'resource',
          type: 'reference',
          title: displayName,
          body: `受保护资料（安全等级：${requestedLevel}，加密格式：${encryptionFormat}，密文 SHA-256：\`${ciphertextSha256}\`）。`,
          privacy: 'restricted',
          lifecycle: 'raw',
          projectIds: [projectId],
          assets: [ciphertextSha256],
          provenance: {
            secureFileId: id,
            securityLevel: requestedLevel,
            encrypted: encryptedFlag === 1,
            encryptionFormat,
            ciphertextSha256,
          },
        });
      }

      this.lib.db.prepare(`
        INSERT INTO secure_storage_files(
          id, workspace_id, record_id, record_revision, project_id, security_level, logical_zone,
          encrypted, encryption_format, encryption_version, ciphertext_sha256, key_ref_id,
          display_name, hide_metadata, access_policy, sync_policy, export_policy,
          quarantined, quarantine_reason, created_at, updated_at, last_accessed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      `).run(
        id, ws, entry?.id ?? null, entry?.revision ?? null, projectId, requestedLevel, logicalZone,
        encryptedFlag, encryptionFormat, encryptionVersion, ciphertextSha256, keyRefId,
        displayName, hideMetadata ? 1 : 0,
        JSON.stringify(input.accessPolicy || { requireExplicitGrant: true }),
        syncPolicy, exportPolicy,
        shouldQuarantine ? 1 : 0,
        shouldQuarantine ? `检测到疑似明文凭证（${secretScan.findings.map(f => f.rule).join(', ')}），已隔离等待人工分类。` : null,
        ts, ts,
      );
      this.permissionCenter?.reloadIfContextChanged();
      if (this.permissionCenter?.policy.workspaceDefaults.grantNewProtectedFiles && !shouldQuarantine) {
        const agents = Object.values(this.permissionCenter.policy.agents).filter(a => a.enabled && !a.paused);
        this.grantWorkspaceFile(this.getMetadata(id), agents.map(a => a.id), 'workspace-default');
      }
      return entry;
    });

    this.audit({
      actor: actor?.id || 'owner',
      agentId: input.agentId || 'owner',
      projectId,
      fileId: id,
      action: shouldQuarantine ? 'quarantine_suspected_secret' : 'import_protected_file',
      decision: shouldQuarantine ? 'quarantined' : 'allow',
      reason: shouldQuarantine ? '疑似明文凭证已隔离（密文存储，无秘密值泄露）。' : `已导入受保护文件（${requestedLevel} / ${encryptionFormat}）。`,
      details: { securityLevel: requestedLevel, ciphertextSha256, quarantined: shouldQuarantine },
    });

    return {
      file: this.getMetadata(id),
      record: record ? { id: record.id, revision: record.revision } : null,
      quarantined: shouldQuarantine,
      secretScan: { hasSecrets: secretScan.hasSecrets, count: secretScan.count },
    };
  }

  formatFile(row) {
    return {
      id: row.id,
      recordId: row.record_id,
      recordRevision: row.record_revision,
      projectId: row.project_id,
      securityLevel: row.security_level,
      logicalZone: row.logical_zone,
      encrypted: row.encrypted === 1,
      encryptionFormat: row.encryption_format,
      encryptionVersion: row.encryption_version,
      ciphertextSha256: row.ciphertext_sha256,
      keyRefId: row.key_ref_id,
      displayName: row.display_name,
      hideMetadata: row.hide_metadata === 1,
      accessPolicy: JSON.parse(row.access_policy || '{}'),
      syncPolicy: row.sync_policy,
      exportPolicy: row.export_policy,
      quarantined: row.quarantined === 1,
      quarantineReason: row.quarantine_reason,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastAccessedAt: row.last_accessed_at,
    };
  }

  getMetadata(fileId) {
    const row = this.lib.db.prepare('SELECT * FROM secure_storage_files WHERE id=? AND workspace_id=?').get(fileId, this.wsId());
    must(row, 'PROTECTED_FILE_NOT_FOUND', '找不到指定的受保护文件。', 404);
    return this.formatFile(row);
  }

  listProtectedFiles({ projectId = null, securityLevel = null, quarantinedOnly = false, limit = 50 } = {}) {
    const lim = Math.min(200, Math.max(1, Number(limit) || 50));
    const rows = this.lib.db.prepare(`
      SELECT * FROM secure_storage_files
      WHERE workspace_id = ?
        AND (? IS NULL OR project_id = ?)
        AND (? IS NULL OR security_level = ?)
        AND (? = 0 OR quarantined = 1)
      ORDER BY created_at DESC
      LIMIT ?
    `).all(this.wsId(), projectId, projectId, securityLevel, securityLevel, quarantinedOnly ? 1 : 0, lim);
    return { files: rows.map(r => this.formatFile(r)) };
  }

  // Materialize individual grants so that revocation works even while defaults are on.
  grantWorkspaceFile(file, agentIds, grantedBy) {
    if (file.quarantined) return 0;
    let capabilities = ['view_metadata'];
    if (file.securityLevel === 'L3') capabilities.push('use_credential_service');
    else if (file.securityLevel === 'L4') {
      if (file.encrypted) capabilities.push('read_ciphertext');
    } else {
      capabilities.push('read_ciphertext', 'export_protected', 'send_to_external_model');
      if (file.encryptionFormat === 'aes-256-gcm' || !file.encrypted) capabilities.push('decrypt_content');
    }
    const existing = this.lib.db.prepare(`SELECT agent_id,capabilities FROM secure_storage_grants
      WHERE workspace_id=? AND file_id=? AND status='active' AND expires_at IS NULL AND task_id IS NULL`)
      .all(this.wsId(), file.id);
    const covered = new Set(existing.filter(row => capabilities.every(c => JSON.parse(row.capabilities).includes(c))).map(row => row.agent_id));
    let count = 0;
    for (const id of agentIds) {
      if (covered.has(id)) continue;
      this.insertFileGrant(file, id, file.projectId, null, capabilities, null, grantedBy);
      count++;
    }
    return count;
  }

  grantWorkspaceFiles(agentIds, grantedBy) {
    const files = this.lib.db.prepare('SELECT * FROM secure_storage_files WHERE workspace_id=? AND quarantined=0').all(this.wsId());
    let count = 0;
    for (const row of files) count += this.grantWorkspaceFile(this.formatFile(row), agentIds, grantedBy);
    return count;
  }

  grantFileAccess(actor, { fileId, agentId, projectId = null, taskId = null, capabilities = ['view_metadata', 'decrypt_content'], expiresInSec = 3600 } = {}) {
    owner(actor);
    const file = this.getMetadata(fileId);
    const normAgent = String(agentId || '').toLowerCase();
    must(/^[a-z0-9][a-z0-9_-]{0,63}$/.test(normAgent), 'AI_AGENT_ID', 'Agent 标识无效。');
    const caps = [...new Set((Array.isArray(capabilities) ? capabilities : []).filter(c => PROTECTED_CAPABILITIES.includes(c)))];
    must(!caps.includes('read_plaintext_credential'), 'SECURE_PLAINTEXT_CRED_FORBIDDEN',
      '禁止向外部 Agent 授予明文凭证读取权限（read_plaintext_credential）。', 403);
    must(caps.length > 0, 'SECURE_CAPABILITY_REQUIRED', '至少指定一项有效能力。');

    return this.insertFileGrant(file, normAgent, projectId, taskId, caps, expiresInSec, actor.id || 'owner');
  }

  insertFileGrant(file, normAgent, projectId, taskId, caps, expiresInSec, grantedBy) {
    const fileId = file.id;
    const id = uuid();
    const ts = this.nowIso();
    const expiresAt = expiresInSec ? new Date(this.clock().getTime() + expiresInSec * 1000).toISOString() : null;
    this.lib.db.prepare(`
      INSERT INTO secure_storage_grants(
        id, workspace_id, file_id, agent_id, project_id, task_id, capabilities, status, expires_at, granted_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
    `).run(id, this.wsId(), fileId, normAgent, projectId ?? file.projectId, taskId, JSON.stringify(caps), expiresAt, grantedBy, ts);

    this.audit({
      actor: grantedBy,
      agentId: normAgent,
      projectId: file.projectId,
      fileId,
      action: 'grant_protected_file_access',
      decision: 'allow',
      reason: `已授予 ${normAgent} 访问受保护文件能力：${caps.join(', ')}。`,
      details: { grantId: id, taskId, expiresAt },
    });
    return { grantId: id, fileId, agentId: normAgent, capabilities: caps, expiresAt, status: 'active' };
  }

  revokeFileAccess(actor, { grantId = null, fileId = null, agentId = null, reason = '' } = {}) {
    owner(actor);
    const ts = this.nowIso();
    let res;
    if (grantId) {
      res = this.lib.db.prepare("UPDATE secure_storage_grants SET status='revoked', revoked_at=? WHERE id=? AND workspace_id=?")
        .run(ts, grantId, this.wsId());
    } else if (fileId && agentId) {
      res = this.lib.db.prepare("UPDATE secure_storage_grants SET status='revoked', revoked_at=? WHERE workspace_id=? AND file_id=? AND agent_id=? AND status='active'")
        .run(ts, this.wsId(), fileId, String(agentId).toLowerCase());
    } else if (fileId) {
      res = this.lib.db.prepare("UPDATE secure_storage_grants SET status='revoked', revoked_at=? WHERE workspace_id=? AND file_id=? AND status='active'")
        .run(ts, this.wsId(), fileId);
    } else {
      throw new Fault('SECURE_REVOKE_INPUT', '请指定 grantId 或 fileId。');
    }
    this.audit({
      actor: actor.id || 'owner',
      agentId: agentId || 'all',
      fileId,
      action: 'revoke_protected_file_access',
      decision: 'policy_updated',
      reason: reason || `已撤销 ${res.changes} 条受保护文件访问授权。`,
    });
    return { revokedCount: res.changes };
  }

  checkFileGrant(fileId, agentId, capability) {
    if (agentId === 'owner') return { allowed: true, grant: null };
    const ws = this.wsId();
    const nowMs = this.clock().getTime();
    const rows = this.lib.db.prepare(
      "SELECT * FROM secure_storage_grants WHERE workspace_id=? AND file_id=? AND agent_id=? AND status='active'",
    ).all(ws, fileId, String(agentId).toLowerCase());
    for (const r of rows) {
      if (r.expires_at && Date.parse(r.expires_at) <= nowMs) continue;
      const caps = JSON.parse(r.capabilities || '[]');
      if (caps.includes(capability)) return { allowed: true, grant: r };
    }
    return { allowed: false, grant: null };
  }

  /**
   * Read protected file: supports mode='ciphertext' or mode='decrypt'.
   * Strictly enforces:
   * - L3 credentials cannot be decrypted by external agents
   * - External pre-encrypted files are NEVER silently decrypted
   * - Active grant + non-revoked DEK required for decryption
   */
  readProtectedFile(actor, { fileId, agentId = 'chatgpt', mode = 'decrypt', taskId = null } = {}) {
    const file = this.getMetadata(fileId);
    must(['ciphertext', 'decrypt'].includes(mode), 'SECURE_READ_MODE', '读取模式须为 ciphertext 或 decrypt。');

    const neededCap = mode === 'ciphertext' ? 'read_ciphertext' : 'decrypt_content';
    if (file.securityLevel === 'L3' && agentId !== 'owner') {
      this.audit({
        actor: `agent:${agentId}`,
        agentId,
        projectId: file.projectId,
        fileId,
        action: 'read_protected_file',
        decision: 'deny',
        reason: '禁止外部 Agent 读取 L3 级明文凭证或密钥文件。',
      });
      throw new Fault('SECURE_L3_FORBIDDEN', 'L3 级凭证文件禁止向外部 Agent 暴露明文内容。', 403);
    }

    const check = this.checkFileGrant(fileId, agentId, neededCap);
    if (!check.allowed) {
      this.audit({
        actor: `agent:${agentId}`,
        agentId,
        projectId: file.projectId,
        fileId,
        action: 'read_protected_file',
        decision: 'deny',
        reason: `Agent「${agentId}」未获得该受保护文件的「${neededCap}」授权。`,
      });
      throw new Fault('SECURE_ACCESS_DENIED', `未获得该受保护文件的「${neededCap}」访问授权。`, 403);
    }

    const rawObj = readFileSync(join(this.lib.objectsDir, file.ciphertextSha256));
    must(sha(rawObj) === file.ciphertextSha256, 'OBJECT_CORRUPT', '受保护原件密文完整性校验失败。', 500);

    const ts = this.nowIso();
    this.lib.db.prepare('UPDATE secure_storage_files SET last_accessed_at=? WHERE id=?').run(ts, fileId);

    if (mode === 'ciphertext' || !file.encrypted) {
      this.audit({
        actor: `agent:${agentId}`,
        agentId,
        projectId: file.projectId,
        fileId,
        action: 'read_protected_ciphertext',
        decision: 'allow',
        reason: '已读取受保护文件密文。',
      });
      return {
        fileId,
        mode: 'ciphertext',
        ciphertextSha256: file.ciphertextSha256,
        bytes: rawObj.length,
        contentBase64: rawObj.toString('base64'),
      };
    }

    if (file.encryptionFormat === 'external-ciphertext' || !file.keyRefId) {
      throw new Fault('SECURE_EXTERNAL_CIPHERTEXT', '此文件为用户自带的外部加密原件，WouldBag 不会擅自解密。', 409);
    }

    const keyRow = this.lib.db.prepare('SELECT * FROM secure_storage_keys WHERE id=? AND workspace_id=?').get(file.keyRefId, this.wsId());
    must(keyRow && keyRow.status !== 'revoked', 'SECURE_KEY_REVOKED', '加密密钥已被撤销或不可用，拒绝解密。', 403);

    const dek = this.unwrapDek(keyRow.wrapped_key);
    let plaintext;
    try {
      plaintext = decryptAes256Gcm(rawObj, dek);
    } finally {
      dek.fill(0);
    }

    this.audit({
      actor: `agent:${agentId}`,
      agentId,
      projectId: file.projectId,
      fileId,
      action: 'decrypt_protected_file',
      decision: 'allow',
      reason: `经授权在内存中完成解密读取（taskId=${taskId || 'none'}）。`,
    });

    return {
      fileId,
      mode: 'decrypt',
      securityLevel: file.securityLevel,
      ciphertextSha256: file.ciphertextSha256,
      plaintextText: plaintext.toString('utf8'),
      bytes: plaintext.length,
    };
  }

  /**
   * Controlled SecureTemp workspace for tasks that strictly require a temporary plaintext file.
   * Automatically tracks expiry and cleans up via cleanupSecureTemp().
   */
  materializeSecureTemp(actor, { fileId, agentId = 'chatgpt', taskId = null, ttlSec = 600 } = {}) {
    must(this.bootstrap, 'SECURE_TEMP_UNAVAILABLE', '当前运行模式未配置 SecureTemp 目录。', 503);
    const decrypted = this.readProtectedFile(actor, { fileId, agentId, mode: 'decrypt', taskId });
    const tempDir = join(this.bootstrap, 'secure-temp', taskId || 'ad-hoc');
    mkdirSync(tempDir, { recursive: true, mode: 0o700 });
    const id = uuid();
    const tempPath = join(tempDir, `${id}.tmp`);
    writeFileSync(tempPath, Buffer.from(decrypted.plaintextText, 'utf8'), { mode: 0o600 });
    const ts = this.nowIso();
    const expiresAt = new Date(this.clock().getTime() + Math.min(3600, Math.max(30, ttlSec)) * 1000).toISOString();
    this.lib.db.prepare(
      `INSERT INTO secure_storage_temp(id, workspace_id, file_id, task_id, agent_id, temp_path, expires_at, cleaned, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
    ).run(id, this.wsId(), fileId, taskId, agentId, tempPath, expiresAt, ts);
    this.audit({
      actor: `agent:${agentId}`,
      agentId,
      fileId,
      action: 'materialize_secure_temp',
      decision: 'allow',
      reason: `已在隔离 SecureTemp 生成限时临时副本（TTL=${ttlSec}s）。`,
      details: { tempId: id, taskId, expiresAt },
    });
    return { tempId: id, tempPath, expiresAt };
  }

  cleanupSecureTemp({ taskId = null, tempId = null, expiredOnly = false } = {}) {
    const ws = this.wsId();
    const nowIso = this.nowIso();
    const rows = this.lib.db.prepare(`
      SELECT * FROM secure_storage_temp
      WHERE workspace_id = ? AND cleaned = 0
        AND (? IS NULL OR task_id = ?)
        AND (? IS NULL OR id = ?)
        AND (? = 0 OR expires_at <= ?)
    `).all(ws, taskId, taskId, tempId, tempId, expiredOnly ? 1 : 0, nowIso);
    let cleanedCount = 0;
    for (const r of rows) {
      try {
        if (existsSync(r.temp_path)) unlinkSync(r.temp_path);
      } catch { /* ignore already removed */ }
      this.lib.db.prepare('UPDATE secure_storage_temp SET cleaned=1, cleaned_at=? WHERE id=?').run(nowIso, r.id);
      cleanedCount++;
    }
    return {
      cleanedCount,
      note: '已完成文件系统级临时明文删除；普通删除不等同于 SSD 物理介质不可恢复擦除。',
    };
  }

  /**
   * Cross-device encrypted recovery bundle (independent of single-machine Windows DPAPI!).
   */
  exportRecoveryBundle(actor, { passphrase }) {
    owner(actor);
    must(typeof passphrase === 'string' && passphrase.length >= 12, 'RECOVERY_PASSPHRASE_WEAK', '恢复口令至少 12 个字符。');
    const keys = this.lib.db.prepare('SELECT * FROM secure_storage_keys WHERE workspace_id=?').all(this.wsId());
    const unwrapped = keys.map(k => {
      const dek = this.unwrapDek(k.wrapped_key);
      const hex = dek.toString('hex');
      dek.fill(0);
      return { id: k.id, version: k.version, algorithm: k.algorithm, status: k.status, dekHex: hex };
    });
    const salt = randomBytes(16);
    const derivedKey = scryptSync(passphrase, salt, 32);
    let encrypted;
    try {
      encrypted = encryptAes256Gcm(Buffer.from(JSON.stringify({ workspaceId: this.wsId(), exportedAt: this.nowIso(), keys: unwrapped }), 'utf8'), derivedKey);
    } finally {
      derivedKey.fill(0);
    }
    const bundle = {
      format: 'wouldbag-secure-recovery-v1',
      kdf: 'scrypt',
      cipher: 'aes-256-gcm',
      saltBase64: salt.toString('base64'),
      payloadBase64: encrypted.toString('base64'),
      sha256: sha(encrypted),
      keyCount: keys.length,
    };
    this.audit({
      actor: actor.id || 'owner',
      agentId: 'owner',
      action: 'export_recovery_bundle',
      decision: 'allow',
      reason: `已导出跨设备加密密钥恢复包（含 ${keys.length} 个密钥版本）。`,
    });
    return bundle;
  }

  verifyRecoveryBundle(bundle, { passphrase }) {
    must(bundle?.format === 'wouldbag-secure-recovery-v1', 'RECOVERY_FORMAT_INVALID', '恢复包格式无效。');
    const payload = Buffer.from(bundle.payloadBase64, 'base64');
    must(sha(payload) === bundle.sha256, 'RECOVERY_CHECKSUM_MISMATCH', '恢复包完整性校验失败。', 409);
    const salt = Buffer.from(bundle.saltBase64, 'base64');
    const derivedKey = scryptSync(passphrase, salt, 32);
    try {
      const plain = decryptAes256Gcm(payload, derivedKey);
      const parsed = JSON.parse(plain.toString('utf8'));
      return { ok: true, workspaceId: parsed.workspaceId, keyCount: parsed.keys.length };
    } finally {
      derivedKey.fill(0);
    }
  }

  previewSecureExport(actor, { projectId, includeProtectedCiphertext = false } = {}) {
    must(typeof projectId === 'string' && projectId.length === 36, 'PROJECT_ID_REQUIRED', '必须指定有效的项目 ID。');
    const project = this.lib.get(actor, projectId);
    must(project.kind === 'project' && !project.deletedAt, 'NOT_FOUND', '找不到指定项目。', 404);
    const files = this.listProtectedFiles({ projectId, limit: 200 }).files;
    const excluded = {
      L3_credentials: files.filter(f => f.securityLevel === 'L3').length,
      quarantined: files.filter(f => f.quarantined).length,
      L2_excluded_by_policy: files.filter(f => f.securityLevel === 'L2' && !f.quarantined && (!includeProtectedCiphertext || f.exportPolicy === 'exclude')).length,
      vaultDatabases: 'always_excluded',
      secureTempFiles: 'always_excluded',
    };
    const includedProtected = includeProtectedCiphertext
      ? files.filter(f => f.securityLevel === 'L2' && !f.quarantined && f.exportPolicy !== 'exclude').map(f => ({
        fileId: f.id,
        displayName: f.displayName,
        ciphertextSha256: f.ciphertextSha256,
        encryptionFormat: f.encryptionFormat,
      }))
      : [];
    return {
      projectId,
      projectTitle: project.title,
      includeProtectedCiphertext,
      includedProtectedCount: includedProtected.length,
      includedProtected,
      excludedSummary: excluded,
      secretsExposed: false,
    };
  }

  listAuditLogs({ limit = 50, projectId = null, agentId = null } = {}) {
    const lim = Math.min(200, Math.max(1, Number(limit) || 50));
    const rows = this.lib.db.prepare(`
      SELECT id, at, actor, agent_id AS agentId, project_id AS projectId, file_id AS fileId,
             action, decision, reason, details
      FROM secure_storage_audit
      WHERE workspace_id = ?
        AND (? IS NULL OR project_id = ?)
        AND (? IS NULL OR agent_id = ?)
      ORDER BY at DESC
      LIMIT ?
    `).all(this.wsId(), projectId, projectId, agentId, agentId, lim);
    return { logs: rows.map(r => ({ ...r, details: r.details ? JSON.parse(r.details) : null })) };
  }

  getHealth() {
    const ws = this.wsId();
    const activeKeys = this.lib.db.prepare("SELECT count(*) AS n FROM secure_storage_keys WHERE workspace_id=? AND status='active'").get(ws).n;
    const revokedKeys = this.lib.db.prepare("SELECT count(*) AS n FROM secure_storage_keys WHERE workspace_id=? AND status='revoked'").get(ws).n;
    const totalProtected = this.lib.db.prepare('SELECT count(*) AS n FROM secure_storage_files WHERE workspace_id=?').get(ws).n;
    const quarantined = this.lib.db.prepare('SELECT count(*) AS n FROM secure_storage_files WHERE workspace_id=? AND quarantined=1').get(ws).n;
    const activeTemp = this.lib.db.prepare('SELECT count(*) AS n FROM secure_storage_temp WHERE workspace_id=? AND cleaned=0').get(ws).n;
    return {
      ok: activeKeys >= 1,
      workspaceId: ws,
      activeKeys,
      revokedKeys,
      totalProtectedFiles: totalProtected,
      quarantinedFiles: quarantined,
      activeSecureTempFiles: activeTemp,
      encryptionAlgorithm: 'aes-256-gcm',
      envelopeVersion: 'wb-enc-v1',
    };
  }
}
