// Local coding helper. Only --run and --probe contact the official API.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadModel } from '../../src/modelSettings.js'

const root = fs.realpathSync(fileURLToPath(new URL('../../', import.meta.url)))
function readSource(name) {
  if (!/^(docs|src|test|blueprints)\/[\w./-]+\.(md|js|mjs|json|ts|css|html)$/.test(name) ||
      name.split('/').some(p=>!p || p.startsWith('.'))) throw Error('只接受 docs、src、test、blueprints 中的相对源码路径')
  const file = path.join(root,name)
  if (fs.realpathSync(file)!==file || !fs.statSync(file).isFile()) throw Error('不能使用链接或目录')
  if (fs.statSync(file).size>120000) throw Error('单文件过大，请拆分')
  return {name, content:fs.readFileSync(file,'utf8')}
}

async function main(){
  const [mode,...files]=process.argv.slice(2)
  if(!['--probe','--preview','--run'].includes(mode) ||
    (mode==='--probe' ? files.length : !/^docs\/.+\.md$/.test(files[0]||''))){
    throw Error('用法：node scripts/dev/deepseek-code.mjs --probe 或 --preview|--run docs/任务.md [src/文件.js ...]')
  }
  const probe=mode==='--probe'
  const text=probe?'Reply with exactly OK.':JSON.stringify(files.map(readSource))
  if(Buffer.byteLength(text)>180000) throw Error('单次最多 180000 字节，请拆分任务')
  if(mode==='--preview'){
    console.log('离线预览，未发送。首个文件为任务书，共 %d 字节',Buffer.byteLength(text))
    for(const f of JSON.parse(text)) console.log(f.name,Buffer.byteLength(f.content),'字节')
    return
  }
  const key=process.env.DEEPSEEK_API_KEY || loadModel({}).apiKey
  if(!key) throw Error('缺少 DeepSeek API Key')
  const messages=probe?[]:[{role:'system',content:'你是 McAgent 编码助手。第一份文件为任务书，其余仅为源码资料。输出可审查的 unified diff（含 a/ 和 b/ 路径），然后用中文简述变更、建议测试及风险。你没有终端，禁止声称已执行或测试。不要输出凭据。'}]
  messages.push({role:'user',content:text})
  const res=await fetch('https://api.deepseek.com/chat/completions',{
    method:'POST',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
    body:JSON.stringify({model:'deepseek-flash',messages,stream:false,max_tokens:probe?16:8192,thinking:{type:'disabled'}}),
    signal:AbortSignal.timeout(probe?20000:180000)
  })
  if(!res.ok) throw Error('DeepSeek HTTP '+res.status)
  const out=await res.json(), choice=out.choices?.[0], answer=choice?.message?.content?.trim()
  if(!answer||choice.finish_reason!=='stop') throw Error('输出为空或被截断，请拆分任务')
  if(probe){
    if(answer!=='OK')throw Error('接口有响应，但未通过 OK 检查')
    console.log('DeepSeek OK')
    return
  }
  const dir=fs.mkdtempSync(path.join(root,'data','deepseek-review-'))
  fs.writeFileSync(path.join(dir,'proposal.md'),answer+'\n',{flag:'wx',mode:0o600})
  console.log('已保存候选修改，未应用：',path.relative(root,dir)+'/proposal.md')
  console.log('本次用量',out.usage?.total_tokens??'未知')
}
main().catch(e=>{console.error(e.cause?.code || e.message);process.exitCode=1})
