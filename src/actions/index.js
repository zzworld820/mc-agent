import { feedback, fail } from './result.js';
// 动作注册表：NPC 会做的所有“动作”和“高级技能”都登记在这里。
//   - 大模型通过 toolDefinitions（function calling）查看当前开启的能力并调用；
//   - Web 控制台通过 listActions() 渲染所有动作/技能表单，支持一键触发和动态开关。
import { setupSurvival } from '../behaviors/survival.js';
import { autonomyActions } from './autonomy.js';
import { combatActions } from './combat.js';
import { gatheringActions } from './gathering.js';
import { haltBot, setupPathfinder } from './helpers.js';
import { itemActions } from './items.js';
import { movementActions } from './movement.js';
import { perceptionActions } from './perception.js';
import { skillActions } from './skills.js';
import { v2Actions } from './v2Actions.js';
import { createTaskManager } from './taskManager.js';
import { createV2Coordinator, setActiveV2 } from '../v2/scheduler.js';

/**
 * @typedef {object} ActionContext
 * @property {import('mineflayer').Bot} bot
 * @property {ReturnType<typeof createTaskManager>} tasks 后台任务管理
 * @property {string} player   是哪个玩家让做的
 * @property {boolean} isWhisper 是不是私聊里说的
 * @property {{ allowDig: boolean, allowCombat: boolean, allowAutonomy: boolean, allowSkills: boolean }} options
 *
 * @typedef {object} Action
 * @property {string} name
 * @property {string} [label]
 * @property {string} [category]
 * @property {boolean} [isAsync]
 * @property {string} description
 * @property {object} parameters JSON Schema
 * @property {(ctx: ActionContext, args: object) => string | Promise<string>} run
 */

// 给基础动作补齐中文名和分类元信息，方便 Web 面板展示
const ACTION_META = {
  look_around: { label: '观察周围环境', category: 'perception', isAsync: false },
  find_block: { label: '搜索最近方块', category: 'perception', isAsync: false },
  check_inventory: { label: '查看背包与状态', category: 'perception', isAsync: false },
  come_to_player: { label: '走到玩家身边', category: 'movement', isAsync: true },
  follow_player: { label: '持续跟随玩家', category: 'movement', isAsync: true },
  go_to: { label: '前往指定坐标', category: 'movement', isAsync: true },
  stop: { label: '立即停止当前任务', category: 'movement', isAsync: false },
  give_item: { label: '送物品给玩家', category: 'items', isAsync: true },
  equip_item: { label: '装备物品 / 盔甲', category: 'items', isAsync: false },
  craft_item: { label: '基础合成（手头材料）', category: 'items', isAsync: false },
  collect_block: { label: '安全采集天然方块', category: 'gathering', isAsync: true },
  pick_up_items: { label: '拾取周围掉落物', category: 'gathering', isAsync: true },
  attack_mob: { label: '战斗 · 进攻 / 防守 / 脱险', category: 'combat', isAsync: true },
};

// 给参数指定前端可视化选择器类型（仅用于 Web 控制台，发给大模型的 toolDefinitions 会自动保持标准 JSON Schema）
const PARAM_PICKERS = {
  chop_tree: { wood: 'wood' },
  build_shelter: { blueprint: 'blueprint', material: 'shelter_material', rotation: 'rotation' },
  repair_home: { material: 'shelter_material' },
  furnish_home: { item: 'furnish_item' },
  come_to_player: { player: 'player' },
  follow_player: { player: 'player' },
  give_item: { player: 'player', item: 'inventory_item' },
  eat_food: { item: 'food' },
  equip_item: { item: 'inventory_item' },
  craft_item: { item: 'item' },
  find_block: { block: 'block' },
  collect_block: { block: 'block' },
  attack_mob: { mob: 'mob' },
  obtain_item: { item: 'item' },
  smart_craft: { item: 'item' },
  mine_blocks: { block: 'block' },
  smelt_item: { item: 'smelt_item' },
  shoot_mob: { mob: 'mob' },
  place_block: { item: 'inventory_block' },
  hunt_nether_fortress: { mob: 'mob', drop_item: 'item' },
  start_autonomy: { from_stage: 'milestone' },
  compare_sites: { blueprint: 'terrain_blueprint' },
  plan_mine_path: { box_id: 'mine_box' },
  dig_to_target: { box_id: 'mine_box' },
  mine_resource: { box_id: 'mine_box' },
  skill_result: { task_id: 'task_id' },
  storage_scan: { scope: 'storage_scope' },
  storage_check: { scope: 'storage_scope' },
  storage_query: { item: 'storage_item' },
  storage_deposit: { items: 'item_counts', keep: 'keep_counts' },
  storage_withdraw: { items: 'storage_item_counts' },
  organize_inventory: { keep: 'keep_counts' },
  storage_plan: { count: 'chest_count' },
  storage_expand: { plan_id: 'storage_plan_id', count: 'chest_count' },
  storage_migrate: { source: 'storage_source', destination: 'storage_dest', categories: 'storage_categories' },
  storage_upgrade: { target_stage: 'storage_stage' },
  scan_terrain: { blueprint: 'terrain_blueprint', rotation: 'rotation' },
  query_terrain: { blueprint: 'terrain_blueprint', rotation: 'rotation' },
  analyze_terrain: { blueprint: 'terrain_blueprint', rotation: 'rotation' },
  plan_site: { blueprint: 'terrain_blueprint', rotation: 'rotation', target_y: 'target_y' },
  clear_site: { plan_id: 'terrain_plan_id', blueprint: 'terrain_blueprint', rotation: 'rotation', target_y: 'target_y' },
  level_ground: { plan_id: 'terrain_plan_id', blueprint: 'terrain_blueprint', rotation: 'rotation', target_y: 'target_y' },
  prepare_site: { plan_id: 'terrain_plan_id', blueprint: 'terrain_blueprint', rotation: 'rotation', target_y: 'target_y' },
  verify_site: { plan_id: 'terrain_plan_id', blueprint: 'terrain_blueprint', rotation: 'rotation', target_y: 'target_y' },
};

// 按类别分组；enabled 返回 false 的组不会出现在发给大模型的工具清单里
const ACTION_GROUPS = [
  { key: 'perception', actions: perceptionActions },
  { key: 'movement', actions: movementActions },
  { key: 'items', actions: itemActions },
  { key: 'gathering', actions: gatheringActions, enabled: (opts) => opts.allowDig },
  { key: 'combat', actions: combatActions, enabled: (opts) => opts.allowCombat },
  { key: 'skills', actions: skillActions, enabled: (opts) => opts.allowSkills },
  { key: 'planner', actions: v2Actions, enabled: (opts) => opts.allowSkills },
  { key: 'autonomy', actions: autonomyActions, enabled: (opts) => opts.allowAutonomy },
];

/**
 * @param {{ allowDig: boolean, allowCombat: boolean, allowAutonomy: boolean, allowSkills?: boolean }} initialOptions
 */
export function createActionRegistry(initialOptions) {
  const options = {
    allowDig: Boolean(initialOptions.allowDig),
    allowCombat: Boolean(initialOptions.allowCombat),
    allowAutonomy: Boolean(initialOptions.allowAutonomy),
    allowSkills: initialOptions.allowSkills ?? true,
  };

  const manualSiteOnly = !initialOptions.allowTerrainLLM;
  const siteFields = new Set(['location_mode','x','z','rotation','auto_prepare','check_ground']);
  function modelParameters(action) {
    if (!manualSiteOnly || action.name !== 'build_shelter') return action.parameters;
    const fields = Object.entries(action.parameters.properties).filter(([k]) => !siteFields.has(k));
    return { ...action.parameters, properties:Object.fromEntries(fields), additionalProperties:false };
  }

  const allEntries = ACTION_GROUPS.flatMap((group) =>
    group.actions.map((action) => ({
      group: group.key,
      checkEnabled: opts => !(manualSiteOnly && action.category === 'terrain') && (!group.enabled || group.enabled(opts)) && (!action.requiresDig || opts.allowDig) && (!action.requiresCombat || opts.allowCombat),
      action: {
        ...ACTION_META[action.name],
        ...action,
      },
    })),
  );

  const names = new Set();
  for (const { action } of allEntries) {
    if (names.has(action.name)) throw new Error('技能名称重复 ' + action.name);
    names.add(action.name);
  }

  let bot = null;
  const optionListeners = new Set();
  // 任务被取消时，立刻让 NPC 停下脚步、停止挖掘
  const tasks = createTaskManager({ onCancel: () => bot && haltBot(bot) });
  // v2 统一调度协调器（SQLite 底座 + 世界隔离 + 树形任务队列 + 零 Token 客观技能统计）
  const v2 = createV2Coordinator({
    db: initialOptions.db ?? null,
    taskManager: tasks,
    autoImportLegacy: initialOptions.autoImportLegacy ?? !process.env.NODE_TEST_CONTEXT,
  });
  setActiveV2(v2);

  // 异步后台任务结束时自动写入零 Token 客观技能统计
  tasks.onFinish(({ task, feedback: fb, durationMs }) => {
    try {
      v2.recordSkillMetric({
        skill: task.skill,
        args: task.args ?? {},
        status: fb?.status ?? 'failed',
        reason: fb?.reason ?? null,
        durationMs: durationMs ?? 0,
        taskId: task.v2NodeId ?? null,
      });
    } catch {
      // 统计写入失败不影响主流程
    }
  });

  function getEnabledActions() {
    return allEntries.filter((entry) => entry.checkEnabled(options)).map((entry) => entry.action);
  }

  return {
    tasks,
    v2,

    /** 读取当前能力开关快照 */
    getOptions() {
      return { ...options };
    },

    /** 运行时动态切换能力开关（Web 控制台可热更新） */
    setOptions(patch) {
      let changed = false;
      for (const key of ['allowDig', 'allowCombat', 'allowAutonomy', 'allowSkills']) {
        if (typeof patch?.[key] === 'boolean' && options[key] !== patch[key]) {
          options[key] = patch[key];
          changed = true;
        }
      }
      if (changed) {
        if (!options.allowCombat && tasks.current?.kind === 'combat') tasks.cancel('战斗开关已关闭');
        for (const listener of optionListeners) listener({ ...options });
      }
      return { ...options };
    },

    onOptionsChange(listener) {
      optionListeners.add(listener);
      return () => optionListeners.delete(listener);
    },

    /** 每次（重新）进服调用：装寻路插件、本能反应与 v2 现场恢复检查 */
    attach(newBot) {
      tasks.cancelAll('重新进服');
      bot = newBot;
      setupPathfinder(bot);
      setupSurvival(bot, { tasks, v2, getAllowCombat: () => options.allowCombat, allowCombat: options.allowCombat });
      try {
        v2.attachBot(bot);
        if (!process.env.NODE_TEST_CONTEXT) v2.startTimerLoop(1000);
      } catch {
        // 隔离环境下保持健壮
      }
    },

    /** 发给大模型的工具清单（动态读取，热切换开关后立即生效） */
    get toolDefinitions() {
      return getEnabledActions().map((action) => ({
        type: 'function',
        function: {
          name: action.name,
          description: action.description,
          parameters: modelParameters(action),
        },
      }));
    },

    /** 列出所有已注册动作与技能（含禁用状态、参数定义与前端选择器类型，供 Web 面板渲染） */
    listActions() {
      return allEntries.map((entry) => {
        const pickers = PARAM_PICKERS[entry.action.name] ?? {};
        const rawProps = entry.action.parameters?.properties ?? {};
        const enrichedProps = {};
        for (const [key, schema] of Object.entries(rawProps)) {
          enrichedProps[key] = pickers[key] ? { ...schema, picker: pickers[key] } : schema;
        }
        return {
          name: entry.action.name,
          label: entry.action.label ?? entry.action.name,
          category: entry.action.category ?? entry.group,
          group: entry.group,
          isAsync: Boolean(entry.action.isAsync),
          enabledForLLM: entry.checkEnabled(options),
          description: entry.action.description,
          parameters: {
            ...(entry.action.parameters ?? { type: 'object' }),
            properties: enrichedProps,
          },
        };
      });
    },

    /**
     * 执行一个动作/技能。不管成功失败都返回一句文字。
     * @param {string} name
     * @param {object} args
     * @param {{ player?: string|null, isWhisper?: boolean, force?: boolean }} context
     *   force = true 时允许 Web 控制台绕过 LLM 开关手动测试任意已注册技能
     * @returns {Promise<string>}
     */
    async run(name, args, context) {
      return (await this.runDetailed(name, args, context)).message;
    },

    async runDetailed(name, args, { player = null, isWhisper = false, force = false, mode = null, v2NodeId = null } = {}) {
      const entry = allEntries.find(item => item.action.name === name);
      let started;
      const startedAt = Date.now();
      const scoped = Object.create(tasks);
      scoped.start = (meta, work) => {
        // 排队后开关可能变化，执行前复查，保持 Web 显式手动测试语义。
        const run = meta.kind === 'combat' && !force ? task => {
          if (!entry.checkEnabled(options)) fail('DISABLED', '战斗能力已关闭');
          return work(task);
        } : work;
        return (started = tasks.start({ ...meta, bot, skill: name, args, mode: mode ?? meta.mode ?? 'replace', v2NodeId: v2NodeId ?? v2.activeTaskNodeId }, run));
      };
      try {
        if (!entry) fail('UNKNOWN_SKILL', `没有叫 ${name} 的动作或技能`);
        if (!force && !entry.checkEnabled(options)) fail('DISABLED', `能力「${name}」当前未开启`);
        if (!force && manualSiteOnly && name==='build_shelter' && Object.keys(args ?? {}).some(k=>siteFields.has(k))) {
          fail('DISABLED','当前只开放自动选址，请省略坐标、方向和地基参数');
        }
        if (name !== 'stop' && entry.group !== 'planner' && !bot?.entity) fail('OFFLINE', '机器人还没进入游戏世界');
        const effective = force ? { allowDig: true, allowCombat: true, allowAutonomy: true, allowSkills: true } : options;
        const value = await entry.action.run({ bot, tasks: scoped, v2, player, isWhisper, options: effective }, args ?? {});
        if (started) {
          return { skill: name, status: 'started', task_id: started.id, run_id: started.runId, queued: Boolean(started.queued), message: value };
        }
        const fb = feedback(name, bot, { value });
        if (entry.group !== 'planner') {
          try {
            v2.recordSkillMetric({ skill: name, args, status: fb.status, reason: fb.reason, durationMs: Date.now() - startedAt, taskId: v2.activeTaskNodeId });
          } catch {}
        }
        return fb;
      } catch (error) {
        const fb = feedback(name, bot, { error });
        if (entry?.group !== 'planner') {
          try {
            v2.recordSkillMetric({ skill: name, args, status: fb.status, reason: fb.reason, durationMs: Date.now() - startedAt, taskId: v2.activeTaskNodeId });
          } catch {}
        }
        return fb;
      }
    },

    /** 当前在做什么，例如“挖 5 个 oak_log（进度：2/5）” */
    describeActivity() {
      return tasks.describe();
    },

    /** 立刻停下（P0 急停：中止物理动作、清空队列、暂停当前任务树并置熔炉锁为仅提醒） */
    interrupt(reason = '玩家叫停') {
      const res = v2.emergencyStop(reason);
      return res.cancelledPhysical || res.pausedRoots.length > 0;
    },
  };
}
