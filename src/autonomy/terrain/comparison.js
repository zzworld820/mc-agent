import { Vec3 } from 'vec3';
import { config } from '../../config.js';
import { chatCompletion, isDeepSeekFlash } from '../../chat/llm.js';
import { fail } from '../../actions/result.js';
import { instantiateBlueprint } from '../blueprints.js';
import { describeSite, footprint } from './blueprintSite.js';
import { compactTerrainMapForLlm } from './manager.js';
import { nearestSite, precheckArea } from './nearest.js';
import { inspect } from './site.js';
import { entranceRisk } from './verifyBuild.js';

const trials=new WeakMap();
function record(t,key,algorithm,model) {
  if(!trials.has(t)) trials.set(t,new Map());
  const bySize=trials.get(t);
  const previous=bySize.get(key)??{runs:0,algorithm:0,model:0};
  const next={runs:previous.runs+1,algorithm:previous.algorithm+Number(algorithm.ok),model:previous.model+Number(model.ok)};
  bySize.set(key,next);
  return next;
}

async function evaluate(t,ctx,bp,center,radius,candidate) {
  const {x,z,rotation=0}=candidate??{};
  if (![x,z].every(Number.isSafeInteger) || ![0,90,180,270].includes(rotation))
    return {ok:false,reason:'INVALID_COORDINATES'};
  const size=describeSite(bp,rotation);
  const distance=Math.hypot(x+(size.house.width-1)/2-center.x,z+(size.house.length-1)/2-center.z);
  const coords={x,z,rotation,width:size.house.width,length:size.house.length,distance:Math.round(distance*10)/10};
  if(distance>radius) return {...coords,ok:false,reason:'OUT_OF_RANGE'};
  const area=footprint({...size,x,z});
  const risk=precheckArea(t,area);
  if(risk) return {...coords,ok:false,reason:risk};
  const {summary:s}=await inspect(t,ctx,{x,z,rotation,blueprint:bp.id,underground_depth:6});
  const plan=instantiateBlueprint(bp,new Vec3(x,s.build_y,z),rotation/90);
  const issue=s.risks[0]??entranceRisk(t,plan,area);
  return {...coords,y:s.build_y,ok:!issue,reason:issue?.reason??null,trees:s.trees_to_clear,dig:s.blocks_to_dig,fill:s.blocks_to_fill};
}

// 对照只返回坐标与工程量。模型看不到算法答案，也没有工具可调用。
export async function compareSites(t,ctx,bp,radius=32,llm=config.llm) {
  if(!llm.apiKey || !isDeepSeekFlash(llm) || llm.thinking===false)
    fail('MODEL_REQUIRED','请配置 DeepSeek Flash 并开启思考后再进行对照');
  const center=ctx.bot.entity.position.floored();
  const scanStart=Date.now();
  const map=await t.scan(ctx,{x:center.x,z:center.z,radius,resolution:1});
  const start=Date.now();
  let first;
  try {first=await nearestSite(t,ctx,bp,{center,radius});}
  catch(e) {if(e.reason!=='NO_BUILD_SITE') throw e;}
  const modelStart=Date.now();
  const buildings=[0,90].map(rotation=>describeSite(bp,rotation));
  const question='独立选择一处平坦、靠近起点且清树挖填少的住宅地，避开水、建筑和悬崖。检查整个房屋与外围预留，房屋中心须在搜索半径内。只返回 JSON {"x":主体西北角整数,"z":主体西北角整数,"rotation":0或90或180或270}，无合适地点返回 {}。';
  const answer=await chatCompletion({...llm,effort:'max',json:true,signal:ctx.signal},[
    {role:'system',content:question},{role:'user',content:JSON.stringify({buildings,map:compactTerrainMapForLlm(map)})}
  ]);
  t.check(ctx);
  const modelMs=Date.now()-modelStart;
  let candidate;
  try {candidate=JSON.parse(answer.text);} catch {}
  const algorithm=first?await evaluate(t,ctx,bp,center,radius,first):{ok:false,reason:'NO_BUILD_SITE'};
  const model=await evaluate(t,ctx,bp,center,radius,candidate);
  const describe=v=>v.ok?'('+[v.x,v.y,v.z].join(',')+') 挖'+v.dig+' 填'+v.fill+' 清树'+v.trees:v.reason;
  const tokens=answer.usage?.total_tokens??null;
  const results=record(t,bp.id+'/'+radius,algorithm,model);
  return {message:'算法 '+describe(algorithm)+' '+(modelStart-start)+'ms，max '+describe(model)+' '+modelMs+'ms，Token '+(tokens??'未知')+'。本次连接累计通过，算法 '+results.algorithm+'/'+results.runs+'，max '+results.model+'/'+results.runs+'。未施工。',
    data:{center,radius,results,blueprint:bp.id,scanned_at:map.scanned_at,scan_ms:start-scanStart,
      algorithm:{...algorithm,ms:modelStart-start,tokens:0},model:{...model,ms:modelMs,tokens,effort:'max'}}};
}
