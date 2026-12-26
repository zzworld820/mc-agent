import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const file=fileURLToPath(new URL('../data/model.local.json',import.meta.url));
const localNames=new Set(['127.0.0.1','localhost','[::1]']);
export function localRequest(req) {
  const address=req.socket?.remoteAddress;
  if(!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(address)) return false;
  try {
    const host=new URL('http://'+req.headers.host);
    return localNames.has(host.hostname) && host.host===req.headers.host &&
      (req.method==='GET'||(req.headers.origin===host.origin && req.headers['content-type']?.split(';')[0]==='application/json'));
  } catch {return false;}
}

export function loadModel(defaults,filename=file) {
  if(!fs.existsSync(filename)) return defaults;
  try {
    const {model,baseUrl,apiKey}=JSON.parse(fs.readFileSync(filename,'utf8'));
    if (![model,baseUrl,apiKey].every(v=>typeof v==='string')) throw Error();
    return {...defaults,model,baseUrl,apiKey};
  } catch {throw Error('本地模型配置无法读取，请检查 data/model.local.json');}
}

export function publicModel(settings) {
  return {model:settings.model,baseUrl:settings.baseUrl,configured:Boolean(settings.apiKey)};
}

export function saveModel(input,defaults,filename=file) {
  const old=loadModel(defaults,filename);
  const model=typeof input?.model==='string'?input.model.trim():'';
  const baseUrl=typeof input?.baseUrl==='string'?input.baseUrl.trim().replace(/\/+$/,''):'';
  const key=typeof input?.apiKey==='string'?input.apiKey.trim():'';
  if(!/^[\w./:@+-]{1,150}$/.test(model)) throw Error('请填写有效的模型 ID');
  let url;
  try{url=new URL(baseUrl);}catch{throw Error('接口地址格式无效');}
  if(url.username||url.password||url.search||url.hash||baseUrl.length>500||
    !(url.protocol==='https:' || (url.protocol==='http:'&&localNames.has(url.hostname))) ||
    /\/chat\/completions$/i.test(url.pathname)) throw Error('请填 HTTPS 基础地址或本机 HTTP 地址，不含凭据、参数及 /chat/completions');
  if(!key && baseUrl!==old.baseUrl.replace(/\/+$/,'')) throw Error('更换接口地址时请重新填写密钥');
  const apiKey=key||old.apiKey;
  if(!/^[!-~]{1,4096}$/.test(apiKey)) throw Error('请填写有效的 API Key');
  const settings={model,baseUrl,apiKey};
  const tmp=filename+'.'+randomUUID()+'.tmp';
  fs.mkdirSync(path.dirname(filename),{recursive:true,mode:0o700});
  try {
    fs.writeFileSync(tmp,JSON.stringify(settings),{flag:'wx',mode:0o600});
    fs.renameSync(tmp,filename);
  } finally {fs.rmSync(tmp,{force:true});}
  return publicModel(settings);
}
