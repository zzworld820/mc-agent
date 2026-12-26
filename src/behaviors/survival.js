// 本能反应：不用大模型思考、自动发生的行为（就像人饿了会吃东西、被打会还手）。
//   - 饿了自动吃背包里的食物
//   - 敌对怪物贴脸时自动还手（只在空闲或跟随时，不打断砍树之类的任务）
//   - 死了取消当前任务（mineflayer 会自动重生）
//
// 为什么不交给大模型？这些反应要快（几百毫秒内），而且不需要“想”。
// Agent 的常见设计：大模型负责“想做什么”，本能层负责“活下去”。
import { eatFood, isEating } from '../actions/food.js';
import { createLogger } from '../logger.js';
import { equipBestWeapon, isFightable } from '../actions/combat.js';

const log = createLogger('survival');

// 最近一次死亡（记 10 分钟），写进 prompt，玩家问“你怎么死了”时 NPC 才知道自己死过
const DEATH_MEMORY_MS = 10 * 60 * 1000;
const lastDeaths = new WeakMap();

/** 最近 10 分钟内的死亡信息 { time, position }，没有返回 null */
export function recentDeath(bot) {
  const death = lastDeaths.get(bot);
  return death && Date.now() - death.time < DEATH_MEMORY_MS ? death : null;
}

const EAT_WHEN_FOOD_BELOW = 15; // 饱食度满值 20
// 受伤时：饱食度 ≥ 18 才会自动回血，所以掉血了就吃到满，而不是等饿了再吃
const HURT_HEALTH = 14;
const DEFEND_RANGE = 3.5;
const DEFEND_COOLDOWN_MS = 650;

/**
 * @param {import('mineflayer').Bot} bot
 * @param {{ tasks: ReturnType<import('../actions/taskManager.js').createTaskManager>, allowCombat: boolean }} options
 */
export function setupSurvival(bot, { tasks, v2 = null, allowCombat, getAllowCombat }) {
  const isCombatAllowed = () => (typeof getAllowCombat === 'function' ? getAllowCombat() : Boolean(allowCombat));
  trackOwnOxygen(bot);

  // ---- 饿了就吃 ----
  // health 可能早于背包同步，或恰好撞上挖掘。空闲后即使没有新事件也会复查。
  let nextMeal = 0;
  let lastFailure = '';
  async function checkHunger() {
    const now = Date.now();
    if (now < nextMeal || !bot.entity || !(bot.health > 0) || isEating(bot)) return;
    if (!(bot.food < EAT_WHEN_FOOD_BELOW || (bot.health < HURT_HEALTH && bot.food < 20))) return;
    if (['creative','spectator'].includes(bot.game.gameMode)) return;
    if (bot.usingHeldItem || bot.targetDigBlock || bot.currentWindow) return;
    const kind = tasks.current?.kind;
    if (kind && !['follow','move','autonomy'].includes(kind)) return;
    nextMeal = now + 1000;
    try {
      const result = await eatFood(bot);
      lastFailure = '';
      log.info('自动进食，' + result.message);
    } catch (err) {
      nextMeal = Date.now() + (err.reason === 'NO_FOOD' ? 1000 : 5000);
      if (lastFailure !== err.message) log.warn('自动进食失败：' + err.message);
      lastFailure = err.message;
    }
  }
  bot.on('health', checkHunger);
  let nextCheck = 0;
  bot.on('physicsTick', () => {
    const now = Date.now();
    if (now < nextCheck) return;
    nextCheck = now + 1000;
    void checkHunger();
  });

  // ---- 怪物贴脸自动还手 ----
  let lastSwing = 0;
  let lastScan = 0;
  bot.on('physicsTick', () => {
    if (!isCombatAllowed() || isEating(bot)) return;
    const now = Date.now();
    // 每 200ms 扫一次附近实体即可，避免每 50ms 物理帧都遍历全部实体拖慢主线程
    if (now - lastScan < 200) return;
    lastScan = now;
    if (now - lastSwing < DEFEND_COOLDOWN_MS) return;
    const kind = tasks.current?.kind;
    if (kind && !['follow', 'move', 'autonomy'].includes(kind)) return; // 在干别的活（砍树、打指定的怪），不分心

    // 仅在下界才扫描恶魂火球，减少主世界无谓遍历
    if (String(bot.game?.dimension ?? '').includes('nether')) {
      const fireball = bot.nearestEntity(
        (entity) => entity.name === 'fireball' && entity.position.distanceTo(bot.entity.position) <= 4,
      );
      if (fireball) {
        lastSwing = now;
        bot.lookAt(fireball.position, true).then(() => bot.attack(fireball)).catch(() => {});
        return;
      }
    }

    const enemy = bot.nearestEntity(
      (entity) => isFightable(entity) && entity.position.distanceTo(bot.entity.position) <= DEFEND_RANGE,
    );
    if (!enemy) return;

    lastSwing = now;
    equipBestWeapon(bot)
      .then(() => bot.lookAt(enemy.position.offset(0, enemy.height * 0.8, 0), true))
      .then(() => bot.attack(enemy))
      .catch(() => {});
  });

  // ---- 溺水本能自救（踩水换气，避免空闲或等待大模型思考时沉底淹死） ----
  let treadingWater = false;
  let lastWaterCheck = 0;
  bot.on('physicsTick', () => {
    const now = Date.now();
    if (now - lastWaterCheck < 150) return;
    lastWaterCheck = now;
    if (!bot.entity || !(bot.health > 0)) {
      treadingWater = false;
      return;
    }
    if (['creative', 'spectator'].includes(bot.game?.gameMode)) return;
    const feet = bot.entity.position.floored();
    const feetWater = bot.blockAt?.(feet)?.name === 'water';
    const headWater = bot.blockAt?.(feet.offset(0, 1, 0))?.name === 'water';
    const inWater = Boolean(bot.entity.isInWater || feetWater || headWater);
    const lowAir = (bot.ownOxygen ?? 20) <= 12;
    const criticalDrown = headWater && (bot.ownOxygen ?? 20) <= 6;
    const inLava = Boolean(bot.entity.isInLava);
    if (criticalDrown || inLava) {
      if (tasks.current && !['autonomy'].includes(tasks.current.kind)) {
        const msg = inLava ? 'P0 检测到岩浆险情，本地安全层立即抢占中止作业' : `P0 水下氧气告急（${bot.ownOxygen}/20），本地安全层立即抢占上浮`;
        log.warn(msg);
        if (v2) v2.preemptForSafety(msg, 0);
        else tasks.cancel(msg);
      }
    }
    const idleOrSafeToFloat = !tasks.current || criticalDrown || (lowAir && headWater && ['move', 'follow'].includes(tasks.current.kind));

    if (inWater && idleOrSafeToFloat) {
      if (!treadingWater) {
        treadingWater = true;
        if (lowAir) log.warn(`水下氧气偏低（${bot.ownOxygen}/20），本能上浮换气`);
      }
      bot.setControlState?.('jump', true);
    } else if (treadingWater) {
      treadingWater = false;
      bot.setControlState?.('jump', false);
    }
  });

  // ---- 死亡 ----
  bot.on('death', () => {
    lastDeaths.set(bot, { time: Date.now(), position: bot.entity.position.clone() });
    log.warn('NPC 死了，等待重生');
    // 自主发育自己会处理死亡（重生后回去捡东西接着做），别的任务走 P0 安全抢占中止
    if (tasks.current?.kind !== 'autonomy') {
      if (v2) v2.preemptForSafety('NPC 死了', 0);
      else tasks.cancel('NPC 死了');
    }
  });
}

/**
 * 自己的氧气值（满值 20）。不用 mineflayer 自带的 bot.oxygenLevel：
 * 它在处理实体数据时没区分是谁的，附近的鱼、鱿鱼的氧气也会写到 bot.oxygenLevel 上，
 * 结果机器人以为自己快淹死了（测试时因此死循环“上去换气”）。这里只认自己实体的 air_supply。
 */
function trackOwnOxygen(bot) {
  const airSupplyIndex = bot.registry.entitiesByName.player.metadataKeys?.indexOf('air_supply') ?? 1;
  bot.ownOxygen = 20;
  bot._client.on('entity_metadata', (packet) => {
    if (!bot.entity || packet.entityId !== bot.entity.id) return;
    for (const entry of packet.metadata) {
      if (entry.key === airSupplyIndex) {
        bot.ownOxygen = Math.round(entry.value / 15);
        bot.emit('ownBreath', bot.ownOxygen);
      }
    }
  });
}
