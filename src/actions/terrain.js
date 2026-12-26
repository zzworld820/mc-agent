import { loadBlueprint } from '../autonomy/blueprints.js';
import { compareSites } from '../autonomy/terrain/comparison.js';
import { blueprintField, optionalBlueprint, blueprintSite, defaultBlueprint, footprint } from '../autonomy/terrain/blueprintSite.js';
import pathfinder from 'mineflayer-pathfinder';
import { goTo } from './helpers.js';
import { fail } from './result.js';
import { compactTerrainMapForLlm, terrainFor } from '../autonomy/terrain/manager.js';
import { siteSkill } from '../autonomy/terrain/site.js';
import { guard } from '../autonomy/mining/work.js';
import { createLogger } from '../logger.js';

const log=createLogger('terrain');
const number=(description,minimum,maximum,value)=>({type:'number',description,minimum,maximum,default:value});
const coords={x:number('世界 X，向东增加',-29999900,29999900),z:number('世界 Z，向南增加',-29999900,29999900)};
const scan={...coords,blueprint:optionalBlueprint,radius:number('半径，默认 32',1,128,32),resolution:number('采样间隔，默认 1',1,16,1)};
const region={...coords,width:number('宽度',1,32,5),length:number('长度',1,32,6),underground_depth:number('检查地下深度',0,12,6)};
export const orientation=number('顺时针角度 0 / 90 / 180 / 270',0,270,0);
scan.rotation=orientation;
const lot={...region,blueprint:optionalBlueprint,height:number('净空高度',2,12,4),margin:number('外围预留',0,4,1),
  rotation:orientation,target_y:{type:'string',description:'地面高度，auto 自动选择',default:'auto'}};
const usePlan={plan_id:{type:'string',description:'可选，按已保存的计划执行，忽略坐标及尺寸'},...lot};
const gather={auto_gather:{type:'boolean',description:'填土不足时自动采集，默认 false',default:false}};
const specs=[
  ['compare_sites','算法与 max 选址对照','只读，使用一次 DeepSeek Flash max 调用，分别比较选址、验证结果、耗时与 Token，不施工。',{blueprint:blueprintField,radius:number('搜索半径',4,64,32)}],
  ['scan_terrain','扫描地形','以机器人或指定中心为原点扫描，返回四张矩阵。',scan],
  ['query_terrain','历史地图','读取本地历史地形，未探索区域为空。',scan],
  ['analyze_terrain','精细分析','统计指定区域高度、树干、水域、地下风险及障碍。',{...region,blueprint:optionalBlueprint,rotation:orientation,width:number('宽度',1,32,20),length:number('长度',1,32,20)}],
  ['explore_area','定向探索','安全寻路，沿途按间隔扫描并保存。',{
    direction:{type:'string',enum:['north','south','east','west'],description:'方向'},
    distance:number('距离',1,200,64),scan_interval:number('扫描间隔',4,32,16),radius:number('沿途扫描半径',4,64,32)}],
  ['plan_site','规划场地','以旋转后占地的西北角为基准，预估清障、削高、填土和风险，不施工。',lot],
  ['clear_site','清理场地','按计划或指定区域清理天然树木和植被。',usePlan],
  ['level_ground','平整地面','对已清理的区域先削高再填低，复检地基。',{...usePlan,...gather}],
  ['prepare_site','一键整地','自动靠近、清障、整平和验收，支持按计划编号续做。',{...usePlan,...gather}],
  ['verify_site','验收场地','复核实际高度、地基、净空及地下安全。',usePlan],
];

async function explore(t,ctx,a) {
  const {bot,signal}=ctx;
  const start=bot.entity.position.floored();
  const [dx,dz]={north:[0,-1],south:[0,1],east:[1,0],west:[-1,0]}[a.direction];
  if(bot._movementProfile==='free') fail('UNSAFE_PROFILE','请使用安全寻路');
  for(let n=0;;n=Math.min(a.distance,n+a.scan_interval)){
    guard(ctx);
    if(n) {
      const x=start.x+dx*n,z=start.z+dz*n;
      const stop=()=>{try{guard(ctx);}catch{bot.pathfinder.setGoal(null);}};
      bot.on('physicsTick',stop);
      try{await goTo(bot,new pathfinder.goals.GoalNearXZ(x,z,1),{signal,timeoutMs:30000});}
      finally{bot.removeListener('physicsTick',stop);guard(ctx);}
      if(Math.hypot(bot.entity.position.x-x-.5,bot.entity.position.z-z-.5)>2) fail('UNREACHABLE','未到达探索目标');
    }
    await t.scan(ctx,{radius:a.radius});
    ctx.details.progress={distance:n,target:a.distance};
    ctx.details.partial=n>0;
    ctx.log('已探索 '+n+'/'+a.distance+' 格');
    if(n===a.distance) return {start,end:bot.entity.position.floored(),distance:n};
  }
}

export const terrainActions=specs.map(([name,label,description,properties])=>{
  const requiresDig=['clear_site','level_ground','prepare_site'].includes(name);
  return {name,label,description,category:'terrain',requiresDig,isAsync:true,
    parameters:{type:'object',properties,additionalProperties:false,required:['analyze_terrain','plan_site'].includes(name)?['x','z']:[]},
    run({bot,tasks,player,isWhisper},input={}){
      if(tasks.current) fail('BUSY','请先等待当前任务完成');
      const args={};
      for(const [k,v] of Object.entries(properties)){
        let value=input[k]??v.default??v.enum?.[0];
        if(value==null||value==='') continue;
        if(k==='target_y' && value!=='auto') {
          if(!/^-?\d+$/.test(String(value))) fail('INVALID_ARGUMENT','高度需为整数或 auto');
          value=Number(value);
        } else if(typeof value!==v.type || (v.enum&&!v.enum.includes(value)) ||
          (v.type==='number'&&(!Number.isInteger(value)||value<v.minimum||value>v.maximum))) fail('INVALID_ARGUMENT','参数不正确 '+k);
        args[k]=value;
      }
      if (player!=='__web__' && !args.blueprint && ['scan_terrain','query_terrain'].includes(name)) {
        args.blueprint=defaultBlueprint;
      }
      const building=args.blueprint && !args.plan_id ? blueprintSite(args.blueprint,args.rotation) : undefined;
      tasks.start({label,kind:'terrain',owner:player,isWhisper},async task=>{
        const t=terrainFor(bot);
        const ctx={...task,bot,dimension:bot.game.dimension,state:{unreachable:new Map()},log(text){task.setProgress(text);log.info(text);}};
        ctx.log(label);
        if (building) {
          ctx.details.building=building;
          ctx.log(`蓝图 ${building.blueprint} 旋转 ${building.rotation}°，主体 ${building.house.width}×${building.house.length}，外围 ${building.margin} 格，检查 ${building.site.width}×${building.site.length} 共 ${building.site.columns} 列`);
        }
        if(name==='compare_sites') return compareSites(t,ctx,loadBlueprint(args.blueprint),args.radius);
        let data;
        if(name==='scan_terrain'||name==='query_terrain'){
          if(player!=='__web__') args.resolution=Math.max(args.resolution,Math.ceil(args.radius/16));
          const map=await t.scan(ctx,args,name==='query_terrain');
          data=player==='__web__'?{width:map.width,unknown:map.unknown,history:map.history}:compactTerrainMapForLlm(map);
          return {message:label+' '+map.width+'×'+map.length+'，未知 '+map.unknown+' 格',data};
        }
        if(name==='analyze_terrain'){
          if(args.x==null||args.z==null) fail('INVALID_ARGUMENT','请提供西北角坐标');
          const area=building ? footprint({...building,x:args.x,z:args.z}) : {};
          data=await t.analyze(ctx,{...args,...area});
        } else if(name==='explore_area') data=await explore(t,ctx,args);
        else {
          data=await siteSkill(t,ctx,name,args);
          if (requiresDig) {
            const {x,z,width,length}=data.area;
            await t.scan(ctx,{x:x+Math.floor(width/2),z:z+Math.floor(length/2),radius:32});
          }
        }
        return {data,message:label+'完成'+(data.plan_id?'，地面 Y='+data.target_y+'，削高 '+data.blocks_to_dig+'，填土 '+data.blocks_to_fill:'')};
      });
      return '已启动'+label;
    }
  };
});
