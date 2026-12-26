// Seeded approximation for fast training, never used to adjudicate Minecraft hits.
// Distances in blocks, times in seconds. One policy step = four nominal game ticks.
import { MOVES, choose, danger, rule, legal, ACTIONS, safetyOverride } from '../src/combat/tactics.js';

export const scenarios = ['zombie', 'skeleton', 'pack', 'mixed', 'escape', 'duel'];
const DT = 0.2;
function rng(seed) {
  let n = seed >>> 0;
  return () => (n = (Math.imul(1664525, n) + 1013904223) >>> 0) / 4294967296;
}
function fighter(name, x, z) {
  return { name, x, z, hp: 20, food: 15, cd: 0, guard: 0, arrows: 8, meals: 2 };
}
const distance = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
function move(a, dx, dz) {
  if (Math.abs(a.x + dx) < 12 && Math.abs(a.z + dz) < 12) {
    a.x += dx;
    a.z += dz;
  }
}
function push(a, b, amount) {
  const d = distance(a, b) || 1;
  move(b, ((b.x - a.x) * amount) / d, ((b.z - a.z) * amount) / d);
}
function hurt(a, b, damage) {
  if (b.guard >= 0.25 && b.facing && (a.x - b.x) * b.facing.x + (a.z - b.z) * b.facing.z > 0) return;
  b.hp = Math.max(0, b.hp - damage);
  push(a, b, 0.65);
}

export class Arena {
  constructor(opponent) {
    this.opponent = opponent;
  }

  reset({ seed, scenario }) {
    this.random = rng(seed);
    this.elapsed = 0;
    this.exploded = false;
    this.scenario = scenario;
    const rand = this.random;
    this.me = fighter('mg', rand() * 2 - 1, rand() * 2 - 1);
    this.me.food = 12 + Math.floor(rand() * 9);
    this.me.hp = 12 + Math.floor(rand() * 9);
    this.goal = scenario === 'escape' ? 'escape' : 'kill';
    const types = {
      zombie: ['zombie'],
      skeleton: ['skeleton'],
      pack: ['zombie', 'zombie', 'zombie'],
      mixed: ['zombie', 'skeleton', 'creeper'],
      escape: ['zombie', 'zombie'],
      duel: ['opponent'],
    }[scenario];
    this.enemies = types.map((name, i) => {
      const theta = rand() * Math.PI * 2 + i;
      const d = scenario === 'escape' ? 3 + rand() * 2 : 4 + rand() * 6;
      const e = fighter(name, Math.cos(theta) * d, Math.sin(theta) * d);
      e.cd = 0.3 + rand();
      return e;
    });
    this.shots = [];
    this.me.arrows = scenario === 'zombie' ? 0 : 8;
    if (scenario === 'duel') Object.assign(this.enemies[0], { hp: this.me.hp, cd: 0, food: this.me.food });
    this.state = this.view(this.me, this.enemies);
  }

  view(me, others) {
    const foes = others
      .filter((e) => e.hp > 0)
      .map((e) => ({
        entity: e,
        d: distance(e, me),
        y: 0,
        hp: e.hp,
        ranged: e.name === 'skeleton' || e.name === 'opponent' || e.name === 'mg',
        flying: false,
        explosive: e.name === 'creeper',
        visible: true,
        closing: 0,
        windup: e.name === 'creeper' ? (e.fuse ?? 0) > 0 : e.cd < 0.35,
      }))
      .sort((a, b) => danger(b) - danger(a));
    const t = foes[0];
    const x = t?.d ? (t.entity.x - me.x) / t.d : 1,
      z = t?.d ? (t.entity.z - me.z) / t.d : 0;
    for (const e of foes) {
      const dx = e.entity.x - me.x,
        dz = e.entity.z - me.z;
      e.f = x * dx + z * dz;
      e.r = x * dz - z * dx;
    }
    const dirs = { forward: [x, z], back: [-x, -z], left: [z, -x], right: [-z, x] };
    const safe = {};
    for (const [k, [dx, dz]] of Object.entries(dirs))
      safe[k] = Math.abs(me.x + 1.25 * dx) < 12 && Math.abs(me.z + 1.25 * dz) < 12;
    const projectile = this.shots
      .filter((p) => p.to === me && distance(me, p) < 1.4)
      .sort((a, b) => a.time - b.time)[0]?.time;
    return {
      hp: me.hp,
      food: me.food,
      armor: 0,
      charge: Math.max(0, 1 - me.cd / 0.65),
      delay: 650,
      shield: true,
      blocking: me.guard > 0,
      bow: me.arrows > 0,
      arrows: me.arrows,
      meal: me.meals > 0,
      totem: false,
      committed: !!me.busy && projectile == null && !foes.some((e) => e.d < (e.explosive ? 4 : 3)),
      projectile,
      goal: this.goal,
      foes,
      safe,
      dirs,
      clearShot: true,
    };
  }

  act(a, s, action) {
    const b = s.foes[0]?.entity;
    if (!b || !a.hp) return;
    a.facing = { x: b.x - a.x, z: b.z - a.z };

    a.guard = action === 'guard' && !a.busy ? a.guard + DT : 0;
    if (a.busy && (s.projectile != null || s.foes.some((e) => e.d < (e.explosive ? 4 : 3)))) {
      if (a.busy.type === 'shoot' && a.busy.left < 0.4) a.busy.left = 0;
      else a.busy = null;
    }
    if (a.busy) {
      if (a.busy.type === 'shoot' && s.safe.back && s.foes.some((e) => !e.ranged && e.d < 9)) {
        const [dx, dz] = s.dirs.back;
        move(a, 0.18 * dx, 0.18 * dz);
      }
      a.busy.left -= DT;
      if (a.busy.left < 1e-6) {
        if (a.busy.type === 'eat') {
          a.meals--;
          a.food = Math.min(20, a.food + 6);
        } else {
          a.arrows--;
          a.cd = 0.65;
          this.shots.push({ from: a, to: b, time: distance(a, b) / 50, x: b.x, z: b.z });
        }
        a.busy = null;
      }
      return;
    }
    if (MOVES.includes(action)) {
      const [dx, dz] = s.dirs[action];
      move(a, 0.85 * dx, 0.85 * dz);
    }
    if (action === 'strike' && distance(a, b) <= 3 && a.cd === 0) {
      hurt(a, b, 5);
      a.cd = 0.65;
    }
    if (action === 'eat' || action === 'shoot') a.busy = { type: action, left: action === 'eat' ? 1.6 : 1.1 };
  }

  step(action) {
    const a = this.me;
    const prevHP = a.hp,
      prevDistance = Math.min(12, ...this.state.foes.map((e) => e.d));
    const total = () => this.enemies.reduce((sum, e) => sum + e.hp, 0);
    const before = total(),
      arrows = a.arrows;
    const rival = this.scenario === 'duel' ? this.view(this.enemies[0], [a]) : null;
    const reply = rival && (this.opponent ? choose(rival, 'ml', this.opponent).action : rule(rival));
    const playerFirst = !rival || this.random() < 0.5;
    if (playerFirst) this.act(a, this.state, action);
    for (const e of this.enemies) {
      if (!e.hp) continue;
      if (rival) {
        this.act(e, rival, reply);
        continue;
      }
      const d = distance(e, a);
      e.cd = Math.max(0, e.cd - DT);
      if (e.name === 'skeleton' && d < 14) {
        if (e.cd === 0) {
          this.shots.push({ from: e, to: a, time: d / 22, x: a.x, z: a.z });
          e.cd = 1.7 + this.random() * 0.5;
        }
      } else if (e.name === 'creeper' && d < 3) {
        e.fuse = (e.fuse ?? 0) + DT;
        if (e.fuse >= 1.5) {
          hurt(e, a, 16);
          e.hp = 0;
          this.exploded = true;
        }
      } else if (d > 1.8) {
        e.fuse = 0;
        push(a, e, -0.43);
      } else if (!e.cd) {
        hurt(e, a, 3);
        e.cd = 1;
      }
    }
    if (!playerFirst) this.act(a, this.state, action);
    this.shots = this.shots.filter((p) => {
      p.time -= DT;
      if (p.time > 0) return true;
      if (distance(p, p.to) < 0.85) hurt(p.from, p.to, p.from.name === 'skeleton' ? 4 : 7);
      return false;
    });
    a.cd = Math.max(0, a.cd - DT);
    if (rival) this.enemies[0].cd = Math.max(0, this.enemies[0].cd - DT);
    this.elapsed++;
    for (const fighter of [a, ...this.enemies]) {
      if (fighter.hp > 0 && fighter.food >= 18 && fighter.hp < 20 && this.elapsed % 10 === 0) {
        fighter.hp++;
        fighter.food--;
      }
    }
    this.state = this.view(a, this.enemies);
    const escape = this.goal === 'escape';
    const minDist = Math.min(...this.state.foes.map((e) => e.d), 12);
    const success = a.hp > 0 && (escape ? minDist >= 9 : total() === 0 && !this.exploded);
    const failure = a.hp === 0 || !!this.exploded;
    const reward = rewardFor({
      success,
      failure,
      escape,
      lost: prevHP - a.hp,
      dealt: before - total(),
      fired: arrows - a.arrows,
      progress: escape ? minDist - prevDistance : 0,
    });
    return {
      reward,
      terminated: success || failure,
      truncated: !success && !failure && this.elapsed >= 150,
      info: { success, hp: a.hp, steps: this.elapsed, arrows: a.arrows },
    };
  }
}

export function rewardFor({ success, failure, escape, lost, dealt, fired, progress }) {
  // No bonus for spamming an attack, holding a shield or getting hit to farm healing.
  return (
    (success ? 12 : failure ? -12 : 0) -
    0.02 -
    0.7 * Math.max(0, lost) -
    0.05 * Math.max(0, fired) +
    (escape ? Math.min(1, Math.max(-1, progress)) * 0.3 : 0.35 * Math.max(0, dealt))
  );
}

export function allowed(s) {
  const mask = legal(s);
  if (safetyOverride(s)) {
    const fixed = rule(s, mask);
    return ACTIONS.map((k) => k === fixed);
  }
  return mask;
}
