export const officeFormat=name=>String(name||'').split('.').pop().toLowerCase();
export const isOffice=name=>['xlsx','csv','pptx'].includes(officeFormat(name));
export async function parseOffice(file){
 if(!isOffice(file.name)&&officeFormat(file.name)!=='docx')throw Object.assign(Error('本轮支持 XLSX / CSV / PPTX；旧 XLS / PPT 请先另存为现代格式'),{code:'UNSUPPORTED_FORMAT'});
 if(!file.size||file.size>10*1024*1024)throw Object.assign(Error('文件为空或超过 10MiB，请拆分后重试；源文件保留'),{code:'FILE_LIMIT'});
 const failure=(message,code='IMPORT_SAFETY_UNVERIFIED')=>Object.assign(Error(message),{code});
 const buffer=await file.arrayBuffer();let worker;try{worker=new Worker(new URL('./office-worker.js',import.meta.url));}catch(e){throw failure('本地 Office 解析组件未能加载，请重新打开应用');}
 return new Promise((resolve,reject)=>{const timer=setTimeout(()=>finish(null,failure('Office 解析超过 30 秒，已停止；可重试或拆分文件')),30000);const finish=(result,error)=>{clearTimeout(timer);worker.terminate();error?reject(error):resolve({...result,title:file.name.replace(/\.[^.]+$/,'')});};worker.onmessage=e=>finish(e.data.result,e.data.error?failure(e.data.error,e.data.code||'IMPORT_SAFETY_REJECTED'):null);worker.onerror=()=>finish(null,failure('本地 Office 解析组件未能加载，请重新打开应用'));worker.postMessage({id:1,ext:officeFormat(file.name),buffer},[buffer]);});
}
