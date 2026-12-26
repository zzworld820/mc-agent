// 通用大型建筑管理模块 BuildingManager 高层动作注册表（收敛为 5 个高信噪比技能，支撑「麦风庄舍」homestead_wheatwind 等多阶段住宅）：
// plan_building / build_building / inspect_building / repair_building / upgrade_building
import { createLogger } from '../logger.js';
import { useMovementProfile } from './helpers.js';
import {
  activatePrimaryResidence,
  buildOrResumeBuilding,
  CONSTRUCTION_PHASES,
  estimateBuildingMaterials,
  inspectBuilding,
  listSupportedBuildingBlueprints,
  previewBuilding,
  repairBuilding,
  upgradeBuilding,
} from '../autonomy/building/manager.js';

const log = createLogger('building');

function runBuildingTask({ bot, tasks, player, isWhisper }, { label, freeMove = false }, work) {
  tasks.start({ label, kind: 'build', owner: player, isWhisper, report: 'always' }, async ({ signal, setProgress, details }) => {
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

export const buildingActions = [
  {
    name: 'plan_building',
    requiresDig: false,
    label: '预览大型建筑选址与物料缺口',
    category: 'building',
    isAsync: true,
    description:
      '只读预览第二套住宅或大型建筑（默认「麦风庄舍」homestead_wheatwind，17×14×13 双层木石屋）的选址、外墙施工区、冲突检查，' +
      '以及总建材、背包+仓库可用量、预留量、净缺口与可延期装饰清单，不施工。',
    parameters: {
      type: 'object',
      properties: {
        blueprint: { type: 'string', default: 'homestead_wheatwind', description: '建筑蓝图 ID（如 homestead_wheatwind）' },
        building_id: { type: 'number', description: '可选：对已登记在建建筑核算剩余缺口' },
        x: { type: 'number', description: '可选：指定西北角 X（留空自动按庄园规划选址）' },
        y: { type: 'number', description: '可选：指定地坪 Y' },
        z: { type: 'number', description: '可选：指定西北角 Z' },
        rotation: { type: 'number', enum: [0, 90, 180, 270], default: 0, description: '顺时针旋转角度' },
        phase: { type: 'string', enum: ['', ...CONSTRUCTION_PHASES], default: '', description: '可选：只核算某一施工阶段' },
      },
      additionalProperties: false,
    },
    run(actionCtx, args = {}) {
      const bpId = args.blueprint || 'homestead_wheatwind';
      return runBuildingTask(actionCtx, { label: `规划建筑与核算物料 (${bpId})`, freeMove: false }, async (ctx) => {
        const explicitOrigin = Number.isInteger(args.x) && Number.isInteger(args.z)
          ? { x: args.x, y: Number.isInteger(args.y) ? args.y : Math.floor(ctx.bot.entity.position.y), z: args.z }
          : null;
        const preview = args.building_id
          ? null
          : previewBuilding(ctx.bot, { blueprintId: bpId, origin: explicitOrigin, rotation: args.rotation ?? 0 });
        if (preview && !preview.ok && !preview.origin) {
          ctx.details.data = preview;
          return `建筑「${bpId}」未找到可用地块：${preview.reason}`;
        }
        const est = estimateBuildingMaterials(ctx.bot, {
          buildingId: args.building_id ?? null,
          blueprintId: bpId,
          origin: preview?.origin ?? explicitOrigin,
          rotation: preview?.rotation ?? (args.rotation ?? 0),
          onlyPhase: args.phase || null,
        });
        ctx.details.data = { preview, materials: est, availableBlueprints: listSupportedBuildingBlueprints() };
        const shortList = Object.entries(est.shortfall).slice(0, 8).map(([k, n]) => `${k}×${n}`).join('、') || '无缺口（可直接开工）';
        const conflictNote = preview && !preview.ok
          ? `；⚠️ 冲突提示：建筑冲突 ${preview.buildingConflicts.length} 处，现场异物 ${preview.fieldConflictCount} 处`
          : '';
        return `建筑「${est.name}」(${est.blueprintId}) 规划坐标 (${est.origin.x},${est.origin.y},${est.origin.z})：入住必需缺口 [${shortList}]，可延期装饰 ${Object.keys(est.deferrableDecor).length} 类${conflictNote}`;
      });
    },
  },
  {
    name: 'build_building',
    requiresDig: true,
    label: '分阶段建造/续建大型住宅（BuildingManager）',
    category: 'building',
    isAsync: true,
    description:
      '由 BuildingManager 驱动建造第二套双层住宅（默认「麦风庄舍」homestead_wheatwind）：' +
      'mode="start" 新建开工；mode="resume" 跨日/补料/重启后核对现场断点续建；mode="decorate" 补齐花坛百叶窗地毯等装修；' +
      'mode="switch_primary" 在新宅通过安全可入住验收后切换为默认起居住宅（同时保留旧 5×6 安全屋为矿井入口）。' +
      '支持高处自动搭拆临时脚手架、部位材料硬约束（绝不拿泥土替结构件）、遇险先下高台再回旧屋，以及创造模式全速建造验收。',
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['start', 'resume', 'decorate', 'switch_primary'], default: 'start', description: '施工模式' },
        building_id: { type: 'number', description: '可选：目标建筑编号（resume/decorate/switch_primary 时可指定，留空自动取最近在建住宅）' },
        blueprint: { type: 'string', default: 'homestead_wheatwind', description: '蓝图 ID，默认 homestead_wheatwind（麦风庄舍）' },
        x: { type: 'number', description: '可选：西北角 X（留空由庄园规划器在旧屋旁选址）' },
        y: { type: 'number', description: '可选：地坪 Y' },
        z: { type: 'number', description: '可选：西北角 Z' },
        rotation: { type: 'number', enum: [0, 90, 180, 270], default: 0, description: '顺时针旋转角度' },
        phase: { type: 'string', enum: ['', ...CONSTRUCTION_PHASES], default: '', description: '可选：仅执行指定单阶段' },
        max_blocks: { type: 'number', minimum: 1, maximum: 5000, default: 2500, description: '单次最多放置方块数（用于分段验收）' },
        allow_temp_window: { type: 'boolean', default: false, description: '缺玻璃板时是否允许先按方案临时封窗并记录待换位置，默认 false' },
        auto_switch_primary: { type: 'boolean', default: false, description: '通过安全可入住验收后是否自动切换为默认住宅，默认 false' },
      },
      additionalProperties: false,
    },
    run(actionCtx, args = {}) {
      const mode = args.mode || 'start';
      if (mode === 'switch_primary') {
        return runBuildingTask(actionCtx, { label: '切换默认起居主宅', freeMove: false }, (ctx) =>
          activatePrimaryResidence(ctx, { buildingId: args.building_id }),
        );
      }
      const bpId = args.blueprint || 'homestead_wheatwind';
      const explicitOrigin = Number.isInteger(args.x) && Number.isInteger(args.z)
        ? { x: args.x, y: Number.isInteger(args.y) ? args.y : Math.floor(actionCtx.bot.entity.position.y), z: args.z }
        : null;
      const labelMap = {
        start: `建造大型住宅 (${bpId})`,
        resume: `断点续建住宅 (${args.building_id ? '#' + args.building_id : bpId})`,
        decorate: `装修住宅 (${args.building_id ? '#' + args.building_id : bpId})`,
      };
      return runBuildingTask(actionCtx, { label: labelMap[mode] ?? `施工 (${bpId})`, freeMove: true }, (ctx) =>
        buildOrResumeBuilding(ctx, {
          buildingId: args.building_id ?? null,
          blueprintId: bpId,
          origin: explicitOrigin,
          rotation: args.rotation ?? 0,
          mode,
          onlyPhase: args.phase || null,
          maxBlocksPerRun: Number(args.max_blocks ?? 2500),
          allowTempWindowSeal: Boolean(args.allow_temp_window),
          autoSwitchPrimary: Boolean(args.auto_switch_primary),
        }),
      );
    },
  },
  {
    name: 'inspect_building',
    requiresDig: false,
    label: '巡检大型建筑进度与入住验收',
    category: 'building',
    isAsync: true,
    description: '只读查验已登记建筑的结构完整度、方块朝向/状态错误、楼梯通行净空、残留脚手架，分别汇报“安全可入住”与“全部装修完成”结论。',
    parameters: {
      type: 'object',
      properties: {
        building_id: { type: 'number', description: '可选：建筑编号，留空取最近登记的住宅' },
      },
      additionalProperties: false,
    },
    run(actionCtx, { building_id: buildingId = null } = {}) {
      return runBuildingTask(actionCtx, { label: '巡检建筑与入住验收', freeMove: false }, async (ctx) => {
        const r = inspectBuilding(ctx.bot, { buildingId });
        ctx.details.data = {
          buildingId: r.buildingId,
          chunkLoaded: r.chunkLoaded,
          percent: r.percent,
          habitableReady: r.habitableReady,
          fullyDecorated: r.fullyDecorated,
          missingRequiredCount: r.missingRequired?.length ?? 0,
          wrongStateCount: r.wrongState?.length ?? 0,
          missingDecorCount: r.missingDecor?.length ?? 0,
          conflictCount: r.unexpectedConflicts?.length ?? 0,
          activeScaffoldCount: r.activeScaffolds?.length ?? 0,
          facilities: r.facilities,
        };
        if (!r.chunkLoaded) {
          return `建筑「${r.name}」(#${r.buildingId}) 当前区块未加载（状态：${r.status}/${r.phase}）`;
        }
        return `建筑「${r.name}」(#${r.buildingId}) 完整度 ${r.percent}%：必需项 ${r.requiredOk}/${r.requiredTotal}，装饰项 ${r.decorOk}/${r.decorTotal}，错态方块 ${r.wrongState.length}，未知冲突 ${r.unexpectedConflicts.length}，未撤脚手架 ${r.activeScaffolds.length}；可入住=${r.habitableReady ? '是' : '否'}，全装修=${r.fullyDecorated ? '是' : '否'}`;
      });
    },
  },
  {
    name: 'repair_building',
    requiresDig: true,
    label: '原址修补大型建筑缺损与错态',
    category: 'building',
    isAsync: true,
    description: '按建筑档案保存的蓝图版本、原点和旋转角度，原址查损（dry_run=true）或修复缺损与方向摆错的方块，未经确认不拆未知玩家冲突方块。',
    parameters: {
      type: 'object',
      properties: {
        building_id: { type: 'number', description: '可选：建筑编号，留空取最近登记住宅' },
        dry_run: { type: 'boolean', default: false, description: 'true 仅查损不施工，默认 false' },
      },
      additionalProperties: false,
    },
    run(actionCtx, { building_id: buildingId = null, dry_run: dryRun = false } = {}) {
      return runBuildingTask(actionCtx, { label: dryRun ? '大型建筑查损' : '原址修复大型建筑', freeMove: true }, (ctx) =>
        repairBuilding(ctx, { buildingId, dryRun: Boolean(dryRun) }),
      );
    },
  },
  {
    name: 'upgrade_building',
    requiresDig: true,
    label: '三方比对原址改建建筑',
    category: 'building',
    isAsync: true,
    description: '将旧版蓝图、新版蓝图与现场实际方块做三方比对，输出保留/新增/替换/拆除/冲突清单（默认 dry_run=true 只预览；未经确认绝不拆玩家改动或有物资箱子）。',
    parameters: {
      type: 'object',
      properties: {
        building_id: { type: 'number', description: '要改建的建筑编号' },
        new_blueprint: { type: 'string', description: '目标新版蓝图 ID' },
        dry_run: { type: 'boolean', default: true, description: '默认 true 只输出差异与冲突清单' },
        confirmed: { type: 'boolean', default: false, description: '玩家已明确确认拆改冲突项时设为 true' },
      },
      required: ['building_id', 'new_blueprint'],
      additionalProperties: false,
    },
    run(actionCtx, { building_id: buildingId, new_blueprint: newBlueprintId, dry_run: dryRun = true, confirmed = false }) {
      return runBuildingTask(actionCtx, { label: dryRun ? '预览建筑原址改建差异' : '执行建筑原址改建', freeMove: true }, async (ctx) => {
        const r = await upgradeBuilding(ctx, {
          buildingId,
          newBlueprintId,
          dryRun: Boolean(dryRun),
          confirmed: Boolean(confirmed),
        });
        return `建筑 #${r.buildingId} (${r.fromBlueprint} → ${r.toBlueprint}) 三方比对${dryRun ? '预览' : '改建完成'}：保留 ${r.keepCount}、新增 ${r.addCount}、替换 ${r.replaceCount}、拆除 ${r.removeCount}、冲突保护 ${r.conflictCount} 处`;
      });
    },
  },
];
