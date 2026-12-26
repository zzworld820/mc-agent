import pathfinder from 'mineflayer-pathfinder';
import { sleep, throwIfAborted, useMovementProfile } from '../actions/helpers.js';
import { fail } from '../actions/result.js';
import { aimPoint, cancelDraw } from '../autonomy/skills/archery.js';
import { pickFood } from '../actions/food.js';
import { sense, bestWeapon, hpOf, visible, safeShot, isFightable, BOSSES } from './sense.js';
import { choose, MOVES, legal, ACTIONS, safetyOverride } from './tactics.js';

const sessions = new WeakMap();
const lastSwings = new WeakMap();
const armor = ['helmet', 'chestplate', 'leggings', 'boots'];
const materials = ['netherite', 'diamond', 'iron', 'chainmail', 'copper', 'golden', 'leather'];
const slots = ['head', 'torso', 'legs', 'feet'];
export const activeSession = (bot) => sessions.get(bot);

// One owner of movement, hands and combat listeners. Also used by the isolated Fabric arena.
export class CombatSession {
  constructor(
    bot,
    {
      signal,
      focus,
      goal = 'kill',
      weapon = 'auto',
      offhand = 'auto',
      mode = 'rule',
      actor,
      passive = false,
    },
  ) {
    if (sessions.has(bot)) fail('BUSY', '已在战斗中');
    throwIfAborted(signal);
    Object.assign(this, { bot, signal, focus, goal, weapon, offhand, mode, actor, passive });
    this.lastHit = lastSwings.get(bot) ?? 0;
    this.disabledUntil = 0;
    this.swings = new WeakMap();
    this.dead = new Set();
    this.stats = { swings: 0, shots: 0, guards: 0, meals: 0, decisions: 0, disagreements: 0 };
    this.death = (e) => {
      if (e && (isFightable(e) || e === focus)) this.dead.add(e);
    };
    this.swing = (e) => {
      if (e) this.swings.set(e, Date.now());
    };
    this.cooldown = (p) => {
      if (p.cooldownGroup?.endsWith('shield')) this.disabledUntil = Date.now() + p.cooldownTicks * 50;
    };
    this.close = this.close.bind(this);
    bot.on('entityDead', this.death);
    bot.on('entitySwingArm', this.swing);
    bot._client.on('set_cooldown', this.cooldown);
    bot.once('end', this.close);
    signal.addEventListener('abort', this.close, { once: true });
    sessions.set(bot, this);
  }

  check() {
    throwIfAborted(this.signal);
    if (!this.bot.entity || this.closed) fail('OFFLINE', '战斗已断开');
    if (!(this.bot.health > 0)) fail('DEAD', '战斗中死亡');
    if (this.bot.currentWindow) fail('HAND_BUSY', '容器窗口正在使用');
  }

  async equip(item, slot) {
    this.check();
    if (!item) return;
    await this.bot.equip(item, slot);
    this.check();
    if (slot === 'hand') {
      this.lastHit = Date.now();
      lastSwings.set(this.bot, this.lastHit);
    }
  }

  async prepare() {
    this.check();
    const b = this.bot;
    if (b.targetDigBlock || b.usingHeldItem) fail('HAND_BUSY', '仍在挖掘或使用物品');
    if (b._movementProfile === 'free') useMovementProfile(b, 'safe');
    await this.prepareOffhand();
    const weapon = bestWeapon(b, this.weapon);
    if (weapon && b.heldItem?.name !== weapon.name) await this.equip(weapon, 'hand');
    // Do not remove an elytra or replace equipped armor (piglin gold, enchantments).
    for (const [i, kind] of armor.entries()) {
      if (b.inventory.slots[5 + i] || this.passive) continue;
      const item = materials
        .map((name) => b.inventory.items().find((v) => v.name === name + '_' + kind))
        .find(Boolean);
      if (item) await this.equip(item, slots[i]);
    }
  }

  async prepareOffhand() {
    const b = this.bot,
      hand = b.inventory.slots[45]?.name;
    if (this.offhand === 'keep') return;
    const totem = 'totem_of_undying';
    const preferTotem =
      this.offhand === 'totem' || b.health <= 8 || (this.offhand === 'auto' && hand === totem);
    for (const name of preferTotem ? [totem, 'shield'] : ['shield', totem]) {
      if (hand === name) return;
      const item = b.inventory.items().find((i) => i.name === name);
      if (item) {
        this.release();
        await this.equip(item, 'off-hand');
        return;
      }
    }
  }

  state() {
    return sense(this.bot, this);
  }

  decide(s) {
    // PPO was trained at 5 Hz. Recheck the movement mask and emergencies every tick.
    const now = Date.now();
    const hold = this.held;
    if (
      hold &&
      now < hold.until &&
      hold.target === s.foes[0]?.entity &&
      !safetyOverride(s) &&
      legal(s)[ACTIONS.indexOf(hold.decision.action)]
    )
      return hold.decision;
    this.held = null;
    const decision = choose(s, this.mode, this.actor);
    if (
      (this.mode === 'ml' || this.mode === 'hybrid') &&
      MOVES.includes(decision.action) &&
      !safetyOverride(s)
    )
      this.held = { decision, target: s.foes[0]?.entity, until: now + 200 };
    this.stats.decisions++;
    if (decision.pick && decision.pick !== decision.base) this.stats.disagreements++;
    if (decision.fallback) {
      this.stats.fallback = decision.fallback;
      this.mode = 'rule';
    }
    return decision;
  }

  stopMoving() {
    const b = this.bot;
    if (this.follow && b.pathfinder?.goal === this.follow) b.pathfinder.setGoal(null);
    this.follow = null;
    if (this.move) b.setControlState(this.move, false);
    this.move = null;
  }

  release() {
    const b = this.bot;
    if (!this.use) return;
    if (this.use === 'shoot') cancelDraw(b);
    // Mineflayer can clear usingHeldItem on unrelated entity status packets.
    else b.deactivateItem();
    this.use = null;
  }

  async face(e, point) {
    await this.bot.lookAt(point ?? e.position.offset(0, (e.height ?? 1.8) * 0.65, 0), true);
    this.check();
  }

  async apply(s, action) {
    this.check();
    const b = this.bot,
      now = Date.now(),
      target = s.foes[0]?.entity;
    if (s.hp <= 8 && !s.totem) await this.prepareOffhand();
    if (this.use === 'guard' && (!s.shield || !b.usingHeldItem)) this.release();
    if (this.use === 'eat') {
      if (b.food > this.beforeFood) {
        this.stats.meals++;
        this.release();
      } else if (
        now - this.startedUse > 2600 ||
        s.projectile != null ||
        s.foes.some((e) => e.visible && e.d < 5)
      )
        this.release();
      else return;
    }
    if (this.use === 'shoot') {
      this.stopMoving();
      const rush = s.projectile != null || s.foes.some((e) => e.visible && e.d < (e.explosive ? 4 : 3));
      const draw = now - this.startedUse;
      if (
        target !== this.aim ||
        !s.clearShot ||
        (rush && draw < 800) ||
        s.hp <= 6 ||
        s.goal === 'escape' ||
        b.heldItem?.name !== 'bow' ||
        !target?.isValid
      ) {
        this.release();
      } else {
        await this.face(target, aimPoint(b, target));
        if (
          target.isValid &&
          b.entities[target.id] === target &&
          (draw >= 1100 || rush) &&
          safeShot(b, target)
        ) {
          this.use = null;
          b.deactivateItem();
          this.stats.shots++;
        } else if (s.safe.back && s.foes.some((e) => !e.ranged && e.d < 9)) {
          this.move = 'back';
          b.setControlState('back', true);
        }
        return;
      }
    }
    if (!legal(s)[ACTIONS.indexOf(action)]) action = 'wait';
    if (action !== 'guard') this.release();
    if (action === 'forward' && target && s.route && b.pathfinder) {
      if (!this.follow || this.follow.entity !== target || b.pathfinder.goal !== this.follow) {
        this.stopMoving();
        this.follow = new pathfinder.goals.GoalFollow(target, 2);
        b.pathfinder.setGoal(this.follow, true);
      }
      return;
    }
    this.stopMoving();
    if (action === 'guard') {
      const threat = s.missile?.entity ?? target;
      if (threat) await this.face(threat);
      if (this.use !== 'guard' && b.inventory.slots[45]?.name === 'shield') {
        b.activateItem(true);
        this.use = 'guard';
        this.stats.guards++;
      }
      return;
    }
    if (action === 'eat') {
      const food = pickFood(b);
      if (b.heldItem?.name !== food.name) await this.equip(food, 'hand');
      this.beforeFood = b.food;
      this.startedUse = Date.now();
      b.activateItem();
      this.use = 'eat';
      return;
    }
    if (!target && s.missile && MOVES.includes(action)) {
      await this.face(s.missile.entity);
      this.move = action;
      b.setControlState(action, true);
      return;
    }
    if (!target || !target.isValid || b.entities[target.id] !== target) return;
    if (action === 'shoot') {
      if (b.heldItem?.name !== 'bow')
        await this.equip(
          b.inventory.items().find((i) => i.name === 'bow'),
          'hand',
        );
      if (!target.isValid || b.heldItem?.name !== 'bow' || !safeShot(b, target)) return;
      await this.face(target, aimPoint(b, target));
      this.aim = target;
      this.startedUse = Date.now();
      b.activateItem();
      this.use = 'shoot';
      return;
    }
    const weapon = bestWeapon(b, this.weapon);
    if (weapon && b.heldItem?.name !== weapon.name) await this.equip(weapon, 'hand');
    await this.face(target);
    if (MOVES.includes(action)) {
      this.move = action;
      b.setControlState(action, true);
    } else if (
      action === 'strike' &&
      (isFightable(target) ||
        (target === this.focus && this.goal === 'boss' && BOSSES.includes(target.name))) &&
      target.isValid &&
      b.entities[target.id] === target &&
      target.position.distanceTo(b.entity.position) <= 3 &&
      Date.now() - this.lastHit >= s.delay &&
      visible(b, target)
    ) {
      b.attack(target);
      this.lastHit = Date.now();
      lastSwings.set(b, this.lastHit);
      this.stats.swings++;
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.signal.removeEventListener('abort', this.close);
    const b = this.bot;
    b.off('end', this.close);
    b.off('entityDead', this.death);
    b.off('entitySwingArm', this.swing);
    b._client.off('set_cooldown', this.cooldown);
    sessions.delete(b);
    try {
      this.stopMoving();
    } finally {
      this.release();
    }
  }
}

export function confirmed(bot, session, target) {
  return session.dead.has(target) || hpOf(bot, target) === 0;
}

export async function runFight(session, { setProgress = () => {}, trace = () => {}, timeout = 60000 } = {}) {
  const { bot, focus, signal, goal } = session;
  const needsDeath = ['kill', 'xp', 'boss'].includes(goal);
  const start = Date.now();
  let safeSince = 0,
    lastLog = 0;
  try {
    await session.prepare();
    while (Date.now() - start < timeout) {
      session.check();
      if (needsDeath && confirmed(bot, session, focus)) return '已确认 ' + focus.name + ' 死亡';
      if (needsDeath && (!focus.isValid || bot.entities[focus.id] !== focus))
        fail('TARGET_LOST', '目标消失，无法确认死亡');
      if (needsDeath && focus.position.distanceTo(bot.entity.position) > 32)
        fail('OUT_OF_RANGE', '目标已离开 32 格范围');
      const s = session.state();
      const danger = s.missile || s.foes.some((e) => e.visible && e.d < (e.ranged ? 16 : 8));
      if (s.hp <= 6) session.goal = 'escape';
      if (session.goal === 'escape' || goal === 'defend') {
        if (danger) safeSince = 0;
        else {
          session.stopMoving();
          session.release();
          safeSince ||= Date.now();
          if (Date.now() - safeSince >= 800) {
            if (needsDeath) fail('LOW_HEALTH', '低血量已脱险，击杀目标未完成');
            return '已脱离可见威胁';
          }
          await sleep(50, signal);
          continue;
        }
      }
      const d = session.decide(s);
      trace(s, d);
      if (Date.now() - lastLog >= 1000) {
        setProgress(
          session.mode +
            ' / ' +
            session.goal +
            ' / ' +
            d.action +
            '，生命 ' +
            s.hp +
            '，敌人 ' +
            s.foes.length,
        );
        lastLog = Date.now();
      }
      await session.apply(s, d.action);
      await sleep(50, signal);
    }
    fail('TIMEOUT', '战斗超时，未确认达成目标');
  } finally {
    session.close();
  }
}
