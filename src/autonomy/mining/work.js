import { Vec3 } from 'vec3';
import pathfinder from 'mineflayer-pathfinder';
import { countItem, digWithTimeout, goTo, sleep, throwIfAborted } from '../../actions/helpers.js';
import { isFightable } from '../../actions/combat.js';
import { fail } from '../../actions/result.js';
import { air, cells, directions, hazard, horizontal, isWoodenDoor, key, solid, tier, vec, walkable } from './survey.js';
import { inRoomXZ } from './geometry.js';
import { checkDig, opensCave } from './plan.js';

const fillNames = ['dirt','cobblestone','cobbled_deepslate','stone','andesite','granite','diorite','tuff'];
const tools = ['wooden','stone','iron','diamond','netherite'];
const IRON_PLUS_ARMOR = /^(iron|diamond|netherite)_(helmet|chestplate|leggings|boots)$/;
const rank = i => tools.indexOf(i.name.split('_')[0]);

/** 判断是否已穿戴至少 3 件铁级及以上护甲；前期未穿铁甲时采用更严格的空洞/镂空绕行与封墙保护 */
export function hasIronGear(bot) {
  const slots = bot?.inventory?.slots;
  if (!Array.isArray(slots)) return false;
  const dests = [['head', 5], ['torso', 6], ['legs', 7], ['feet', 8]];
  let count = 0;
  for (const [dest, fallback] of dests) {
    const idx = typeof bot.getEquipmentDestSlot === 'function' ? bot.getEquipmentDestSlot(dest) : fallback;
    const name = slots[idx]?.name ?? '';
    if (IRON_PLUS_ARMOR.test(name)) count++;
  }
  return count >= 3;
}

function isOwnSpace(q, home, own) {
  if (own?.has(key(q))) return true;
  if (home?.basement?.depth && inRoomXZ(home, q, 1) && q.y >= home.origin.y - home.basement.depth) return true;
  return false;
}
const durability = (bot,i) => (bot.registry.itemsByName[i.name]?.maxDurability ?? 0) - (i.durabilityUsed ?? 0);
const picks = bot => bot.inventory.items().filter(i => i.name.endsWith('_pickaxe') && rank(i)>=0 && durability(bot,i)>0);
const feet = bot => bot.entity.position.floored();
const at = (bot,p) => bot.blockAt(p);
// 能威胁施工的生物也包括不应主动攻击的强敌。
const dangerous = e => isFightable(e) || ['creeper','warden','wither','ender_dragon','elder_guardian','piglin_brute'].includes(e.name);
const emergency = bot => bot.inventory.items().find(i => fillNames.includes(i.name));

// 仅当饱食度偏低（< 14）或血量偏低（< 16）时，随身食物才作为下矿硬性条件；状态健康时食物为可选项
const FOOD_MANDATORY_MIN_FOOD = 14;
const FOOD_MANDATORY_MIN_HEALTH = 16;

const SUPPLY_LABELS = {
  ladder: '梯子(ladder)',
  fill: '填补方块(泥土/圆石)',
  food: '随身食物(当前饱食度或血量偏低，需先备口粮)',
  weapon: '武器(剑/斧)',
  slots: '背包空位',
  pick_uses: '镐子耐久',
  stone_uses: '石镐及以上耐久',
  iron_uses: '铁镐及以上耐久',
};

export function supplies(bot, required) {
  const inventory = bot.inventory.items();
  const available = {ladder:countItem(bot,'ladder'), torch:countItem(bot,'torch'), slots:bot.inventory.emptySlotCount(),
    fill:0, food:0, weapon:0, pick_uses:0, stone_uses:0, iron_uses:0};
  for (const i of inventory) {
    if (fillNames.includes(i.name)) available.fill+=i.count;
    if (bot.registry.foodsByName?.[i.name] && !['pufferfish','rotten_flesh','spider_eye','poisonous_potato','chorus_fruit','suspicious_stew'].includes(i.name)) available.food+=i.count;
    if (/_sword$|_axe$/.test(i.name)) available.weapon++;
  }
  for (const i of picks(bot)) {
    const uses = durability(bot,i);
    available.pick_uses+=uses;
    if (rank(i)>=1) available.stone_uses+=uses;
    if (rank(i)>=2) available.iron_uses+=uses;
  }
  const isCreative = bot.game?.gameMode === 'creative';
  const needFoodHard = !isCreative && ((bot.food ?? 20) < FOOD_MANDATORY_MIN_FOOD || (bot.health ?? 20) < FOOD_MANDATORY_MIN_HEALTH);
  const missing = {};
  for (const [k,n] of Object.entries(required)) {
    if (k === 'torch') continue;
    if (k === 'food' && !needFoodHard) continue;
    if (isCreative) {
      // 创造模式瞬挖不耗耐久、不饿不伤，放置方块也不消耗数量（只要背包有 >= 1 个梯子/填料即可无限放）
      if (['pick_uses', 'stone_uses', 'iron_uses', 'weapon', 'slots'].includes(k)) continue;
      if (['ladder', 'fill'].includes(k)) {
        if (n > 0 && available[k] < 1) missing[k] = 1;
        continue;
      }
    }
    if (available[k]<n) missing[k]=n-available[k];
  }
  return {
    required,
    available,
    missing,
    optional_torches: Math.max(0,(required.torch ?? 0)-available.torch),
    optional_food: !needFoodHard ? Math.max(0,(required.food ?? 0)-available.food) : 0,
  };
}

export function requireSupplies(bot, required) {
  const report = supplies(bot,required);
  const k = Object.keys(report.missing)[0];
  const codes = {ladder:'INSUFFICIENT_LADDER', slots:'INVENTORY_FULL', food:'INSUFFICIENT_FOOD', weapon:'NO_WEAPON', fill:'INSUFFICIENT_FILL'};
  if (k) {
    const desc = Object.entries(report.missing)
      .map(([name, n]) => `${SUPPLY_LABELS[name] ?? name} ×${n}`)
      .join('、');
    fail(codes[k] ?? 'INSUFFICIENT_TOOL', '物资不足，缺少 ' + desc, report);
  }
  return report;
}

/** 检查两点连线上是否没有实心方块或关闭的木门（ignorePos 用于模拟挖掉某个方块后的视线） */
export function clearLine(bot, from, to, ignorePos = null) {
  const dist = from.distanceTo(to);
  if (dist < 0.8) return true;
  const steps = Math.max(2, Math.ceil(dist / 0.25));
  const seen = new Set();
  const startKey = key(from.floored());
  const endKey = key(to.floored());
  const ignoreKey = ignorePos ? key(ignorePos) : null;
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    const sample = new Vec3(
      from.x + (to.x - from.x) * t,
      from.y + (to.y - from.y) * t,
      from.z + (to.z - from.z) * t,
    ).floored();
    const k = key(sample);
    if (k === startKey || k === endKey || k === ignoreKey || seen.has(k)) continue;
    seen.add(k);
    const b = at(bot, sample);
    if (solid(b) || (isWoodenDoor(b) && !b.getProperties?.().open)) return false;
  }
  return true;
}

/** 检查机器人眼睛到实体之间是否被实心方块或关闭的木门阻隔，避免隔墙误判敌对生物靠近 */
export function hasLineOfSight(bot, entity, ignorePos = null) {
  const from = bot.entity.position.offset(0, 1.5, 0);
  const to = entity.position.offset(0, (entity.height ?? 1.8) * 0.5, 0);
  return clearLine(bot, from, to, ignorePos);
}

/** 破壁前预警：检查挖掉方块 p 后，后方 6 格内是否有敌对生物会直接暴露（无其他墙体遮挡），避免挖穿洞壁与怪物贴脸 */
export function hostileBehindBlock(bot, p) {
  if (!bot.nearestEntity) return null;
  const center = p.offset(0.5, 0.5, 0.5);
  return bot.nearestEntity(e => {
    if (!dangerous(e)) return false;
    if (e.position.distanceTo(center) >= 6) return false;
    const target = e.position.offset(0, (e.height ?? 1.8) * 0.5, 0);
    return clearLine(bot, center, target, p);
  }) ?? null;
}

export function guard(ctx) {
  throwIfAborted(ctx.signal);
  const {bot}=ctx;
  if (!bot.entity || bot.health<=0) fail('OFFLINE','角色已死亡或离线');
  if (ctx.dimension && bot.game.dimension!==ctx.dimension) fail('DIMENSION_CHANGED','维度已改变');
  if (!ctx.retreat && bot.health<12) fail('LOW_HEALTH','生命值低于 12，停止作业');
  if (!ctx.retreat && bot.food<6) fail('LOW_FOOD','饱食度不足，停止作业');
  const hostile = !ctx.retreat && bot.nearestEntity?.(e =>
    dangerous(e) && e.position.distanceTo(bot.entity.position) < (e.name==='creeper'?8:5) && hasLineOfSight(bot, e));
  if (hostile)
    fail('HOSTILE_NEARBY', `我在 ${bot.entity.position.floored()}，敌对生物靠近（${hostile.name ?? '未知'} ${hostile.position.floored()}），停止作业，请先撤退`, { safe: false });
  if (bot.entity.isInLava || bot.entity.isInWater) fail(bot.entity.isInLava?'LAVA_DETECTED':'WATER_DETECTED','当前已进入流体，请立即脱险',{safe:false});
  if (ctx.stuck) fail('STUCK','同一位置连续三次被服务器拉回，停止移动',{safe:false});
}

export async function dig(ctx,p) {
  const {bot,signal}=ctx;
  guard(ctx);
  const b=at(bot,p);
  if (air(b)) return;
  const validate = () => {
    guard(ctx);
    if (at(bot,p)?.name!==b?.name) fail('WORLD_CHANGED','目标方块已变化 '+p);
    checkDig(q=>at(bot,q),p,ctx.protect);
    const pos=bot.entity.position;
    const onOtherLadder = at(bot, pos.floored())?.name === 'ladder' && (pos.floored().x !== p.x || pos.floored().z !== p.z);
    const footMargin = onOtherLadder ? 0.65 : 0.81;
    if (pos.y>=p.y+1 && pos.y<p.y+2 && Math.abs(pos.x-p.x-0.5)<footMargin && Math.abs(pos.z-p.z-0.5)<footMargin)
      fail('UNSAFE_FOOTING','拒绝开挖脚下方块 '+p);
    if (pos.offset(0,1.62,0).distanceTo(p.offset(0.5,0.5,0.5))>4.5) fail('UNREACHABLE','目标超出挖掘距离 '+p);
    const behind = !ctx.retreat && hostileBehindBlock(bot, p);
    if (behind) fail('HOSTILE_NEARBY', `破壁预警：${p} 后方存在敌对生物（${behind.name ?? '未知'} ${behind.position.floored()}），我在 ${pos.floored()}，拒绝破壁并撤退`, { safe: false, obstacle: p });
  };
  validate();
  if (!bot.inventory.emptySlotCount()) fail('INVENTORY_FULL','背包已满，先返程整理');
  if (!/dirt|grass_block|clay/.test(b.name)) {
    const pick=picks(bot).sort((a,b)=>rank(a)-rank(b)).find(i=>rank(i)>=tier(b) && b.canHarvest(i.type));
    if (!pick) fail('INSUFFICIENT_TOOL','缺少能开采 '+b.name+' 的镐',{required:{pickaxe:tools[tier(b)]},obstacle:p});
    await bot.equip(pick,'hand');
    if (bot.heldItem?.type!==pick.type || !b.canHarvest(bot.heldItem?.type)) fail('INSUFFICIENT_TOOL','装备镐失败');
  } else if (bot.heldItem?.name.endsWith('_pickaxe')) {
    await bot.unequip('hand');
  }
  validate();
  const abort=()=>bot.stopDigging();
  signal?.addEventListener('abort',abort,{once:true});
  try {
    await digWithTimeout(bot,b,Math.min(25000,bot.digTime(b)+5000));
  } finally { signal?.removeEventListener('abort',abort); }
  await (ctx.wait ?? sleep)(80,signal);
  if (!air(at(bot,p))) fail('DIG_REJECTED','挖掘后方块未清空 '+p,{obstacle:p});
  ctx.details.dug=(ctx.details.dug??0)+1;
  ctx.details.partial=true;
}

export async function put(ctx,p,name,back) {
  const {bot,signal}=ctx;
  guard(ctx);
  if (at(bot,p)?.name===name) return;
  if (hazard(at(bot,p))) fail(hazard(at(bot,p)), '放置位置危险 '+p);
  if (!air(at(bot,p))) fail('BLOCKED','放置位置被占用 '+p);
  const item=bot.inventory.items().find(i=>i.name===name);
  if (!item) fail(name==='ladder'?'INSUFFICIENT_LADDER':'INSUFFICIENT_MATERIAL','缺少 '+name,{required:{[name]:1},available:{[name]:0}});
  const d=back ?? directions.find(d => solid(at(bot,p.plus(d))) && !hazard(at(bot,p.plus(d))));
  const ref=d && at(bot,p.plus(d));
  if (!solid(ref) || hazard(ref)) fail('NO_SUPPORT','缺少安全支撑面 '+p);
  await bot.equip(item,'hand');
  guard(ctx);
  try {
    await bot.placeBlock(ref,d.scaled(-1));
  } catch (err) {
    throwIfAborted(signal);
    if (at(bot,p)?.name!==name) fail('PLACE_FAILED',`放置 ${name} ${p} 失败，${err.message}`);
  }
  await (ctx.wait ?? sleep)(80,signal);
  if (at(bot,p)?.name!==name) fail('PLACE_FAILED','未确认放置 '+name+' '+p);
}

export async function sealShaft(ctx, hole, back) {
  const {bot}=ctx;
  if (air(at(bot,hole))) {
    const item=emergency(bot);
    if (!item) fail('INSUFFICIENT_FILL','缺少副井口封堵材料',{obstacle:hole});
    const ref=hole.minus(back);
    await put(ctx,hole,item.name,solid(at(bot,ref)) ? back.scaled(-1) : undefined);
  }
  const actual = at(bot, hole);
  if (!solid(actual)) fail('CAVITY',`副井口封堵失败 ${hole}（当前方块：${actual?.name ?? '未加载'}）`,{obstacle:hole,block:actual?.name});
}

export async function fill(ctx,p) {
  const {bot}=ctx;
  const below = at(bot,p.offset(0,-1,0));
  if (!air(at(bot,p)) || !solid(below) || hazard(below) ||
    horizontal.some(d=>!solid(at(bot,p.plus(d))) || hazard(at(bot,p.plus(d)))))
    fail('CAVITY','空洞过大或支撑不稳，禁止继续 '+p,{obstacle:p});
  const item=emergency(bot);
  if (!item) fail('INSUFFICIENT_FILL','缺少应急填补方块');
  await put(ctx,p,item.name);
}

/** 矿道推进时检查头顶（p.y + 2）是否镂空（通向地表或上方空洞），有支撑面和填料就顺手封顶 */
export async function sealCeiling(ctx, p) {
  const { bot } = ctx;
  const ceil = p.offset(0, 2, 0);
  const b = at(bot, ceil);
  if (!air(b) || hazard(b)) return false;
  const item = emergency(bot);
  if (!item) {
    (ctx.details.warnings ??= []).push('头顶镂空且缺少填补方块，未封顶 ' + ceil);
    return false;
  }
  const supportDir = directions.find(d => solid(at(bot, ceil.plus(d))) && !hazard(at(bot, ceil.plus(d))));
  if (!supportDir) {
    (ctx.details.warnings ??= []).push('头顶镂空但缺少支撑面，未封顶 ' + ceil);
    return false;
  }
  try {
    await put(ctx, ceil, item.name, supportDir);
    ctx.details.sealed_ceilings = (ctx.details.sealed_ceilings ?? 0) + 1;
    return true;
  } catch (e) {
    if (!['NO_SUPPORT', 'PLACE_FAILED', 'BLOCKED', 'INSUFFICIENT_MATERIAL'].includes(e.reason)) throw e;
    (ctx.details.warnings ??= []).push(`头顶封顶未成功 ${ceil}：${e.message}`);
    return false;
  }
}

/** 开关指定坐标的木门（若当前已是目标状态则直接返回） */
export async function toggleWoodenDoor(ctx, pos, wantOpen) {
  const { bot, signal } = ctx;
  const block = at(bot, pos);
  if (!isWoodenDoor(block)) return false;
  const isOpen = Boolean(block.getProperties?.().open);
  if (isOpen === wantOpen) return true;
  await bot.activateBlock(block);
  await (ctx.wait ?? sleep)(220, signal);
  return Boolean(at(bot, pos)?.getProperties?.().open) === wantOpen;
}

export async function checkFloor(ctx,p,repair=true) {
  const {bot}=ctx;
  const q=p.offset(0,-1,0), b=at(bot,q);
  if (hazard(b)) fail(hazard(b),'落脚点有危险 '+q,{obstacle:q});
  if (solid(b)) return;
  if (!repair) fail('CAVITY','回程地板缺失 '+q,{obstacle:q});
  await fill(ctx,q);
}

export async function goto(ctx,p) {
  guard(ctx);
  const {bot,signal}=ctx;
  if (bot._movementProfile==='free') fail('UNSAFE_PROFILE','地下作业必须使用禁止自动挖路的寻路模式');
  await goTo(bot,new pathfinder.goals.GoalBlock(p.x,p.y,p.z),{signal,timeoutMs:15000,stuckMs:5000});
  bot.pathfinder.setGoal(null);
  bot.clearControlStates();
}

// 逐格控制，不能让寻路器自行改线或挖掉梯子。落在目标格中央才允许下一次挖掘。
export async function step(ctx,p,{climb=false}={}) {
  const {bot,signal}=ctx;
  guard(ctx);
  const from=feet(bot);
  if (Math.abs(p.x-from.x)+Math.abs(p.z-from.z)>1 || Math.abs(p.y-from.y)>1)
    fail('OFF_ROUTE',`偏离路线 ${from} → ${p}`);
  if (!climb) await checkFloor(ctx,p,false);
  if (isWoodenDoor(at(bot, p)) && !at(bot, p).getProperties?.().open) {
    await toggleWoodenDoor(ctx, p, true);
  }
  const deadline=Date.now()+4200;
  try {
    while (Date.now()<deadline) {
      guard(ctx);
      const v=bot.entity.position;
      for (const q of [p,p.offset(0,1,0)]) {
        const b=at(bot,q);
        if (hazard(b) || !(walkable(b) || (b?.name.endsWith('_trapdoor') && b.getProperties?.().open) || (isWoodenDoor(b) && b.getProperties?.().open)))
          fail(hazard(b) ?? 'BLOCKED','通道受阻 '+q,{obstacle:q});
      }
      if (!climb) await checkFloor(ctx,p,false);
      const dx=p.x+0.5-v.x, dz=p.z+0.5-v.z;
      const range=Math.hypot(dx,dz);
      if (range<0.21 && Math.abs(v.y-p.y)<0.16 && (climb || bot.entity.onGround)) return;
      if (range>1.8 || Math.abs(v.y-p.y)>1.65) fail('OFF_ROUTE','移动偏离目标 '+p);
      const tolerance=climb && v.y>p.y+0.3 ? 0.012 : 0.18;
      if (range>=tolerance) await bot.look(Math.atan2(-dx,-dz),0,true);
      guard(ctx);
      bot.setControlState('jump',climb && v.y<p.y-0.08);
      bot.setControlState('forward',range>=tolerance);
      await (ctx.wait ?? sleep)(50,signal);
    }
    fail('STUCK','未能走到 '+p);
  } finally { bot.clearControlStates(); }
}

/** 矿道或矿区推进时，若侧面出现非自有空间的镂空/小空洞，顺手用填料封住，避免前期无铁甲暴露给怪物 */
export async function sealSideHollows(ctx, p, own = null) {
  const { bot } = ctx;
  let count = 0;
  for (const d of horizontal) {
    for (const dy of [1, 0]) {
      const adj = p.plus(d).offset(0, dy, 0);
      const b = at(bot, adj);
      if (!air(b) || hazard(b) || isOwnSpace(adj, ctx.protect, own)) continue;
      // 只有向外连通其它非自有空气格（或脚下悬空）才算真正镂空/空洞，避免封死自家通道
      const opensOut = directions.some((nd) => {
        const nb = adj.plus(nd);
        if (nb.equals(p) || nb.equals(p.offset(0, 1, 0)) || isOwnSpace(nb, ctx.protect, own)) return false;
        return air(at(bot, nb));
      });
      if (!opensOut) continue;
      const item = emergency(bot);
      if (!item) {
        (ctx.details.warnings ??= []).push('侧面镂空且缺少填补方块，未补墙 ' + adj);
        continue;
      }
      const supportDir = directions.find((nd) => solid(at(bot, adj.plus(nd))) && !hazard(at(bot, adj.plus(nd))));
      if (!supportDir) continue;
      try {
        await put(ctx, adj, item.name, supportDir);
        if (solid(at(bot, adj))) {
          count++;
          ctx.details.sealed_side_hollows = (ctx.details.sealed_side_hollows ?? 0) + 1;
          ctx.log?.(`侧面镂空，顺手补墙 ${adj}`);
        }
      } catch (e) {
        if (!['NO_SUPPORT', 'PLACE_FAILED', 'BLOCKED', 'INSUFFICIENT_MATERIAL'].includes(e.reason)) throw e;
      }
    }
  }
  return count;
}

export async function passage(ctx, p, { sealCeiling: doSeal = false, sealSides = false, own = null } = {}) {
  const { bot } = ctx;
  for (const q of [p.offset(0, 1, 0), p]) {
    const b = at(bot, q);
    if (!walkable(b) && !isWoodenDoor(b)) await dig(ctx, q);
  }
  if (doSeal) await sealCeiling(ctx, p);
  if (sealSides) await sealSideHollows(ctx, p, own);
  await checkFloor(ctx, p);
  await step(ctx, p);
}

export async function ladderTravel(ctx,shaft,fromY,toY,exit) {
  const {bot,signal}=ctx;
  const pos=y=>new Vec3(shaft.x,y,shaft.z);
  const low=Math.min(fromY,toY), high=Math.max(fromY,toY);
  for (let y=low; y<high; y++) {
    if (hazard(at(bot,pos(y)))) fail(hazard(at(bot,pos(y))),'梯井有危险 '+pos(y));
    if (at(bot,pos(y))?.name!=='ladder') fail('LADDER_BROKEN','梯子不连续 '+pos(y));
  }
  if (feet(bot).x!==shaft.x || feet(bot).z!==shaft.z) await step(ctx,pos(fromY),{climb:true});
  const up=toY>fromY;
  const deadline=Date.now()+4000+600*(high-low);
  try {
    while (Date.now()<deadline) {
      guard(ctx);
      const v=bot.entity.position;
      if (Math.floor(v.x)!==shaft.x || Math.floor(v.z)!==shaft.z) fail('OFF_ROUTE','已脱离梯井');
      if (up ? v.y>=toY-0.02 : v.y<=toY+0.1) {
        bot.clearControlStates();
        if (exit) await step(ctx,exit);
        return;
      }
      const next=Math.max(low,Math.min(high-1, Math.floor(v.y)+(up?0:-1)));
      if (at(bot,pos(next))?.name!=='ladder') fail('LADDER_BROKEN','爬行时梯子缺失 '+pos(next));
      bot.setControlState('jump',up);
      await (ctx.wait ?? sleep)(50,signal);
    }
    fail('STUCK','梯井通行超时');
  } finally { bot.clearControlStates(); }
}

// A 列装梯，B 列站人；每次只开一格，先验脚下实心、装梯、再移位挖 B。
export async function lowerPair(ctx,a,back,{keepLanding=false}={}) {
  const {bot}=ctx;
  const below=a.offset(0,-1,0), b=a.minus(back);
  await checkFloor(ctx,below);
  if (!keepLanding) await checkFloor(ctx,b.offset(0,-1,0));
  if (at(bot,below)?.name!=='ladder') {
    requireSupplies(bot,{ladder:1});
    if (!solid(at(bot,below.plus(back)))) fail('NO_SUPPORT','梯背缺少实心方块 '+below.plus(back));
    await step(ctx,b);
    await dig(ctx,below);
    await checkFloor(ctx,below,false);
    await put(ctx,below,'ladder',back);
  }
  await step(ctx,below,{climb:true});
  if (!keepLanding) {
    await dig(ctx,b.offset(0,-1,0));
    await step(ctx,b.offset(0,-1,0));
  }
}

/** 判断方块 p 是否紧挨着地洞（除来路方向外，另一侧有 2×2+ 地洞或 2 格高连片空洞） */
export function touchesCave(bot, p, home, skipDir = null) {
  const read = q => at(bot, q);
  if (opensCave(read, p, home, skipDir)) return true;
  for (const d of horizontal) {
    if (skipDir && d.equals(skipDir)) continue;
    const adj = p.plus(d);
    if (!air(read(adj)) || !air(read(adj.offset(0, 1, 0)))) continue;
    // 外侧两格高空气且向外仍连通空气，说明这格背后紧贴着洞穴/裂缝
    const beyond = adj.plus(d);
    if (air(read(beyond)) && air(read(beyond.offset(0, 1, 0)))) return true;
  }
  return false;
}

/**
 * 前期严密空洞/镂空检测（用于无铁甲开采矿石时）：
 * - 'cave'：挨着 2×2+ 地洞或 2 格高连片空洞
 * - 'floor_hollow'：脚下镂空（2 格深悬空或无四面支撑的坑洞）
 * - 'side_hollow'：侧面存在通向外部空气/悬空的镂空裂缝（哪怕只有 1 格宽）
 * - 'ceiling_hollow'：头顶（ceiling+1）镂空（可封顶后安全通过）
 */
export function touchesHollow(bot, p, home, { skipDir = null, own = null, ceiling = p.y + 1, checkFloorDrop = true } = {}) {
  const read = q => at(bot, q);
  if (touchesCave(bot, p, home, skipDir)) return 'cave';
  if (checkFloorDrop) {
    const b1 = p.offset(0, -1, 0);
    const b2 = p.offset(0, -2, 0);
    if (air(read(b1)) && !isOwnSpace(b1, home, own)) {
      if (air(read(b2)) || horizontal.some(d => !isOwnSpace(b1.plus(d), home, own) && air(read(b1.plus(d))))) {
        return 'floor_hollow';
      }
    }
  }
  for (const d of horizontal) {
    if (skipDir && d.equals(skipDir)) continue;
    for (let h = p.y; h <= ceiling; h++) {
      const adj = new Vec3(p.x + d.x, h, p.z + d.z);
      if (!air(read(adj)) || isOwnSpace(adj, home, own)) continue;
      const opensOut = directions.some((nd) => {
        const nb = adj.plus(nd);
        if (nb.x === p.x && nb.z === p.z && nb.y >= p.y && nb.y <= ceiling) return false;
        if (isOwnSpace(nb, home, own)) return false;
        return air(read(nb));
      });
      if (opensOut) return 'side_hollow';
    }
  }
  const above = new Vec3(p.x, ceiling + 1, p.z);
  if (!isOwnSpace(above, home, own) && air(read(above))) return 'ceiling_hollow';
  return null;
}

/** 检查在不踏入 blocked 格的情况下，其余待挖格 todo 是否仍可通过已走过的安全格 visited 连通 */
function canBypassCell(visited, todo, blocked) {
  const blockedKey = key(blocked);
  const remaining = [...todo.values()].filter(q => key(q) !== blockedKey);
  if (!remaining.length) return true;
  const pool = new Map();
  for (const q of remaining) pool.set(key(q), q);
  const seen = new Set(visited);
  const queue = [];
  // 从与已访问安全格相邻的未挖格作为起点向外扩展
  for (const q of remaining) {
    if (horizontal.some(d => seen.has(key(q.plus(d))))) {
      seen.add(key(q));
      queue.push(q);
    }
  }
  while (queue.length) {
    const cur = queue.shift();
    for (const d of horizontal) {
      const nk = key(cur.plus(d));
      if (!seen.has(nk) && pool.has(nk)) {
        seen.add(nk);
        queue.push(pool.get(nk));
      }
    }
  }
  return remaining.every(q => seen.has(key(q)));
}

/** 挨着地洞/镂空的矿石格「挖一个补一个」：站在安全侧挖掉矿石 → 吸走掉落物 → 立刻用填料封回墙面，尽量不暴露给怪物 */
export async function digAndSealCell(ctx, q) {
  const { bot } = ctx;
  const b = at(bot, q);
  if (walkable(b)) return false;
  await dig(ctx, q);
  await (ctx.wait ?? sleep)(160, ctx.signal);
  const fillItem = emergency(bot);
  if (fillItem && air(at(bot, q))) {
    const supportDir = directions.find(d => solid(at(bot, q.plus(d))) && !hazard(at(bot, q.plus(d))));
    if (supportDir) {
      await put(ctx, q, fillItem.name, supportDir).catch((e) => {
        if (!['PLACE_FAILED', 'NO_SUPPORT', 'BLOCKED', 'INSUFFICIENT_MATERIAL'].includes(e.reason)) throw e;
      });
      if (solid(at(bot, q))) {
        ctx.details.sealed_cave_ores = (ctx.details.sealed_cave_ores ?? 0) + 1;
        ctx.log?.(`挨着地洞/镂空，挖一补一封墙 ${q}`);
        return true;
      }
    }
  }
  return false;
}

export async function excavateLayer(
  ctx,
  box,
  y,
  entry,
  skip = new Set(),
  ceiling = y + 1,
  { sealed = null, skipped = new Set(), careful = false, own: baseOwn = null, sealTop = false } = {},
) {
  const { bot } = ctx;
  const sealSet = sealed ?? new Set();
  const enableCaveSeal = Boolean(careful || sealed);
  const todo = new Map();
  for (const p of cells({ min: vec(box.min).offset(0, y - box.min.y, 0), max: vec(box.max).offset(0, y - box.max.y, 0) })) {
    if (!skip.has(key(p))) todo.set(key(p), p);
  }
  // 维护“自有安全空间”集合，防止把自家矿道或刚挖过的相邻矿格误判成外部空洞
  const own = new Set(baseOwn ?? []);
  const markOwnCol = (col) => {
    for (let h = y; h <= ceiling; h++) own.add(key(new Vec3(col.x, h, col.z)));
  };
  markOwnCol(entry);

  const earlyCareful = Boolean(careful) && !hasIronGear(bot);
  const colHasSealed = (col) =>
    Array.from({ length: ceiling - y + 1 }, (_, i) => col.offset(0, i, 0)).some(q => sealSet.has(key(q)));
  const hollowKindOf = (col, fromDir) => {
    if (!enableCaveSeal) return null;
    if (colHasSealed(col)) return 'sealed_col';
    if (earlyCareful) {
      return touchesHollow(bot, col, ctx.protect, { skipDir: fromDir, own, ceiling, checkFloorDrop: true });
    }
    return touchesCave(bot, col, ctx.protect, fromDir) ? 'cave' : null;
  };

  // 按蛇形扫描，优先处理与已清区域连通的格子；前期无铁甲时优先走实心安全格，把贴洞/镂空格留到最后绕行处理。
  const order = [...todo.values()].sort((a, b) => a.z - b.z || ((a.z - box.min.z) % 2 ? b.x - a.x : a.x - b.x));
  const path = [entry], visited = new Set([key(entry)]);
  todo.delete(key(entry));
  while (path.length) {
    guard(ctx);
    const p = path.at(-1);
    const adjCandidates = order.filter(q => todo.has(key(q)) && p.distanceTo(q) === 1);
    let next = adjCandidates[0];
    if (enableCaveSeal && adjCandidates.length > 1) {
      // 优先选择完全实心（不挨空洞/镂空）的格，自动绕开危险边缘先把安全区挖完
      const solidFirst = adjCandidates.find(q => {
        const hk = hollowKindOf(q, p.minus(q));
        return !hk || hk === 'ceiling_hollow';
      });
      if (solidFirst) next = solidFirst;
    }
    if (next) {
      const fromDir = p.minus(next);
      const hasSealedInCol = colHasSealed(next);
      const hollowKind = hollowKindOf(next, fromDir);
      const dangerousEdge = hollowKind && hollowKind !== 'ceiling_hollow';
      const bypassable = enableCaveSeal && canBypassCell(visited, todo, next);
      // 若待挖格紧挨地洞/侧面镂空/脚下镂空：
      // - 能绕行、列内已有封墙格、或前期无铁甲时：绝不踏入暴露身体，站在安全格执行「挖一补一」封住空洞墙！
      if (dangerousEdge && (bypassable || hasSealedInCol || earlyCareful)) {
        for (let h = ceiling; h >= y; h--) {
          const target = next.offset(0, h - y, 0);
          if (sealSet.has(key(target)) || walkable(at(bot, target))) continue;
          if (await digAndSealCell(ctx, target)) sealSet.add(key(target));
        }
        todo.delete(key(next));
        continue;
      }
      await passage(ctx, next, {
        sealCeiling: Boolean(sealTop || hollowKind === 'ceiling_hollow'),
        sealSides: earlyCareful,
        own,
      });
      for (let h = y + 2; h <= ceiling; h++) {
        const above = next.offset(0, h - y, 0);
        if (!sealSet.has(key(above)) && !walkable(at(bot, above))) await dig(ctx, above);
      }
      markOwnCol(next);
      path.push(next);
      visited.add(key(next));
      todo.delete(key(next));
    } else {
      path.pop();
      if (path.length) await step(ctx, path.at(-1), { climb: at(bot, path.at(-1))?.name === 'ladder' });
    }
  }
  if (todo.size) {
    if (earlyCareful && sealSet.size > 0) {
      // 前期无铁甲时，被封墙隔在空洞外侧的悬空/贴洞矿格宁可安全绕开，不拆封墙冒死踏入空洞
      for (const rem of todo.values()) {
        for (let h = y; h <= ceiling; h++) skipped.add(key(new Vec3(rem.x, h, rem.z)));
      }
      ctx.details.skipped_cave_cells = (ctx.details.skipped_cave_cells ?? 0) + todo.size;
      ctx.log?.(`前期无铁甲，已封墙并安全绕开 ${todo.size} 处空洞外侧危险格`);
    } else {
      fail('UNREACHABLE', '本层还有 ' + todo.size + ' 格未开挖');
    }
  }
  await (ctx.wait ?? sleep)(350, ctx.signal);
  for (const p of order) for (let h = y; h <= ceiling; h++) {
    const q = p.offset(0, h - y, 0);
    if (sealSet.has(key(q)) || skipped.has(key(q))) continue;
    if (!walkable(at(bot, q))) fail('DIG_REJECTED', '本层验收失败 ' + q);
  }
  return visited.size;
}
