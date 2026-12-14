import {existsSync} from 'node:fs';import {join} from 'node:path';
import {must,sha} from './core.mjs';import {hashFileSync} from './chunked-files.mjs';
import {assertDescriptionChecks} from './delivery-status-evidence.mjs';
export function receiptMetadata(lib,actor,id){
 const d=lib.deliveries,r=d.row(actor,id),row=lib.db.prepare('SELECT * FROM delivery_receipts WHERE delivery_id=?').get(id);must(row,'RECEIPT_NOT_READY','No archive receipt yet',409);
 const bytes=Buffer.from(row.receipt);must(sha(bytes)===row.receipt_hash,'RECEIPT_CORRUPT','Stored receipt digest mismatch',500);
 const receipt=JSON.parse(bytes.toString('utf8')),project=lib.get(actor,r.project_id),job=lib.db.prepare('SELECT state FROM jobs WHERE id=?').get(receipt.classificationJobId);
 const reason=receipt.workspaceId!==lib.setting('workspaceId')?'WORKSPACE_MISMATCH':receipt.recoveryGeneration!==lib.setting('recoveryGeneration')?'RECOVERY_CHANGED':project.deletedAt?'SOURCE_WITHDRAWN':null;
 return {receipt,receiptBytesBase64:bytes.toString('base64'),receiptSha256:row.receipt_hash,currentWorkspaceId:lib.setting('workspaceId'),currentRecoveryGeneration:lib.setting('recoveryGeneration'),requiresReconciliation:!!reason,reconciliationReason:reason,classificationState:job?.state||'missing'};
}
export function checkedReceipt(lib,actor,id,checks){
 assertDescriptionChecks(checks);
 const envelope=receiptMetadata(lib,actor,id);let reason=envelope.reconciliationReason;
 if(!reason)for(const member of envelope.receipt.members){try{
  const record=lib.research.checkedMetadata(actor,{entryId:member.entryId,revision:member.revision,recordHash:member.recordHash,assetHashes:[member.assetHash]});
  for(const hash of record.assets){const a=lib.db.prepare('SELECT size FROM assets WHERE hash=?').get(hash);must(a&&(checks?.exists||existsSync)(join(lib.objectsDir,hash)),'SOURCE_OBJECT_MISSING','Required object is missing',409);const p=(checks?.hashFile||hashFileSync)(lib.objectsDir,hash);must(p.size===a.size&&p.sha256===hash,'SOURCE_OBJECT_CORRUPT','Required object failed SHA256 check',409);}
 }catch(error){reason=error.code==='OBJECT_PATH_UNSAFE'?'SOURCE_OBJECT_UNSAFE':error.code||'ARCHIVE_DAMAGED';break;}}
 return {...envelope,requiresReconciliation:!!reason,reconciliationReason:reason};
}
