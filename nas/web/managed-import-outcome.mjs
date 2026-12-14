// Shared, data-only bridge/UI outcome mapping. It grants no file permission;
// actual recycling still requires ManagedStorage's fresh private receipt check.
export function nativeImportErrorReply(request,error){
 const message=String(error?.message??error??'Local operation failed').replace(/(?:Bearer\s+|sk-)[\w-]+/gi,'[redacted]');
 if(request?.op==='import.commit'&&error?.details?.committed===true){
  const code=typeof error.code==='string'?error.code.slice(0,100):'MANAGED_COMMITTED_UNVERIFIED';
  return {ok:true,result:{committed:true,requiresReconciliation:true,receipt:false,reconciliationReason:code,error:{code,message,status:Number.isInteger(error.status)?error.status:409}}};
 }
 return {ok:false,error:message};
}
export function markManagedReview(item,result){
 const recordKnown=typeof result?.record?.id==='string'&&result.record.id.length>0,committed=result?.committed===true||recordKnown;
 const missingLocalReceipt=!item.context&&result?.duplicate!==true&&result?.sourceRetained!==true&&result?.receipt!==true;
 if(recordKnown&&result?.requiresReconciliation!==true&&!missingLocalReceipt)return false;
 item.reconciliation=true;item.saved=committed;item.done=false;item.progress=committed?90:60;
 item.status=committed?'已提交，待核对；源文件保留，暂不回收':'提交状态未确认；源文件保留，请先核对';item.error=item.status;
 return true;
}
