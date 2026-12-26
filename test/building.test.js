import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Vec3 } from 'vec3';
import { world } from './support/world.js';
import { openAgentDb, setDefaultDb } from '../src/v2/db.js';
import { createV2Coordinator, setActiveV2 } from '../src/v2/scheduler.js';
import { listBuildings } from '../src/v2/estateState.js';
import {
  instantiateBlueprint,
  listBlueprints,
  loadBlueprint,
  rotateBlockState,
} from '../src/autonomy/blueprints.js';
import { loadHome, loadMineHome, saveHome, setHomeFileForTest } from '../src/autonomy/homeStore.js';
import { shaftLayout } from '../src/autonomy/mining/survey.js';
import { compactTerrainMapForLlm } from '../src/autonomy/terrain/manager.js';
import { blockMatchesSpec } from '../src/autonomy/building/statePlacer.js';
import { removeBuildingScaffolds } from '../src/autonomy/building/scaffold.js';
import {
  activatePrimaryResidence,
  buildOrResumeBuilding,
  estimateBuildingMaterials,
  inspectBuilding,
  previewBuilding,
  repairBuilding,
  upgradeBuilding,
} from '../src/autonomy/building/manager.js';

function createBuildingTestEnv(t, { creative = true } = {}) {
  const db = openAgentDb({ memory: true });
  setDefaultDb(db);
  const v2 = createV2Coordinator({ db, autoImportLegacy: false });
  setActiveV2(v2);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-bldg-home-'));
  setHomeFileForTest(path.join(tmpDir, 'home.json'));
  t.after(() => {
    setActiveV2(null);
    setHomeFileForTest(null);
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const w = world(0, 'grass_block');
  const { bot, ctx, home, set, inventory } = w;
  bot.entities = {};
  bot.time = { timeOfDay: 1000 };
  bot.game.minY = 0;
  bot.game.height = 128;
  bot.lookAt = async () => {};
  bot.entity.position = home.outsidePos.offset(0.5, 0, 0.5);
  if (creative) bot.game.gameMode = 'creative';

  // 支持模拟带完整 block_state（门双格、床双格、楼梯、原木轴、大箱子）的方块放置
  const mockApplyState = (targetPos, blockName, state = {}) => {
    const props = { ...state };
    set(targetPos, blockName, props);
    if (blockName.endsWith('_door') && state.half === 'lower') {
      set(targetPos.offset(0, 1, 0), blockName, { ...props, half: 'upper' });
    }
    if (blockName.endsWith('_bed') && state.part === 'foot') {
      const dir = { north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] }[state.facing ?? 'south'];
      set(targetPos.offset(dir[0], 0, dir[1]), blockName, { ...props, part: 'head' });
    }
  };

  const origDig = bot.dig.bind(bot);
  bot.dig = async (b) => {
    if (b.name === 'ladder') {
      set(b.position, 'air');
      if (bot.game.gameMode !== 'creative') inventory.ladder = (inventory.ladder ?? 0) + 1;
      return;
    }
    return origDig(b);
  };

  bot.placeBlock = async (ref, face) => {
    const p = ref.position.plus(face);
    const held = bot.heldItem?.name;
    if (!held) return;
    set(p, held, {});
    if (bot.game.gameMode !== 'creative' && inventory[held] > 0) {
      inventory[held]--;
    }
  };

  const oldShelter = {
    ...home,
    basement: { ready: true, depth: 8, layers: 3 },
  };
  const savedOld = saveHome(bot, oldShelter);
  v2.attachBot(bot);

  return { ...w, db, v2, oldShelter: savedOld, mockApplyState };
}

test('麦风庄舍 v2 蓝图解析（含地下工坊 minY=-4）、1536格物料核对、四向旋转状态转换与楼梯自动拐角容错', () => {
  const all = listBlueprints({ includePlanned: true });
  assert.ok(all.some((b) => b.id === 'shelter_basic'));
  assert.ok(all.some((b) => b.id === 'homestead_wheatwind'));

  const bp = loadBlueprint('homestead_wheatwind');
  const plan0 = instantiateBlueprint(bp, new Vec3(0, 67, 0), 0);
  assert.equal(plan0.voxels.length, 1536);
  assert.equal(plan0.minY, -4);
  assert.deepEqual(plan0.materials.totals, bp.materials);
  assert.equal(plan0.entrances.length, 2);
  assert.ok(plan0.stairs?.landing);

  // 旋转 90° 时：facing north -> east，原木 axis x <-> z 互换
  assert.deepEqual(rotateBlockState({ facing: 'north', half: 'bottom' }, 1), { facing: 'east', half: 'bottom' });
  assert.deepEqual(rotateBlockState({ axis: 'x' }, 1), { axis: 'z' });
  assert.deepEqual(rotateBlockState({ axis: 'y' }, 1), { axis: 'y' });

  const plan90 = instantiateBlueprint(bp, new Vec3(0, 67, 0), 90);
  assert.deepEqual([plan90.footprint.width, plan90.footprint.depth], [bp.size.depth, bp.size.width]);
  assert.equal(plan90.entrances[0].out, 'west');

  // 楼梯在山墙/老虎窗谷线被服务端自动变形成 inner_left 时，状态验收必须通过，绝不误判重拆！
  const fakeActualStair = {
    name: 'spruce_stairs',
    getProperties: () => ({ facing: 'south', half: 'bottom', shape: 'inner_left' }),
  };
  assert.equal(
    blockMatchesSpec(fakeActualStair, { block: 'spruce_stairs', state: { facing: 'south', half: 'bottom', shape: 'straight' } }),
    true,
  );
  // 但如果 facing 放反了（north），必须报错拦截
  const wrongFacingStair = {
    name: 'spruce_stairs',
    getProperties: () => ({ facing: 'north', half: 'bottom', shape: 'straight' }),
  };
  assert.equal(
    blockMatchesSpec(wrongFacingStair, { block: 'spruce_stairs', state: { facing: 'south', half: 'bottom', shape: 'straight' } }),
    false,
  );

  // 地形矩阵瘦身检查：剔除 surface_height / surface_block，保留真实地面与 tree_columns
  const compacted = compactTerrainMapForLlm({
    ground_height: [[60, 60]],
    surface_height: [[66, 60]],
    ground_block: [[1, 1]],
    surface_block: [[2, 1]],
    block_dictionary: { 1: 'grass_block', 2: 'oak_leaves' },
  });
  assert.equal(compacted.surface_height, undefined);
  assert.equal(compacted.surface_block, undefined);
  assert.equal(compacted.tree_columns, 1);
  assert.deepEqual(compacted.block_dictionary, { 1: 'grass_block' });
});

test('麦风庄舍全阶段建造、入住验收、双屋共存切换主宅（保留旧屋矿井入口）与查损修复', async (t) => {
  const { bot, ctx, set, db, v2, oldShelter, mockApplyState } = createBuildingTestEnv(t, { creative: true });

  const oldShaft = shaftLayout(oldShelter);
  const newOrigin = { x: 20, y: 67, z: 20 };

  const preview = previewBuilding(bot, { blueprintId: 'homestead_wheatwind', origin: newOrigin, rotation: 0 });
  assert.equal(preview.ok, true);

  // 1) 全阶段建造 17×14×13 麦风庄舍（1087 格）
  const msg = await buildOrResumeBuilding(ctx, {
    blueprintId: 'homestead_wheatwind',
    origin: newOrigin,
    rotation: 0,
    mode: 'start',
    mockApplyState,
  });
  assert.match(msg, /100%/);

  const houses = listBuildings(db, v2.worldId, { type: 'house' });
  assert.equal(houses.length, 1);
  const house = houses[0];

  const report = inspectBuilding(bot, { buildingId: house.id });
  assert.equal(report.habitableReady, true);
  assert.equal(report.fullyDecorated, true);
  assert.equal(report.missingRequired.length, 0);
  assert.equal(report.wrongState.length, 0);
  assert.equal(report.activeScaffolds.length, 0);
  assert.equal(report.facilities.openableChests, 18);

  // 2) 切换麦风庄舍为默认主宅：回家目标指向新宅，但下矿基地 loadMineHome 与梯井坐标仍牢牢锁定旧 5×6 安全屋！
  await activatePrimaryResidence(ctx, { buildingId: house.id });
  const primaryHome = loadHome(bot);
  const mineHome = loadMineHome(bot);
  assert.equal(primaryHome.blueprintId, 'homestead_wheatwind');
  assert.deepEqual(primaryHome.origin, newOrigin);
  assert.equal(mineHome.blueprintId, 'shelter_basic');
  assert.deepEqual(shaftLayout(mineHome).a, oldShaft.a, '切换主宅绝不能改变旧屋矿井坐标');

  // 3) 模拟屋顶被破坏 2 块楼梯 + 1 块楼梯方向摆反，验证 repairBuilding 精准识别并原址修好
  const roofStair = report.plan.voxels.find((v) => v.block === 'spruce_stairs');
  const wallLog = report.plan.voxels.find((v) => v.block === 'spruce_log' && v.state?.axis === 'y');
  set(wallLog.pos, 'air');
  set(roofStair.pos, 'spruce_stairs', { facing: roofStair.state.facing === 'south' ? 'north' : 'south', half: 'bottom', shape: 'straight' });

  const afterDamage = inspectBuilding(bot, { buildingId: house.id });
  assert.equal(afterDamage.missingRequired.length, 1);
  assert.equal(afterDamage.wrongState.length, 1);

  await repairBuilding(ctx, { buildingId: house.id, dryRun: false, mockApplyState });
  const afterRepair = inspectBuilding(bot, { buildingId: house.id });
  assert.equal(afterRepair.missingRequired.length, 0);
  assert.equal(afterRepair.wrongState.length, 0);
  assert.equal(afterRepair.percent, 100);
});

test('生存模式部位建材硬约束（缺原木严禁拿泥土糊）、断点续建、急停拦截、脚手架保护与三方比对改建', async (t) => {
  const { bot, ctx, set, inventory, db, v2, mockApplyState } = createBuildingTestEnv(t, { creative: false });

  // 背包里塞满泥土，只给圆石和少量橡木板，故意不给云杉原木 spruce_log
  Object.assign(inventory, {
    dirt: 256,
    cobblestone: 120,
    oak_planks: 220,
    spruce_planks: 64,
    spruce_log: 0,
  });

  // 1) 开工完成地基层后，进入一楼需要 spruce_log 时必须暂停报错，绝不能拿背包里的 256 块泥土去糊柱子！
  await assert.rejects(
    buildOrResumeBuilding(ctx, {
      blueprintId: 'homestead_wheatwind',
      origin: { x: 25, y: 67, z: 25 },
      rotation: 0,
      mode: 'start',
      mockApplyState,
    }),
    (err) => err.reason === 'INSUFFICIENT_BUILDING_MATERIAL' && /spruce_log/.test(err.message),
  );

  const house = listBuildings(db, v2.worldId, { type: 'house' })[0];
  assert.equal(house.status, 'in_progress');
  const est = estimateBuildingMaterials(bot, { buildingId: house.id });
  assert.ok((est.placedOk.cobblestone ?? 0) > 50, '地基层已放好的方块必须被现场核认计入进度');

  // 2) 玩家急停期间禁止另开 resume 绕过急停锁
  v2.emergencyStop('玩家急停');
  await assert.rejects(
    buildOrResumeBuilding(ctx, { buildingId: house.id, mode: 'resume', mockApplyState }),
    { reason: 'EMERGENCY_PAUSED' },
  );
  v2.clearEmergencyPause();

  // 3) 脚手架撤台安全校验：若某格临时泥土已被玩家改放成石砖，撤台必须跳过绝不误拆
  const p1 = new Vec3(24, 67, 25);
  const p2 = new Vec3(24, 68, 25);
  set(p1, 'stone_bricks'); // 玩家改放的方块
  set(p2, 'dirt');         // 真正的临时脚手架方块
  const rem = await removeBuildingScaffolds(ctx, { origin: { x: 25, y: 66, z: 25 }, outsidePos: new Vec3(35, 67, 35) }, [
    { x: p1.x, y: p1.y, z: p1.z, material: 'dirt', purpose: 'platform' },
    { x: p2.x, y: p2.y, z: p2.z, material: 'dirt', purpose: 'platform' },
  ]);
  assert.equal(rem.removed, 1);
  assert.equal(rem.skippedModified, 1);
  assert.equal(bot.blockAt(p1).name, 'stone_bricks', '被玩家改过的方块绝不能被当成脚手架误拆');
  assert.equal(bot.blockAt(p2).name, 'air');

  // 4) 三方比对改建保护：现场存在不属于旧蓝图的玩家新增方块（如金块）时，列入 conflicts 且未经确认绝不拆除
  const oldShelterBuilding = listBuildings(db, v2.worldId, { type: 'shelter' })[0];
  const playerBlockPos = new Vec3(oldShelterBuilding.origin.x + 1, oldShelterBuilding.origin.y + 1, oldShelterBuilding.origin.z + 1);
  set(playerBlockPos, 'gold_block');

  const modifiedBp = {
    ...loadBlueprint('shelter_basic'),
    id: 'shelter_plus',
  };
  const diff = await upgradeBuilding(ctx, {
    buildingId: oldShelterBuilding.id,
    newBlueprintObj: modifiedBp,
    dryRun: true,
  });
  assert.ok(diff.conflictCount >= 1);
  assert.ok(diff.conflicts.some((c) => c.live === 'gold_block' && c.reason === 'PLAYER_MODIFIED_BLOCK'));

  await assert.rejects(
    upgradeBuilding(ctx, {
      buildingId: oldShelterBuilding.id,
      newBlueprintObj: modifiedBp,
      dryRun: false,
      confirmed: false,
    }),
    { reason: 'UPGRADE_CONFLICT' },
  );
  assert.equal(bot.blockAt(playerBlockPos).name, 'gold_block', '未经玩家确认绝不拆玩家放置的方块');
});
