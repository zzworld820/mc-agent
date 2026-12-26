import { supplies } from '../autonomy/mining/work.js';
import { planDepth } from '../autonomy/mining/depth.js';
import { planExpansion, expandBasement } from '../autonomy/mining/expansion.js';
import { inventorySnapshot } from './helpers.js';
import { fail } from './result.js';
import { createLogger } from '../logger.js';
import { loadHome, loadMineHome } from '../autonomy/homeStore.js';
import { scanGround, scanOre, shaftLayout, ores } from '../autonomy/mining/survey.js';
import { boxNearCave, boxRisk, isBoxUnreachable } from '../autonomy/mining/plan.js';
import { buildBasement, down, up } from '../autonomy/mining/basement.js';
import { depositHarvest, expedition, preview, summarize } from '../autonomy/mining/expedition.js';

const log=createLogger('mine');
const targets={
  resource:{type:'string',enum:Object.keys(ores),description:'矿物掉落物，默认 coal'},
  radius:{type:'number',minimum:4,maximum:160,description:'扫描半径 4–160 格，默认 48'},
};
const selection={...targets,box_id:{type:'string',description:'可选，使用扫描结果中的矿区 ID'}};
const definitions=[
  ['scan_underground','扫描地下地质','先查浅层及外圈，再按石层预估安全井深、梯子和工具缺口。'],
  ['build_basement','建造或续建地下室','先找到安全石层，从石层开始向下清出净高 3 格，自动备梯并验收。',{
    max_depth:{type:'number',minimum:4,maximum:32,default:16,description:'最大井深，默认 16 格'},
  }],
  ['plan_expansion','预览地下室扩建','只读检查最近可扩建的整面墙，报告风险与物资。'],
  ['expand_basement','地下室扩建一排','算法选最近安全墙，向外完整扩一格，回家存多余圆石。'],
  ['ensure_cobblestone','按库存补充圆石','先查背包和仓库圆石总数，不足则逐排扩建。只需一排请用 expand_basement。',{
    goal:{type:'number',minimum:1,maximum:4096,default:64,description:'背包加仓库总量，默认 64'},
    max_steps:{type:'number',minimum:1,maximum:16,default:8,description:'本次最多扩几排，默认 8'},
  }],
  ['dig_shaft','开挖基地梯井','在登记的小屋内开挖四格双井，逐级装梯并测试往返。'],
  ['descend_ladder','下基地梯井','打开井盖并沿已登记的梯井下到地下。'],
  ['climb_ladder','爬回地面','沿基地梯井上楼并关井盖。'],
  ['scan_ore','神识扫描','扫描已加载区块，聚类后按边长不超过 16 格切片矿区，只读。',targets],
  ['plan_mine_path','预览采矿路线','只读。预估直线矿道、梯井、转折点和装备缺口，不会开挖。',selection],
  ['dig_to_target','开挖到矿区','从地下室向矿区施工，到达后等待 excavate_box 或 return_to_base。',selection],
  ['excavate_box','分层开采并返回','只开采已到达的矿区，逐层验收并沿矿道返程。'],
  ['mine_resource','定向采矿并返回','圆石未指定矿区时只扩地下室一排。其余资源或指定矿区时，开采一个矿区后返回，入库超出一组的圆石和新增矿物。',selection],
  ['return_to_base','沿矿道撤回','从当前矿区沿记录的通道返回地下室并爬回地面，禁止挖捷径。'],
];
const readOnly=new Set(['plan_expansion','scan_underground','scan_ore','plan_mine_path']);

async function execute(ctx,name,args) {
  const { bot,details }=ctx;
  const home=loadMineHome(bot) ?? loadHome(bot);
  if (name==='scan_ore') {
    const start=home?.basement?.ready ? shaftLayout(home).b.offset(0,-home.basement.depth,0) : undefined;
    const baseY=start ? start.y : Math.floor(bot.entity.position.y);
    const { resource,radius,boxes,truncated }=await scanOre(ctx,args.resource,args.radius,start);
    const reachableBoxes=boxes.filter(box=>!isBoxUnreachable(home,box.id));
    const skippedUnreachable=boxes.length-reachableBoxes.length;
    const results=reachableBoxes.slice(0,16).map(box=>{
      const deltaY=box.max.y-baseY;
      const cx=(box.min.x+box.max.x)/2, cz=(box.min.z+box.max.z)/2;
      const refX=start ? start.x : bot.entity.position.x;
      const refZ=start ? start.z : bot.entity.position.z;
      const cavePos=boxNearCave(p=>bot.blockAt(p),box,home);
      return {
        ...box,
        base_y:baseY,
        y_range:[box.min.y,box.max.y],
        delta_y:deltaY,
        vertical:deltaY===0?'同层平挖':deltaY>0?`上方 +${deltaY} 格`:`下方 ${deltaY} 格`,
        horizontal_distance:Math.round(Math.hypot(cx-refX,cz-refZ)),
        estimated_ladders:Math.abs(deltaY),
        near_cave:Boolean(cavePos),
        cave_at:cavePos ? {x:cavePos.x,y:cavePos.y,z:cavePos.z} : null,
        cave_note:cavePos ? '挨着地洞（可能有怪，装备弱时优先避开；开采将自动挖一补一封墙）' : null,
        risk:boxRisk(p=>bot.blockAt(p),box,home),
      };
    });
    const skipNote=skippedUnreachable ? `（已自动过滤 ${skippedUnreachable} 个近期无安全路线的矿区）` : '';
    return {message:`${resource} 找到 ${boxes.length} 个矿区（基准高度 Y=${baseY}）${skipNote}，展示最近 ${results.length} 个`,resource,radius,base_y:baseY,truncated,skipped_unreachable:skippedUnreachable,boxes:results};
  }
  if (!home) fail('NO_HOME','本维度未登记基地，请先建造安全屋');
  if (name==='scan_underground') {
    const survey=scanGround(bot,home,{strict:!home.basement?.started});
    if (!home.basement?.ready && !(home.basement?.layers>=3)) {
      ctx.details.survey=survey;
      const plan=planDepth(bot,home);
      const report=supplies(bot,plan.required);
      return {message:'预计井深 '+plan.depth+' 格，净高 3 格，石头 '+plan.stone+'，需梯子 '+plan.required.ladder+'，镐耐久 '+plan.required.pick_uses+'，当前缺口 '+JSON.stringify(report.missing),survey,plan,...report};
    }
    return {message:`检查 ${survey.checked} 格，石头 ${survey.stone}，空洞 ${survey.empty}，${survey.first?'发现风险 '+survey.first.reason:'未发现风险'}`,survey};
  }
  // 圆石默认就地扩一排。显式选择矿区时仍使用原有矿道任务。
  const localStone=args.resource==='cobblestone' && !args.box_id;
  if(localStone && name==='plan_mine_path') name='plan_expansion';
  if(localStone && name==='mine_resource') name='expand_basement';
  if (name==='plan_mine_path') return summarize(await preview(ctx,home,args.resource,args.radius,args.box_id));
  if (name==='plan_expansion') {
    const plan=planExpansion(ctx,home);
    return {plan,message:'扩一排 '+plan.strip.min+' 至 '+plan.strip.max+'，共 '+plan.blocks+' 格，预计圆石 '+plan.stone+'，物资缺口 '+JSON.stringify(plan.missing)};
  }
  if (['build_basement','dig_shaft','expand_basement','ensure_cobblestone'].includes(name)) {
    if (name==='ensure_cobblestone' && bot.game.gameMode!=='survival') fail('WRONG_MODE','按库存补充圆石需要生存模式（创造模式挖石头无掉落）');
    if (!['survival','creative'].includes(bot.game.gameMode)) fail('WRONG_MODE','地下室施工需要生存或创造模式');
    try {
      if (name==='expand_basement') return await expandBasement(ctx,home);
      if (name==='ensure_cobblestone') return await expandBasement(ctx,home,{goal:64,...args});
      const before=inventorySnapshot(bot);
      const result=await buildBasement(ctx,home,{...args,shaftOnly:name==='dig_shaft'});
      if(typeof result==='string' || name==='dig_shaft') return result;
      const storage=await depositHarvest(ctx,home,before);
      if(storage.storage==='inventory' && inventorySnapshot(bot).cobblestone>64)
        return {...result,...storage,status:'partial',partial:true,reason:'NO_STORAGE',message:result.message+'未找到箱子，多余圆石保留在背包。'};
      return {...result,...storage};
    } catch (e) {
      if (!ctx.signal.aborted && !['EXPEDITION_ACTIVE','MIGRATION_INTERRUPTED'].includes(e.reason) && home.basement?.depth>=3 && bot.entity.position.y<home.origin.y-1) {
        details.interrupted_at=bot.entity.position.floored();
        ctx.retreat=true;
        try { await up(ctx,home); details.returned=true; }
        catch (err) { details.retreat_error=err.message; details.safe=false; }
      }
      throw e;
    }
  }
  if (!home.basement?.depth) fail('NO_BASEMENT','请先执行 build_basement');
  if (name==='descend_ladder') { await down(ctx,home); return '已下梯井'; }
  if (name==='climb_ladder') { ctx.retreat=true; await up(ctx,home); return '已爬回地面'; }
  return expedition(ctx,home,name,args);
}

export const miningActions=definitions.map(([name,label,description,properties={}])=>({
  name,label,category:'mining',description,isAsync:true,
  requiresDig:['expand_basement','ensure_cobblestone','build_basement','dig_shaft','dig_to_target','excavate_box','mine_resource'].includes(name),
  parameters:{type:'object',properties,additionalProperties:false},
  run({bot,tasks,player,isWhisper},input={}) {
    if (tasks.current) fail('BUSY',`任务「${tasks.current.label}」还在执行，请先等待或停止`);
    const args={resource:'coal',radius:48};
    for (const [k,schema] of Object.entries(properties)) {
      const value=input[k];
      if (value==null || value==='') continue;
      if (schema.type==='number' ? (!Number.isInteger(value)||value<schema.minimum||value>schema.maximum)
        : (typeof value!=='string'||(schema.enum && !schema.enum.includes(value)))) fail('INVALID_ARGUMENT','参数不正确 '+k);
      args[k]=value;
    }
    tasks.start({label,kind:'mining',owner:player,isWhisper},async task=>{
      const ctx={...task,bot,dimension:bot.game.dimension,log(text){log.info(text);task.setProgress(text);}};
      const corrections=[];
      const onMove=()=>{
        const now=Date.now(), p=bot.entity.position.clone();
        corrections.push({now,p});
        while (corrections[0].now<now-7500) corrections.shift();
        if (corrections.filter(t=>t.p.distanceTo(p)<1).length>=3) {
          ctx.stuck=true;
          bot.pathfinder.setGoal(null);
          bot.clearControlStates();
          if (bot.targetDigBlock) bot.stopDigging();
        }
      };
      if (!readOnly.has(name)) bot.on('forcedMove',onMove);
      try { return await execute(ctx,name,args); }
      finally {
        bot.removeListener('forcedMove',onMove);
        if (!readOnly.has(name) && !ctx.signal.aborted) bot.clearControlStates();
      }
    });
    return '已启动 '+label;
  },
}));

miningActions.push({
  name:'skill_result',label:'查询任务反馈',category:'mining',
  description:'读取最近任务的状态、缺口、原因和中断点。可指定 task_id。',
  parameters:{type:'object',properties:{task_id:{type:'number',description:'可选，默认最近一次'}}},
  run({tasks,player},{task_id:id}){
    const current=tasks.getCurrentSummary();
    if (current && (!id || current.id===id) && current.owner===player) return {message:'任务执行中',task:current};
    const row=tasks.getHistory(30).find(t=>(!id||id===t.id) && t.owner===player);
    if (!row) fail('NOT_FOUND','没有匹配的任务记录');
    return {message:row.result,task_id:row.id,feedback:row.feedback};
  },
});
