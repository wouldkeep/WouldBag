import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { chatOptions, chatResponse, requestAI, safeAIError } from './ai-chat.mjs';
import { paperInstructions, paperQuestion } from './web/paper-question.mjs';

export const paperProviders = Object.freeze({
  go: { endpoint:'https://opencode.ai/inference/go/openai/v1/chat/completions', model:'deepseek-v4.1-flash' },
  deepseek: { endpoint:'https://api.deepseek.com/chat/completions', model:'deepseek-flash' },
});

export async function askPaper(input,{request=requestAI}={}) {
  const provider=Object.hasOwn(paperProviders,input?.provider)?paperProviders[input.provider]:null;
  if(!provider)throw Error('请选择 OpenCode Go 或 DeepSeek。');
  const model=input.model||provider.model;
  if(typeof model!=='string'||!/^[a-z0-9_.\/-]{1,120}$/i.test(model))throw Error('模型 ID 无效。');
  const key=input.key;
  if(typeof key!=='string'||!(/^[A-Za-z0-9_-]{16,200}$/.test(key)))throw Error('请先设置该服务的 API 密钥。');
  if(input.provider==='deepseek'&&key.startsWith('oc_sk_'))throw Error('该密钥属于 OpenCode Go，请切换服务。');
  const { prompt, pageNumbers } = paperQuestion(input);
  const messages=[
    {role:'system',content:paperInstructions},
    {role:'user',content:prompt},
  ];
  const options=chatOptions(provider.endpoint,model,key,messages,1800);
  if(input.provider==='go') options.headers['x-opencode-session']='ses_'+(/^[a-f0-9]{32}$/.test(input.session)?input.session:randomUUID().replaceAll('-',''));
  else options.body=JSON.stringify({...JSON.parse(options.body),thinking:{type:'disabled'}});
  const payload=await request(provider.endpoint,options);
  const answer=chatResponse(payload).content.trim().slice(0,8000);
  return {answer,model,pages:pageNumbers};
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{
    const chunks=[];let bytes=0;
    for await(const part of process.stdin){bytes+=part.length;if(bytes>60000)throw Error('请求超过长度限制。');chunks.push(part);}
    const args=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const result=await askPaper(args);
    process.stdout.write(JSON.stringify({ok:true,result}));
  }catch(error){
    // Only return our fixed validation messages or the existing redacted provider errors.
    const standard=error?.name==='AIError'||error?.cause?.code?safeAIError(error):null;
    const local=['请选择 OpenCode Go 或 DeepSeek。','模型 ID 无效。','请先设置该服务的 API 密钥。','该密钥属于 OpenCode Go，请切换服务。','选区、页码或题目超出支持范围。','请求超过长度限制。'];
    process.stdout.write(JSON.stringify({ok:false,error:standard?.message??(local.includes(error.message)?error.message:'论文问答暂时无法完成。')}));
  }
}
