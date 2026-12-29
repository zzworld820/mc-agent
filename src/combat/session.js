import pathfinder from 'mineflayer-pathfinder';
import { sleep, throwIfAborted, useMovementProfile } from '../actions/helpers.js';
import { fail } from '../actions/result.js';
import { aimPoint, cancelDraw } from '../autonomy/skills/archery.js';
import { movement } from './features.js';
import { watchOpponent } from './rival.js';
import { battlefield } from './battlefield.js';
import { formats, ABI } from './tactics.js';
import { rescuing } from './rescue.js';
import { landing } from './perception.js';
import { pickFood, isSafeFood } from '../actions/food.js';
import { sense, bestWeapon, hpOf, visible, safeShot, isFightable, arenaTarget, BOSSES } from './sense.js';
import { findWeapon, family } from './weapons.js';
import { shieldMove, choose, MOVES, modelMask, ACTIONS, underThreat } from './tactics.js';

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
      pvp=false,
      goal = 'kill',
      weapon = 'auto',
      offhand = 'auto',
      mode = 'rule',
      actor,
      passive = false,
      version = actor?.version,
      modern = actor?.version >= 3,
      allowClutch = process.env.MG_COMBAT_WATER === 'true',
      adaptive = actor?.version >= 2 && weapon === 'auto' && ['ml', 'hybrid'].includes(mode),
    },
  ) {
    if (sessions.has(bot)) fail('BUSY', '已在战斗中');
    throwIfAborted(signal);
    Object.assign(this, { bot, signal, focus, goal, weapon, offhand, mode, actor, passive });
    this.adaptive = adaptive;
    this.pvp=pvp;
    if(pvp) {
      this.placed=(old,next)=>{
        if(old?.name==='air' && next?.boundingBox==='block' && focus.isValid &&
          next.position.distanceTo(focus.position)<4 && visible(bot,focus)) this.lastBuild=Date.now();
      };
      bot.on('blockUpdate',this.placed);
    }
    this.modern = modern;
    this.format=actor?.format??formats[version]??ABI;
    if(version>=5) {
      this.field=battlefield(bot);
      this.field.round=Date.now();
    }
    this.allowClutch = allowClutch;
    this.keys = [];
    this.lastHit = lastSwings.get(bot) ?? 0;
    this.disabledUntil = 0;
    this.swings = new WeakMap();
    this.trajectory = null;
    this.ranged = {draws:0, loads:0, cancelled:{}, blocked:0};
    this.dead = new Set();
    this.stats = { switches: 0, swings: 0, shots: 0, guards: 0, meals: 0, decisions: 0, disagreements: 0 };
    this.stats.ranged=this.ranged;
    this.death = (e) => {
      if (e && (isFightable(e) || arenaTarget(e, this.arenaTargets) || e === focus)) this.dead.add(e);
    };
    this.swing = (e) => {
      if (e && (!this.pvp || (e === this.focus && visible(bot,e)))) this.swings.set(e, Date.now());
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
    if (!this.adaptive && weapon && b.heldItem?.name !== weapon.name) await this.equip(weapon, 'hand');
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

  beginWave(now = performance.now()) {
    this.waveStarted = now;
  }

  state(now = performance.now()) {
    const s = sense(this.bot, this);
    // Position deltas capture strafing even when entity.velocity is stale.
    const t=s.foes[0];
    if(!t?.visible) this.trajectory=null;
    else {
      const prev=this.trajectory, dt=prev && now-prev.at;
      if(prev?.entity!==t.entity || dt>350) {
        this.trajectory={entity:t.entity,at:now,pos:t.entity.position.clone()};
      } else if(dt>=125) {
        const v=t.entity.position.minus(prev.pos).scaled(50/dt);
        this.trajectory={entity:t.entity,at:now,pos:t.entity.position.clone(),
          velocity:Math.hypot(v.x,v.z)<=.32?v:undefined};
      }
    }
    if(this.pvp) s.rival=watchOpponent(this,s.foes[0]);
    if(this.field) {
      const v=s.foes[0]?.offset,n=v && Math.hypot(v.x,v.z);
      s.build=this.field.options(n?v.x/n:1,n?v.z/n:0);
    }
    // Start on contact, after preparation. Retargeting never restarts this clock.
    if (this.waveStarted == null && s.foes.length) this.beginWave(now);
    s.waveSeconds = Math.max(0, now - (this.waveStarted ?? now)) / 1000;
    return s;
  }

  decide(s) {
    // PPO was trained at 5 Hz. Recheck the movement mask and emergencies every tick.
    const now = Date.now();
    const hold = this.held;
    if (
      hold &&
      now < hold.until &&
      hold.target === s.foes[0]?.entity &&
      !underThreat(s) &&
      modelMask(s)[ACTIONS.indexOf(hold.decision.action)]
    )
      return hold.decision;
    this.held = null;
    const decision = choose(s, this.mode, this.actor);
    if (
      (this.mode === 'ml' || this.mode === 'hybrid') &&
      (MOVES.includes(decision.action) || movement[decision.action]) &&
      !underThreat(s)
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
    for (const key of this.keys) b.setControlState(key, false);
    this.keys = [];
  }

  release(reason="interrupted") {
    const b = this.bot;
    if (!this.use) return;
    if (this.use === 'shoot') {
      const counts=this.ranged.cancelled;
      counts[reason]=(counts[reason]??0)+1;
      const slot=b.quickBarSlot;
      cancelDraw(b);
      // Cancelling by changing slots can leave arrows in hand indefinitely.
      if(!this.closed && this.adaptive && b.inventory.slots[36+slot]?.name===this.drawing)
        b.setQuickBarSlot(slot);
    }
    // Mineflayer can clear usingHeldItem on unrelated entity status packets.
    else b.deactivateItem();
    this.use = null;
  }

  async lineUp(target,crossbow) {
    const b=this.bot;
    const use=this.use;
    const motion=this.trajectory?.entity===target?this.trajectory.velocity:undefined;
    const point=aimPoint(b,target,motion,1);
    if(!point || !safeShot(b,target,crossbow,point)) return false;
    await this.face(target,point);
    // Forced look updates the client immediately, the server on the next tick.
    if(b.waitForTicks) await b.waitForTicks(1);
    this.check();
    const distance=target.position.distanceTo(b.entity.position);
    return this.use===use && distance>=3 && distance<=28 && !this.dead.has(target) &&
      (!this.pvp || (target===this.focus && ![1,3].includes(b.players?.[target.username]?.gamemode))) &&
      b.health>6 && !rescuing(b) && target.isValid && b.entities[target.id]===target &&
      b.heldItem?.name===(crossbow?'crossbow':'bow') &&
      safeShot(b,target,crossbow) && safeShot(b,target,crossbow,point);
  }

  async face(e, point) {
    await this.bot.lookAt(point ?? e.position.offset(0, (e.height ?? 1.8) * 0.65, 0), true);
    this.check();
  }

  // Once selected, re-check the actual landing block each physics tick, independently of PPO.
  async startClutch() {
    const b = this.bot, item = b.inventory.items().find(i => i.name === 'water_bucket');
    if (!item || !this.allowClutch) return;
    this.stopMoving();
    this.release();
    await this.equip(item,'hand');
    const started = Date.now();
    let pending = false;
    const tick = async () => {
      if (pending) return;
      pending = true;
      try {
        if (this.closed || b.entity.onGround || b.entity.isInWater || b.heldItem?.name !== 'water_bucket'
            || Date.now()-started > 2200) return this.endClutch();
        const f = landing(b,b.inventory.items(),this);
        if (!f.allowed || f.height > 2.7) return;
        await b.lookAt(f.pos.offset(0.5,1,0.5),true);
        if (this.clutch !== tick || this.closed || b.entity.onGround || b.heldItem?.name !== 'water_bucket') return;
        const hit = b.blockAtCursor(4.5);
        if (hit?.face === 1 && hit.position.equals(f.pos)) {
          const field=b.username?battlefield(b):null;
          const record=field?.begin(f.pos.offset(0,1,0),'water','water_clutch');
          b.activateItem();
          if(record) {
            await b.waitForTicks(3);
            field.confirm(record,b.inventory.items().some(i=>i.name==='bucket'));
          }
          this.endClutch();
        }
      } catch {
        this.endClutch();
      } finally {
        pending = false;
      }
    };
    this.clutch = tick;
    b.on('physicsTick', tick);
    await tick();
  }

  endClutch() {
    if (this.clutch) this.bot.off('physicsTick',this.clutch);
    this.clutch = null;
  }

  async apply(s, action) {
    this.check();
    const b = this.bot,
      now = Date.now(),
      target = s.foes[0]?.entity;
    if (this.clutch || rescuing(b)) return;
    if(this.pvp && (!target || !target.isValid || target!==this.focus ||
       [1,3].includes(b.players?.[target.username]?.gamemode) || !visible(b,target))) {
      this.release();
      this.stopMoving();
      return;
    }
    if(this.pvp && (!this.actor || this.mode==='shadow') && ['shoot','strike'].includes(action)) action='wait';
    if (action === 'water_clutch' && modelMask(s)[ACTIONS.indexOf(action)]) return this.startClutch();
    this.lastAction = action;
    if (s.hp <= 8 && !s.totem) await this.prepareOffhand();
    if (this.use === 'guard' && (!s.shield || !b.usingHeldItem)) this.release();
    if (this.use === 'eat') {
      if (b.food > this.beforeFood || (this.eatingGold &&
          b.inventory.items().filter(i=>i.name==='golden_apple').reduce((n,i)=>n+i.count,0)<this.eatingGold)) {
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
    if (this.adaptive && this.beforeMeal === 'fist' && !this.use) {
      this.beforeMeal = null;
      const empty = b.inventory.slots.slice(36,45).findIndex(v => !v);
      if (empty >= 0) b.setQuickBarSlot(empty);
      return;
    }
    if (this.adaptive && this.beforeMeal && !this.use) {
      const item = findWeapon(b.inventory.items(), this.beforeMeal);
      this.beforeMeal = null;
      if (item) {
        await this.equip(item, 'hand');
        return;
      }
    }
    if (this.use === 'shoot') {
      this.stopMoving();
      const crossbow = this.drawing === 'crossbow';
      const rush = s.projectile != null || s.foes.some((e) => e.visible && e.d < (e.explosive ? 4 : 3));
      const draw = now - this.startedUse;
      const reason=target!==this.aim || !target?.isValid ? 'target' :
        b.heldItem?.name!==this.drawing ? 'hand' :
        (s.hp<=6 && ['rule','shadow'].includes(this.mode)) || s.goal==='escape' ? 'retreat' :
        s.foes[0].d<3 ? 'close' : !s.clearShot ? 'blocked' :
        rush && draw<800 ? 'threat' : null;
      if(reason) this.release(reason);
      else {
        if (draw >= (crossbow ? 1350 : 1100) || (rush && !crossbow)) {
          if(!await this.lineUp(target,crossbow)) {
            this.release('blocked');
            return;
          }
          this.use = null;
          b.deactivateItem();
          if (crossbow) this.ranged.loads++;
          else this.stats.shots++;
        } else {
          await this.face(target, aimPoint(b, target));
          if(s.safe.back && s.foes.some(e=>e.visible && (e.d<7 || (!e.ranged && e.d<9)))) {
            this.move='back';
            b.setControlState('back',true);
          }
        }
        return;
      }
    }
    if (!modelMask(s,this.format)[this.format.actions.indexOf(action)]) action = 'wait';
    if(this.field && s.build?.[action]) {
      this.release();
      this.stopMoving();
      this.beforeMeal=s.held;
      await this.field.perform(action,s.build[action],()=>this.check());
      return;
    }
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
    if (this.adaptive && action.startsWith('equip_')) {
      const item = findWeapon(b.inventory.items(), action.slice(6));
      if (item) {
        await this.equip(item, 'hand');
        this.stats.switches++;
      }
      return;
    }
    if (action === 'guard') {
      const threat = s.missile?.entity ?? target;
      if (threat) await this.face(threat);
      if (this.use !== 'guard' && b.inventory.slots[45]?.name === 'shield') {
        b.activateItem(true);
        this.use = 'guard';
        this.stats.guards++;
      }
      if (this.use==='guard') {
        this.move=shieldMove(s);
        if (this.move) b.setControlState(this.move,true);
      }
      return;
    }
    if (action === 'eat' || action === 'golden_apple') {
      const gold = action === 'golden_apple';
      const normal = b.inventory.items().filter(i => !i.name.includes('golden_apple') && isSafeFood(b,i.name))
        .sort((a,c) => b.registry.foodsByName[c.name].foodPoints - b.registry.foodsByName[a.name].foodPoints)[0];
      if (this.modern && !gold && !normal) return;
      const food = gold ? pickFood(b,'golden_apple') : this.modern ? normal : pickFood(b);
      this.eatingGold = gold ? b.inventory.items().filter(i=>i.name==='golden_apple').reduce((n,i)=>n+i.count,0) : 0;
      this.beforeMeal = s.held;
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
      const crossbow = this.adaptive && s.held === 'crossbow';
      if (!crossbow && b.heldItem?.name !== 'bow')
        await this.equip(
          b.inventory.items().find((i) => i.name === 'bow'),
          'hand',
        );
      const name = crossbow ? 'crossbow' : 'bow';
      if (!target.isValid || b.heldItem?.name !== name || !safeShot(b, target, crossbow)) return;
      if (crossbow && s.loaded) {
        if(!await this.lineUp(target,true)) { this.ranged.blocked++; return; }
        b.activateItem();
        b.deactivateItem();
        this.stats.shots++;
        return;
      }
      await this.face(target, aimPoint(b, target));
      if (!target.isValid || b.entities[target.id] !== target || !safeShot(b, target, crossbow)) return;
      this.ranged.draws++;
      this.drawing = name;
      this.aim = target;
      this.startedUse = Date.now();
      b.activateItem();
      this.use = 'shoot';
      return;
    }
    const weapon = bestWeapon(b, this.weapon);
    if (!this.adaptive && weapon && b.heldItem?.name !== weapon.name) await this.equip(weapon, 'hand');
    await this.face(target);
    if (movement[action]) {
      const next = this.state();
      if (!modelMask(next)[ACTIONS.indexOf(action)]) return;
      this.keys = movement[action];
      for (const k of this.keys) b.setControlState(k,true);
    } else if (MOVES.includes(action)) {
      this.move = action;
      b.setControlState(action, true);
    } else if (
      action === 'strike' &&
      (!this.adaptive || family(b.heldItem?.name) === s.held) &&
      (isFightable(target) || arenaTarget(target, this.arenaTargets) ||
        (this.pvp && this.actor?.version===6 && target===this.focus && target.type==='player' &&
          ![1,3].includes(b.players?.[target.username]?.gamemode)) ||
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
    this.endClutch();
    this.signal.removeEventListener('abort', this.close);
    const b = this.bot;
    if(this.placed) b.off('blockUpdate',this.placed);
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
      if (s.hp <= 6 && ['rule', 'shadow'].includes(session.mode)) session.goal = 'escape';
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
    if(session.field && !signal.aborted) {
      await session.field.cleanup(()=>signal.aborted || rescuing(bot) || !!activeSession(bot));
      session.stats.cleanup=session.field.stats();
    }
  }
}
