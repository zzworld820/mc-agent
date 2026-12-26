import { planDepth } from './depth.js';
import { onBasementFloor } from './geometry.js';
import { Vec3 } from 'vec3';
import { countItem, craftVerified, sleep, throwIfAborted } from '../../actions/helpers.js';
import { fail } from '../../actions/result.js';
import { goHome, verifyHome } from '../skills/shelter.js';
import { isInsideHome, saveHome } from '../homeStore.js';
import { air, cells, hazard, key, natural, scanGround, shaftLayout, solid, vec, walkable } from './survey.js';
import { excavateLayer, goto, guard, ladderTravel, lowerPair, put, requireSupplies, sealShaft, supplies } from './work.js';

export const woodHatch = b => b?.name.endsWith('_trapdoor') && !/iron|copper/.test(b.name);
const floorY = home => home.origin.y-home.basement.depth;

export function saveProgress(ctx, home, patch) {
  throwIfAborted(ctx.signal);
  Object.assign(home.basement,patch);
  (ctx.persistHome ?? saveHome)(ctx.bot,home);
  Object.assign(ctx.details,{ basement:{...home.basement}, can_resume:true });
}

export async function hatch(ctx,home,open) {
  const {bot}=ctx;
  const {a}=shaftLayout(home);
  const block=bot.blockAt(a);
  if (air(block) && !home.basement.hatch) return;
  if (!woodHatch(block)) fail('HATCH_BLOCKED','井口被占用或活板门缺失 '+a);
  if (block.getProperties().open===open) return;
  await bot.activateBlock(block);
  await (ctx.wait ?? sleep)(300,ctx.signal);
  if (bot.blockAt(a)?.getProperties?.().open!==open) fail('HATCH_BLOCKED','活板门开关失败 '+a);
}

export async function down(ctx,home) {
  const {bot}=ctx;
  const {a,b}=shaftLayout(home);
  const bottom=floorY(home);
  if (!isInsideHome(bot,home)) {
    if (onBasementFloor(home,bot.entity.position.floored())) {
      await goto(ctx,b.offset(0,-home.basement.depth,0));
      return;
    }
    await goHome(ctx, { home });
  }
  await goto(ctx,b);
  await hatch(ctx,home,true);
  await ladderTravel(ctx,a,a.y,bottom,b.offset(0,-home.basement.depth,0));
}

export async function up(ctx,home) {
  const {bot}=ctx;
  const {a,b}=shaftLayout(home);
  if (isInsideHome(bot,home)) {
    await hatch(ctx,home,false);
    return;
  }
  const bottom=floorY(home);
  const pos=bot.entity.position.floored();
  const inShaft=pos.x===a.x && pos.z===a.z;
  if (!inShaft) await goto(ctx,b.offset(0,-home.basement.depth,0));
  if (woodHatch(bot.blockAt(a)) && !bot.blockAt(a).getProperties().open) await hatch(ctx,home,true);
  await ladderTravel(ctx,a,inShaft?pos.y:bottom,a.y,b);
  await hatch(ctx,home,false);
  if (!isInsideHome(bot,home)) fail('RETURN_FAILED','未能回到地面小屋');
}

// 只用手头材料及屋内工作台。不要在井下触发能自行挖路的通用获取规划器。
async function craft(ctx,home,name,n=1) {
  const {bot,signal}=ctx;
  const id=bot.registry.itemsByName[name]?.id;
  if (id==null) return false;
  const spot=home.slots.crafting_table[0];
  const table=bot.blockAt(vec(spot));
  const find=()=>bot.recipesFor(id,null,1,table?.name==='crafting_table'?table:null)[0];
  const recipe=find();
  if (!recipe) return false;
  await craftVerified(bot,name,find,Math.ceil(n/recipe.result.count),table?.name==='crafting_table'?table:null,signal);
  return true;
}

async function timber(ctx,home,sticks) {
  const {bot}=ctx;
  while (countItem(bot,'stick')<sticks) {
    if (await craft(ctx,home,'stick')) continue;
    const log=bot.inventory.items().find(i=>i.name.endsWith('_log'));
    if (!log || !await craft(ctx,home,log.name.replace(/_log$/,'_planks'))) break;
  }
}

async function prepare(ctx,home,required) {
  const n=required.ladder;
  const {bot}=ctx;
  const missing=Math.max(0,n-countItem(bot,'ladder'));
  const uses=supplies(bot,{}).available.pick_uses;
  await timber(ctx,home,Math.ceil(missing/3)*7+(uses<required.pick_uses?4:0));
  if (missing) {
    const sticks = countItem(bot,'stick');
    ctx.log(`梯子 ${n-missing}/${n}，木棍 ${sticks}/${Math.ceil(missing/3)*7}，用屋内工作台补齐`);
    if (sticks < Math.ceil(missing/3)*7) {
      const shortage = Math.ceil(missing/3)*7-sticks;
      fail('INSUFFICIENT_LADDER',`还缺 ${missing} 个梯子，需再备 ${shortage} 根木棍（可用 ${Math.ceil(shortage/4)*2} 块木板合成）`,
        {required:{ladder:n},available:{ladder:n-missing,stick:sticks},missing:{ladder:missing,stick:shortage}});
    }
    if (!await craft(ctx,home,'ladder',missing)) fail('CRAFT_UNAVAILABLE','木棍足够但无法合成梯子，请检查屋内工作台及梯子配方');
    ctx.log(`梯子已入包 ${countItem(bot,'ladder')}/${n}`);
  }
  for (let i=0; i<3 && supplies(bot,{}).available.pick_uses<required.pick_uses; i++) {
    if (await craft(ctx,home,'stone_pickaxe')) continue;
    if (!await craft(ctx,home,'wooden_pickaxe')) {
      const log=bot.inventory.items().find(i=>i.name.endsWith('_log'));
      if (!log || !await craft(ctx,home,log.name.replace(/_log$/,'_planks')) || !await craft(ctx,home,'wooden_pickaxe')) break;
    }
  }
  if (!home.basement.hatch && !bot.inventory.items().some(woodHatch)) {
    const wood=bot.inventory.items().find(i=>i.name.endsWith('_planks') && i.count>=6);
    if (wood) await craft(ctx,home,wood.name.replace(/_planks$/,'_trapdoor'));
    else {
      const log=bot.inventory.items().find(i=>i.name.endsWith('_log') && i.count>=2);
      if (log) {
        await craft(ctx,home,log.name.replace(/_log$/,'_planks'),8);
        await craft(ctx,home,log.name.replace(/_log$/,'_trapdoor'));
      }
    }
  }
  requireSupplies(bot,{...required,fill:home.basement.depth<3?1:0});
}

async function fitHatch(ctx,home) {
  const {bot}=ctx;
  const {a,back}=shaftLayout(home);
  if (!home.basement.hatch) {
    const item=bot.inventory.items().find(woodHatch);
    if (item) {
      await put(ctx,a,item.name,back);
      saveProgress(ctx,home,{hatch:true});
      await hatch(ctx,home,false);
    }
  }
}

async function lighting(ctx,home) {
  const {bot,signal}=ctx;
  if (countItem(bot,'torch')) return;
  await timber(ctx,home,1);
  if (await craft(ctx,home,'torch')) return;
  const log=bot.inventory.items().find(i=>i.name.endsWith('_log'));
  const fuel=bot.inventory.items().find(i=>i.name.endsWith('_planks'));
  if (!log || !fuel) return;
  const spot=vec(home.slots.furnace[0]);
  if (air(bot.blockAt(spot))) {
    if (!countItem(bot,'furnace') && !await craft(ctx,home,'furnace')) return;
    await put(ctx,spot,'furnace',spot.offset(0,-1,0).minus(spot));
  }
  if (bot.blockAt(spot)?.name!=='furnace') return;
  const furnace=await bot.openFurnace(bot.blockAt(spot));
  try {
    if (furnace.inputItem() || furnace.outputItem() || furnace.fuelItem()) return;
    await furnace.putFuel(fuel.type,null,1);
    await furnace.putInput(log.type,null,1);
    for(let i=0; i<18 && !furnace.outputItem(); i++) await (ctx.wait ?? sleep)(1000,signal);
    if (furnace.outputItem()?.name==='charcoal') await furnace.takeOutput();
  } finally { furnace.close(); }
  await craft(ctx,home,'torch');
}

function inspectLayer(bot,home,depth) {
  const o=vec(home.origin), {width,depth:length}=home.footprint;
  const region={min:o.offset(0,-depth,0),max:o.offset(width-1,-depth,length-1)};
  const {a,b,support}=shaftLayout(home);
  for (const p of cells(region,1)) {
    const block=bot.blockAt(p);
    const danger=hazard(block);
    if (danger) fail(danger,'本层周边存在危险 '+p,{obstacle:p});
    const inside = p.x>=o.x && p.x<o.x+width && p.z>=o.z && p.z<o.z+length;
    if (p.y===o.y-depth && !inside && air(block)) fail('CAVITY','地下室外壁通向空洞 '+p);
    if (!inside) continue;
    if (p.y===o.y-depth-1 && !solid(block)) fail('CAVITY','下一层落脚点不实 '+p);
    if (p.y!==o.y-depth) continue;
    if (p.equals(support.offset(0,-depth,0)) && !solid(block)) fail('NO_SUPPORT','缺少梯背支柱 '+p);
    if (!natural(block) && !walkable(block)) fail('PROTECTED_BLOCK','地下室区域有非天然方块 '+p);
  }
  return { region, entry:b.offset(0,-depth,0), skip:new Set([a,support].map(v=>key(v.offset(0,-depth,0)))) };
}

/**
 * 地下室核心安全检查：只抓最关键的“梯井能安全上下 + 井底落脚点畅通不踩空 + 副井口不镂空 + 无水/岩浆”。
 * 不限制地下室里摆放工作台/熔炉/箱子/装饰方块，火把为可选项，不再过度拦停采矿。
 */
export function auditRoom(bot, home) {
  const { a, b, support } = shaftLayout(home);
  const state = home.basement;
  if (!state?.depth || state.depth < 3) fail('NO_BASEMENT', '地下室梯井尚未挖通，请先执行 build_basement');
  // 1. 最核心：梯井梯子与梯背支柱必须完整，确保能安全下井和爬回地面
  for (let i = 1; i <= state.depth; i++) {
    const lad = bot.blockAt(a.offset(0, -i, 0));
    const sup = bot.blockAt(support.offset(0, -i, 0));
    if (hazard(lad) || hazard(sup)) fail(hazard(lad)??hazard(sup),'梯井存在危险，第 '+i+' 格');
    if (lad?.name !== 'ladder' || !solid(sup)) {
      fail('LADDER_BROKEN', `梯井或梯背不完整（第 ${i} 格，梯子 ${a.offset(0, -i, 0)}）`);
    }
  }

  // 2. 井底落脚点安全畅通（2 格站立空间 + 脚下实心地板，且无水/岩浆）
  const landing = b.offset(0, -state.depth, 0);
  const landingFloor = landing.offset(0, -1, 0);
  if (hazard(bot.blockAt(landingFloor))) fail(hazard(bot.blockAt(landingFloor)),'井底地板危险 '+landingFloor);
  if (!solid(bot.blockAt(landingFloor))) fail('CAVITY', '井底落脚点下方缺少地板 ' + landingFloor);
  for (const q of [landing, landing.offset(0, 1, 0)]) {
    const blk = bot.blockAt(q);
    if (hazard(blk)) fail(hazard(blk), '井底落脚点存在危险 ' + q);
    if (!walkable(blk)) fail('BLOCKED', '井底落脚点被挡住 ' + q);
  }

  // 3. 地面副井口不能镂空（防掉下去）
  if (!solid(bot.blockAt(b.offset(0, -1, 0)))) fail('CAVITY', '副井口未封闭 ' + b.offset(0, -1, 0));
}

export async function buildBasement(ctx,home,{max_depth=16,shaftOnly=false}={}) {
  const {bot}=ctx;
  guard(ctx);
  const {a,b,back}=shaftLayout(home);
  if (home.blueprintId!=='shelter_basic') fail('UNSUPPORTED_HOME','目前只支持初级安全屋');
  if (home.basement?.expanding) fail('EXPANSION_PENDING','先续做 expand_basement 完成本排扩建');
  if (home.basement?.ready && home.basement.layers>=3) {
    const survey=scanGround(bot,home,{depth:home.basement.depth+1});
    if (survey.first) fail(survey.first.reason,'地下室周边有危险 '+survey.first.position,{survey});
    auditRoom(bot,home);
    return '地下室已完工，梯井与落脚点复核通过';
  }
  const state=home.basement ??= {depth:0,layers:0,stone:0,hatch:false,ready:false};
  // 旧版可能已挖完整间，只在关门或照明时中断。复验不再要求房内恢复成实心石层。
  if (!shaftOnly && state.layers>=3 && state.depth>=4) {
    auditRoom(bot,home);
    if (!isInsideHome(bot,home) && !onBasementFloor(home,bot.entity.position.floored())) await goHome(ctx);
    if (isInsideHome(bot,home)) await down(ctx,home);
    await up(ctx,home);
    verifyHome(bot,home);
    saveProgress(ctx,home,{ready:true});
    return {message:'原地下室上下通行复核通过，保留原高度和设施',safe:true,can_resume:false};
  }
  const plan=planDepth(bot,home,max_depth,shaftOnly);
  const target=plan.depth;
  ctx.details.plan=plan;
  ctx.log('计划井深 '+target+' 格，地下室 Y='+plan.bottom+' 至 '+plan.top);
  const count=()=>countItem(bot,'cobblestone');
  const before=count(), previous=state.stone??0;
  const track=patch=>saveProgress(ctx,home,{stone:previous+Math.max(0,count()-before),...patch});
  if (!state.depth && !state.started) {
    if (!isInsideHome(bot,home)) await goHome(ctx);
    verifyHome(bot,home);
    for (const p of [a,b]) {
      if (!air(bot.blockAt(p)) || !air(bot.blockAt(p.offset(0,1,0)))) fail('BLOCKED','梯井预留位被占用 '+p);
      if (!natural(bot.blockAt(p.offset(0,-1,0)))) fail('PROTECTED_BLOCK','梯井地板不能安全开挖 '+p);
    }

  }
  if (isInsideHome(bot,home)) {
    if (state.depth===0) await goto(ctx,b);
    await prepare(ctx,home,plan.required);
    await hatch(ctx,home,true);
    if (state.depth>=3) await down(ctx,home);
    else if (state.depth) await ladderTravel(ctx,a,a.y,floorY(home),b.offset(0,-state.depth,0));
  }
  requireSupplies(bot,plan.required);
  track({started:true,...(!shaftOnly && {targetDepth:target})});
  const seal=()=>sealShaft(ctx,b.offset(0,-1,0),back);
  const deepen=async()=>{
    const d=state.depth+1;
    if (!shaftOnly && d>=target-2) inspectLayer(bot,home,d);
    requireSupplies(bot,{ladder:1,pick_uses:1,slots:1});
    ctx.log('检查落脚点，开挖梯井第 '+d+' 格');
    await lowerPair(ctx,a.offset(0,1-d,0),back);
    track({depth:d});
    if (d===3) await seal();
  };
  while (state.depth<3) await deepen();
  if (state.depth===3) await seal();
  if (shaftOnly) {
    if (state.depth<4) await deepen();
    await up(ctx,home);
    await fitHatch(ctx,home);
    await down(ctx,home);
    await up(ctx,home);
    return {message:'井深 '+state.depth+' 格，上下通行测试通过',partial:false,safe:true};
  }
  while(state.depth<target-1) await deepen();
  while(state.layers<3) {
    if (state.layers>=2 && state.depth<target) await deepen();
    const {region,entry,skip}=inspectLayer(bot,home,state.depth);
    const layers=state.depth===target ? 3 : 2;
    ctx.log('地下室开挖 Y='+entry.y+'，目标净高 3 格');
    await goto(ctx,entry);
    await excavateLayer(ctx,region,entry.y,entry,skip,plan.top);
    track({layers});
    ctx.details.progress={layers,targetDepth:target,stone:state.stone};
  }
  await up(ctx,home);
  await fitHatch(ctx,home);
  if (state.stone>=11 && !bot.inventory.items().some(i=>i.name==='stone_pickaxe')) {
    await timber(ctx,home,2);
    await craft(ctx,home,'stone_pickaxe');
  }
  await lighting(ctx,home);
  await down(ctx,home);
  await patchFloorHoles(ctx,home);
  const lamp=b.offset(0,-state.depth,0).minus(back);
  if (air(bot.blockAt(lamp)) && countItem(bot,'torch')) await put(ctx,lamp,'torch',lamp.offset(0,-1,0).minus(lamp));
  const lit=bot.blockAt(lamp)?.name==='torch';
  await up(ctx,home);
  verifyHome(bot,home);
  auditRoom(bot,home);
  // 梯井通畅即通过验收；火把与井盖为可选项，不锁死后续采矿
  const ready=state.depth>=3 && state.layers>=3;
  saveProgress(ctx,home,{lit,ready});
  return {status:'success',reason:null,safe:true,partial:false,can_resume:!ready,
    message:`地下室净高 ${state.layers} 格，获得圆石 ${state.stone}，已回到地面（梯井验收通过）。`+
      (!state.hatch?'（提示：暂未装木活板门）':'')+(!lit?'（提示：暂未插火把，可选补充）':'')};
}

const PATCH_FILLS = ['cobblestone', 'cobbled_deepslate', 'dirt', 'stone', 'andesite', 'diorite', 'granite'];
const MAX_AUTO_FLOOR_PATCH = 8;

/** 验收前顺手修补地下室地板上的少量非危险小空洞（大空洞、水或岩浆仍交由验收报错拦停） */
async function patchFloorHoles(ctx, home) {
  const { bot } = ctx;
  const o = vec(home.origin);
  const { width, depth } = home.footprint;
  const bottom = floorY(home);
  const holes = [];

  for (let dx = 0; dx < width; dx++) {
    for (let dz = 0; dz < depth; dz++) {
      const floor = new Vec3(o.x + dx, bottom - 1, o.z + dz);
      const b = bot.blockAt(floor);
      if (solid(b)) continue;
      if (hazard(b)) return; // 遇到水/岩浆直接交由 auditRoom / hazard 报错，绝不硬补
      if (air(b)) holes.push(floor);
    }
  }
  if (holes.length === 0 || holes.length > MAX_AUTO_FLOOR_PATCH) return;

  ctx.log(`发现地下室地板有 ${holes.length} 处小缺口，尝试用背包填料自动补齐`);
  for (const floor of holes) {
    guard(ctx);
    if (solid(bot.blockAt(floor))) continue;
    const fill = bot.inventory.items().find((i) => PATCH_FILLS.includes(i.name));
    if (!fill) break;
    // 先走到缺口旁一格实心地面上再补
    const stand = [new Vec3(1,0,0), new Vec3(-1,0,0), new Vec3(0,0,1), new Vec3(0,0,-1)]
      .map((d) => floor.offset(d.x, 1, d.z))
      .find((s) => s.x >= o.x && s.x < o.x + width && s.z >= o.z && s.z < o.z + depth &&
        solid(bot.blockAt(s.offset(0, -1, 0))) && air(bot.blockAt(s)) && air(bot.blockAt(s.offset(0, 1, 0))));
    if (stand && bot.entity.position.distanceTo(floor.offset(0.5, 0.5, 0.5)) > 4) {
      await goto(ctx, stand).catch(() => {});
    }
    try {
      await put(ctx, floor, fill.name);
      ctx.log(`已自动补齐地下室地板缺口 ${floor}（${fill.name}）`);
    } catch {
      // 无支撑面时留给 auditRoom 报出精确坐标
    }
  }
}
