// 农场基本盘与可扩展庄园动作注册表（共 9 个高内聚技能）
import { createLogger } from '../logger.js';
import { useMovementProfile } from './helpers.js';
import {
  buildFarm,
  expandFarm,
  gatherSeeds,
  harvestWheat,
  inspectFarm,
  plantWheat,
  processFood,
  repairFarm,
} from '../autonomy/farm/skills.js';
import { buildOrExpandYard, planEstateLayout } from '../autonomy/estate/yard.js';
import { loadHome } from '../autonomy/homeStore.js';

const log = createLogger('farm');

function runFarmTask({ bot, tasks, player, isWhisper }, { label, freeMove = false }, work) {
  tasks.start({ label, kind: 'farm', owner: player, isWhisper, report: 'always' }, async ({ signal, setProgress, details }) => {
    if (freeMove) useMovementProfile(bot, 'free');
    const ctx = {
      bot,
      signal,
      details,
      state: { unreachable: new Map(), stage: label },
      log(text) {
        log.info(`[${label}] ${text}`);
        setProgress(text);
      },
    };
    try {
      return await work(ctx);
    } finally {
      if (freeMove) useMovementProfile(bot, 'safe');
    }
  });
  return `已开始技能：${label}`;
}

export const farmActions = [
  {
    name: 'gather_seeds',
    requiresDig: true,
    label: '荒野收集小麦种子',
    category: 'farming',
    isAsync: true,
    description: '白天在基地/庄园外围安全割天然野草收集 wheat_seeds（避怪避水、绝不碰农田和建筑），凑够目标（默认 48 颗，即 2 水源麦田 30% 起步量）后返回基地。',
    parameters: {
      type: 'object',
      properties: {
        target_seeds: { type: 'number', minimum: 1, maximum: 256, default: 48, description: '目标种子总数，默认 48' },
        radius: { type: 'number', minimum: 8, maximum: 64, default: 48, description: '搜索半径（格），默认 48' },
      },
      additionalProperties: false,
    },
    run(actionCtx, { target_seeds: targetSeeds = 48, radius = 48 } = {}) {
      return runFarmTask(actionCtx, { label: `收集小麦种子 (${targetSeeds}颗)`, freeMove: false }, (ctx) =>
        gatherSeeds(ctx, { targetSeeds, radius }),
      );
    },
  },
  {
    name: 'build_farm',
    requiresDig: true,
    label: '建造农场基本盘（麦田+石顶避雷粮仓）',
    category: 'farming',
    isAsync: true,
    description:
      '建造可扩展模块化小麦农场（默认 2 水源 160 格，中心 15 级灯笼全夜照明 ≥9，含水半砖防落水）+ 紧邻全围栏石顶避雷粮食存储室（默认 2 大箱 108 格，顶置铜避雷针）。' +
      '生存模式需已有安全屋地下室、水桶与锄头；创造模式可直接快速建好验收。',
    parameters: {
      type: 'object',
      properties: {
        bays: { type: 'number', minimum: 1, maximum: 6, default: 2, description: '水源模块数（每模块 80 格麦田），默认 2（160 格）' },
        strict_bays: { type: 'boolean', default: false, description: '地形放不下多水源时是否禁止自动降级为 1 水源，默认 false' },
        granary_double_chests: { type: 'number', enum: [2, 4, 6, 8], default: 2, description: '粮仓初始大箱数，默认 2' },
        build_yard: { type: 'boolean', default: false, description: '建完后是否顺带围合整个庄园外围栏，默认 false' },
        x: { type: 'number', description: '可选：指定麦田西北角 X' },
        z: { type: 'number', description: '可选：指定麦田西北角 Z' },
        rotation: { type: 'number', enum: [0, 90, 180, 270], description: '可选：朝向角度' },
      },
      additionalProperties: false,
    },
    run(actionCtx, args = {}) {
      const bays = Number(args.bays ?? 2);
      return runFarmTask(actionCtx, { label: `建造农场基本盘 (${bays}水源)`, freeMove: true }, (ctx) =>
        buildFarm(ctx, {
          bays,
          strictBays: Boolean(args.strict_bays),
          granaryDoubleChests: Number(args.granary_double_chests ?? 2),
          buildYard: Boolean(args.build_yard),
          x: Number.isInteger(args.x) ? args.x : null,
          z: Number.isInteger(args.z) ? args.z : null,
          rotation: args.rotation ?? null,
        }),
      );
    },
  },
  {
    name: 'plant_wheat',
    requiresDig: false,
    label: '播种或补种小麦',
    category: 'farming',
    isAsync: true,
    description: '进入麦田播种小麦（开局 30%~40% 种子即可起步，有多少种多少），被踩回泥土的格子自动用锄头重耕，全程平走零跳跃防踩田，种完自动关门并预约 10 分钟后巡检。',
    parameters: {
      type: 'object',
      properties: {
        farm_id: { type: 'number', description: '可选：农场编号，留空使用主农场' },
      },
      additionalProperties: false,
    },
    run(actionCtx, { farm_id: farmId = null } = {}) {
      return runFarmTask(actionCtx, { label: '播种小麦', freeMove: false }, (ctx) =>
        plantWheat(ctx, { farmId }),
      );
    },
  },
  {
    name: 'harvest_wheat',
    requiresDig: true,
    label: '收割成熟小麦并顺手补种入库',
    category: 'farming',
    isAsync: true,
    description:
      '按已种小麦成熟率收割（常规 ≥80% 开割，口粮低储备 ≥40% 开割，绝不割未熟嫩苗），掉落种子当场顺手补种并扩种空地（滚雪球铺满 100%），' +
      '小麦与多余种子存入石顶粮仓大箱并预约下一轮巡检。',
    parameters: {
      type: 'object',
      properties: {
        farm_id: { type: 'number', description: '可选：农场编号，留空使用主农场' },
        force: { type: 'boolean', default: false, description: '是否忽略 80% 成熟率门槛立即收割已有成熟麦，默认 false' },
      },
      additionalProperties: false,
    },
    run(actionCtx, { farm_id: farmId = null, force = false } = {}) {
      return runFarmTask(actionCtx, { label: '收割小麦并补种入库', freeMove: false }, (ctx) =>
        harvestWheat(ctx, { farmId, force: Boolean(force) }),
      );
    },
  },
  {
    name: 'inspect_farm',
    requiresDig: false,
    label: '巡检农场与粮仓状态',
    category: 'farming',
    isAsync: true,
    description: '只读现场复核农场容量、已种数、成熟率、空地、缺水、夜间光照 <9 暗格、围栏与粮仓结构缺损及数据可信度。',
    parameters: {
      type: 'object',
      properties: {
        farm_id: { type: 'number', description: '可选：农场编号，留空使用主农场' },
      },
      additionalProperties: false,
    },
    run(actionCtx, { farm_id: farmId = null } = {}) {
      return runFarmTask(actionCtx, { label: '巡检农场与粮仓', freeMove: false }, (ctx) =>
        inspectFarm(ctx, { farmId }),
      );
    },
  },
  {
    name: 'process_food',
    requiresDig: false,
    label: '取小麦加工制作面包',
    category: 'farming',
    isAsync: true,
    description: '核实背包与粮仓小麦库存，保留底线小麦后提取缺口原料，在粮仓或基地工作台合成面包，留随身口粮并将多余面包存回粮仓。',
    parameters: {
      type: 'object',
      properties: {
        target_bread: { type: 'number', minimum: 1, maximum: 128, default: 12, description: '目标面包总量，默认 12' },
        reserve_wheat: { type: 'number', minimum: 0, maximum: 256, default: 3, description: '需保留不加工的小麦底线，默认 3' },
        pocket_bread: { type: 'number', minimum: 1, maximum: 64, default: 8, description: '随身携带面包数，默认 8' },
      },
      additionalProperties: false,
    },
    run(actionCtx, { target_bread: targetBread = 12, reserve_wheat: reserveWheat = 3, pocket_bread: pocketBread = 8 } = {}) {
      return runFarmTask(actionCtx, { label: `加工制作面包 (目标${targetBread}个)`, freeMove: false }, (ctx) =>
        processFood(ctx, { targetBread, reserveWheat, pocketBread }),
      );
    },
  },
  {
    name: 'expand_farm',
    requiresDig: true,
    label: '模块化扩建麦田或扩容粮仓',
    category: 'farming',
    isAsync: true,
    description:
      '无损扩建农场基本盘：麦田仅拆东墙 9 格栅栏向东拼接 9×9 新水源模块（+80 格麦田，原作物 0 破坏）；' +
      '粮仓支持 2→4（原地补南排）→6→8（向东延跨）大箱扩容；若超出庄园院墙会自动按“先围新外框、再拆旧内墙”外移大院围栏。',
    parameters: {
      type: 'object',
      properties: {
        farm_id: { type: 'number', description: '可选：农场编号' },
        expand_field_bays: { type: 'number', minimum: 0, maximum: 4, default: 1, description: '新增水源模块数（0 表示不扩麦田），默认 1' },
        expand_granary_to: { type: 'number', enum: [2, 4, 6, 8], description: '可选：将粮仓扩容至指定大箱总数（4 / 6 / 8）' },
      },
      additionalProperties: false,
    },
    run(actionCtx, { farm_id: farmId = null, expand_field_bays: expandFieldBays = 1, expand_granary_to: expandGranaryTo = null } = {}) {
      return runFarmTask(actionCtx, { label: '模块化扩建农场/粮仓', freeMove: true }, (ctx) =>
        expandFarm(ctx, { farmId, expandFieldBays, expandGranaryTo }),
      );
    },
  },
  {
    name: 'repair_farm',
    requiresDig: true,
    label: '原址查损与修复农场及粮仓',
    category: 'farming',
    isAsync: true,
    description: '按庄园账本原址查损或修复被苦力怕炸坏/踩坏的麦田围栏、门牌、水源、灯笼、耕地，以及石顶避雷粮仓和大箱（重建空箱自动清零旧缓存重盘点）。',
    parameters: {
      type: 'object',
      properties: {
        farm_id: { type: 'number', description: '可选：农场编号' },
        dry_run: { type: 'boolean', default: false, description: 'true 仅查损报告不施工，默认 false' },
      },
      additionalProperties: false,
    },
    run(actionCtx, { farm_id: farmId = null, dry_run: dryRun = false } = {}) {
      return runFarmTask(actionCtx, { label: dryRun ? '农场与粮仓查损' : '原址修复农场与粮仓', freeMove: true }, (ctx) =>
        repairFarm(ctx, { farmId, dryRun: Boolean(dryRun) }),
      );
    },
  },
  {
    name: 'plan_estate',
    requiresDig: false,
    label: '规划庄园布局或围合大院围栏',
    category: 'farming',
    isAsync: true,
    description:
      'mode="plan" 时只读规划庄园新建筑（农场+粮仓或第二套住宅）的可行位置、过道、近水距离、背水扩展跑道与大院围栏边界；' +
      'mode="build_yard" 或 "expand_yard" 时按“先围新外框验收闭合、再拆旧内墙回收”建造或外扩包围所有庄园建筑的大院安全围栏（含坡地双层防跳栅栏、正门、告示牌与防刷怪火把）。',
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['plan', 'build_yard', 'expand_yard'], default: 'plan', description: 'plan 只读规划 / build_yard 建造院墙 / expand_yard 外扩院墙' },
        target: { type: 'string', enum: ['farm_and_granary', 'building'], default: 'farm_and_granary', description: '规划目标类型' },
        blueprint: { type: 'string', default: 'homestead_wheatwind', description: 'target=building 时的房型蓝图 ID' },
        bays: { type: 'number', minimum: 1, maximum: 6, default: 2, description: 'target=farm_and_granary 时的期望水源数' },
      },
      additionalProperties: false,
    },
    run(actionCtx, { mode = 'plan', target = 'farm_and_granary', blueprint = 'homestead_wheatwind', bays = 2 } = {}) {
      if (mode === 'build_yard' || mode === 'expand_yard') {
        return runFarmTask(actionCtx, { label: mode === 'expand_yard' ? '安全外扩庄园大院围栏' : '建造庄园大院围栏', freeMove: true }, async (ctx) => {
          const r = await buildOrExpandYard(ctx, { home: loadHome(ctx.bot) });
          return `庄园大院安全围栏已闭合（${r.yardBounds.width}×${r.yardBounds.depth}，新放 ${r.placed} 格，回收旧内墙 ${r.removedInner} 格，正门 (${r.gatePos.x},${r.gatePos.y},${r.gatePos.z})）`;
        });
      }
      return runFarmTask(actionCtx, { label: '规划庄园布局', freeMove: false }, async (ctx) => {
        const plan = planEstateLayout(ctx.bot, {
          home: loadHome(ctx.bot),
          target,
          bays: Number(bays ?? 2),
          blueprintId: blueprint,
        });
        ctx.details.data = plan;
        if (!plan.ok) {
          return `庄园布局预检未通过（${plan.reason}）：${plan.message ?? JSON.stringify(plan.rejections ?? {})}`;
        }
        if (target === 'building') {
          const b = plan.buildingPlan;
          return `庄园新住宅「${blueprint}」推荐选址 (${b.origin.x}, ${b.origin.y}, ${b.origin.z}) 朝向 ${b.rotation}°，占地 ${b.footprint.width}×${b.footprint.depth}，挖 ${b.earthwork.dig} 填 ${b.earthwork.fill}；预计庄园院墙 ${plan.yardBounds.width}×${plan.yardBounds.depth}`;
        }
        return `庄园农场基本盘推荐选址：麦田 (${plan.farmPlan.origin.x}, ${plan.farmPlan.origin.y}, ${plan.farmPlan.origin.z}) [${plan.selectedBays}水源/${plan.capacity}格，可扩至 ${plan.maxExpandableBays} 水源，距水 ${plan.waterDistance ?? '未知'} 格]，紧邻石顶粮仓 (${plan.granaryPlan.origin.x}, ${plan.granaryPlan.origin.y}, ${plan.granaryPlan.origin.z})；预计大院围栏 ${plan.yardBounds.width}×${plan.yardBounds.depth}`;
      });
    },
  },
];
