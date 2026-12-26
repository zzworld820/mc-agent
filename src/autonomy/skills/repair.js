import { basementArea, exitCells } from '../mining/geometry.js';
// 原址修复家与地下室：
//   - 地面部分：按原蓝图检查并修复地基、墙体、屋顶、木门、活板门
//   - 地下室部分（include_basement=true）：检查并封严裸漏的四面外壁、地板、副井口、梯背支柱、缺失梯子与井盖，
//     自动避开正在使用的矿道出口；修完自动沿梯井爬回地面关好井盖和木门。
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Vec3 } from 'vec3';
import { fail } from '../../actions/result.js';
import { config } from '../../config.js';
import { loadBlueprint, instantiateBlueprint } from '../blueprints.js';
import { inspectHomeStatus, loadHome, saveHome, toVec3, isInsideHome } from '../homeStore.js';
import { homeRegion } from '../homeContext.js';
import { air, hazard, key, solid, shaftLayout } from '../mining/survey.js';
import { auditRoom, down, up, hatch as setHatch, woodHatch } from '../mining/basement.js';
import { goto, guard, put } from '../mining/work.js';
import { ensureDoorState } from './homeDoor.js';
import {
  ALL_DOORS,
  approachEntrance,
  constructionOrder,
  installDoor,
  isSafeInterferenceBlock,
  pickBuildMaterial,
  placeBlockAt,
  placeReadyHomeFurniture,
  relocateAndCleanInterior,
  resolveMaterialOrder,
  scanInteriorIssues,
  moveIntoHomeArea,
} from './shelter.js';

const MINE_STORE = fileURLToPath(new URL('../../../data/mine.json', import.meta.url));
const SOFT_COVER = /^(?:short_grass|tall_grass|fern|large_fern|wildflowers|leaf_litter|pink_petals|bush|short_dry_grass|dead_bush|snow|vine|dandelion|poppy)$/;

function isReplaceableGap(b) {
  return air(b) || Boolean(b?.name && SOFT_COVER.test(b.name));
}

/** 读取当前基地活跃矿道与已登记矿道木门坐标集合，修地下室外壁时绝不堵死矿道出口或覆写木门 */
function activeTunnelCells(home) {
  const skip = exitCells(home);
  if (!home?.basement?.depth) return skip;
  try {
    if (!fs.existsSync(MINE_STORE)) return skip;
    const data = JSON.parse(fs.readFileSync(MINE_STORE, 'utf8'));
    const id = [config.minecraft.host, config.minecraft.port, home.dimension, key(home.origin), home.rotation, home.basement.depth].join('/');
    if (data.base !== id || !Array.isArray(data.route)) return skip;
    for (const step of data.route) {
      const pos = step?.pos ?? step;
      if (!pos || typeof pos.x !== 'number') continue;
      skip.add(`${pos.x},${pos.y},${pos.z}`);
      skip.add(`${pos.x},${pos.y + 1},${pos.z}`);
    }
  } catch {
    // 忽略矿道日志读取异常
  }
  return skip;
}

function originalPlan(home, bot) {
  if (!home?.origin || !home.footprint || !home.bounds || !home.doorPos || !home.insidePos || !home.outsidePos)
    fail('NO_HOME', '缺少完整的基地记录，不能原址修复');
  if (home.dimension && home.dimension !== bot.game.dimension.replace(/^minecraft:/, ''))
    fail('DIMENSION_CHANGED', '当前维度与家不同');
  const id = home.blueprintId ?? home.id;
  if (!id) fail('BLUEPRINT_MISSING', '基地没有蓝图编号');
  const plan = instantiateBlueprint(loadBlueprint(id), toVec3(home.origin), home.rotation);
  const legacy = id === 'shelter_basic' && home.footprint.height === 4;
  if (
    !['doorPos', 'insidePos', 'outsidePos'].every((k) => plan[k]?.equals(toVec3(home[k]))) ||
    !['width', 'depth'].every((k) => plan.footprint[k] === home.footprint[k]) ||
    (!legacy && plan.footprint.height !== home.footprint.height)
  ) {
    fail('BLUEPRINT_MISMATCH', '蓝图与原始尺寸或门位不一致，停止修复');
  }
  if (legacy) for (const t of plan.blocks) if (t.role === 'roof') t.pos = t.pos.offset(0, 1, 0);
  return plan;
}

/**
 * 扫描地面安全屋与（可选）地下室的全部缺损和冲突。
 */
export function scanRepair(bot, home, plan = originalPlan(home, bot), { includeBasement = true } = {}) {
  const holes = [];
  const conflicts = [];
  const basementHoles = [];
  let openHatch = null;
  let missingHatch = null;

  // 只检查是否镂空（air 或可清软植被），不强求材质必须和蓝图完全一致，也不把玩家手放的实心方块/家具当成冲突
  const checkGround = ({ pos, role, block }) => {
    const b = bot.blockAt(pos);
    if (!b) conflicts.push({ pos, role, actual: '未加载' });
    else if (isReplaceableGap(b)) holes.push({ pos, role, block, clearFirst: !air(b) });
    else if (hazard(b) || !solid(b)) conflicts.push({ pos, role, actual: b.name });
  };

  const shaft = home.basement && shaftLayout(home);
  const active = Boolean(home.basement?.started || home.basement?.depth || home.basement?.hatch);
  const scanBasement = Boolean(includeBasement && home.basement?.depth > 0 && shaft);

  // ---- 1. 地面地基（含梯井口与副井口）----
  for (let x = 0; x < plan.footprint.width; x++) {
    for (let z = 0; z < plan.footprint.depth; z++) {
      const pos = toVec3(plan.origin).offset(x, -1, z);
      if (shaft && pos.equals(shaft.a.offset(0, -1, 0)) && (active || bot.blockAt(pos)?.name === 'ladder')) {
        const ladder = bot.blockAt(pos);
        if (ladder?.name !== 'ladder') {
          if (scanBasement && air(ladder)) {
            basementHoles.push({ pos, role: 'basement_ladder' });
          } else {
            conflicts.push({ pos, role: '梯井', actual: ladder?.name ?? '未加载' });
          }
        }
        const hatch = bot.blockAt(shaft.a);
        if (home.basement.hatch) {
          if (woodHatch(hatch) && hatch.getProperties().open && !hatch.getProperties().powered) {
            openHatch = shaft.a;
          } else if (scanBasement && air(hatch)) {
            missingHatch = shaft.a;
          } else if (!hatch?.name.endsWith('_trapdoor') || hatch.getProperties().open) {
            conflicts.push({ pos: shaft.a, role: '井盖缺失或无法手动关闭', actual: hatch?.name ?? '未加载' });
          }
        }
        continue;
      }
      // 未验收副井口：若开启修地下室，直接当作地基缺口封平，不再卡死修复
      if (active && !home.basement.ready && pos.equals(shaft.b.offset(0, -1, 0)) && air(bot.blockAt(pos))) {
        if (scanBasement) {
          holes.push({ pos, role: 'foundation' });
        } else {
          conflicts.push({ pos, role: '未验收副井', actual: 'air' });
        }
        continue;
      }
      checkGround({ pos, role: 'foundation' });
    }
  }

  // ---- 2. 地面墙体、屋顶、木门 ----
  constructionOrder(plan).forEach(checkGround);
  const status = inspectHomeStatus(bot, home);
  const doorCells = [plan.doorPos, plan.doorPos.offset(0, 1, 0)];
  const door = doorCells.every((p) => air(bot.blockAt(p)));
  if (!door && !status.doorExists) {
    for (const pos of doorCells) {
      const b = bot.blockAt(pos);
      if (!air(b)) conflicts.push({ pos, role: '门洞', actual: b?.name ?? '未加载' });
    }
  }

  // ---- 3. 地下室结构扫描（梯背支柱、梯子、地板、四面裸漏外壁）----
  if (scanBasement) {
    const depth = home.basement.depth;
    const { min:o, top, width:W, depth:D } = basementArea(home);
    const bottom = o.y;
    const tunnels = activeTunnelCells(home);
    const seen = new Set([...basementHoles,...conflicts].map((h) => key(h.pos)));

    const addBasementCell = (pos, role) => {
      const k = key(pos);
      if (seen.has(k)) return;
      seen.add(k);
      const b = bot.blockAt(pos);
      if (!b) {
        conflicts.push({ pos, role, actual: '未加载' });
        return;
      }
      if (hazard(b)) {
        conflicts.push({ pos, role, actual: b.name });
        return;
      }
      if (role === 'basement_ladder') {
        if (b.name === 'ladder') return;
        if (air(b)) basementHoles.push({ pos, role });
        else conflicts.push({ pos, role: '梯井', actual: b.name });
        return;
      }
      // 地下室同样只补镂空（空气/杂草），已有任何非危险方块一律原样保留，不拆不误报
      if (isReplaceableGap(b)) basementHoles.push({ pos, role });
    };

    // 3a. 梯背支柱与梯子（第 1 格到第 depth 格）
    for (let i = 1; i <= depth; i++) {
      addBasementCell(shaft.support.offset(0, -i, 0), 'basement_support');
      addBasementCell(shaft.a.offset(0, -i, 0), 'basement_ladder');
    }

    // 3b. 地下室承重地板（bottom - 1）
    for (let dx = 0; dx < W; dx++) {
      for (let dz = 0; dz < D; dz++) {
        addBasementCell(new Vec3(o.x + dx, bottom - 1, o.z + dz), 'basement_floor');
      }
    }

    // 3c. 地下室四面外壁（从底到顶 y = bottom .. top，跳过已登记矿道）
    for (let y = bottom; y <= top; y++) {
      for (let dx = -1; dx <= W; dx++) {
        for (let dz = -1; dz <= D; dz++) {
          if (dx >= 0 && dx < W && dz >= 0 && dz < D) continue;
          const pos = new Vec3(o.x + dx, y, o.z + dz);
          if (tunnels.has(key(pos))) continue;
          addBasementCell(pos, 'basement_wall');
        }
      }
    }
  }

  // ---- 4. 统计所需材料与背包存量 ----
  const basementStructureHoles = basementHoles.filter((h) => h.role !== 'basement_ladder');
  const missingLadders = basementHoles.filter((h) => h.role === 'basement_ladder').length;
  const required = {
    structure: 0,
    wooden_door: Number(door),
  };
  if (missingLadders > 0) required.ladder = missingLadders;
  if (missingHatch) required.trapdoor = 1;

  for (const t of holes) {
    const k = t.block || 'structure';
    required[k] = (required[k] ?? 0) + 1;
  }
  required.structure += basementStructureHoles.length;

  const available = Object.fromEntries(Object.keys(required).map((k) => [k, 0]));
  const order = resolveMaterialOrder('auto');
  for (const i of bot.inventory.items()) {
    if (order.includes(i.name)) available.structure += i.count;
    if (ALL_DOORS.includes(i.name)) available.wooden_door += i.count;
    if (missingHatch && woodHatch(i)) available.trapdoor += i.count;
    if (Object.hasOwn(required, i.name)) available[i.name] += i.count;
  }

  const bWall = basementHoles.filter((h) => h.role === 'basement_wall').length;
  const bFloor = basementHoles.filter((h) => h.role === 'basement_floor').length;
  const bSupport = basementHoles.filter((h) => h.role === 'basement_support').length;
  const basementSummary = scanBasement
    ? `，地下室缺 ${basementHoles.length + (missingHatch ? 1 : 0)}（外壁${bWall}/地板${bFloor}/梯背${bSupport}/梯子${missingLadders}${missingHatch ? '/井盖1' : ''}）`
    : '';

  const interior = scanInteriorIssues(bot, plan);
  const issues = conflicts.map((c) => c.role + c.pos + '=' + c.actual);
  const message =
    ['地基', '墙体', '屋顶']
      .map((name, i) => name + '缺' + holes.filter((t) => t.role === ['foundation', 'wall', 'roof'][i]).length)
      .join('，') +
    basementSummary +
    '，结构料需' +
    required.structure +
    '（有' +
    available.structure +
    '），' +
    (door ? '需木门1（有' + available.wooden_door + '）' : status.doorClosed ? '门已关' : '门异常或开启') +
    (missingLadders > 0 ? `，需梯子${missingLadders}（有${available.ladder}）` : '') +
    (missingHatch ? `，需木活板门1（有${available.trapdoor}）` : '') +
    (openHatch ? '，木井盖开启' + openHatch + '，修复时会尝试关闭' : '') +
    (interior.total > 0 ? `，屋内待清理/归位${interior.total}处` : '') +
    (issues.length ? '，冲突' + issues.length + '处，首处' + issues[0] : '');

  const intact =
    status.foundationIntact &&
    status.roofIntact &&
    status.wallsIntact &&
    status.doorClosed &&
    interior.total === 0 &&
    (!scanBasement || (basementHoles.length === 0 && !missingHatch));

  return {
    holes,
    basementHoles,
    conflicts,
    openHatch,
    missingHatch,
    interior,
    required,
    available,
    door,
    message,
    closed: status.doorClosed,
    facilities: status.facilities,
    intact,
  };
}

/**
 * 原址修复地面安全屋 + （可选）地下室裸漏结构
 */
export async function repairHome(
  ctx,
  { dry_run = false, material = 'auto', include_basement = true, furnish_missing = false } = {},
  home = loadHome(ctx.bot),
) {
  const { bot, details } = ctx;
  const plan = originalPlan(home, bot);
  ctx.dimension = bot.game.dimension;

  if (typeof dry_run !== 'boolean') fail('INVALID_ARGUMENT', 'dry_run 需要布尔值');
  if (typeof include_basement !== 'boolean') fail('INVALID_ARGUMENT', 'include_basement 需要布尔值');

  const inspect = () => {
    const report = scanRepair(bot, home, plan, { includeBasement: include_basement });
    Object.assign(details, { data: report, required: report.required, available: report.available, can_resume: true });
    if (report.conflicts.some((c) => c.actual === '未加载')) fail('UNLOADED', '基地未完全加载，请靠近后再检查');
    return report;
  };

  if (dry_run) return inspect().message;
  if (bot._movementProfile === 'free') fail('UNSAFE_PROFILE', '请切换到禁止自动挖路的寻路模式');
  guard(ctx);

  if (['地下室', '梯井'].includes(homeRegion(bot, home))) await up(ctx, home);
  if (bot.entity.position.distanceTo(plan.doorPos) > 8) await approachEntrance(ctx, plan.outsidePos);

  let report = inspect();
  ctx.log(report.message);
  if (include_basement && home.basement?.expanding)
    fail('EXPANSION_PENDING','扩建未结束，请先续做 expand_basement，或仅修地面');
  if (report.conflicts.length) fail('REPAIR_BLOCKED',report.message+'，请先排除冲突');
  const order = resolveMaterialOrder(material);
  let repaired = 0;
  const mark = () => {
    details.partial = true;
    details.repaired = ++repaired;
  };

  // ---- 阶段 0：先清理屋内乱搭干扰方块、把摆错位置的床/工作台归位（防止床堵在屋中间挡住去井口和箱子的路）----
  if (report.interior?.total > 0 && solid(bot.blockAt(plan.insidePos.offset(0, -1, 0)))) {
    guard(ctx);
    if (!isInsideHome(bot, home)) await moveIntoHomeArea(ctx, home, true);
    const fixed = await relocateAndCleanInterior(ctx, plan);
    for (let i = 0; i < fixed.cleared + fixed.relocated.length; i++) mark();
    report = inspect();
  }

  if (report.openHatch) {
    const a = report.openHatch;
    guard(ctx);
    if (!isInsideHome(bot, home)) await moveIntoHomeArea(ctx, home, true);
    if (bot.entity.position.floored().equals(a) || bot.entity.position.distanceTo(a) > 4) {
      await approachEntrance(ctx, plan.insidePos);
    }
    guard(ctx);
    await setHatch(ctx, home, false);
    report = inspect();
    if (report.openHatch) fail('HATCH_BLOCKED', '井盖仍然开启 ' + a);
    mark();
    ctx.log('已关闭并复查木井盖 ' + a);
  }

  // ---- 阶段 1：地面地基 → 地面墙体与屋顶 ----
  for (const floor of [true, false]) {
    if (
      !floor &&
      (report.holes.some((t) => t.role === 'foundation') ||
        report.conflicts.some((t) => t.role === 'foundation' || t.role.includes('井')))
    ) {
      break;
    }
    if (
      !floor &&
      (report.openHatch || (report.holes.length && report.available.structure)) &&
      !isInsideHome(bot, home) &&
      (report.door || report.facilities.door) &&
      solid(bot.blockAt(plan.insidePos.offset(0, -1, 0)))
    ) {
      guard(ctx);
      await moveIntoHomeArea(ctx, home, true);
    }
    let pending = report.holes.filter((t) => (t.role === 'foundation') === floor);
    while (pending.length) {
      const retry = [];
      for (const t of pending) {
        guard(ctx);
        const cur = bot.blockAt(t.pos);
        if (!isReplaceableGap(cur)) continue;
        const item = pickBuildMaterial(bot, t.block ? [t.block] : order);
        if (!item) break;
        const onlyAir = air(cur);
        if ((await placeBlockAt(ctx, t.pos, item, '修复' + t.role, onlyAir)) && bot.blockAt(t.pos)?.name === item.name) {
          mark();
          ctx.log('已补 ' + t.role + t.pos + ' ' + item.name);
        } else {
          retry.push(t);
        }
      }
      if (retry.length === pending.length) break;
      pending = retry;
    }
    report = inspect();
  }

  // ---- 阶段 2：地面顺手补地表齐平的地下室顶圈外壁（y = origin.y - 1） ----
  if (include_basement && report.basementHoles.length > 0) {
    const topRing = report.basementHoles.filter((h) => h.role === 'basement_wall' && h.pos.y === plan.origin.y - 1);
    for (const t of topRing) {
      guard(ctx);
      if (solid(bot.blockAt(t.pos))) continue;
      const item = pickBuildMaterial(bot, order);
      if (!item) break;
      if ((await placeBlockAt(ctx, t.pos, item, '修复地下室顶圈外壁', true)) && solid(bot.blockAt(t.pos))) {
        mark();
        ctx.log('已从地面补齐地下室顶圈外壁 ' + t.pos + ' ' + item.name);
      }
    }
    report = inspect();
  }

  // ---- 阶段 3：下井修复地下室裸漏外壁、地板、梯背与梯子 ----
  if (include_basement && home.basement?.depth > 0 && report.basementHoles.length > 0) {
    await repairBasementInside(ctx, home, plan, order, mark, inspect);
    report = inspect();
    // 下井补好 y-2 层支撑后，回到地面再补一轮可能残留的顶圈外壁（y = origin.y - 1）
    const remainTopRing = report.basementHoles.filter((h) => h.role === 'basement_wall' && h.pos.y === plan.origin.y - 1);
    for (const t of remainTopRing) {
      guard(ctx);
      if (solid(bot.blockAt(t.pos))) continue;
      const item = pickBuildMaterial(bot, order);
      if (!item) break;
      if ((await placeBlockAt(ctx, t.pos, item, '修复地下室顶圈外壁', true)) && solid(bot.blockAt(t.pos))) {
        mark();
        ctx.log('回到地面后补齐地下室顶圈外壁 ' + t.pos + ' ' + item.name);
      }
    }
    report = inspect();
  }

  // ---- 阶段 4：补装/关闭井口活板门 ----
  if (include_basement && home.basement?.depth > 0 && report.missingHatch) {
    const shaft = shaftLayout(home);
    const hatchItem = bot.inventory.items().find(woodHatch);
    if (hatchItem) {
      guard(ctx);
      if (!isInsideHome(bot, home)) await moveIntoHomeArea(ctx, home, true);
      await approachEntrance(ctx, shaft.b);
      await put(ctx, shaft.a, hatchItem.name, shaft.back);
      await setHatch(ctx, home, false);
      mark();
      ctx.log('已补装并关闭井口木活板门 ' + shaft.a);
      report = inspect();
    }
  }
  // 若地下室原本未验收，现在修好并通过 auditRoom，顺手标记 ready=true
  if (include_basement && home.basement?.layers >= 3 && !home.basement.ready) {
    try {
      auditRoom(bot, home);
      home.basement.ready = true;
      (ctx.persistHome ?? saveHome)(bot, home);
      ctx.log('地下室修复并通过结构验收，已标记 ready=true');
    } catch {
      // 尚未完全达标（如未挖完所有层或未点灯），保持现状不强行改标记
    }
  }

  // ---- 阶段 5：顺手补齐背包里现成已有的缺失家具（槽位若有干扰方块会先打碎再放）----
  let addedFurniture = [];
  if (furnish_missing && solid(bot.blockAt(plan.insidePos.offset(0, -1, 0)))) {
    guard(ctx);
    if (!isInsideHome(bot, home)) await moveIntoHomeArea(ctx, home, true);
    addedFurniture = await placeReadyHomeFurniture(ctx, plan);
    for (let i = 0; i < addedFurniture.length; i++) mark();
  }

  // ---- 阶段 6：装门 & 关门 ----
  guard(ctx);
  const entranceSafe = [plan.insidePos, plan.outsidePos].every((p) => solid(bot.blockAt(p.offset(0, -1, 0))));
  if (report.door && report.available.wooden_door && entranceSafe && solid(bot.blockAt(plan.doorPos.offset(0, -1, 0)))) {
    if (await installDoor(ctx, plan.doorPos, plan.outsidePos, plan.insidePos, true)) mark();
  }
  if (
    inspectHomeStatus(bot, home).facilities.door &&
    bot.blockAt(plan.doorPos)?.name.endsWith('_door') &&
    bot.blockAt(plan.doorPos).getProperties().open
  ) {
    await approachEntrance(ctx, isInsideHome(bot, home) ? plan.insidePos : plan.outsidePos);
    if (await ensureDoorState(ctx, plan.doorPos, false)) mark();
  }

  report = inspect();
  const furnitureNote = addedFurniture.length ? `，顺手补齐家具：${addedFurniture.join('、')}` : '';
  const result = '原址修复 ' + repaired + ' 处' + furnitureNote + '。' + report.message;
  if (report.conflicts.length) fail('REPAIR_BLOCKED', result + '，保留现场，请先检查冲突');
  if (Object.entries(report.required).some(([k, n]) => n > report.available[k])) {
    fail('INSUFFICIENT_MATERIAL', result + '，补料后可续修');
  }
  if (report.door && !entranceSafe) {
    fail('ENTRANCE_UNSAFE', result + '，门内外落脚点受损，请先补齐 ' + plan.insidePos + ' 和 ' + plan.outsidePos + ' 下方地面');
  }
  if (report.holes.length || report.basementHoles.length || report.missingHatch || !report.intact) {
    const firstHole = report.holes[0] ?? report.basementHoles[0];
    fail('HOME_UNSAFE', result + '，请检查站位和支撑 ' + (firstHole?.pos ?? plan.doorPos));
  }
  return { message: result + '，地面与地下室结构验收全部通过。家具可用 furnish_home 补齐', can_resume: false };
}

/**
 * 进入地下室按优先级修补：梯背支柱 → 梯子 → 地板 → 四面裸漏外壁（由下而上多轮补漏），
 * 结束或中断时在 finally 中尽量安全爬回地面并关井盖。
 */
async function repairBasementInside(ctx, home, plan, order, mark, inspect) {
  const { bot } = ctx;
  const shaft = shaftLayout(home);
  const bottomY = plan.origin.y - home.basement.depth;

  // 先确保有可走的地面落脚点，并进屋准备下井
  if (!isInsideHome(bot, home)) {
    await moveIntoHomeArea(ctx, home, true);
  }

  // 下井前先从井口补齐顶部够得着的缺失梯背/梯子，保证梯井通畅
  let report = inspect();
  for (const h of report.basementHoles.filter((t) => t.role === 'basement_support' && t.pos.y >= plan.origin.y - 3)) {
    const item = pickBuildMaterial(bot, order);
    if (!item) break;
    if (await placeBlockAt(ctx, h.pos, item, '修补梯背', true)) mark();
  }
  for (const h of report.basementHoles.filter((t) => t.role === 'basement_ladder' && t.pos.y >= plan.origin.y - 3)) {
    if (!bot.inventory.items().some((i) => i.name === 'ladder')) break;
    try {
      await approachEntrance(ctx, shaft.b);
      await put(ctx, h.pos, 'ladder', shaft.back);
      mark();
    } catch {
      // 稍后下到井下再补
    }
  }

  ctx.log('下井修复地下室裸漏结构...');
  await down(ctx, home);

  try {
    // 1. 优先补全梯背支柱与梯子，确保随时能安全爬回地面
    report = inspect();
    for (const h of report.basementHoles
      .filter((t) => t.role === 'basement_support')
      .sort((a, b) => a.pos.y - b.pos.y)) {
      guard(ctx);
      if (solid(bot.blockAt(h.pos))) continue;
      const item = pickBuildMaterial(bot, order);
      if (!item) break;
      await moveNearBasementTarget(ctx, home, h.pos, bottomY);
      if ((await placeBlockAt(ctx, h.pos, item, '修补梯背支柱', true)) && solid(bot.blockAt(h.pos))) {
        mark();
        ctx.log('已补梯背支柱 ' + h.pos);
      }
    }

    report = inspect();
    for (const h of report.basementHoles
      .filter((t) => t.role === 'basement_ladder')
      .sort((a, b) => a.pos.y - b.pos.y)) {
      guard(ctx);
      if (bot.blockAt(h.pos)?.name === 'ladder') continue;
      if (!bot.inventory.items().some((i) => i.name === 'ladder')) break;
      await moveNearBasementTarget(ctx, home, h.pos, bottomY);
      try {
        await put(ctx, h.pos, 'ladder', shaft.back);
        mark();
        ctx.log('已补梯井梯子 ' + h.pos);
      } catch {
        // 够不着留待下一轮
      }
    }

    // 2. 修补地下室地板与四面裸漏外壁（地板优先，再从低到高逐层封严外壁，最多 3 轮处理无支撑悬空格）
    for (let round = 0; round < 3; round++) {
      report = inspect();
      const targets = report.basementHoles
        .filter((t) => t.role === 'basement_floor' || t.role === 'basement_wall')
        .sort((a, b) => {
          const prio = (r) => (r === 'basement_floor' ? 0 : 1);
          return prio(a.role) - prio(b.role) || a.pos.y - b.pos.y;
        });
      if (targets.length === 0) break;

      let progress = 0;
      for (const t of targets) {
        guard(ctx);
        if (solid(bot.blockAt(t.pos))) continue;
        const item = pickBuildMaterial(bot, order);
        if (!item) break;
        await moveNearBasementTarget(ctx, home, t.pos, bottomY);
        if ((await placeBlockAt(ctx, t.pos, item, '修复' + t.role, true)) && solid(bot.blockAt(t.pos))) {
          mark();
          progress += 1;
          ctx.log('已补 ' + (t.role === 'basement_floor' ? '地下室地板' : '地下室外壁') + t.pos + ' ' + item.name);
        }
      }
      if (progress === 0) break;
    }
  } finally {
    // 无论成功或材料用完，只要还活着就沿梯井安全爬回地面并关井盖
    if (bot.health > 0 && !isInsideHome(bot, home)) {
      try {
        ctx.retreat = true;
        await up(ctx, home);
      } catch (err) {
        ctx.log('地下室修补结束返回地面时受阻：' + err.message);
      } finally {
        ctx.retreat = false;
      }
    }
  }
}

/** 在地下室内部找一个紧挨目标点且地面实心的站位走过去（不超过 3 格臂长） */
async function moveNearBasementTarget(ctx, home, targetPos, bottomY) {
  const { bot } = ctx;
  const eye = bot.entity.position.offset(0, 1.62, 0);
  if (eye.distanceTo(targetPos.offset(0.5, 0.5, 0.5)) <= 3.8) return;

  const { min:o, width:W, depth:D } = basementArea(home);
  const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
  const bestX = clamp(targetPos.x, o.x, o.x + W - 1);
  const bestZ = clamp(targetPos.z, o.z, o.z + D - 1);

  const candidates = [];
  for (let dx = -1; dx <= 1; dx++) {
    for (let dz = -1; dz <= 1; dz++) {
      const x = clamp(bestX + dx, o.x, o.x + W - 1);
      const z = clamp(bestZ + dz, o.z, o.z + D - 1);
      const p = new Vec3(x, bottomY, z);
      if (solid(bot.blockAt(p.offset(0, -1, 0))) && air(bot.blockAt(p)) && air(bot.blockAt(p.offset(0, 1, 0)))) {
        candidates.push(p);
      }
    }
  }
  candidates.sort((a, b) => a.distanceTo(targetPos) - b.distanceTo(targetPos));
  if (candidates[0]) {
    await goto(ctx, candidates[0]).catch(() => {});
  }
}
