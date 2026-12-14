import { resolve, join } from 'node:path';
import { now, must, restoreBackup } from './core.mjs';
import { applyRetention } from './retention.mjs';

export function createBackupRunner(lib, configuredRoot) {
  let busy = false;
  return async () => {
    must(configuredRoot, 'BACKUP_NOT_CONFIGURED', 'NAS 尚未配置备份导出目录', 409);
    must(!busy, 'BACKUP_RUNNING', '已有备份正在生成，请稍后查看结果', 409);
    busy = true;
    try {
      const root = resolve(configuredRoot), createdAt = now(), snapshot = createdAt.replaceAll(':', '-').replaceAll('.', '-');
      const target = join(root, snapshot);
      const result = await lib.backupTo(target, { createdAt });
      lib.setSetting('lastBackup', now());
      const previous = lib.setting('lastRestoreCheck');
      let restoreChecked = false;
      if (!previous || Date.now() - Date.parse(previous) > 30 * 86400000) {
        restoreBackup(target, join(root, 'restore-checks', snapshot));
        lib.setSetting('lastRestoreCheck', now());
        restoreChecked = true;
      }
      applyRetention(root, lib.setting('instanceId'), { restoreVerified: !!lib.setting('lastRestoreCheck') });
      return { snapshot, files: result.files, manifestSha256: result.manifestSha256, restoreChecked, independentCopyVerified: false };
    } finally { busy = false; }
  };
}
