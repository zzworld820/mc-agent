import { foodSource } from '../autonomy/skills/hunt.js';
import { loadHome } from '../autonomy/homeStore.js';
import { repairHome } from '../autonomy/skills/repair.js';
import { fail } from './result.js';
import { orientation,terrainActions } from './terrain.js';
import { terrainFor } from '../autonomy/terrain/manager.js';
import { siteSkill } from '../autonomy/terrain/site.js';
import { blueprintField, defaultBlueprint } from '../autonomy/terrain/blueprintSite.js';
import { storageActions } from './storage.js';
import { miningActions } from './mining.js';
import { farmActions } from './farm.js';
import { buildingActions } from './building.js';
// 高级技能库动作：把 autonomy/skills/ 下的全部技能封装为标准 Action，
// 既可以由大模型通过 function calling 单独调用，也可以在 Web 控制台中一键触发。
//
// 所有会挖路/搭路的高级技能在执行期间自动切换到 'free' 寻路模式，结束（或被叫停）时恢复 'safe'，
// 并返回核对后的结果（目标量、实际量、剩余量、背包变化）。
import {
  countItem,
  describeGain,
  formatPosition,
  inventorySnapshot,
  resolveBlockNames,
  sleep,
  throwIfAborted,
  useMovementProfile,
} from './helpers.js';
import { createLogger } from '../logger.js';
import { isFightable } from './combat.js';
import { wearArmor } from '../autonomy/milestones.js';
import { obtain, ownedCount } from '../autonomy/planner.js';
import { SMELTING } from '../autonomy/knowledge.js';
import { canShoot, shootAt } from '../autonomy/skills/archery.js';
import { craftItem as smartCraftItem } from '../autonomy/skills/craft.js';
import { ensureFood, foodPoints } from '../autonomy/skills/food.js';
import { mineUntil } from '../autonomy/skills/mine.js';
import { findFortress, huntInFortress, inNether } from '../autonomy/skills/nether.js';
import { fillWaterBucket, getFlint, makeObsidian } from '../autonomy/skills/obsidian.js';
import { buildPortal, enterPortal, goToNether } from '../autonomy/skills/portal.js';
import { isNight, restIfNight } from '../autonomy/skills/sleep.js';
import { buildShelter, furnishHome, goHome } from '../autonomy/skills/shelter.js';
import { clearDoorway } from '../autonomy/skills/homeDoor.js';
import { collectFurnace, smelt } from '../autonomy/skills/smelt.js';
import { chopTrees } from '../autonomy/skills/tree.js';
import { cleanupTempBlocks, escapeWater, explore, placeBlockNear, tidyInventory, trackTempBlock } from '../autonomy/skills/world.js';

const log = createLogger('skill');

/** 构造 autonomy/skills/* 所需的执行上下文 */
function createSkillContext(bot, signal, setProgress, stageName) {
  const state = { unreachable: new Map(), stage: stageName };
  const ctx = {
    bot,
    signal,
    state,
    depth: 0,
    log(text) {
      log.info(`[${stageName}] ${text}`);
      setProgress(text);
    },
  };
  ctx.obtain = (item, count) => obtain(ctx, item, count);
  ctx.rest = () => restIfNight(ctx);
  return ctx;
}

const TEMP_SCAFFOLD_BLOCKS = new Set(['dirt', 'cobblestone', 'cobbled_deepslate', 'netherrack']);

/** 启动一个后台技能任务：需要时临时切到 free 寻路模式，结束后切回 safe 并回收野外临时放置的可打碎方块 */
function runSkillTask({ bot, tasks, player, isWhisper }, { label, kind = 'skill', freeMove = true }, work) {
  tasks.start({ label, kind, owner: player, isWhisper, report: 'always' }, async ({ signal, setProgress, details }) => {
    if (freeMove) useMovementProfile(bot, 'free');
    const ctx = createSkillContext(bot, signal, setProgress, label);
    ctx.details=details;
    const onPlaced = freeMove
      ? (_oldBlock, newBlock) => {
          if (newBlock?.position && TEMP_SCAFFOLD_BLOCKS.has(newBlock.name)) {
            trackTempBlock(ctx, newBlock.position, newBlock.name, 'scaffold');
          }
        }
      : null;
    if (onPlaced) bot.on?.('blockPlaced', onPlaced);
    try {
      return await work(ctx);
    } finally {
      if (onPlaced) bot.removeListener?.('blockPlaced', onPlaced);
      if (freeMove) useMovementProfile(bot, 'safe');
      if (ctx.state?.tempBlocks?.length) {
        await cleanupTempBlocks(ctx).catch(() => {});
      }
    }
  });
  return `已开始技能：${label}`;
}

function normalizeId(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/^minecraft:/, '')
    .replace(/\s+/g, '_');
}

function formatQuantityReport(itemName, target, before, after, gained) {
  const delta = Math.max(0, after - before);
  const remaining = Math.max(0, target - after);
  const gainPart = gained ? `；背包新增：${gained}` : '';
  if (remaining) fail('TARGET_SHORTFALL',`${itemName} 还差 ${remaining}`,{partial:delta>0,progress:{target,collected:delta},required:{[itemName]:target},available:{[itemName]:after}});
  return `目标 ${itemName} x${target}，当前拥有 ${after}（本次 +${delta}，剩余缺口 ${remaining}）${gainPart}`;
}

/** @type {import('./index.js').Action[]} */
export const skillActions = [
  ...miningActions,
  ...storageActions,
  ...terrainActions,
  ...farmActions,
  ...buildingActions,
  {
    name: 'chop_tree',
    label: '专业整棵砍树（垫脚拆柱 + 清树叶 + 捡木头）',
    category: 'gathering',
    isAsync: true,
    description:
      '完整砍掉指定棵数的天然树木：自动识别真树、26 邻域圈出树干与分枝全砍完；遇到高树会提前清头顶原木/树叶后垫脚砍完，' +
      '并务必把自己搭的方块全部拆掉收回；顺手破坏够得着的天然树叶，最后彻底捡回掉落的木头和树苗（可选原地补种）。后台执行。',
    parameters: {
      type: 'object',
      properties: {
        trees: { type: 'number', description: '要砍几棵完整的树，默认 1，最多 10' },
        wood: { type: 'string', description: '可选：指定树种（oak_log、birch_log 等），留空 = 最近任意天然树' },
        allow_scaffold: { type: 'boolean', description: '遇到高树时是否垫脚砍完（砍完自动拆回），默认 true' },
        clear_leaves: { type: 'boolean', description: '是否顺手破坏够得着的天然树叶，默认 true' },
        replant: { type: 'boolean', description: '砍完后是否用树苗原地补种，默认 false' },
      },
    },
    run(
      actionCtx,
      { trees = 1, wood = '', allow_scaffold: allowScaffold = true, clear_leaves: clearLeaves = true, replant = false },
    ) {
      const count = Math.max(1, Math.min(Math.round(Number(trees) || 1), 10));
      const woodId = wood ? normalizeId(wood) : '';
      const label = woodId ? `整棵砍 ${count} 棵 ${woodId}` : `整棵砍 ${count} 棵树`;
      return runSkillTask(actionCtx, { label, kind: 'gather', freeMove: false }, async (ctx) => {
        return chopTrees(ctx, {
          trees: count,
          wood: woodId,
          allowScaffold: Boolean(allowScaffold),
          clearLeaves: Boolean(clearLeaves),
          replant: Boolean(replant),
        });
      });
    },
  },

  {
    name: 'build_shelter',
    requiresDig:true,
    label: '建造安全屋（自动选平地 + 门/工作台优先）',
    category: 'building',
    isAsync: true,
    description:
      '从机器人当前位置向外逐圈搜索，找到首个合适地块后自动清障整地、备料、建房、验收并登记基地。' +
      '资源优先级：先预留木头做工作台和木门，墙体/屋顶按「多余木板 → 圆石 → 泥土」混搭（不够时可选自动采料），' +
      '熔炉/箱子/床/火把留好槽位以后慢慢用 furnish_home 补齐。后台执行。',
    parameters: {
      type: 'object',
      properties: {
        location_mode:{type:'string',enum:['auto','specified'],description:'选址模式，指定位置使用 specified'},
        x:{type:'number',description:'旋转后西北角 X'},
        z:{type:'number',description:'旋转后西北角 Z'},
        rotation:orientation,
        auto_prepare:{type:'boolean',description:'指定位置自动整地，默认 true',default:true},
        check_ground: { type: 'boolean', description: '选址检查地下6格是否适合挖地下室，默认开启' },
        blueprint: blueprintField,
        material: { type: 'string', description: '墙体材质偏好：auto（木板→圆石→泥土）、planks、cobblestone、dirt' },
        radius: { type: 'number', minimum:1, maximum:64, default:32, description: '以自身为中心向外搜索的半径（格）' },
        auto_gather: { type: 'boolean', description: '缺必需木头或结构泥土时是否自动采集补齐，默认 true' },
      },
    },
    run(actionCtx, { location_mode, x, z, rotation=0, auto_prepare=true, check_ground, blueprint = defaultBlueprint, material = 'auto', radius = 32, auto_gather: autoGather = true }) {
      const searchR = Number(radius);
      return runSkillTask(actionCtx, { label: `建造安全屋（${blueprint}）`, kind: 'build', freeMove: false }, async (ctx) => {
        let origin=null;
        // 显式传 location_mode='auto' 时一律走自动选址，忽略表单残留的 x/z；仅省略模式且传了坐标时才兼容按指定坐标处理
        const mode = location_mode ?? (x != null || z != null ? 'specified' : 'auto');
        if(!['auto','specified'].includes(mode)) fail('INVALID_ARGUMENT','选址模式错误');
        const specified = mode === 'specified';
        if(specified){
          const prepared=await siteSkill(terrainFor(ctx.bot),ctx,auto_prepare?'prepare_site':'verify_site',{
            x,z,rotation,blueprint:blueprint || defaultBlueprint,
            underground_depth:check_ground===false?0:6,auto_gather:autoGather
          });
          origin={x,z,y:prepared.build_y};
          ctx.log('锁定地基 '+[x,origin.y,z].join(',')+' 旋转 '+rotation+'°');
        }
        return buildShelter(ctx, {
          origin,rotation:specified?rotation/90:null,
          checkGround: check_ground,
          blueprintId: blueprint || defaultBlueprint,
          material: material || 'auto',
          radius: searchR,
          autoGather: Boolean(autoGather),
        });
      });
    },
  },

  {
    name: 'repair_home',
    label: '按原蓝图修复家（含地下室）',
    category: 'building',
    isAsync: true,
    description:
      '原址查损或修复地面地基、墙、屋顶、木门，清理屋内乱搭干扰方块、将摆错位置的床/工作台拆回并归位到蓝图靠墙槽位，' +
      '顺手补齐背包里现成的缺失家具，以及修复地下室裸漏外壁、地板、梯井与井盖。不拆箱子/熔炉，自动避开在用矿道。',
    parameters: {
      type: 'object',
      properties: {
        dry_run: { type: 'boolean', description: 'true 仅检查缺损，false 实际修复，默认 false' },
        include_basement: { type: 'boolean', description: '是否一并检查并修复地下室裸漏外壁/地板/梯井，默认 true' },
        material: { type: 'string', enum: ['auto', 'planks', 'cobblestone', 'dirt'], description: '优先使用的材料' },
      },
    },
    run(actionCtx, options = {}) {
      const withBasement = options.include_basement !== false;
      const label = options.dry_run
        ? (withBasement ? '安全屋与地下室查损' : '安全屋查损')
        : (withBasement ? '原址修复安全屋与地下室' : '原址修复安全屋');
      return runSkillTask(actionCtx, { label, kind: 'build', freeMove: false }, (ctx) =>
        repairHome(ctx, { furnish_missing: true, ...options }),
      );
    },
  },

  {
    name: 'furnish_home',
    label: '完善安全屋家具（按槽位幂等添置）',
    category: 'building',
    isAsync: true,
    description:
      '走回已建好的安全屋，检查预留槽位并添置家具（已有则自动跳过，绝不重复浪费材料，也不强拆玩家方块）。' +
      'item 可选 auto（一键补齐手头能补的）或单选 furnace / chest / bed / torch / crafting_table / door。后台执行。',
    parameters: {
      type: 'object',
      properties: {
        item: { type: 'string', description: '要添置的设施：auto（一键补齐）、furnace、chest、bed、torch、crafting_table、door' },
        auto_gather: { type: 'boolean', description: '缺材料时是否自动外出采集/合成，默认 false' },
      },
    },
    run(actionCtx, { item = 'auto', auto_gather: autoGather = false }) {
      const target = normalizeId(item) || 'auto';
      const label = target === 'auto' ? '安全屋一键补齐家具' : `给安全屋添置 ${target}`;
      return runSkillTask(actionCtx, { label, kind: 'build', freeMove: false }, async (ctx) => {
        return furnishHome(ctx, { item: target, autoGather: Boolean(autoGather) });
      });
    },
  },

  {
    name: 'go_home',
    label: '返回安全屋（进门关门 + 安全核对）',
    category: 'building',
    isAsync: true,
    description:
      '根据基地账本走回安全屋：走到门外 → 开门 → 走进室内 → 转身关门，并核对是否处于室内包围盒且门已关好。' +
      '可选开启 sleep，晚上且屋里有床时回家后顺便睡到天亮。后台执行。',
    parameters: {
      type: 'object',
      properties: {
        sleep: { type: 'boolean', description: '如果是晚上且屋里有床，回家后是否直接睡觉，默认 false' },
      },
    },
    run(actionCtx, { sleep: wantSleep = false }) {
      return runSkillTask(actionCtx, { label: wantSleep ? '返回安全屋并睡觉' : '返回安全屋', kind: 'move', freeMove: false }, async (ctx) => {
        return goHome(ctx, { sleep: Boolean(wantSleep) });
      });
    },
  },

  {
    name: 'clear_doorway',
    requiresDig: true,
    label: '清理安全屋门口障碍（安全敲除堵门方块）',
    category: 'building',
    isAsync: true,
    description:
      '安全屋门口被普通方块（石头、圆石、泥土、木板等）堵住导致 EXIT_BLOCKED 时使用。' +
      '会精准开门只敲掉门外堵路的那 1~2 格（自动拒绝流体、箱子、熔炉、床等受保护方块），清完自动关门；' +
      '仅在玩家明确同意或要求清开门口时调用。后台执行。',
    parameters: {
      type: 'object',
      properties: {
        exit_after: { type: 'boolean', description: '清理完后若当前在屋内，是否顺便直接出门并关好门，默认 false' },
      },
    },
    run(actionCtx, { exit_after: exitAfter = false } = {}) {
      if (!actionCtx.options?.allowDig) fail('DISABLED', '服务器设置了不允许挖方块（NPC_ALLOW_DIG=false）');
      const label = exitAfter ? '清理门口障碍并出门' : '清理门口障碍';
      return runSkillTask(actionCtx, { label, kind: 'build', freeMove: false }, async (ctx) => {
        return clearDoorway(ctx, { exitAfter: Boolean(exitAfter) });
      });
    },
  },

  {
    name: 'obtain_item',
    label: '智能获取物品（规划器）',
    category: 'planning',
    isAsync: true,
    description:
      '通过依赖规划器从零获取指定物品到背包（自动递归砍树、挖矿、烧矿、放工作台、合成）。' +
      '适合“帮我弄一把铁镐”“帮我准备 10 个黑曜石”这类多步骤物品目标。后台执行。',
    parameters: {
      type: 'object',
      properties: {
        item: { type: 'string', description: '物品的 Minecraft 英文 ID，例如 iron_pickaxe、torch、white_bed' },
        count: { type: 'number', description: '目标拥有数量，默认 1' },
      },
      required: ['item'],
    },
    run(actionCtx, { item, count = 1 }) {
      const itemName = normalizeId(item);
      if (!itemName || !actionCtx.bot.registry.itemsByName[itemName]) {
        fail('INVALID_ARGUMENT',`不认识物品「${item}」，请使用正确的 Minecraft 英文 ID`);
      }
      const target = Math.max(1, Math.min(Math.round(Number(count) || 1), 256));
      if (ownedCount(actionCtx.bot, itemName) >= target) {
        return `已经拥有 ${itemName} x${ownedCount(actionCtx.bot, itemName)}，达到目标 ${target}`;
      }
      return runSkillTask(actionCtx, { label: `规划获取 ${itemName} x${target}` }, async (ctx) => {
        const beforeCount = ownedCount(ctx.bot, itemName);
        const beforeInv = inventorySnapshot(ctx.bot);
        await obtain(ctx, itemName, target);
        const afterCount = ownedCount(ctx.bot, itemName);
        const gained = describeGain(beforeInv, inventorySnapshot(ctx.bot));
        return formatQuantityReport(itemName, target, beforeCount, afterCount, gained);
      });
    },
  },

  {
    name: 'smart_craft',
    label: '智能合成（自动工作台与补料）',
    category: 'crafting',
    isAsync: true,
    description:
      '高级合成技能：支持由 AI 通过 prefer_material 指定优先使用的材料/木种（如背包云杉木多就传 spruce）；' +
      '不传或传 auto 时由算法按背包真实存量挑选最省事的配方，需要工作台时会自动合成并放置，缺材料会自动递归获取。后台执行。',
    parameters: {
      type: 'object',
      properties: {
        item: { type: 'string', description: '要合成的物品英文 ID，例如 crafting_table、iron_sword、shield' },
        count: { type: 'number', description: '目标总数量，默认 1' },
        prefer_material: {
          type: 'string',
          description: '可选：优先使用的材料或木种（如 spruce、birch、oak、cobblestone；留空或 auto 表示自动选择）',
        },
      },
      required: ['item'],
    },
    run(actionCtx, { item, count = 1, prefer_material: preferMaterial = '' }) {
      const itemName = normalizeId(item);
      if (!itemName || !actionCtx.bot.registry.itemsByName[itemName]) {
        fail('INVALID_ARGUMENT',`不认识物品「${item}」，请使用 Minecraft 英文 ID`);
      }
      const target = Math.max(1, Math.min(Math.round(Number(count) || 1), 64));
      const pref = normalizeId(preferMaterial);
      return runSkillTask(actionCtx, { label: `智能合成 ${itemName} x${target}` }, async (ctx) => {
        if (pref && pref !== 'auto') ctx.preferMaterial = pref;
        const beforeCount = countItem(ctx.bot, itemName);
        const beforeInv = inventorySnapshot(ctx.bot);
        ctx.details.required={[itemName]:target};
        try { await smartCraftItem(ctx, itemName, target); }
        finally {
          const actual=countItem(ctx.bot,itemName);
          ctx.details.available={[itemName]:actual};
          ctx.details.progress={item:itemName,target,before:beforeCount,actual,shortage:Math.max(0,target-actual)};
        }
        const afterCount = countItem(ctx.bot, itemName);
        const gained = describeGain(beforeInv, inventorySnapshot(ctx.bot));
        return formatQuantityReport(itemName, target, beforeCount, afterCount, gained);
      });
    },
  },

  {
    name: 'mine_blocks',
    label: '野外自由挖掘（无地下室时用）',
    category: 'gathering',
    isAsync: true,
    description:
      '野外自由挖掘方块（适合无地下室时的地表/浅层采集，自动避开相邻岩浆和水，血量低于 12 或遇怪会立即中止）。注意：若基地已有地下室，挖煤/铁/铜/金/钻石等地下矿石必须用 scan_ore + mine_resource，补圆石用 ensure_cobblestone 或先用 storage_withdraw 取库存，禁止用本技能盲挖地下矿石。后台执行。',
    parameters: {
      type: 'object',
      properties: {
        block: { type: 'string', description: '方块英文 ID（如 clay、sand、gravel、oak_log；无地下室时可用 stone 等）' },
        count: { type: 'number', description: '计划挖几个方块，默认 8' },
        search_distance: { type: 'number', description: '搜索半径（格），默认 64，最大 160' },
      },
      required: ['block'],
    },
    run(actionCtx, { block, count = 8, search_distance: searchDistance = 64 }) {
      const names = resolveBlockNames(actionCtx.bot, block);
      if (names.length === 0) fail('INVALID_ARGUMENT',`不认识方块「${block}」，请使用 Minecraft 英文 ID`);
      // 基地已有地下室时，禁止用自由挖掘盲挖地下矿石（极易挖穿暗洞遇怪被困致死）
      const home = loadHome(actionCtx.bot);
      if (home?.basement?.ready && names.some((n) => n.endsWith('_ore'))) {
        fail('USE_SAFE_MINING', '当前基地已有安全地下室，禁止用 mine_blocks 盲挖地下矿石（易挖穿暗洞遇怪）；请改用 scan_ore + mine_resource 沿安全矿道采矿');
      }
      const target = Math.max(1, Math.min(Math.round(Number(count) || 8), 128));
      const range = Math.max(8, Math.min(Math.round(Number(searchDistance) || 64), 160));
      return runSkillTask(actionCtx, { label: `深度挖掘 ${block} x${target}`, kind: 'gather' }, async (ctx) => {
        const beforeInv = inventorySnapshot(ctx.bot);
        const drops = new Set(names.flatMap(name => [
          name, ...ctx.bot.registry.blocksByName[name].drops.map(id => ctx.bot.registry.items[id]?.name).filter(Boolean),
        ]));
        const collected = () => [...drops].reduce((n,k)=>n+Math.max(0,countItem(ctx.bot,k)-(beforeInv[k]??0)),0);
        let rounds = 0;
        await mineUntil(ctx,names,()=> {
          const n=collected();
          if (n>=target) return true;
          if (++rounds>target*2) fail('PICKUP_SHORTFALL',`目标掉落物只收到 ${n}/${target}`,
            {partial:n>0,progress:{target,collected:n}});
          return false;
        },{searchDistance:range,maxExplore:6});
        const gained = describeGain(beforeInv, inventorySnapshot(ctx.bot));
        return `深度挖掘完成（目标 ${block} x${target}）。背包新增：${gained || '无新增物品'}`;
      });
    },
  },

  {
    name: 'smelt_item',
    label: '自动熔炉冶炼（一次性投料，默认后台烧炼不傻等）',
    category: 'crafting',
    isAsync: true,
    description:
      '自动冶炼物品（如 iron_ingot、gold_ingot、cooked_beef、glass、stone 等）：把全部原料和足够煤炭一次性放进熔炉。' +
      '默认 wait=false（投料后立刻返回释放双手，后台按时间自动提醒回来用 collect_furnace 一次性全取）；' +
      '只有急着原地等成品立刻做装备时才传 wait=true。后台执行。',
    parameters: {
      type: 'object',
      properties: {
        item: { type: 'string', description: '成品的 Minecraft 英文 ID，例如 iron_ingot、cooked_beef、gold_ingot' },
        count: { type: 'number', description: '要烧炼的成品数量，默认 4' },
        wait: { type: 'boolean', description: '是否原地等到全部烧完再返回；默认 false（投料即走，到点自动提醒收炉）' },
      },
      required: ['item'],
    },
    run(actionCtx, { item, count = 4, wait = false }) {
      const outputName = normalizeId(item);
      if (!SMELTING[outputName]) {
        fail('INVALID_ARGUMENT',`不支持冶炼「${item}」。支持的成品：${Object.keys(SMELTING).join('、')}`);
      }
      const target = Math.max(1, Math.min(Math.round(Number(count) || 4), 64));
      return runSkillTask(actionCtx, { label: `冶炼 ${outputName} x${target}`, freeMove: Boolean(wait) }, async (ctx) => {
        const beforeCount = countItem(ctx.bot, outputName);
        const beforeInv = inventorySnapshot(ctx.bot);
        const res = await smelt(ctx, outputName, beforeCount + target, null, {
          wait: Boolean(wait),
          owner: actionCtx.player,
          isWhisper: actionCtx.isWhisper,
        });
        if (res?.async) {
          return `已把 ${res.input} x${res.count} 和燃料 ${res.fuel} x${res.fuelCount} 一次性放进熔炉开烧，预计约 ${res.seconds} 秒烧完；期间可以去干别的，烧好会自动提醒并调用 collect_furnace 全部取出`;
        }
        const afterCount = countItem(ctx.bot, outputName);
        const gained = describeGain(beforeInv, inventorySnapshot(ctx.bot));
        return formatQuantityReport(outputName, beforeCount + target, beforeCount, afterCount, gained);
      });
    },
  },

  {
    name: 'collect_furnace',
    label: '收取熔炉成品（一次性全取）',
    category: 'crafting',
    isAsync: true,
    description:
      '走回熔炉一次性取出全部已烧好的成品（如铁锭、熟肉）。如果因区块卸载还没烧完，会先取走已烧好的并自动按剩余量续订提醒。后台执行。',
    parameters: {
      type: 'object',
      properties: {},
    },
    run(actionCtx) {
      return runSkillTask(actionCtx, { label: '收取熔炉成品', kind: 'crafting', freeMove: false }, async (ctx) => {
        return collectFurnace(ctx, { owner: actionCtx.player, isWhisper: actionCtx.isWhisper });
      });
    },
  },

  {
    name:'hunt_food',label:'从家出发采猎',category:'survival',isAsync:true,requiresCombat:true,
    description:'从安全屋出发，先评估日照、装备和风险，采浆果或狩猎，天黑前回家，用现有材料烤肉。dry_run 只预检。',
    parameters:{type:'object',properties:{
      radius:{type:'number',minimum:4,maximum:64,default:32,description:'以家为中心的范围'},
      count:{type:'number',minimum:1,maximum:32,default:6,description:'本次采获肉和浆果的目标件数'},
      dry_run:{type:'boolean',default:false,description:'只做出发评估'},
    },additionalProperties:false},
    run(actionCtx,{radius=32,count=6,dry_run=false}={}) {
      if(!Number.isInteger(radius)||radius<4||radius>64||!Number.isInteger(count)||count<1||count>32||typeof dry_run!=='boolean')
        fail('INVALID_ARGUMENT','半径 4–64 格，目标 1–32 件，预检参数应为布尔值');
      return runSkillTask(actionCtx,{label:dry_run?'采猎预检':'外出采猎并回家',kind:'hunt',freeMove:false},
        ctx=>foodSource(loadHome(ctx.bot)).run(ctx,{radius,count,dry_run}));
    },
  },
  {
    name: 'gather_food',requiresCombat:true,
    label: '打猎烤肉囤粮',
    category: 'survival',
    isAsync: true,
    description: '自动狩猎附近动物并将生肉烤熟，直到背包里的食物总饱食度达到目标值。后台执行。',
    parameters: {
      type: 'object',
      properties: {
        min_points: { type: 'number', description: '目标食物总饱食度（1 块熟牛排 = 8），默认 30' },
        radius: { type: 'number', minimum: 16, maximum: 64, default: 32, description: '以家门口为中心的采猎搜索半径（格），默认 32' },
      },
    },
    run(actionCtx, { min_points: minPoints = 30, radius = 32 }) {
      const target = Math.max(6, Math.min(Math.round(Number(minPoints) || 30), 200));
      const searchR = Math.max(16, Math.min(Math.round(Number(radius) || 32), 64));
      const beforePoints = foodPoints(actionCtx.bot);
      if (beforePoints >= target) {
        return `背包里已有足够食物（当前总饱食度 ${beforePoints} ≥ ${target}）`;
      }
      const home=loadHome(actionCtx.bot);
      if(home) return runSkillTask(actionCtx,{label:'安全采猎补充食物',kind:'hunt',freeMove:false},async ctx=>{
        const result=await foodSource(home).run(ctx,{radius:searchR,count:Math.min(32,Math.ceil((target-beforePoints)/5))});
        const points=foodPoints(ctx.bot);
        return {...result,message:result.message+' 食物总饱食度 '+points+'/'+target,
          ...(points<target && {status:'partial',reason:result.reason??'FOOD_SHORTFALL',partial:true})};
      });
      return runSkillTask(actionCtx, { label: `囤粮至 ${target} 点饱食度` }, async (ctx) => {
        const beforeInv = inventorySnapshot(ctx.bot);
        await ensureFood(ctx, target);
        const afterPoints = foodPoints(ctx.bot);
        const gained = describeGain(beforeInv, inventorySnapshot(ctx.bot));
        return `囤粮完成：食物总饱食度 ${beforePoints} → ${afterPoints}（目标 ${target}）${gained ? `；新增：${gained}` : ''}`;
      });
    },
  },

  {
    name: 'rest_or_sleep',
    label: '放床睡觉 / 挖坑躲夜',
    category: 'survival',
    isAsync: true,
    description: '如果是夜晚：背包有床就找平地放床睡觉跳过黑夜（醒来收回床）；没床或睡不了就原地挖坑封顶躲到天亮。后台执行。',
    parameters: { type: 'object', properties: {} },
    run(actionCtx) {
      if (!isNight(actionCtx.bot)) return '现在是白天，不需要睡觉或躲夜';
      return runSkillTask(actionCtx, { label: '夜间休息（睡觉/躲夜）', freeMove: false }, async (ctx) => {
        ctx.state.lastRestCheck = 0;
        const rested = await restIfNight(ctx);
        if (!rested) fail('SLEEP_FAILED','当前条件无法睡觉或躲夜');
        return '已完成夜间休息';
      });
    },
  },

  {
    name: 'wear_armor',
    label: '一键穿戴最佳盔甲与盾牌',
    category: 'survival',
    isAsync: false,
    description: '自动穿上背包里的头盔、胸甲、护腿、靴子（有金靴子优先穿以防猪灵攻击），并把盾牌装备到副手。',
    parameters: { type: 'object', properties: {} },
    async run({ bot }) {
      const ctx = createSkillContext(bot, new AbortController().signal, () => {}, '穿戴装备');
      await wearArmor(ctx);
      return '已检查并穿戴好背包里的盔甲与盾牌';
    },
  },

  {
    name: 'shoot_mob',
    requiresCombat: true,
    label: '弓箭弹道射击',
    category: 'combat',
    isAsync: true,
    description: '使用背包里的弓和箭，模拟箭矢弹道与提前量并检查视线，向附近敌对怪物射箭直到击杀或射完指定箭数。后台执行。',
    parameters: {
      type: 'object',
      properties: {
        mob: { type: 'string', description: '目标怪物英文 ID（如 skeleton、blaze、zombie）；不填 = 最近敌对怪物' },
        max_shots: { type: 'number', description: '最多射几箭，默认 6' },
        max_distance: { type: 'number', description: '搜索半径（格），默认 32' },
      },
    },
    run(actionCtx, { mob, max_shots: maxShots = 6, max_distance: maxDistance = 32 }) {
      const { bot } = actionCtx;
      if (!canShoot(bot)) fail('INSUFFICIENT_MATERIAL','背包里缺少弓（bow）或箭（arrow），无法射箭');
      const wanted = mob ? normalizeId(mob) : null;
      const range = Math.max(6, Math.min(Math.round(Number(maxDistance) || 32), 64));
      const shotsLimit = Math.max(1, Math.min(Math.round(Number(maxShots) || 6), 32));
      const target = bot.nearestEntity(
        (entity) =>
          isFightable(entity) &&
          (!wanted || entity.name === wanted) &&
          entity.position.distanceTo(bot.entity.position) <= range,
      );
      if (!target) fail('NOT_FOUND',`附近 ${range} 格内没有可射击的${wanted ?? '敌对怪物'}`);

      return runSkillTask(actionCtx, { label: `射箭打 ${target.name}`, kind: 'combat', freeMove: false }, async (ctx) => {
        let fired = 0;
        for (let i = 0; i < shotsLimit; i++) {
          throwIfAborted(ctx.signal);
          if (!target.isValid || !ctx.bot.entities[target.id]) {
            return `目标 ${target.name} 已不可见，共射出 ${fired} 箭，未确认击杀`;
          }
          if (!canShoot(ctx.bot)) fail('ATTACK_FAILED',`箭用完了（已射出 ${fired} 箭）`);
          const ok = await shootAt(ctx, target);
          if (ok) {
            fired += 1;
            ctx.log(`射出第 ${fired}/${shotsLimit} 箭`);
          } else {
            fail('ATTACK_FAILED',`无法瞄准 ${target.name}（视线被遮挡或超出射程，已射出 ${fired} 箭）`);
          }
          await sleep(250, ctx.signal);
        }
        return `已向 ${target.name} 射出 ${fired} 箭`;
      });
    },
  },

  {
    name: 'place_block',
    label: '身旁放置方块',
    category: 'world',
    isAsync: true,
    description: '从背包里拿出指定方块（如 crafting_table、furnace、chest、cobblestone）并在身旁找安全平地放下。后台执行。',
    parameters: {
      type: 'object',
      properties: {
        item: { type: 'string', description: '要放置的方块英文 ID，例如 crafting_table、furnace' },
      },
      required: ['item'],
    },
    run(actionCtx, { item }) {
      const itemName = normalizeId(item);
      if (!itemName || countItem(actionCtx.bot, itemName) === 0) {
        fail('INSUFFICIENT_MATERIAL',`背包里没有 ${itemName || item}，无法放置`);
      }
      return runSkillTask(actionCtx, { label: `放置 ${itemName}`, freeMove: false }, async (ctx) => {
        const placed = await placeBlockNear(ctx, itemName);
        return `已在 ${formatPosition(placed.position)} 放好 ${placed.name}`;
      });
    },
  },

  {
    name: 'explore_random',
    label: '随机方向探索',
    category: 'world',
    isAsync: true,
    description: '朝随机方向走一段距离以探索新区域、寻找资源或生物。后台执行。',
    parameters: {
      type: 'object',
      properties: {
        distance: { type: 'number', description: '探索距离（格），默认 48，最大 120' },
      },
    },
    run(actionCtx, { distance = 48 }) {
      const dist = Math.max(10, Math.min(Math.round(Number(distance) || 48), 120));
      return runSkillTask(actionCtx, { label: `探索周围 ${dist} 格`, kind: 'move' }, async (ctx) => {
        const from = ctx.bot.entity.position.clone();
        await explore(ctx, dist);
        const moved = Math.round(from.distanceTo(ctx.bot.entity.position));
        return `探索完成：从 ${formatPosition(from)} 移动到 ${formatPosition(ctx.bot.entity.position)}（移动约 ${moved} 格）`;
      });
    },
  },

  {
    name: 'tidy_inventory',
    label: '整理背包（清杂物）',
    category: 'world',
    isAsync: true,
    description: '当背包空位不足时，自动丢弃花岗岩、闪长岩、安山岩、腐肉等杂物以腾出空间。后台执行。',
    parameters: {
      type: 'object',
      properties: {
        min_free_slots: { type: 'number', description: '至少保留几个空位，默认 4' },
      },
    },
    run(actionCtx, { min_free_slots: minFreeSlots = 4 }) {
      const slots = Math.max(1, Math.min(Math.round(Number(minFreeSlots) || 4), 20));
      return runSkillTask(actionCtx, { label: `整理背包（留 ${slots} 空位）`, freeMove: false }, async (ctx) => {
        const before = ctx.bot.inventory.emptySlotCount();
        await tidyInventory(ctx, slots);
        const after = ctx.bot.inventory.emptySlotCount();
        return `整理完成：背包空格从 ${before} 变为 ${after}`;
      });
    },
  },

  {
    name: 'escape_water',
    label: '脱离水域上岸',
    category: 'survival',
    isAsync: true,
    description: '如果机器人泡在水里，游到最近的陆地上岸。后台执行。',
    parameters: { type: 'object', properties: {} },
    run(actionCtx) {
      return runSkillTask(actionCtx, { label: '脱离水域上岸', kind: 'move', freeMove: false }, async (ctx) => {
        await escapeWater(ctx);
        return `已尝试上岸，当前位置 ${formatPosition(ctx.bot.entity.position)}`;
      });
    },
  },

  {
    name: 'get_flint',
    label: '刷取燧石',
    category: 'nether',
    isAsync: true,
    description: '自动寻找砂砾并反复挖掘/放回，直到获得指定数量的燧石（flint）。后台执行。',
    parameters: {
      type: 'object',
      properties: {
        count: { type: 'number', description: '目标燧石数量，默认 1' },
      },
    },
    run(actionCtx, { count = 1 }) {
      const target = Math.max(1, Math.min(Math.round(Number(count) || 1), 16));
      return runSkillTask(actionCtx, { label: `获取燧石 x${target}` }, async (ctx) => {
        const before = countItem(ctx.bot, 'flint');
        await getFlint(ctx, target);
        const after = countItem(ctx.bot, 'flint');
        return formatQuantityReport('flint', target, before, after, '');
      });
    },
  },

  {
    name: 'fill_water_bucket',
    label: '装满水桶',
    category: 'nether',
    isAsync: true,
    description: '自动准备铁桶、寻找附近水源并装满一桶水（water_bucket）。后台执行。',
    parameters: { type: 'object', properties: {} },
    run(actionCtx) {
      if (countItem(actionCtx.bot, 'water_bucket') > 0) return '背包里已经有水桶（water_bucket）了';
      return runSkillTask(actionCtx, { label: '寻找水源装满水桶' }, async (ctx) => {
        await fillWaterBucket(ctx);
        return '已成功装满水桶（water_bucket）';
      });
    },
  },

  {
    name: 'make_obsidian',
    label: '浇水造并挖黑曜石',
    category: 'nether',
    isAsync: true,
    description: '准备钻石镐与水桶，寻找岩浆池倒水生成黑曜石并挖掘收集到目标数量。后台执行。',
    parameters: {
      type: 'object',
      properties: {
        count: { type: 'number', description: '目标黑曜石数量，默认 10（搭传送门需要 10 块）' },
      },
    },
    run(actionCtx, { count = 10 }) {
      const target = Math.max(1, Math.min(Math.round(Number(count) || 10), 64));
      return runSkillTask(actionCtx, { label: `制造并挖掘黑曜石 x${target}` }, async (ctx) => {
        const before = countItem(ctx.bot, 'obsidian');
        await makeObsidian(ctx, target);
        const after = countItem(ctx.bot, 'obsidian');
        return formatQuantityReport('obsidian', target, before, after, '');
      });
    },
  },

  {
    name: 'build_nether_portal',
    label: '搭建并点燃下界传送门',
    category: 'nether',
    isAsync: true,
    description: '找一块平坦空地用 10 块黑曜石搭 4x5 下界传送门框、用打火石点燃，可选是否立即走进下界。后台执行。',
    parameters: {
      type: 'object',
      properties: {
        enter: { type: 'boolean', description: '点燃后是否立即走进下界，默认 true' },
      },
    },
    run(actionCtx, { enter = true }) {
      return runSkillTask(actionCtx, { label: enter ? '搭建并进入下界传送门' : '搭建下界传送门' }, async (ctx) => {
        const inside = await buildPortal(ctx);
        if (enter) {
          await enterPortal(ctx, inside);
          return `传送门已搭好并成功进入下界（当前维度：${ctx.bot.game.dimension}）`;
        }
        return `传送门已在 ${formatPosition(inside)} 搭好并点燃`;
      });
    },
  },

  {
    name: 'go_to_nether',
    label: '穿过传送门进入下界',
    category: 'nether',
    isAsync: true,
    description: '如果当前不在下界，寻找已记住或附近的下界传送门走进去进入下界。后台执行。',
    parameters: { type: 'object', properties: {} },
    run(actionCtx) {
      if (inNether(actionCtx.bot)) return '已经在下界了';
      return runSkillTask(actionCtx, { label: '前往下界' }, async (ctx) => {
        await goToNether(ctx);
        return `已进入下界（当前维度：${ctx.bot.game.dimension}）`;
      });
    },
  },

  {
    name: 'find_nether_fortress',
    label: '寻找下界要塞',
    category: 'nether',
    isAsync: true,
    description: '在下界中搜索下界砖定位下界要塞（看不到会自动螺旋探索）。需先处于下界。后台执行。',
    parameters: { type: 'object', properties: {} },
    run(actionCtx) {
      if (!inNether(actionCtx.bot)) fail('WRONG_DIMENSION','当前不在下界，请先进入下界（go_to_nether 或 build_nether_portal）');
      return runSkillTask(actionCtx, { label: '寻找下界要塞' }, async (ctx) => {
        const pos = await findFortress(ctx);
        return `找到下界要塞，位置 ${formatPosition(pos)}`;
      });
    },
  },

  {
    name: 'hunt_nether_fortress',
    label: '下界要塞刷怪（烈焰人等）',
    category: 'nether',
    isAsync: true,
    description: '进入下界并定位要塞刷怪笼，举盾防身并用弓箭/近战猎杀指定怪物（如 blaze 刷烈焰棒）。后台执行。',
    parameters: {
      type: 'object',
      properties: {
        mob: { type: 'string', description: '目标怪物英文 ID，默认 blaze' },
        drop_item: { type: 'string', description: '要收集的掉落物英文 ID，默认 blaze_rod' },
        count: { type: 'number', description: '目标掉落物数量，默认 7' },
      },
    },
    run(actionCtx, { mob = 'blaze', drop_item: dropItem = 'blaze_rod', count = 7 }) {
      const mobName = normalizeId(mob) || 'blaze';
      const itemName = normalizeId(dropItem) || 'blaze_rod';
      const target = Math.max(1, Math.min(Math.round(Number(count) || 7), 64));
      return runSkillTask(actionCtx, { label: `下界要塞猎杀 ${mobName}（目标 ${itemName} x${target}）`, kind: 'combat' }, async (ctx) => {
        const before = countItem(ctx.bot, itemName);
        await huntInFortress(ctx, [mobName], () => countItem(ctx.bot, itemName) >= target);
        const after = countItem(ctx.bot, itemName);
        return formatQuantityReport(itemName, target, before, after, '');
      });
    },
  },
];
