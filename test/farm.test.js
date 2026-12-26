import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Vec3 } from 'vec3';
import { world } from './support/world.js';
import { openAgentDb, setDefaultDb } from '../src/v2/db.js';
import { createV2Coordinator, setActiveV2 } from '../src/v2/scheduler.js';
import { listBuildings, listFarms } from '../src/v2/estateState.js';
import { loadHome, saveHome, setHomeFileForTest } from '../src/autonomy/homeStore.js';
import { StorageManager } from '../src/autonomy/storage/manager.js';
import { foodSource } from '../src/autonomy/skills/hunt.js';
import { planFarmGeometry, planGranaryGeometry } from '../src/autonomy/farm/blueprint.js';
import {
  buildFarm,
  expandFarm,
  gatherSeeds,
  harvestWheat,
  inspectFarm,
  plantWheat,
  processFood,
  repairFarm,
} from '../src/autonomy/farm/skills.js';
import { buildOrExpandYard, planEstateLayout, verifyYardClosure, planYardPerimeter } from '../src/autonomy/estate/yard.js';

function createEstateTestEnv(t, { creative = false } = {}) {
  const db = openAgentDb({ memory: true });
  setDefaultDb(db);
  const v2 = createV2Coordinator({ db, autoImportLegacy: false });
  setActiveV2(v2);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-farm-home-'));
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
  // 站到门外平地开始作业，避免轻量 mock 下实时走门槛等待超时
  bot.entity.position = home.outsidePos.offset(0.5, 0, 0.5);
  if (creative) bot.game.gameMode = 'creative';

  // 增强模拟 placeBlock 与锄地、种麦、掉落与合成面包
  bot._tillSoil = async (targetBlock) => {
    set(targetBlock.position, 'farmland', { moisture: 7 });
  };
  bot._craftBreadMock = async (count) => {
    const can = Math.min(count, Math.floor((inventory.wheat ?? 0) / 3));
    inventory.wheat = (inventory.wheat ?? 0) - can * 3;
    inventory.bread = (inventory.bread ?? 0) + can;
    return can;
  };
  const origDig = bot.dig.bind(bot);
  bot.dig = async (b) => {
    if (b.name === 'short_grass' || b.name === 'tall_grass') {
      inventory.wheat_seeds = (inventory.wheat_seeds ?? 0) + 1;
      set(b.position, 'air');
      return;
    }
    if (b.name === 'wheat') {
      const age = Number(b.getProperties?.().age ?? 0);
      if (age >= 7) {
        inventory.wheat = (inventory.wheat ?? 0) + 1;
        inventory.wheat_seeds = (inventory.wheat_seeds ?? 0) + 2;
      } else {
        inventory.wheat_seeds = (inventory.wheat_seeds ?? 0) + 1;
      }
      set(b.position, 'air');
      return;
    }
    return origDig(b);
  };
  bot.placeBlock = async (ref, face) => {
    const p = ref.position.plus(face);
    const held = bot.heldItem?.name;
    if (!held) return;
    if (held === 'wheat_seeds') {
      assert.equal(bot.blockAt(p.offset(0, -1, 0)).name, 'farmland');
      set(p, 'wheat', { age: 0 });
    } else if (held === 'chest') {
      // 按放置时角色水平视线 yaw 反方向确定箱子朝向（与真实 MC 服务端一致），自动配对同向相邻大箱
      const dx = -Math.sin(bot.entity.yaw ?? 0);
      const dz = -Math.cos(bot.entity.yaw ?? 0);
      const chestFacing = Math.abs(dz) >= Math.abs(dx) ? (dz >= 0 ? 'north' : 'south') : (dx >= 0 ? 'west' : 'east');
      let props = { facing: chestFacing, type: 'single', waterlogged: false };
      const west = bot.blockAt(p.offset(-1, 0, 0));
      const east = bot.blockAt(p.offset(1, 0, 0));
      const westType = chestFacing === 'south' ? 'right' : 'left';
      const eastType = chestFacing === 'south' ? 'left' : 'right';
      if (west?.name === 'chest' && west.getProperties().type === 'single' && west.getProperties().facing === chestFacing) {
        set(p.offset(-1, 0, 0), 'chest', { facing: chestFacing, type: westType, waterlogged: false });
        props = { facing: chestFacing, type: eastType, waterlogged: false };
      } else if (east?.name === 'chest' && east.getProperties().type === 'single' && east.getProperties().facing === chestFacing) {
        set(p.offset(1, 0, 0), 'chest', { facing: chestFacing, type: eastType, waterlogged: false });
        props = { facing: chestFacing, type: westType, waterlogged: false };
      }
      set(p, 'chest', props);
    } else if (held.endsWith('_slab')) {
      set(p, held, { type: 'bottom', waterlogged: true });
    } else if (held.endsWith('_fence_gate')) {
      set(p, held, { facing: 'south', open: false, powered: false, in_wall: false });
    } else {
      set(p, held, {});
    }
    if (bot.game.gameMode !== 'creative' && inventory[held] > 0) {
      inventory[held]--;
    }
  };

  const homeWithBasement = {
    ...home,
    basement: { ready: true, depth: 8, layers: 3 },
  };
  saveHome(bot, homeWithBasement);
  v2.attachBot(bot);

  return { ...w, db, v2, home: loadHome(bot) };
}

test('麦田几何与夜间光照模型：15级中心灯笼在 1/2/3/4 水源下全田光照 >= 9，14级火把复现接缝 4/8/12 暗格', () => {
  for (const [bays, expected14] of [[1, 0], [2, 4], [3, 8], [4, 12]]) {
    const plan15 = planFarmGeometry({ x: 0, y: 67, z: 0 }, { bays, centerLightBlock: 'lantern', centerLightLevel: 15 });
    assert.equal(plan15.capacity, 80 * bays);
    assert.equal(plan15.lightReport.belowNineCount, 0, `${bays} 水源 15 级灯笼不应有 <9 的暗格`);
    assert.ok(plan15.lightReport.minPredictedLight >= 9);

    const plan14 = planFarmGeometry({ x: 0, y: 67, z: 0 }, { bays, centerLightBlock: 'torch', centerLightLevel: 14 });
    assert.equal(plan14.lightReport.belowNineCount, expected14);
  }

  const g2 = planGranaryGeometry({ x: 0, y: 67, z: 0 }, { doubleChests: 2 });
  assert.equal(g2.chestPairs.length, 2);
  assert.deepEqual([g2.footprint.width, g2.footprint.depth], [7, 5]);
  const g6 = planGranaryGeometry({ x: 0, y: 67, z: 0 }, { doubleChests: 6 });
  assert.equal(g6.chestPairs.length, 6);
  assert.deepEqual([g6.footprint.width, g6.footprint.depth], [10, 5]);
});

test('农场全生产闭环：采种 -> 建2水源麦田+石顶避雷粮仓 -> 30%种子起步 -> 81%成熟只收熟麦顺手滚雪球补种入粮仓 -> 搓面包自给', async (t) => {
  const { bot, ctx, set, inventory, db, v2 } = createEstateTestEnv(t, { creative: false });

  // 准备铁器时代建农场建材与水桶、锄头
  Object.assign(inventory, {
    water_bucket: 2,
    iron_hoe: 1,
    oak_fence: 180,
    oak_fence_gate: 4,
    oak_sign: 4,
    cobblestone_slab: 64,
    cobblestone: 180,
    cobblestone_wall: 64,
    chest: 16,
    crafting_table: 4,
    lantern: 6,
    torch: 48,
    lightning_rod: 2,
    dirt: 64,
  });

  // 1) 在家外围撒 50 丛野草，验证 gather_seeds 凑够 48 颗种子（30% 麦田量）即返家
  for (let i = 0; i < 52; i++) {
    const gx = 8 + (i % 10);
    const gz = 8 + Math.floor(i / 10);
    set(new Vec3(gx, 67, gz), 'short_grass');
  }
  const seedMsg = await gatherSeeds(ctx, { targetSeeds: 48, radius: 40, returnHome: false });
  assert.match(seedMsg, /48\/48/);
  assert.ok(inventory.wheat_seeds >= 48);

  // 2) 建造 2 水源麦田（160 格）+ 2 大箱石顶避雷粮仓
  const buildMsg = await buildFarm(ctx, { bays: 2, x: 10, z: 10, rotation: 0 });
  assert.match(buildMsg, /160 格/);
  assert.match(buildMsg, /铜避雷针/);
  const farms = listFarms(db, v2.worldId);
  assert.equal(farms.length, 1);

  // 3) 48 颗种子（30% 覆盖率）起步播种，并补 16 颗凑 64 株验证 Codex 52/64=81% 案例
  inventory.wheat_seeds = 64;
  const plantMsg = await plantWheat(ctx);
  assert.match(plantMsg, /64\/160/);
  const updatedFarm = listFarms(db, v2.worldId)[0];
  assert.ok(updatedFarm.nextInspectAt > Date.now());

  // 4) 把其中 52 株设为成熟（age=7），12 株保留嫩苗（age=3）；成熟率 = 52/64 = 81.25% >= 80%！
  const farmPlan = planFarmGeometry(updatedFarm.origin, { bays: 2, rotation: 0 });
  let matured = 0;
  const youngPositions = [];
  for (const c of farmPlan.cropPositions) {
    if (bot.blockAt(c.cropPos)?.name === 'wheat') {
      if (matured < 52) {
        set(c.cropPos, 'wheat', { age: 7 });
        matured++;
      } else {
        set(c.cropPos, 'wheat', { age: 3 });
        youngPositions.push(c.cropPos);
      }
    }
  }

  await inspectFarm(ctx);
  assert.equal(ctx.details.data.plantedCount, 64);
  assert.equal(ctx.details.data.matureCount, 52);
  assert.equal(ctx.details.data.maturityPercent, 81);
  assert.equal(ctx.details.data.lowLightCount, 0);

  // 5) 执行收割：只割 52 株成熟麦（12 株嫩苗完好保留），并用掉落的 104 颗种子把空耕地顺手扩种到 >110 株，小麦入粮仓大箱！
  const harvestMsg = await harvestWheat(ctx);
  assert.match(harvestMsg, /收割成熟麦 52 株/);
  for (const yp of youngPositions) {
    assert.equal(Number(bot.blockAt(yp).getProperties().age), 3, '未熟嫩苗绝不能被误割');
  }
  const afterHarvestFarm = listFarms(db, v2.worldId)[0];
  assert.ok(afterHarvestFarm.plantedCount > 64, '掉落种子应当场滚雪球扩种空耕地');

  const homeNow = loadHome(bot);
  const sm = new StorageManager(ctx, homeNow);
  assert.ok(sm.query('wheat').storage >= 52, '收割的小麦应已存入石顶粮仓大箱');

  // 6) 粮仓有小麦时 foodSource 自动切换到 farm 自给，不再依赖野外狩猎，processFood 取出小麦搓出面包
  assert.equal(foodSource(homeNow, undefined).name, 'farm');
  inventory.bread = 0;
  const foodMsg = await processFood(ctx, { targetBread: 12, reserveWheat: 3, pocketBread: 6 });
  assert.match(foodMsg, /新制作面包 ×12/);
  assert.equal(inventory.bread, 6, '随身保留 6 个口粮，其余存回粮仓');
  assert.ok(new StorageManager(ctx, homeNow).query('bread').storage >= 6);
});

test('模块化无损扩建、庄园围栏“先围新外框再拆旧内墙”与炸箱重建清零旧库存', async (t) => {
  const { bot, ctx, set, db, v2 } = createEstateTestEnv(t, { creative: true });

  // 1) 创造模式一键建成 1 水源农场 + 2 大箱粮仓 + 庄园外围栏
  await buildFarm(ctx, { bays: 1, x: 10, z: 10, rotation: 0, buildYard: true });
  const yardBefore = listBuildings(db, v2.worldId, { type: 'yard' })[0];
  assert.ok(yardBefore);

  // 种上 10 株嫩苗验证扩建 0 破坏
  await plantWheat(ctx);
  const farm1 = listFarms(db, v2.worldId)[0];
  const plan1 = planFarmGeometry(farm1.origin, { bays: 1, rotation: 0 });
  const checkCrop = plan1.cropPositions[0].cropPos;
  assert.equal(bot.blockAt(checkCrop).name, 'wheat');

  // 2) 扩建麦田 1->2 水源 + 粮仓 2->4 大箱：自动联动大院围栏先围合新外框再拆旧内栏
  const expMsg = await expandFarm(ctx, { expandFieldBays: 1, expandGranaryTo: 4 });
  assert.match(expMsg, /2 水源/);
  assert.match(expMsg, /4 大箱/);
  assert.match(expMsg, /大院围栏已自动安全外移/);
  assert.equal(bot.blockAt(checkCrop).name, 'wheat', '扩建后原有麦苗必须 0 破坏');

  const yardAfter = listBuildings(db, v2.worldId, { type: 'yard' })[0];
  assert.ok(yardAfter.bounds.max.x > yardBefore.bounds.max.x);
  const perim = planYardPerimeter(bot, yardAfter.bounds, { refY: 67 });
  assert.equal(verifyYardClosure(bot, perim).closed, true, '外扩后新庄园围栏必须 100% 闭合');

  // 3) 模拟苦力怕炸毁粮仓一个大箱（之前账本记有 30 根小麦），验证 repair_farm 重建空箱后清空旧缓存绝不虚报库存
  const homeNow = loadHome(bot);
  const smBefore = new StorageManager(ctx, homeNow);
  await smBefore.scan('granary');
  const firstGranaryBox = smBefore.book.boxes.find((b) => b.location === 'granary');
  assert.ok(firstGranaryBox);
  // 往模拟容器塞 30 根小麦并扫描入账
  const pos0 = new Vec3(firstGranaryBox.position.x, firstGranaryBox.position.y, firstGranaryBox.position.z);
  const win = await bot.openContainer(bot.blockAt(pos0));
  await win.close();
  firstGranaryBox.items = { wheat: 30 };
  firstGranaryBox.used = 1;
  smBefore.save();
  assert.equal(smBefore.query('wheat').storage, 30);

  // 炸毁该大箱与容器实体数据
  for (const p of firstGranaryBox.positions) {
    const vp = new Vec3(p.x, p.y, p.z);
    set(vp, 'air');
  }
  // 清空底层模拟库存桶
  const rawWin = await bot.openContainer({ position: pos0, getProperties: () => ({ type: 'left' }) });
  await rawWin.withdraw(bot.registry.itemsByName.wheat.id, null, 0).catch(() => {});
  await rawWin.close();
  // 直接重置 chestAt 中的残留模拟数据
  const smCheck = new StorageManager(ctx, homeNow);
  await smCheck.scan('granary');
  assert.equal(smCheck.byId(firstGranaryBox.id).status, 'missing');

  // 重新换新容器坐标数据为空并执行 repair_farm
  const origOpen = bot.openContainer;
  bot.openContainer = async (block) => {
    if (firstGranaryBox.positions.some((p) => p.x === block.position.x && p.z === block.position.z)) {
      return {
        inventoryStart: 54,
        containerItems: () => [],
        items: () => bot.inventory.items(),
        emptySlotCount: () => 12,
        async deposit() {},
        async withdraw() {},
        close() {},
      };
    }
    return origOpen(block);
  };
  const repMsg = await repairFarm(ctx, { dryRun: false });
  assert.match(repMsg, /清空旧缓存并重新盘点/);
  const smAfter = new StorageManager(ctx, loadHome(bot));
  assert.equal(smAfter.query('wheat').storage, 0, '炸毁后重建的空箱必须重新盘点归零，绝不能沿用炸前 30 小麦旧缓存');
});

test('V2 定时器巡检保护：急停期间只提醒不派工，区块未加载标 unknown 延后，成熟达标才唤醒', async (t) => {
  const { bot, ctx, set, db, v2 } = createEstateTestEnv(t, { creative: true });
  await buildFarm(ctx, { bays: 1, x: 10, z: 10, rotation: 0 });
  await plantWheat(ctx);

  const farm = listFarms(db, v2.worldId)[0];
  const plan = planFarmGeometry(farm.origin, { bays: 1, rotation: 0 });
  for (const c of plan.cropPositions) {
    set(c.cropPos, 'wheat', { age: 7 });
  }

  // 把巡检时间拨到已到期
  db.raw.prepare('UPDATE farms SET next_inspect_at = ? WHERE id = ?').run(Date.now() - 1000, farm.id);

  // 1) 玩家急停期间：只触发提醒，绝不触发收割唤醒
  v2.emergencyStop('玩家暂停');
  const reminders = v2.tickTimers(Date.now());
  assert.equal(reminders.some((r) => r.kind === 'farm_reminder'), true);
  assert.equal(reminders.some((r) => r.kind === 'farm_harvest_ready'), false);

  // 2) 解除急停后：现场核验成熟率 100% >= 80%，触发一次 farm_harvest_ready 且上锁防重派工
  v2.clearEmergencyPause();
  db.raw.prepare('UPDATE farms SET next_inspect_at = ? WHERE id = ?').run(Date.now() - 500, farm.id);
  const wakes = v2.tickTimers(Date.now());
  assert.equal(wakes.some((w) => w.kind === 'farm_harvest_ready'), true);
  const duplicateWakes = v2.tickTimers(Date.now());
  assert.equal(duplicateWakes.length, 0, 'inspect_pending 锁定期间不得重复创建收割任务');
});
