import { Vec3 } from 'vec3';
import { fail } from '../../actions/result.js';
import { instantiateBlueprint } from '../blueprints.js';
import { guard } from '../mining/work.js';
import { hazard, solid, natural } from '../mining/survey.js';
import { leaveHomeIfInside } from '../skills/homeDoor.js';
import { describeSite, footprint } from './blueprintSite.js';
import { entranceRisk } from './verifyBuild.js';
import { terrainFor, terrainBlock } from './manager.js';
import { inspect, siteSkill } from './site.js';

// 按房屋中心的实际距离扩圈。偶数边长的中心落在两格之间，用半格精度分桶。
function* rings(center, size, radius) {
  const bins = new Map();
  const dx = (size.house.width - 1) / 2;
  const dz = (size.house.length - 1) / 2;
  for (let i = Math.ceil(-radius-dx); i <= radius-dx; i++) {
    for (let j = Math.ceil(-radius-dz); j <= radius-dz; j++) {
      const squared = (i+dx)**2 + (j+dz)**2;
      if (squared > radius**2) continue;
      if (!bins.has(squared)) bins.set(squared, []);
      bins.get(squared).push({ x:center.x+i, z:center.z+j, squared });
    }
  }
  for (const d of [...bins.keys()].sort((a,b)=>a-b)) yield* bins.get(d);
}

// 同一轮搜索只读一次重叠地块。准备施工时 siteSkill 重新读取实际世界。
function surveyColumns(t, depth) {
  const cache = new Map();
  return (x,z) => {
    const key = x+','+z;
    if (cache.has(key)) return cache.get(key);
    const data = t.column(x,z);
    const cell = { y:data?.[2], reason:data ? null : 'UNLOADED' };
    for (let d=0; data && d<Math.max(1,depth); d++) {
      const b = t.bot.blockAt(new Vec3(x,cell.y-d,z));
      const risk = hazard(b);
      if (risk || !solid(b) || !(terrainBlock(b) || (d && natural(b)))) {
        cell.reason = risk || (b?.name==='air' ? 'CAVITY' : 'PROTECTED_BLOCK');
        break;
      }
    }
    cache.set(key,cell);
    return cell;
  };
}

function rejectArea(read, area) {
  let low=Infinity, high=-Infinity;
  for (let x=area.x; x<area.x+area.width; x++) {
    for (let z=area.z; z<area.z+area.length; z++) {
      const cell=read(x,z);
      if (cell.reason) return cell.reason;
      low=Math.min(low,cell.y);
      high=Math.max(high,cell.y);
      if (high-low>5) return 'SLOPE_TOO_STEEP';
    }
  }
}

export const precheckArea=(t,area)=>rejectArea(surveyColumns(t,6),area);

export async function nearestSite(t,ctx,bp,{center=ctx.bot.entity.position.floored(),radius=32,checkGround=true}={}) {
  if (!Number.isInteger(radius) || radius<1 || radius>64) fail('INVALID_ARGUMENT','搜索半径应为 1 至 64 格');
  const depth=checkGround ? 6 : 0;
  const read=surveyColumns(t,depth);
  const rejected={};
  const reject=code=>{rejected[code]=(rejected[code]??0)+1;};
  const shapes=[describeSite(bp,0),describeSite(bp,90)];
  const iterators=shapes.map(size=>rings(center,size,radius));
  const heads=iterators.map(it=>it.next().value);
  let checked=0, last=Date.now();
  while (heads.some(Boolean)) {
    t.check(ctx);
    if (Date.now()-last>=10) {
      await new Promise(resolve=>setImmediate(resolve));
      last=Date.now();
      guard(ctx);
    }
    const index=(heads[0]?.squared ?? Infinity)<=(heads[1]?.squared ?? Infinity) ? 0 : 1;
    const {x,z,squared}=heads[index];
    heads[index]=iterators[index].next().value;
    const size=shapes[index];
    const area=footprint({...size,x,z});
    checked++;
    const reason=rejectArea(read,area);
    if (reason) {reject(reason);continue;}
    const args={x,z,rotation:size.rotation,blueprint:bp.id,underground_depth:depth};
    const site=await inspect(t,ctx,args);
    const s=site.summary;
    if (!s.feasible) {reject(s.risks[0].reason);continue;}
    const origin=new Vec3(x,s.build_y,z);
    for (const rotation of [index,index+2]) {
      const plan=instantiateBlueprint(bp,origin,rotation);
      if (entranceRisk(t,plan,area)) continue;
      ctx.log(`选定 ${origin}，距中心 ${Math.sqrt(squared).toFixed(1)} 格，朝向 ${rotation*90}°，检查 ${checked} 处，清树 ${s.trees_to_clear}，挖 ${s.blocks_to_dig}，填 ${s.blocks_to_fill}`);
      return {...args,rotation:rotation*90,target_y:s.target_y};
    }
    reject('DOOR_BLOCKED');
  }
  fail('NO_BUILD_SITE',`半径 ${radius} 格内检查 ${checked} 处，未找到安全地块，排除原因 ${JSON.stringify(rejected)}`,{data:{center,radius,checked,rejected}});
}

export async function prepareNearest(ctx,bp,options) {
  const {bot}=ctx;
  if (!['survival', 'creative'].includes(bot.game.gameMode)) fail('WRONG_MODE','自动建房需要生存或创造模式');
  guard(ctx);
  const center=bot.entity.position.floored();
  await leaveHomeIfInside(ctx);
  const t=terrainFor(bot);
  ctx.log(`从 ${center} 向外搜索，半径 ${options.radius} 格`);
  const args=await nearestSite(t,ctx,bp,{...options,center});
  guard(ctx);
  const prepared=await siteSkill(t,ctx,'prepare_site',{...args,auto_gather:options.autoGather});
  return {origin:new Vec3(args.x,prepared.build_y,args.z),rotation:args.rotation/90};
}
