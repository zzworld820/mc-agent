import { verifyBuildSite } from '../terrain/verifyBuild.js';
import { fail } from '../../actions/result.js';
import { crossDoor, ensureDoorState, findDoorwayObstacle } from './homeDoor.js';
export { crossDoor };
import { checkDig } from '../mining/plan.js';
import { onBasementFloor } from '../mining/geometry.js';
import { air, solid, scanGround, shaftLayout } from '../mining/survey.js';
// 安全屋建造、家具添置与安全回家技能（蓝图驱动，支持后续任意大房子蓝图复用）：
//   1. findBuildSite / prepareSite —— 5 条红线选址检查（避水/树顶/悬崖/人工建筑）与微整地（预留未来大规模整地接口）
//   2. buildShelter                —— 优先留木头做门和工作台，墙/顶按「木板 → 圆石 → 泥土」自动混搭，放完核对并持久化 home.json
//   3. furnishHome                 —— 读取 home.json 槽位，幂等检查（已有不重复放），支持 auto 一键补齐或单选添置
//   4. goHome                      —— 走回门外 → 开门 → 进屋 → 关门 → 包围盒 + 门状态双重核对（可选晚上直接睡觉）
import { config } from '../../config.js';
import { createLogger } from '../../logger.js';
import { ApproachGoal } from '../../actions/movement.js';
import pathfinderPkg from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import {
  countItem,
  craftVerified,
  digWithTimeout,
  formatPosition,
  goTo,
  sleep,
  throwIfAborted,
  useMovementProfile,
} from '../../actions/helpers.js';
import { instantiateBlueprint, loadBlueprint } from '../blueprints.js';
import { inspectHomeStatus, isInsideHome, loadHome, saveHome, toVec3 } from '../homeStore.js';
import { isNight } from './sleep.js';
import { chopTrees } from './tree.js';
import { attackUntilDead, collectDrops, escapeWater, explore, findNearestEntity, isInWater } from './world.js';
import { leaveHomeIfInside } from './homeDoor.js';

const { goals } = pathfinderPkg;
const debug = createLogger('shelter');

// 禁止作为地基表面的液体/危险方块
const BAD_SURFACE = new Set(['water', 'lava', 'ice', 'packed_ice', 'blue_ice', 'seagrass', 'tall_seagrass', 'kelp', 'kelp_plant', 'magma_block', 'campfire', 'cactus', 'sweet_berry_bush']);
// 人工建筑方块：绝不覆盖玩家建筑
const ARTIFICIAL_BLOCKS = new Set([
  'cobblestone', 'stone_bricks', 'bricks', 'glass', 'glass_pane', 'chest', 'barrel', 'furnace',
  'blast_furnace', 'smoker', 'crafting_table', 'anvil', 'enchanting_table', 'brewing_stand',
  'torch', 'wall_torch', 'lantern', 'bookshelf', 'ladder', 'iron_bars',
]);
// 地表可穿透/可顺手清理的矮植物杂物
const SOFT_GROUND_COVER = new Set([
  'air', 'cave_air', 'void_air', 'short_grass', 'tall_grass', 'fern', 'large_fern',
  'wildflowers', 'leaf_litter', 'pink_petals', 'bush', 'short_dry_grass', 'dead_bush',
  'dandelion', 'poppy', 'blue_orchid', 'allium', 'azure_bluet', 'oxeye_daisy', 'cornflower',
  'lily_of_the_valley', 'sunflower', 'lilac', 'rose_bush', 'peony', 'snow', 'vine',
]);
// 建筑结构块默认优先级：木板 → 圆石 → 泥土
const MATERIAL_GROUPS = {
  planks: ['oak_planks', 'birch_planks', 'spruce_planks', 'jungle_planks', 'acacia_planks', 'dark_oak_planks', 'cherry_planks', 'mangrove_planks'],
  cobblestone: ['cobblestone', 'cobbled_deepslate', 'stone', 'andesite', 'diorite', 'granite'],
  dirt: ['dirt', 'coarse_dirt', 'rooted_dirt', 'netherrack'],
};

export const ALL_DOORS = ['oak_door', 'birch_door', 'spruce_door', 'jungle_door', 'acacia_door', 'dark_oak_door', 'cherry_door', 'mangrove_door'];
const ALL_BEDS = ['white_bed', 'red_bed', 'blue_bed', 'yellow_bed', 'green_bed', 'black_bed', 'gray_bed', 'light_gray_bed', 'brown_bed', 'orange_bed', 'pink_bed', 'purple_bed', 'cyan_bed', 'light_blue_bed', 'lime_bed', 'magenta_bed'];

const FACE_DIRS = [
  new Vec3(0, -1, 0),
  new Vec3(1, 0, 0),
  new Vec3(-1, 0, 0),
  new Vec3(0, 0, 1),
  new Vec3(0, 0, -1),
  new Vec3(0, 1, 0),
];

const isArtificial = (name) =>
  Boolean(name && (ARTIFICIAL_BLOCKS.has(name) || name.endsWith('_planks') || name.endsWith('_door') || name.endsWith('_bed') || name.endsWith('_stairs') || name.endsWith('_slab') || name.endsWith('_fence')));

const isTreeBlock = (name) => Boolean(name && (name.endsWith('_leaves') || name.endsWith('_log')));

// ============================================================
// 1. 选址与微整地（预留 origin 与未来大规模 terraform 扩展口）
// ============================================================

/**
 * 在机器人附近寻找最适合盖蓝图的平坦安全地块（5 条一票否决红线 + 4 朝向打分择优）。
 * 找不到则返回 { ok: false, reason }，绝不硬盖在水里或悬崖上。
 */
export function findBuildSite(bot, blueprint, { origin = null, rotation = null, radius = 20, checkGround = blueprint.id === 'shelter_basic' } = {}) {
  function select(candidates) {
    candidates.sort((a,b)=>a.score-b.score);
    if (!checkGround) return candidates[0];
    const cache = new Map();
    let first;
    for (const site of candidates) {
      const report = scanGround(bot,site.plan,{strict:true,cache});
      if (!report.first) return site;
      first ??= report.first;
    }
    return {ok:false,reason:`地表可用，但下方 6 格未通过地质检查，首处 ${first.reason} ${first.position}`};
  }
  const center = origin ? new Vec3(Math.floor(origin.x), Math.floor(origin.y), Math.floor(origin.z)) : bot.entity.position.floored();
  if (origin && rotation !== null) return verifyBuildSite(bot,blueprint,center,rotation,checkGround);
  const candidates = [];

  if (origin) {
    for (let rot = 0; rot < 4; rot++) {
      if (rotation !== null && rotation !== rot) continue;
      const check = evaluateCandidate(bot, blueprint, center.x, center.z, center.y, rot);
      if (check.ok) candidates.push(check);
    }
    if (candidates.length === 0) {
      return { ok: false, code: 'SITE_NOT_READY', reason: '指定地块没有符合施工条件的朝向' };
    }
    return select(candidates);
  }

  let rejectedWater = 0;
  let rejectedSlope = 0;
  let rejectedTree = 0;
  let rejectedBuilding = 0;

  // 以步长 2 采样周围半径内的地块，速度极快（<15ms）且覆盖充分
  for (let dx = -radius; dx <= radius; dx += 2) {
    for (let dz = -radius; dz <= radius; dz += 2) {
      if (dx * dx + dz * dz > radius * radius) continue;
      // 尽量离机器人稍微留一点点距离（不要直接把机器人自己压在墙角里），但也不要太远
      for (let rot = 0; rot < 4; rot++) {
        const check = evaluateCandidate(bot, blueprint, center.x + dx, center.z + dz, center.y, rot);
        if (check.ok) {
          candidates.push(check);
        } else {
          if (check.code === 'water') rejectedWater++;
          else if (check.code === 'slope') rejectedSlope++;
          else if (check.code === 'tree') rejectedTree++;
          else if (check.code === 'building') rejectedBuilding++;
        }
      }
    }
  }

  if (candidates.length === 0) {
    const reasons = [];
    if (rejectedWater > 0) reasons.push('水域/岩浆');
    if (rejectedSlope > 0) reasons.push('悬崖或高差过大');
    if (rejectedTree > 0) reasons.push('树顶/密林');
    if (rejectedBuilding > 0) reasons.push('已有建筑');
    return {
      ok: false,
      reason: `附近 ${radius} 格内没有合适的平地（受阻原因：${reasons.join('、') || '地形不合适'}），请换一块较平坦的陆地再试`,
    };
  }

  return select(candidates);
}

/** 评估单个 (ox, oz, rot) 候选地块是否通过 5 条红线并计算整地成本分数 */
function evaluateCandidate(bot, blueprint, ox, oz, refY, rotation) {
  const probe = instantiateBlueprint(blueprint, new Vec3(ox, refY, oz), rotation);
  const { width: W, depth: D, height: H } = probe.footprint;

  // 逐格扫描地基表面高度
  const heights = [];
  for (let x = ox; x < ox + W; x++) {
    for (let z = oz; z < oz + D; z++) {
      const col = findNaturalGroundY(bot, x, z, refY);
      if (!col.ok) return col;
      heights.push({ x, z, y: col.y, blockName: col.blockName });
    }
  }

  const ys = heights.map((h) => h.y);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  // 红线 3：最大高度差超过 2 格视为悬崖/陡坡，直接否决
  if (maxY - minY > 2) return { ok: false, code: 'slope' };

  // 选出现次数最多的地面高度作为地基顶面 groundY，墙体从 floorY = groundY + 1 开始放
  const groundY = mostCommon(ys);
  const floorY = groundY + 1;
  const plan = instantiateBlueprint(blueprint, new Vec3(ox, floorY, oz), rotation);

  // 红线 3b：门口正前方 2 格必须平坦可走，绝不把门开在悬崖或水边
  for (const step of [0, 1]) {
    const front = plan.outsidePos.plus(plan.outDir.scaled(step));
    const frontCol = findNaturalGroundY(bot, front.x, front.z, groundY);
    if (!frontCol.ok) return frontCol;
    if (step === 0 ? frontCol.y !== groundY : Math.abs(frontCol.y - groundY) > 1) return { ok: false, code: 'slope' };
  }

  // 红线 4 & 5：检查占地空间内是否有人工建筑或大片实心山体
  let fillCount = 0;
  let shaveCount = 0;
  let coverCount = 0;

  for (const cell of heights) {
    if (cell.y < groundY) fillCount += groundY - cell.y;
    if (cell.y > groundY) shaveCount += cell.y - groundY;
    // 检查空间 y = floorY .. floorY + H - 1
    for (let y = floorY; y < floorY + H; y++) {
      const b = bot.blockAt(new Vec3(cell.x, y, cell.z));
      if (!b) return { ok: false, code: 'unloaded' };
      if (b.name === 'water' || b.name === 'lava') return { ok: false, code: 'water' };
      if (isArtificial(b.name)) return { ok: false, code: 'building' };
      if (b.boundingBox !== 'empty') {
        if (y === floorY && cell.y === floorY && !isTreeBlock(b.name)) {
          // 1 格小土包允许铲平
          continue;
        }
        if (isTreeBlock(b.name)) {
          coverCount += 4;
        } else {
          return { ok: false, code: 'slope' };
        }
      } else if (!SOFT_GROUND_COVER.has(b.name)) {
        coverCount += 1;
      }
    }
  }

  // 允许最多少量整地（微调 ±1 格），过多则否决留给未来大规模整地接口
  if (fillCount > 8 || shaveCount > 8 || coverCount > 12) {
    return { ok: false, code: 'slope' };
  }

  const dist = bot.entity.position.distanceTo(plan.outsidePos);
  const score = fillCount * 3 + shaveCount * 3 + coverCount * 1.5 + dist * 0.45 + (dist < 3 ? 4 : 0);

  return {
    ok: true,
    groundY,
    floorY,
    plan,
    heights,
    fillCount,
    shaveCount,
    score,
  };
}

/** 找 (x, z) 处靠近 refY 的自然实心地面高度；命中水域或树顶直接返回红线拒绝 */
function findNaturalGroundY(bot, x, z, refY) {
  for (let y = refY + 4; y >= refY - 6; y--) {
    const block = bot.blockAt(new Vec3(x, y, z));
    if (!block) continue;
    if (BAD_SURFACE.has(block.name)) return { ok: false, code: 'water' };
    if (isArtificial(block.name)) return { ok: false, code: 'building' };
    if (SOFT_GROUND_COVER.has(block.name)) continue;
    if (isTreeBlock(block.name)) return { ok: false, code: 'tree' };
    if (block.boundingBox === 'block') {
      // 再看一眼正上方一格有没有水/岩浆
      const above = bot.blockAt(new Vec3(x, y + 1, z));
      if (above && BAD_SURFACE.has(above.name)) return { ok: false, code: 'water' };
      return { ok: true, y, blockName: block.name };
    }
  }
  return { ok: false, code: 'slope' };
}

function mostCommon(nums) {
  const counts = new Map();
  for (const n of nums) counts.set(n, (counts.get(n) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0];
}

/**
 * 施工前微整地（预留扩展口：未来大房子可在此扩展大规模削山/垫基）：
 * 清理占地内的杂草/野花/落叶/1 格小土包，并填平 1 格小坑，确保地基平齐。
 */
export async function prepareSite(ctx, site, materialOrder) {
  const { bot, signal } = ctx;
  const { plan, groundY, floorY } = site;
  const { width: W, depth: D, height: H } = plan.footprint;
  const ox = plan.origin.x;
  const oz = plan.origin.z;

  ctx.log(`整地中：选址 ${formatPosition(plan.origin)}（占地 ${W}×${D}，地基高度 y=${groundY}）`);

  // 1. 清理 floorY 以上占地空间里的杂草、小土包或低矮树叶
  for (let y = floorY + H - 1; y >= floorY; y--) {
    for (let x = ox; x < ox + W; x++) {
      for (let z = oz; z < oz + D; z++) {
        throwIfAborted(signal);
        const pos = new Vec3(x, y, z);
        const b = bot.blockAt(pos);
        if (!b || b.name === 'air' || b.name === 'cave_air' || b.name === 'void_air') continue;
        await clearBlockAt(ctx, pos);
      }
    }
  }

  // 2. 填平 groundY 上的小凹坑，让地基连续实心
  for (let x = ox; x < ox + W; x++) {
    for (let z = oz; z < oz + D; z++) {
      throwIfAborted(signal);
      const pos = new Vec3(x, groundY, z);
      const b = bot.blockAt(pos);
      if (b && b.boundingBox === 'block') continue;
      const fillItem = pickBuildMaterial(bot, materialOrder);
      if (!fillItem || !(await placeBlockAt(ctx, pos, fillItem))) {
        throw new Error(`地基填补失败 ${formatPosition(pos)}`);
      }
    }
  }
}

// ============================================================
// 2. buildShelter：建造简易安全屋（支持任意 blueprints/*.json）
// ============================================================

// 只接续脚下这间与蓝图完全匹配的空壳，不搜索周围建筑，不拆改已有方块。
export function findUnfinishedShelter(bot, blueprint) {
  if (blueprint.id !== 'shelter_basic') return null;
  const feet = bot.entity.position.floored();
  const materials = new Set(resolveMaterialOrder('auto'));
  const air = pos => ['air', 'cave_air'].includes(bot.blockAt(pos)?.name);
  for (let rot = 0; rot < 4; rot++) {
    const { width, depth } = instantiateBlueprint(blueprint, feet, rot).footprint;
    for (let x = 1; x < width - 1; x++) {
      for (let z = 1; z < depth - 1; z++) {
        const origin = feet.offset(-x, 0, -z);
        if (!materials.has(bot.blockAt(origin)?.name)) continue;
        const plan = instantiateBlueprint(blueprint, origin, rot);
        if (!air(plan.doorPos) || !air(plan.doorPos.offset(0, 1, 0))) continue;
        if (!plan.blocks.every(b => materials.has(bot.blockAt(b.pos)?.name) ||
          (b.role === 'roof' && air(b.pos)))) continue;
        const roof = plan.blocks.filter(b => b.role === 'roof');
        if (!roof.every(({pos}) => air(pos.offset(0,-1,0)) && air(pos.offset(0,-2,0)) && air(pos.offset(0,1,0)))) continue;
        const remaining = roof.filter(b => air(b.pos)).length;
        if (!remaining || !inspectHomeStatus(bot, plan).foundationIntact) continue;
        return { ok: true, plan, remaining };
      }
    }
  }
  return null;
}

export function constructionOrder(plan) {
  // 墙顶先闭合，再从贴墙的角开始逐行铺顶。
  return [...plan.blocks].sort((a, b) =>
    Number(a.role === 'roof') - Number(b.role === 'roof') ||
    a.layer - b.layer || a.pos.x - b.pos.x || a.pos.z - b.pos.z);
}

/**
 * 建造安全屋主流程
 * @param {object} ctx
 * @param {object} [opts]
 * @param {string} [opts.blueprintId='shelter_basic'] 蓝图 ID
 * @param {'auto'|'planks'|'cobblestone'|'dirt'} [opts.material='auto'] 墙体材质偏好（默认：木板→圆石→泥土）
 * @param {number} [opts.radius=32] 选址搜索半径
 * @param {boolean} [opts.autoGather=true] 缺必需木头或泥土时是否自动采集补齐
 * @param {{x:number,y:number,z:number}|null} [opts.origin=null] 预留接口：指定坐标建房
 */
export async function buildShelter(
  ctx,
  { blueprintId = 'shelter_basic', material = 'auto', radius = 32, autoGather = true, origin = null, rotation = null, checkGround } = {},
) {
  const { bot, signal } = ctx;
  const blueprint = loadBlueprint(blueprintId);
  const materialOrder = resolveMaterialOrder(material);

  // 1. 选址与地基 5 条红线检查（先确认有地可盖，别白费劲备料）
  ctx.log(`正在为「${blueprint.name}」寻找平坦安全的地基...`);
  const resume = !origin && findUnfinishedShelter(bot, blueprint);
  if (!resume && !origin) {
    // 延迟加载整地模块，避免它依赖的采土技能与本模块循环初始化。
    const { prepareNearest } = await import('../terrain/nearest.js');
    ctx.details ??= {};
    ({origin,rotation} = await prepareNearest(ctx, blueprint, { radius, checkGround, autoGather }));
  }
  const site = resume || findBuildSite(bot, blueprint, { origin, rotation, radius, checkGround });
  if (!site.ok) {
    fail(site.code ?? 'SITE_NOT_READY',site.reason,{obstacle:site.obstacle,block:site.block});
  }
  if (origin && rotation !== null && site.plan.origin.y !== origin.y) throw new Error('指定地基高度已变化，请重新验收');
  const { plan } = site;
  const neededStructure = site.remaining ?? (plan.blocks.length + site.fillCount);
  if (resume) ctx.log(`识别到未封顶的安全屋，保留原墙，续建 ${neededStructure} 块屋顶`);
  ctx.log(
    `选址成功：基准点 ${formatPosition(plan.origin)}，门口 ${formatPosition(plan.doorPos)}，需要结构方块约 ${neededStructure} 块`,
  );

  // 采土按实际蓝图范围避开地基和门前通道，避免备料时挖掉刚整平的地面。
  const protectedMargin = Math.max(2, blueprint.site?.margin ?? 1);
  ctx.shelterArea = p => p.x >= plan.origin.x-protectedMargin && p.z >= plan.origin.z-protectedMargin &&
    p.x < plan.origin.x+plan.footprint.width+protectedMargin && p.z < plan.origin.z+plan.footprint.depth+protectedMargin;

  // 2. 资源优先级 1：先锁定并备齐「工作台 + 木门」（木头再少也绝不先拿去砌墙！）
  await ensureCoreWoodItems(ctx, { autoGather });

  // 3. 资源优先级 2：检查并补齐墙体与屋顶所需结构方块（多余木板 → 圆石 → 泥土）
  await ensureStructureMaterials(ctx, plan, neededStructure, materialOrder, { autoGather });

  // 4. 清理杂草/小土包并填平地基小坑
  if (!resume && origin && rotation !== null) {
    // 备料期间可能发生落沙、流水或玩家放置方块，不能按旧快照直接清除。
    const current = findBuildSite(bot, blueprint, {origin, rotation, checkGround});
    if (!current.ok) fail(current.code, current.reason, {obstacle:current.obstacle,block:current.block});
    ctx.log(`地基与净空复验通过 ${formatPosition(origin)}，开始施工`);
  } else if (!resume) await prepareSite(ctx, site, materialOrder);

  const sortedBlocks = constructionOrder(plan);
  let placedCount = resume ? plan.blocks.length - neededStructure : 0;
  for (let pass = 1; pass <= 2; pass++) {
    let missingInPass = 0;
    let positioned = false;
    for (const target of sortedBlocks) {
      throwIfAborted(signal);
      const cur = bot.blockAt(target.pos);
      if (cur && cur.boundingBox === 'block') continue;
      missingInPass += 1;
      if (target.role === 'roof' && !positioned) {
        const { min, max } = plan.bounds;
        const center = new Vec3(Math.floor((min.x + max.x) / 2), min.y, Math.floor((min.z + max.z) / 2));
        ctx.log(`进入室内 ${formatPosition(center)}，沿墙顶向内封顶`);
        await goTo(bot, new goals.GoalBlock(center.x, center.y, center.z), { signal });
        bot.pathfinder.setGoal(null);
        bot.clearControlStates();
        positioned = true;
      }

      const item = target.block
        ? bot.inventory.items().find((i) => i.name === target.block) ?? pickBuildMaterial(bot, materialOrder)
        : pickBuildMaterial(bot, materialOrder);
      const label = `第${pass}轮 ${target.role === 'roof' ? '屋顶' : '墙体'} 层${target.layer}`;
      if (!item && autoGather) await digNearbyDirt(ctx, plan.origin, 16);
      const materialItem = item ?? pickBuildMaterial(bot, materialOrder);
      if (!materialItem) {
        if (config.shelterDebug) debug.warn(label, '材料耗尽，停止本轮', formatPosition(target.pos));
        break;
      }
      if (await placeBlockAt(ctx, target.pos, materialItem, label)) {
        placedCount++;
        if (placedCount % 8 === 0) ctx.log(`施工中：已放置 ${placedCount}/${plan.blocks.length} 块墙体/屋顶`);
      }
    }
    if (config.shelterDebug) {
      const missing = sortedBlocks.filter(t => bot.blockAt(t.pos)?.boundingBox !== 'block');
      const roof = missing.filter(t => t.role === 'roof').length;
      debug.info(`第${pass}轮结束，缺墙体 ${missing.length - roof}，缺屋顶 ${roof}，剩余材料 ${countBuildMaterials(bot, materialOrder)}`,
        missing.map(t => formatPosition(t.pos)).join(' '));
    }
    if (missingInPass === 0) break;
  }

  requireStructure(inspectHomeStatus(bot, plan));
  // 6. 走进屋里，先放必需的「工作台」
  await goTo(bot, new goals.GoalBlock(plan.insidePos.x, plan.insidePos.y, plan.insidePos.z), { signal });
  const placedFurniture = [];
  if (plan.slots.crafting_table?.[0]) {
    const tablePos = toVec3(plan.slots.crafting_table[0]);
    const tableItem = bot.inventory.items().find((i) => i.name === 'crafting_table');
    if (tableItem && (await placeBlockAt(ctx, tablePos, tableItem))) {
      placedFurniture.push('工作台');
    }
  }

  if (!inspectHomeStatus(bot, plan).facilities.crafting_table) throw new Error('工作台安装失败，未登记基地');

  // 7. 顺手放背包里“现成已有”的其他家具（不阻塞建房，没有就留空以后用 furnish_home 补）
  const optionalExtras = await placeReadyExtras(ctx, plan);
  placedFurniture.push(...optionalExtras);

  // 8. 退到门外把「木门」装好，并顺手进屋关门确认
  let doorPlaced = false;
  if (plan.doorPos) {
    doorPlaced = await installDoor(ctx, plan.doorPos, plan.outsidePos, plan.insidePos);
    if (doorPlaced) placedFurniture.unshift('木门');
  }

  if (!doorPlaced) throw new Error('木门安装失败，未登记基地');
  ctx.log('验收安全屋：进门、出门、再次进屋关门');
  for (const entering of [true, false, true]) await crossDoor(ctx, plan, entering);
  const status = verifyHome(bot, plan);
  if (!status.facilities.crafting_table) throw new Error('工作台缺失，未登记基地');
  throwIfAborted(signal);
  saveHome(bot, {
    blueprintId: plan.id,
    name: plan.name,
    origin: plan.origin,
    rotation: plan.rotation,
    footprint: plan.footprint,
    bounds: plan.bounds,
    doorPos: { x: plan.doorPos.x, y: plan.doorPos.y, z: plan.doorPos.z },
    outsidePos: { x: plan.outsidePos.x, y: plan.outsidePos.y, z: plan.outsidePos.z },
    insidePos: { x: plan.insidePos.x, y: plan.insidePos.y, z: plan.insidePos.z },
    slots: plan.slots,
  });

  return (
    `安全屋「${plan.name}」已建好并记入基地账本！坐标 ${formatPosition(plan.origin)}（门 ${formatPosition(plan.doorPos)}）。` +
    `结构核对：${plan.blocks.length}/${plan.blocks.length} 块；已装设施：${placedFurniture.join('、') || '无'}。` +
    `${formatFacilityChecklist(status.facilities)}`
  );
}

// ============================================================
// 3. furnishHome：按预留槽位幂等添置家具（支持 auto 或单选）
// ============================================================

/**
 * 为已建好的安全屋添置/完善家具（幂等：已有则跳过，绝不重复浪费材料，也不强拆玩家方块）
 * @param {object} ctx
 * @param {object} [opts]
 * @param {'auto'|'door'|'crafting_table'|'furnace'|'chest'|'bed'|'torch'} [opts.item='auto']
 * @param {boolean} [opts.autoGather=false] 缺材料时是否自动外出采集/合成
 */
export async function furnishHome(ctx, { item = 'auto', autoGather = false, reposition = true } = {}) {
  const { bot, signal } = ctx;
  const home = loadHome(bot);
  if (!home) throw new Error('还没有建好安全屋，请先运行 build_shelter 建造安全屋');

  // 先走到安全屋门口，确保目标区块加载且手够得着
  ctx.log(`前往安全屋 ${formatPosition(home.doorPos)} 检查并添置家具...`);
  await moveIntoHomeArea(ctx, home, true);

  const itemsToCheck =
    item === 'auto' ? ['door', 'crafting_table', 'furnace', 'chest', 'bed', 'torch'] : [item];
  const added = [];
  const relocated = [];
  const skipped = [];
  const missing = [];

  if (reposition) {
    const fixed = await relocateAndCleanInterior(ctx, home, {
      onlyKinds: item === 'auto' ? null : [item],
    });
    if (fixed.relocated.length) relocated.push(...fixed.relocated);
  }

  for (const kind of itemsToCheck) {
    throwIfAborted(signal);
    const status = inspectHomeStatus(bot, home);
    const fac = status.facilities;

    // 幂等检查：单件类已有即跳过；箱子/火把看容量
    if (kind === 'door' && fac.door) {
      skipped.push('木门（已有）');
      continue;
    }
    if (kind === 'crafting_table' && fac.crafting_table) {
      skipped.push('工作台（已有）');
      continue;
    }
    if (kind === 'furnace' && fac.furnace) {
      skipped.push('熔炉（屋内已有）');
      continue;
    }
    if (kind === 'bed' && fac.bed) {
      skipped.push('床（屋内已有）');
      continue;
    }
    if (kind === 'chest' && fac.chestCount >= Math.max(1, fac.chestCapacity)) {
      skipped.push(`箱子（已满 ${fac.chestCount}/${fac.chestCapacity}）`);
      continue;
    }
    if (kind === 'torch' && fac.torchCount >= Math.max(1, fac.torchCapacity)) {
      skipped.push(`火把（已有 ${fac.torchCount} 根）`);
      continue;
    }

    // 尝试准备对应物品（优先背包现成 → 顺手用现有材料合成 → 若 autoGather=true 则外出获取）
    const invItem = await prepareFurnitureItem(ctx, kind, { autoGather });
    if (!invItem) {
      missing.push(furnitureZh(kind));
      continue;
    }

    // 回到安全屋内并精准摆放到预留槽位（若槽位有泥土/圆石等普通干扰方块，先清掉再放）
    await moveIntoHomeArea(ctx, home, true);
    const ok = await placeFurnitureInHome(ctx, home, kind, invItem, { clearInterference: true });
    if (ok) added.push(furnitureZh(kind));
    else missing.push(`${furnitureZh(kind)}(槽位被占或放置失败)`);
  }

  const finalStatus = inspectHomeStatus(bot, home);
  const parts = [];
  if (relocated.length) parts.push(`归位：${relocated.join('、')}`);
  if (added.length) parts.push(`本次新增：${added.join('、')}`);
  if (skipped.length) parts.push(`已有跳过：${skipped.join('、')}`);
  if (missing.length) parts.push(`暂缺材料/未放：${missing.join('、')}`);
  if (missing.length) return {status:added.length?'partial':'failed',reason:'FURNITURE_INCOMPLETE',message:parts.join('；'),missing_items:missing,can_resume:true};
  return `${parts.join('；') || '无变更'}。${formatFacilityChecklist(finalStatus.facilities)}`;
}

// ============================================================
// 4. goHome：返回安全屋 → 开门 → 进屋 → 关门 → 双重核对
// ============================================================

/**
 * 返回安全屋并关门核对（可选晚上直接睡觉）
 * @param {object} ctx
 * @param {object} [opts]
 * @param {boolean} [opts.sleep=false] 晚上且屋里有床时是否顺便睡到天亮
 */
export async function goHome(ctx, { sleep: wantSleep = false, home: explicitHome = null } = {}) {
  const { bot, signal } = ctx;
  const home = explicitHome ?? loadHome(bot);
  if (!home) throw new Error('还没有记录安全屋，请先运行 build_shelter 建造安全屋');

  const dim = String(bot.game?.dimension ?? '').replace(/^minecraft:/, '');
  if (home.dimension && dim && dim !== home.dimension) {
    throw new Error(`安全屋在 ${home.dimension} 维度，当前在 ${dim}，无法直接走回`);
  }

  if (isInWater(bot)) await escapeWater(ctx);
  await moveIntoHomeArea(ctx, home);
  await closeHatchIfOpen(ctx, home);
  verifyHome(bot, home);

  let sleepMsg = '';
  if (wantSleep && isNight(bot)) {
    const bedBlock = findBedInHome(bot, home);
    if (bedBlock) {
      try {
        ctx.log('已安全回家，天黑了上床睡觉...');
        await bot.sleep(bedBlock);
        const deadline = Date.now() + 8 * 60 * 1000;
        while (bot.isSleeping && Date.now() < deadline) await sleep(1000, signal);
        sleepMsg = !bot.isSleeping && !isNight(bot) ? '；已在安全屋睡到天亮' : '；睡眠中断或超时，未确认天亮';
      } catch (err) {
        if (err.name === 'AbortError') throw err;
        sleepMsg = `；暂时无法入睡（${err.message}）`;
      } finally {
        if (bot.isSleeping) await bot.wake().catch(() => {});
      }
    }
  }

  const status = verifyHome(bot, home);
  return `已安全回到「${home.name}」室内，门已确认关好${sleepMsg}。${formatFacilityChecklist(status.facilities)}`;
}

// ============================================================
// 内部辅助函数：备料、放方块、装门、放家具、核对
// ============================================================

export function resolveMaterialOrder(material) {
  if (material === 'planks') return [...MATERIAL_GROUPS.planks, ...MATERIAL_GROUPS.cobblestone, ...MATERIAL_GROUPS.dirt];
  if (material === 'cobblestone') return [...MATERIAL_GROUPS.cobblestone, ...MATERIAL_GROUPS.dirt, ...MATERIAL_GROUPS.planks];
  if (material === 'dirt') return [...MATERIAL_GROUPS.dirt, ...MATERIAL_GROUPS.cobblestone, ...MATERIAL_GROUPS.planks];
  // 默认优先级：多余木板 → 圆石 → 泥土
  return [...MATERIAL_GROUPS.planks, ...MATERIAL_GROUPS.cobblestone, ...MATERIAL_GROUPS.dirt];
}

export function pickBuildMaterial(bot, order) {
  for (const name of order) {
    const found = bot.inventory.items().find((i) => i.name === name);
    if (found) return found;
  }
  return null;
}

function countBuildMaterials(bot, order) {
  const set = new Set(order);
  return bot.inventory
    .items()
    .filter((i) => set.has(i.name))
    .reduce((sum, i) => sum + i.count, 0);
}

/** 优先级 1：先锁定木头确保拥有「工作台 + 木门」（共 10 木板 ≈ 3 原木） */
async function ensureCoreWoodItems(ctx, { autoGather }) {
  const { bot } = ctx;
  const hasDoor = () => bot.inventory.items().some((i) => ALL_DOORS.includes(i.name));
  const hasTable = () => countItem(bot, 'crafting_table') > 0;

  if (hasDoor() && hasTable()) return;

  // 先把现有原木按需合成木板（只转足够做工作台+门的量）
  const needPlanks = (hasTable() ? 0 : 4) + (hasDoor() ? 0 : 6);
  const currentPlanks = () =>
    bot.inventory.items().filter((i) => i.name.endsWith('_planks')).reduce((s, i) => s + i.count, 0);

  await convertLogsToPlanks(ctx, needPlanks);

  if (currentPlanks() < needPlanks) {
    if (!autoGather) {
      throw new Error(`木头不够：优先制作工作台和木门至少需要 ${needPlanks} 块木板（约 3 块原木），目前只有 ${currentPlanks()} 块木板`);
    }
    ctx.log('木头不足，先去砍 1 棵树专门做工作台和木门');
    await chopTrees(ctx, { trees: 1, allowScaffold: false, clearLeaves: false, replant: false });
    await convertLogsToPlanks(ctx, needPlanks);
  }

  // 先合成工作台（2×2 手工合成，不需要工作台）
  if (!hasTable()) {
    await tryCraftWithExisting(ctx, 'crafting_table', 1, false);
  }

  // 再合成木门（需要工作台：如果附近没有，临时放出来合成完再收回，或者借助已有工作台）
  if (!hasDoor()) {
    const planksItem = bot.inventory.items().find((i) => i.name.endsWith('_planks') && i.count >= 6);
    if (!planksItem) throw new Error('合成木门需要 6 块同种木板，目前数量不足');
    const doorName = planksItem.name.replace(/_planks$/, '_door');
    await craftDoorWithTempTable(ctx, doorName);
  }
  throwIfAborted(ctx.signal);
  if (!hasTable() || !hasDoor()) throw new Error('工作台或木门未成功入包，暂不施工');
}

/** 将原木转为木板直到背包木板 >= targetPlanks */
async function convertLogsToPlanks(ctx, targetPlanks) {
  const { bot, signal } = ctx;
  const countPlanks = () =>
    bot.inventory.items().filter((i) => i.name.endsWith('_planks')).reduce((s, i) => s + i.count, 0);

  while (countPlanks() < targetPlanks) {
    const logItem = bot.inventory.items().find((i) => i.name.endsWith('_log') && !i.name.startsWith('stripped_'));
    if (!logItem) break;
    const planksName = logItem.name.replace(/_log$/, '_planks');
    const planksId = bot.registry.itemsByName[planksName]?.id;
    if (!planksId) break;
    const neededCrafts = Math.min(logItem.count, Math.ceil((targetPlanks - countPlanks()) / 4));
    await craftVerified(bot, planksName, () => bot.recipesFor(planksId, null, 1, null)[0], neededCrafts, null, signal);
  }
}

/** 合成木门：若身边 4 格内已有工作台直接用；否则把刚做的工作台临时放脚边合成完再挖回背包带进屋 */
async function craftDoorWithTempTable(ctx, doorName) {
  const { bot, signal } = ctx;
  const tableId = bot.registry.blocksByName.crafting_table.id;
  let tableBlock = bot.findBlock({ matching: tableId, maxDistance: 4 });
  let placedTempPos = null;

  if (!tableBlock) {
    const tableItem = bot.inventory.items().find((i) => i.name === 'crafting_table');
    if (!tableItem) throw new Error('合成木门需要工作台');
    const feet = bot.entity.position.floored();
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1]]) {
      const pos = feet.offset(dx, 0, dz);
      const here = bot.blockAt(pos);
      const below = bot.blockAt(pos.offset(0, -1, 0));
      if (here?.boundingBox === 'empty' && below?.boundingBox === 'block') {
        if (await placeBlockAt(ctx, pos, tableItem)) {
          placedTempPos = pos;
          tableBlock = bot.blockAt(pos);
          break;
        }
      }
    }
  }
  if (!tableBlock) throw new Error('身边找不到能临时放工作台的空地来合成木门');

  try {
    const doorId = bot.registry.itemsByName[doorName]?.id;
    await craftVerified(bot, doorName, () => bot.recipesFor(doorId, null, 1, tableBlock)[0], 1, tableBlock, signal);
  } finally {
    // 把临时工作台收回背包，一会儿摆进安全屋里的预留 T 位
    if (placedTempPos) {
      const b = bot.blockAt(placedTempPos);
      if (b?.name === 'crafting_table') {
        await digWithTimeout(bot, b, 8000).catch(() => {});
        await collectDrops(ctx, placedTempPos, 4).catch(() => {});
      }
    }
  }
}

/** 优先级 2：检查结构方块数量；先用背包里多余原木转木板，仍不够则到屋子 8 格外挖泥土补足 */
async function ensureStructureMaterials(ctx, plan, needed, materialOrder, { autoGather }) {
  const { bot } = ctx;
  // 如果木头有富余，把原木转木板供砌墙使用
  if (countBuildMaterials(bot, materialOrder) < needed) {
    await convertLogsToPlanks(ctx, needed);
  }
  const have = countBuildMaterials(bot, materialOrder);
  if (have >= needed) return;

  const short = needed - have;
  if (!autoGather) {
    throw new Error(`建筑结构方块不够：需要 ${needed} 块，背包只有 ${have} 块（木板/圆石/泥土），还缺 ${short} 块`);
  }

  ctx.log(`墙体/屋顶方块还差 ${short} 块，去安全屋 8 格外空地挖泥土补齐`);
  await digNearbyDirt(ctx, plan.origin, short + 4);
  const actual = countBuildMaterials(bot, materialOrder);
  if (actual < needed) throw new Error(`采集后结构材料仍不足：${actual}/${needed}，暂不施工`);
}

/** 在距离安全屋 8~20 格的空地快速挖地表泥土（不破坏安全屋地基） */
export async function digNearbyDirt(ctx, shelterOrigin, amount, exclude = ctx.shelterArea ?? (() => false)) {
  const { bot, signal } = ctx;
  const dirtIds = ['dirt', 'grass_block'].map((n) => bot.registry.blocksByName[n]?.id).filter(Boolean);
  const originVec = toVec3(shelterOrigin);
  let dug = 0;

  const positions = bot
    .findBlocks({
      matching: dirtIds, point: originVec, maxDistance: 24, count: 160,
      useExtraInfo: ({ position: p }) => {
        const distance = Math.hypot(p.x - originVec.x, p.z - originVec.z);
        return !exclude(p) && distance >= 8 && distance <= 20 && SOFT_GROUND_COVER.has(bot.blockAt(p.offset(0, 1, 0))?.name);
      },
    })
    .sort((a, b) => bot.entity.position.distanceTo(a) - bot.entity.position.distanceTo(b));

  for (const pos of positions) {
    if (dug >= amount) break;
    throwIfAborted(signal);
    const b = bot.blockAt(pos);
    if (!b || !['dirt', 'grass_block'].includes(b.name)) continue;
    try {
      await goTo(bot, new goals.GoalNear(pos.x, pos.y, pos.z, 3), { signal, timeoutMs: 12000 });
      bot.pathfinder.setGoal(null);
      const tool = bot.pathfinder.bestHarvestTool(b);
      if (tool) await bot.equip(tool, 'hand').catch(() => {});
      throwIfAborted(signal);
      const feet=bot.entity.position;
      if (exclude(pos) || bot.blockAt(pos)?.name!==b.name || !solid(bot.blockAt(pos.offset(0,-1,0))) ||
          (Math.abs(feet.x-pos.x-0.5)<0.81 && Math.abs(feet.z-pos.z-0.5)<0.81)) continue;
      checkDig(q=>bot.blockAt(q),pos);
      await digWithTimeout(bot, b, 6000);
      dug += 1;
      if (dug % 8 === 0) await collectDrops(ctx, pos, 5).catch(() => {});
    } catch (err) {
      if (err.name === 'AbortError') throw err;
    }
  }
  await collectDrops(ctx, bot.entity.position, 6).catch(() => {});
}

/** 清理单个方块（杂草/小土包） */
async function clearBlockAt(ctx, pos) {
  const { bot, signal } = ctx;
  const b = bot.blockAt(pos);
  if (!b || b.name === 'air' || b.name === 'cave_air' || b.name === 'void_air') return;
  try {
    if (bot.entity.position.distanceTo(pos.offset(0.5, 0.5, 0.5)) > 4.2) {
      await goTo(bot, new goals.GoalNear(pos.x, pos.y, pos.z, 3), { signal, timeoutMs: 10000 });
      bot.pathfinder.setGoal(null);
    }
    const tool = bot.pathfinder?.bestHarvestTool?.(b);
    if (tool) await bot.equip(tool, 'hand').catch(() => {});
    await digWithTimeout(bot, b, 8000);
  } catch (err) {
    if (err.name === 'AbortError') throw err;
  }
}

/** 在指定世界坐标放置一块方块（自动走近/避让自身碰撞箱/寻找相邻参考面） */
export async function placeBlockAt(ctx, targetPos, item, label = '整地/设施', onlyAir = false) {
  const { bot, signal } = ctx;
  const cur = bot.blockAt(targetPos);
  if (onlyAir && !air(cur)) return false;
  if (cur && cur.boundingBox === 'block') return true;

  // 若目标格有草/野花，先清理
  if (cur && cur.name !== 'air' && cur.name !== 'cave_air' && cur.name !== 'void_air') {
    await clearBlockAt(ctx, targetPos);
  }

  // 找一个紧邻的实心参考方块
  let ref = null;
  let face = null;
  for (const dir of FACE_DIRS) {
    const nb = bot.blockAt(targetPos.plus(dir));
    const interactive = nb && /chest|barrel|table|furnace|hopper|dispenser|dropper|shulker|smoker|crafter|door|bed/.test(nb.name);
    if (onlyAir && (!solid(nb) || interactive)) continue;
    if (item.name === 'torch' && interactive) continue;
    if (nb && nb.boundingBox === 'block') {
      ref = nb;
      face = dir.scaled(-1);
      break;
    }
  }
  function report(ok, reason) {
    if (config.shelterDebug) {
      const pos = bot.entity.position;
      const feet = [pos.x, pos.y, pos.z].map(n => n.toFixed(2)).join(',');
      const click = ref?.position.offset(0.5 + face.x / 2, 0.5 + face.y / 2, 0.5 + face.z / 2);
      const details = ref
        ? `参考=${ref.name}${formatPosition(ref.position)} 面=${face} 眼到点击面=${pos.offset(0, bot.entity.eyeHeight ?? 1.62, 0).distanceTo(click).toFixed(2)}格`
        : '邻格(下,+X,-X,+Z,-Z,上)=' + FACE_DIRS.map(dir => bot.blockAt(targetPos.plus(dir))?.name ?? '未加载').join('/');
      const log = ok ? debug.info : debug.warn;
      log(`${label} ${reason} 目标=${formatPosition(targetPos)} 站位=(${feet}) 落地=${bot.entity.onGround} 材料=${item.name} ${details} 实际=${bot.blockAt(targetPos)?.name ?? '未加载'}`);
    }
    return ok;
  }
  if (!ref) return report(false, '六面无可用支撑');

  // 如果自己正站在目标格里，先就近挪到旁边安全站位（避免在 3x4 小屋里 GoalInvert 要求退 2 格以上撞墙失败）
  const feet = bot.entity.position.floored();
  const occupies =
    (feet.x === targetPos.x && feet.z === targetPos.z && (feet.y === targetPos.y || feet.y + 1 === targetPos.y)) ||
    bot.entity.position.distanceTo(targetPos.offset(0.5, 0.5, 0.5)) < 1.15;
  if (occupies) {
    const stepCandidates = [];
    for (let dx = -2; dx <= 2; dx++) {
      for (let dz = -2; dz <= 2; dz++) {
        if (dx === 0 && dz === 0) continue;
        const p = new Vec3(feet.x + dx, feet.y, feet.z + dz);
        if (p.x === targetPos.x && p.z === targetPos.z) continue;
        if (p.offset(0.5, 0.5, 0.5).distanceTo(targetPos.offset(0.5, 0.5, 0.5)) < 1.2) continue;
        if (bot.blockAt(p)?.boundingBox !== 'empty' || bot.blockAt(p.offset(0, 1, 0))?.boundingBox !== 'empty') continue;
        if (!solid(bot.blockAt(p.offset(0, -1, 0)))) continue;
        stepCandidates.push(p);
      }
    }
    stepCandidates.sort((a, b) => a.distanceTo(feet) - b.distanceTo(feet));
    const retreatGoal = stepCandidates[0]
      ? new goals.GoalBlock(stepCandidates[0].x, stepCandidates[0].y, stepCandidates[0].z)
      : new goals.GoalInvert(new goals.GoalNear(targetPos.x, targetPos.y, targetPos.z, 2));
    await goTo(bot, retreatGoal, {
      signal,
      timeoutMs: 6000,
    }).catch(err => {
      if (err.name === 'AbortError') throw err;
      report(false, '避让寻路失败，重新检查站位：' + err.message);
    });
    bot.pathfinder.setGoal(null);
  }

  // 按眼睛到点击面的实际臂长判断，避免手明明够得着高处（如地下室顶圈 y=65）却因脚底距离 >4.2 强行寻路失败
  const eyePos = bot.entity.position.offset(0, bot.entity.height ?? 1.62, 0);
  const clickPoint = ref.position.offset(0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5);
  if (eyePos.distanceTo(clickPoint) > 4.2) {
    try {
      await goTo(bot, new goals.GoalNear(targetPos.x, targetPos.y, targetPos.z, 3), { signal, timeoutMs: 12000 });
      bot.pathfinder.setGoal(null);
      bot.clearControlStates();
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      return report(false, '走近失败：' + err.message);
    }
  }

  // 再次确认没有压到自己
  const curFeet = bot.entity.position.floored();
  if (curFeet.x === targetPos.x && curFeet.z === targetPos.z && (curFeet.y === targetPos.y || curFeet.y + 1 === targetPos.y)) {
    return report(false, '身体占用目标格');
  }

  let stage = '装备';
  try {
    const freshItem = bot.inventory.items().find((i) => i.name === item.name);
    if (!freshItem) return report(false, '背包缺料');
    await bot.equip(freshItem, 'hand');
    stage = '瞄准';
    await bot.lookAt(ref.position.offset(0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5), true);
    await sleep(60, signal);
    if (onlyAir && (!air(bot.blockAt(targetPos)) || bot.blockAt(ref.position)?.name !== ref.name)) return false;
    stage = '放置';
    await bot.placeBlock(ref, face);
    await sleep(80, signal);
    const afterBlock = bot.blockAt(targetPos);
    const placed = item.name === 'torch'
      ? (afterBlock?.name === 'torch' || afterBlock?.name === 'wall_torch')
      : afterBlock?.boundingBox === 'block';
    return report(placed, placed ? '放置成功' : '放置后未检测到目标方块');
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    return report(false, stage + '异常：' + err.message);
  }
}

/** 装木门：站到门外朝门口地面顶面放门并核对出现 */
export async function installDoor(ctx, doorPos, outsidePos, insidePos, onlyAir = false) {
  const { bot, signal } = ctx;
  const existing = bot.blockAt(doorPos);
  if (existing?.name.endsWith('_door')) return true;

  const doorItem = bot.inventory.items().find((i) => ALL_DOORS.includes(i.name));
  if (!doorItem) return false;

  // 先确保门洞两格都是空的
  if (!onlyAir) {
    await clearBlockAt(ctx, doorPos);
    await clearBlockAt(ctx, doorPos.offset(0, 1, 0));
  }

  await approachEntrance(ctx, outsidePos);

  const below = bot.blockAt(doorPos.offset(0, -1, 0));
  if (!below || below.boundingBox !== 'block') return false;

  try {
    await bot.equip(doorItem, 'hand');
    // 朝向屋内方向看门槛地面，让门贴合门框
    await bot.lookAt(insidePos.offset(0.5, 0.2, 0.5), true);
    await sleep(100, signal);
    if (onlyAir && (!air(bot.blockAt(doorPos)) || !air(bot.blockAt(doorPos.offset(0,1,0))) ||
        bot.blockAt(below.position)?.name !== below.name)) return false;
    await bot.placeBlock(below, new Vec3(0, 1, 0));
    await sleep(300, signal);
    return Boolean(bot.blockAt(doorPos)?.name.endsWith('_door'));
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    return false;
  }
}

/** 建房时顺手把背包里现成已有的熔炉/箱子/火把/床摆到预留槽位（缺就不等） */
async function placeReadyExtras(ctx, plan) {
  const { bot } = ctx;
  const placed = [];
  const fakeHome = { bounds: plan.bounds, doorPos: plan.doorPos, outsidePos: plan.outsidePos, insidePos: plan.insidePos, slots: plan.slots };
  for (const kind of ['furnace', 'chest', 'bed', 'torch']) {
    const invItem = findReadyFurnitureInInventory(bot, kind);
    if (!invItem) continue;
    if (await placeFurnitureInHome(ctx, fakeHome, kind, invItem)) {
      placed.push(furnitureZh(kind));
    }
  }
  return placed;
}

function findReadyFurnitureInInventory(bot, kind) {
  if (kind === 'door') return bot.inventory.items().find((i) => ALL_DOORS.includes(i.name)) ?? null;
  if (kind === 'bed') return bot.inventory.items().find((i) => ALL_BEDS.includes(i.name)) ?? null;
  return bot.inventory.items().find((i) => i.name === kind) ?? null;
}

/** 准备一件家具物品：先找背包现成 → 再试现有材料合成 → autoGather=true 时调用 planner.obtain */
async function prepareFurnitureItem(ctx, kind, { autoGather }) {
  const { bot } = ctx;
  const ready = findReadyFurnitureInInventory(bot, kind);
  if (ready) return ready;

  if (kind === 'crafting_table') {
    await convertLogsToPlanks(ctx, 4);
    if (await tryCraftWithExisting(ctx, 'crafting_table', 1, false)) return findReadyFurnitureInInventory(bot, kind);
  } else if (kind === 'chest') {
    await convertLogsToPlanks(ctx, 8);
    if (await tryCraftWithExisting(ctx, 'chest', 1, true)) return findReadyFurnitureInInventory(bot, kind);
  } else if (kind === 'furnace') {
    if (await tryCraftWithExisting(ctx, 'furnace', 1, true)) return findReadyFurnitureInInventory(bot, kind);
  } else if (kind === 'torch') {
    if (await tryCraftWithExisting(ctx, 'torch', 4, false)) return findReadyFurnitureInInventory(bot, kind);
  } else if (kind === 'door') {
    await convertLogsToPlanks(ctx, 6);
    const p = bot.inventory.items().find((i) => i.name.endsWith('_planks') && i.count >= 6);
    if (p && (await tryCraftWithExisting(ctx, p.name.replace(/_planks$/, '_door'), 1, true))) {
      return findReadyFurnitureInInventory(bot, kind);
    }
  } else if (kind === 'bed') {
    await convertLogsToPlanks(ctx, 3);
    // 任意同色羊毛 ≥ 3 块即可做对应颜色的床（不再死磕白羊毛）
    const wool = findMatchingWoolForBed(bot);
    if (wool && (await tryCraftWithExisting(ctx, wool.name.replace(/_wool$/, '_bed'), 1, true))) {
      return findReadyFurnitureInInventory(bot, kind);
    }
  }

  if (!autoGather) return null;

  // 专门针对床：打任意颜色的羊，只要凑齐任意一种同色羊毛 3 块立刻停手合成对应颜色的床
  if (kind === 'bed') {
    try {
      await leaveHomeIfInside(ctx).catch((err) => {
        if (err.name === 'AbortError' || err.reason === 'EXIT_BLOCKED' || err.reason === 'HOME_UNSAFE') throw err;
      });
      let explores = 0;
      while (!findMatchingWoolForBed(bot)) {
        throwIfAborted(ctx.signal);
        const sheep = findNearestEntity(bot, ['sheep'], 64);
        if (!sheep) {
          if (explores++ >= 4) break;
          await explore(ctx, 32);
          continue;
        }
        const where = await attackUntilDead(ctx, sheep, 30000);
        await collectDrops(ctx, where, 5);
      }
      const wool = findMatchingWoolForBed(bot);
      if (wool) {
        await convertLogsToPlanks(ctx, 3);
        const bedName = wool.name.replace(/_wool$/, '_bed');
        if (await tryCraftWithExisting(ctx, bedName, 1, true)) return findReadyFurnitureInInventory(bot, kind);
        await ctx.obtain(bedName, 1);
      }
      return findReadyFurnitureInInventory(bot, kind);
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      ctx.log(`自动获取床失败：${err.message}`);
      return null;
    }
  }

  // 允许自动外出采集时，复用 planner.obtain 获取对应物品
  const targetName = kind === 'door' ? 'oak_door' : kind;
  try {
    await ctx.obtain(targetName, 1);
    return findReadyFurnitureInInventory(bot, kind);
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    ctx.log(`自动获取 ${targetName} 失败：${err.message}`);
    return null;
  }
}

/** 找出背包里数量 ≥ 3 的任意同色羊毛（支持 16 色羊毛直接做床） */
function findMatchingWoolForBed(bot) {
  const counts = new Map();
  for (const item of bot.inventory.items()) {
    if (!item.name.endsWith('_wool')) continue;
    counts.set(item.name, (counts.get(item.name) ?? 0) + item.count);
  }
  for (const [name, total] of counts) {
    if (total >= 3) return { name, count: total };
  }
  return null;
}

/** 仅用背包现有材料尝试合成（需要工作台时自动走近 12 格内的工作台） */
export async function tryCraftWithExisting(ctx, itemName, count, needsTable) {
  const { bot, signal } = ctx;
  const itemId = bot.registry.itemsByName[itemName]?.id;
  if (!itemId) return false;
  let table = null;
  if (needsTable) {
    const tableId = bot.registry.blocksByName.crafting_table.id;
    table = bot.findBlock({ matching: tableId, maxDistance: 12 });
    if (!table) return false;
    if (table.position.distanceTo(bot.entity.position) > 3.5) {
      await goTo(bot, new goals.GoalNear(table.position.x, table.position.y, table.position.z, 2), { signal, timeoutMs: 12000 }).catch(() => {});
      bot.pathfinder.setGoal(null);
    }
  }
  const recipe = bot.recipesFor(itemId, null, 1, table)[0];
  if (!recipe) return false;
  const times = Math.max(1, Math.ceil(count / recipe.result.count));
  try {
    await craftVerified(bot, itemName, () => bot.recipesFor(itemId, null, 1, table)[0], times, table, signal);
    return true;
  } catch {
    return false;
  }
}

const PROTECTED_INDOOR_BLOCKS = new Set([
  'bedrock', 'obsidian', 'crying_obsidian', 'reinforced_deepslate', 'spawner',
  'beacon', 'enchanting_table', 'ender_chest', 'chest', 'trapped_chest', 'barrel',
  'furnace', 'blast_furnace', 'smoker', 'crafting_table', 'anvil', 'chipped_anvil',
  'damaged_anvil', 'respawn_anchor', 'lodestone', 'hopper', 'dispenser', 'dropper',
  'crafter', 'brewing_stand', 'jukebox', 'lectern', 'shulker_box', 'ladder',
]);

/** 判断方块是否为可安全打碎清理的普通干扰方块（绝不碰箱子、熔炉、门、梯子、井盖及危险流体） */
export function isSafeInterferenceBlock(block) {
  if (!block?.name || air(block)) return false;
  if (block.getProperties?.().waterlogged) return false;
  if (/^(water|lava|fire|soul_fire|powder_snow|bubble_column|wither_rose|magma_block|campfire|soul_campfire)$/.test(block.name)) {
    return false;
  }
  if (
    PROTECTED_INDOOR_BLOCKS.has(block.name) ||
    block.name.endsWith('_bed') ||
    block.name.endsWith('_door') ||
    block.name.endsWith('_trapdoor') ||
    block.name.endsWith('_shulker_box')
  ) {
    return false;
  }
  return true;
}

/** 扫描室内包围盒中的乱搭干扰方块（如垫脚遗留的圆石/泥土）以及摆错位置的床、工作台 */
export function scanInteriorIssues(bot, home) {
  const interferences = [];
  const misplacedBeds = [];
  const misplacedTables = [];
  if (!home?.bounds) return { interferences, misplacedBeds, misplacedTables, total: 0 };

  const { min, max } = home.bounds;
  const bedSlot = home.slots?.bed?.[0];
  const expectedBed = bedSlot
    ? new Set([`${bedSlot.foot.x},${bedSlot.foot.y},${bedSlot.foot.z}`, `${bedSlot.head.x},${bedSlot.head.y},${bedSlot.head.z}`])
    : new Set();
  const bedProper = Boolean(
    bedSlot &&
    bot.blockAt(toVec3(bedSlot.foot))?.name.endsWith('_bed') &&
    bot.blockAt(toVec3(bedSlot.head))?.name.endsWith('_bed'),
  );
  const expectedTables = new Set((home.slots?.crafting_table ?? []).map((p) => `${p.x},${p.y},${p.z}`));
  const tableProper = (home.slots?.crafting_table ?? []).some((p) => bot.blockAt(toVec3(p))?.name === 'crafting_table');

  for (let y = min.y; y <= max.y; y++) {
    for (let x = min.x; x <= max.x; x++) {
      for (let z = min.z; z <= max.z; z++) {
        const pos = new Vec3(x, y, z);
        const b = bot.blockAt(pos);
        if (!b || air(b)) continue;
        const k = `${x},${y},${z}`;
        if (b.name.endsWith('_bed')) {
          if (!bedProper || !expectedBed.has(k)) misplacedBeds.push(pos);
          continue;
        }
        if (b.name === 'crafting_table') {
          if (!tableProper && !expectedTables.has(k)) misplacedTables.push(pos);
          continue;
        }
        // 室内已有的火把保留照明，除非后续在放地板家具时与目标槽位直接冲突
        if (b.name === 'torch' || b.name === 'wall_torch') continue;
        if (isSafeInterferenceBlock(b)) interferences.push(pos);
      }
    }
  }

  const total = interferences.length + (misplacedBeds.length > 0 ? 1 : 0) + misplacedTables.length;
  return { interferences, misplacedBeds, misplacedTables, total };
}

async function digAndCollectIndoor(ctx, pos) {
  const { bot } = ctx;
  const cur = bot.blockAt(pos);
  if (!cur || air(cur)) return;
  await clearBlockAt(ctx, pos);
  if (bot.entities && Object.values(bot.entities).some((e) => e?.name === 'item' && e.position?.distanceTo(pos) <= 4)) {
    await collectDrops(ctx, pos, 4).catch(() => {});
  }
}

/** 清理室内干扰杂物，并将摆歪的床、工作台拆回后按蓝图靠墙槽位重新归位 */
export async function relocateAndCleanInterior(ctx, home, { onlyKinds = null } = {}) {
  const { bot } = ctx;
  const issues = scanInteriorIssues(bot, home);
  let cleared = 0;
  const relocated = [];

  if (!onlyKinds) {
    for (const pos of issues.interferences) {
      if (!air(bot.blockAt(pos)) && isSafeInterferenceBlock(bot.blockAt(pos))) {
        ctx.log(`清理屋内干扰方块：${bot.blockAt(pos).name} ${formatPosition(pos)}`);
        await digAndCollectIndoor(ctx, pos);
        if (air(bot.blockAt(pos))) cleared++;
      }
    }
  }

  if ((!onlyKinds || onlyKinds.includes('bed')) && issues.misplacedBeds.length > 0) {
    const bedColorName = bot.blockAt(issues.misplacedBeds[0])?.name;
    for (const pos of issues.misplacedBeds) {
      if (bot.blockAt(pos)?.name.endsWith('_bed')) {
        ctx.log(`拆起位置不对的床：${formatPosition(pos)}`);
        await digAndCollectIndoor(ctx, pos);
      }
    }
    const bedItem =
      bot.inventory.items().find((i) => i.name === bedColorName) ??
      bot.inventory.items().find((i) => ALL_BEDS.includes(i.name));
    if (bedItem && (await placeFurnitureInHome(ctx, home, 'bed', bedItem, { clearInterference: true }))) {
      ctx.log('已将床归位到蓝图靠墙槽位');
      relocated.push('床');
    }
  }

  if ((!onlyKinds || onlyKinds.includes('crafting_table')) && issues.misplacedTables.length > 0) {
    for (const pos of issues.misplacedTables) {
      if (bot.blockAt(pos)?.name === 'crafting_table') {
        ctx.log(`拆起位置不对的工作台：${formatPosition(pos)}`);
        await digAndCollectIndoor(ctx, pos);
      }
    }
    const tableItem = bot.inventory.items().find((i) => i.name === 'crafting_table');
    if (tableItem && (await placeFurnitureInHome(ctx, home, 'crafting_table', tableItem, { clearInterference: true }))) {
      ctx.log('已将工作台归位到蓝图槽位');
      relocated.push('工作台');
    }
  }

  return { cleared, relocated };
}

/** 顺手把背包里现成已有的缺失家具补齐到蓝图槽位（槽位若有干扰杂物先打碎再放） */
export async function placeReadyHomeFurniture(ctx, home) {
  const { bot } = ctx;
  const placed = [];
  for (const kind of ['crafting_table', 'bed', 'furnace', 'chest', 'torch']) {
    const fac = inspectHomeStatus(bot, home).facilities;
    if (kind === 'crafting_table' && fac.crafting_table) continue;
    if (kind === 'bed' && fac.bed) continue;
    if (kind === 'furnace' && fac.furnace) continue;
    if (kind === 'chest' && fac.chestCount >= Math.max(1, fac.chestCapacity)) continue;
    if (kind === 'torch' && fac.torchCount >= Math.max(1, fac.torchCapacity)) continue;
    const invItem = findReadyFurnitureInInventory(bot, kind);
    if (!invItem) continue;
    if (await placeFurnitureInHome(ctx, home, kind, invItem, { clearInterference: true })) {
      placed.push(furnitureZh(kind));
    }
  }
  return placed;
}

/** 把指定家具精准摆到安全屋预留槽位（clearInterference=true 时先打碎槽位上的普通干扰方块再放置） */
export async function placeFurnitureInHome(ctx, home, kind, item, { clearInterference = false } = {}) {
  const { bot, signal } = ctx;

  if (kind === 'door') {
    return installDoor(ctx, toVec3(home.doorPos), toVec3(home.outsidePos), toVec3(home.insidePos));
  }

  if (kind === 'bed') {
    const bedSlot = home.slots?.bed?.[0];
    if (!bedSlot) return false;
    const foot = toVec3(bedSlot.foot);
    const head = toVec3(bedSlot.head);
    if (clearInterference) {
      for (const p of [foot, head]) {
        const cur = bot.blockAt(p);
        if (cur && !air(cur) && isSafeInterferenceBlock(cur)) {
          await digAndCollectIndoor(ctx, p);
        }
      }
    }
    const fBlock = bot.blockAt(foot);
    const hBlock = bot.blockAt(head);
    const below = bot.blockAt(foot.offset(0, -1, 0));
    if (!fBlock || fBlock.boundingBox !== 'empty' || !hBlock || hBlock.boundingBox !== 'empty' || below?.boundingBox !== 'block') {
      return false;
    }
    try {
      // 避开床头床尾两格选一个够得着的室内站位，避免自己的碰撞箱挡住放床
      let stand = null;
      if (home.bounds) {
        const { min, max } = home.bounds;
        const candidates = [];
        for (let x = min.x; x <= max.x; x++) {
          for (let z = min.z; z <= max.z; z++) {
            const p = new Vec3(x, min.y, z);
            if (p.equals(foot) || p.equals(head)) continue;
            if (bot.blockAt(p)?.boundingBox !== 'empty' || bot.blockAt(p.offset(0, 1, 0))?.boundingBox !== 'empty') continue;
            if (!solid(bot.blockAt(p.offset(0, -1, 0)))) continue;
            const d = p.distanceTo(foot);
            if (d >= 1 && d <= 3.5) candidates.push(p);
          }
        }
        candidates.sort((a, b) => a.distanceTo(foot) - b.distanceTo(foot));
        stand = candidates[0] ?? null;
      }
      if (stand && !bot.entity.position.floored().equals(stand)) {
        await goTo(bot, new goals.GoalBlock(stand.x, stand.y, stand.z), { signal, timeoutMs: 12000 }).catch(() => {});
      } else if (bot.entity.position.floored().equals(foot) || bot.entity.position.floored().equals(head)) {
        await goTo(bot, new goals.GoalNear(foot.x, foot.y, foot.z, 2), { signal, timeoutMs: 12000 }).catch(() => {});
      }
      bot.pathfinder.setGoal(null);
      await bot.equip(item, 'hand');
      // 严格锁定朝向为 foot -> head，并用 forceLook:'ignore' 防止 placeBlock 把视线转回脚下覆盖床的朝向
      const yaw = Math.atan2(-(head.x - foot.x), -(head.z - foot.z));
      await bot.look?.(yaw, 0.25, true);
      await sleep(120, signal);
      if (typeof bot._placeBlockWithOptions === 'function') {
        await bot._placeBlockWithOptions(below, new Vec3(0, 1, 0), { forceLook: 'ignore', swingArm: 'right' });
      } else {
        await bot.placeBlock(below, new Vec3(0, 1, 0));
      }
      await sleep(300, signal);
      return Boolean(bot.blockAt(foot)?.name.endsWith('_bed'));
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      return false;
    }
  }

  const slotList = (home.slots?.[kind] ?? []).map(toVec3);
  for (const pos of slotList) {
    let cur = bot.blockAt(pos);
    if (clearInterference && cur && !air(cur) && isSafeInterferenceBlock(cur)) {
      if (!(kind === 'torch' && (cur.name === 'torch' || cur.name === 'wall_torch'))) {
        await digAndCollectIndoor(ctx, pos);
        cur = bot.blockAt(pos);
      }
    }
    if (cur && cur.boundingBox === 'empty') {
      if (await placeBlockAt(ctx, pos, item)) return true;
    }
  }

  // 预留槽位全被占用时：在安全屋内部地面顺位找一个贴墙且不堵门的空位（绝不强拆玩家方块）
  if (home.bounds && kind !== 'torch') {
    const { min, max } = home.bounds;
    const inside = toVec3(home.insidePos);
    for (let x = min.x; x <= max.x; x++) {
      for (let z = min.z; z <= max.z; z++) {
        const pos = new Vec3(x, min.y, z);
        const {a,b} = shaftLayout(home);
        if (pos.equals(inside) || pos.equals(a) || pos.equals(b)) continue; // 别堵住进门落脚点
        const cur = bot.blockAt(pos);
        if (!cur || cur.boundingBox !== 'empty') continue;
        if (await placeBlockAt(ctx, pos, item)) return true;
      }
    }
  }
  return false;
}

function requireStructure(status) {
  for (const [key, label] of [['roofIntact', '屋顶'], ['wallsIntact', '墙体'], ['foundationIntact', '地基']]) {
    if (!status[key]) throw new Error(`${label}${status[key] === false ? '有缺口' : '尚未加载'}，安全验收失败`);
  }
}

/** 若地下室木井盖开着且在臂长内，顺手关上；绝不抛错、绝不阻塞任何业务决策 */
export async function closeHatchIfOpen(ctx, home) {
  try {
    const { bot, signal } = ctx;
    if (!bot?.entity || !home?.basement?.depth) return false;
    const { a } = shaftLayout(home);
    const b = bot.blockAt(a);
    if (!b || !b.name.endsWith('_trapdoor') || /iron|copper/.test(b.name)) return false;
    if (b.getProperties?.().open !== true) return false;
    const eye = bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0);
    if (eye.distanceTo(a.offset(0.5, 0.5, 0.5)) > 4.5) return false;
    await bot.activateBlock(b);
    await sleep(120, signal);
    return bot.blockAt(a)?.getProperties?.().open === false;
  } catch {
    return false;
  }
}

export function verifyHome(bot, home) {
  const status = inspectHomeStatus(bot, home);
  if (!status.inside) throw new Error('未确认进入安全屋');
  requireStructure(status);
  if (!status.doorExists || !status.doorClosed) throw new Error('木门缺失或未关好，无法确认安全');
  return status;
}

export async function approachEntrance(ctx, position) {
  if (ctx.bot.entity.position.floored().equals(position)) return;
  const { bot, signal } = ctx;
  const end = new goals.GoalBlock(position.x, position.y, position.z);
  const goal = new ApproachGoal(bot, { position }, text => ctx.log(text), end);
  const distance = bot.entity.position.distanceTo(position);
  await goTo(bot, goal, { signal, timeoutMs: Math.min(300000, 60000 + distance * 600) });
  if (!goal.final || !end.isEnd(bot.entity.position.floored())) throw new Error('未到达门前');
  bot.pathfinder.setGoal(null);
  bot.clearControlStates();
}

export async function moveIntoHomeArea(ctx, home, allowMissingDoor = false) {
  const { bot, signal } = ctx;
  const door = toVec3(home.doorPos);
  const inside = toVec3(home.insidePos);
  if (!isInsideHome(bot, home)) {
    const outside = toVec3(home.outsidePos);
    const obstacle = findDoorwayObstacle(bot, outside);
    if (obstacle) {
      fail('EXIT_BLOCKED', `门外 ${obstacle.pos} 被方块 ${obstacle.block.name} 堵住了，无法进门`, {
        obstacle: obstacle.pos,
        block: obstacle.block.name,
      });
    }
    try {
      await approachEntrance(ctx, outside);
    } catch (err) {
      // 如果在野外掉进了深坑/低洼处（低于家门 >= 3 格且不在地下室内），允许临时开挖阶梯/垫脚脱困回到家门外
      const feet = bot.entity?.position?.floored?.();
      const inBasement = Boolean(home.basement?.depth && feet && onBasementFloor(home, feet));
      const dropDepth = feet ? outside.y - feet.y : 0;
      const canEscapePit =
        err.name !== 'AbortError' &&
        err.reason !== 'EXIT_BLOCKED' &&
        config.capabilities?.allowDig !== false &&
        !inBasement &&
        dropDepth >= 3 &&
        typeof bot.pathfinder?.setMovements === 'function' &&
        Boolean(bot.version);
      if (!canEscapePit) throw err;
      ctx.log(`陷入低洼/深坑（低于家门 ${dropDepth} 格），尝试挖阶梯或垫脚脱困返回安全屋...`);
      const prevProfile = bot._movementProfile ?? 'safe';
      useMovementProfile(bot, 'free');
      try {
        await goTo(bot, new goals.GoalNear(outside.x, outside.y, outside.z, 2), { signal, timeoutMs: 45000 });
      } finally {
        useMovementProfile(bot, prevProfile);
      }
      await approachEntrance(ctx, outside);
    }
    if (allowMissingDoor && bot.blockAt(door)?.name === 'air') {
      await goTo(bot, new goals.GoalBlock(inside.x, inside.y, inside.z), { signal });
    } else {
      await crossDoor(ctx, home, true);
    }
  } else if (bot.blockAt(door)?.getProperties?.().open === true) {
    await goTo(bot, new goals.GoalBlock(inside.x, inside.y, inside.z), { signal });
    if (!(await ensureDoorState(ctx, door, false))) throw new Error('未能确认关门');
  }
  if (!isInsideHome(bot, home)) throw new Error('没有进入安全屋');
}

function findBedInHome(bot, home) {
  if (!home?.bounds) return null;
  const { min, max } = home.bounds;
  for (let y = min.y; y <= max.y; y++) {
    for (let x = min.x; x <= max.x; x++) {
      for (let z = min.z; z <= max.z; z++) {
        const b = bot.blockAt(new Vec3(x, y, z));
        if (b?.name.endsWith('_bed')) return b;
      }
    }
  }
  return null;
}

function furnitureZh(kind) {
  return {
    door: '木门',
    crafting_table: '工作台',
    furnace: '熔炉',
    chest: '箱子',
    bed: '床',
    torch: '火把',
  }[kind] ?? kind;
}

function formatFacilityChecklist(fac) {
  if (!fac) return '';
  return (
    `当前配置：${fac.door ? '✅' : '⬜'}门 ${fac.crafting_table ? '✅' : '⬜'}工作台 ` +
    `${fac.furnace ? '✅' : '⬜'}熔炉 ${fac.chestCount > 0 ? '✅' : '⬜'}箱子(${fac.chestCount}/${fac.chestCapacity}) ` +
    `${fac.bed ? '✅' : '⬜'}床 ${fac.torchCount > 0 ? '✅' : '⬜'}火把(${fac.torchCount}/${fac.torchCapacity})`
  );
}
