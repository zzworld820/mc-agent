// Seeded approximation for fast training, never used to adjudicate Minecraft hits.
// Distances in blocks, times in seconds. One policy step = four nominal game ticks.
import { spar,rivalInfo } from './rivals.mjs';
import { Construction } from "./construction.mjs";
import { ground, landscape, lineClear, terrain, travel, clearance, updateHeight } from './ground.mjs';
import { movement, remember } from '../src/combat/features.js';
import { loadout, damage } from './loadout.mjs';
import { rangedWeapon } from '../src/combat/weapons.js';
import { shieldMove, cooldown, MOVES, choose, danger, rule, legal, ACTIONS, safetyOverride } from '../src/combat/tactics.js';

import { formations, enemiesFor, enemyPower, rangedMob } from './encounters.mjs';
export const scenarios = ['zombie', 'skeleton', 'pack', 'mixed', 'escape', 'duel', 'terrain', 'clutch', ...Object.keys(formations)];
const DT = 0.2;
function rng(seed) {
  let n = seed >>> 0;
  return () => (n = (Math.imul(1664525, n) + 1013904223) >>> 0) / 4294967296;
}
function fighter(name, x, z) {
  return { name, x, z, hp: 20, food: 15, cd: 0, guard: 0, arrows: 8, meals: 2, gold:0, altitude:0, vy:0, vx:0, vz:0, history:[] };
}
const distance = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
function move(a, dx, dz) {
  if (Math.abs(a.x + dx) < 12 && Math.abs(a.z + dz) < 12) {
    const current=a.surface(a.x,a.z), next=a.surface(a.x+dx,a.z+dz);
    if (a.build?.roofs.has(Math.floor(a.x+dx)+','+Math.floor(a.z+dz)) &&
        a.build.ceiling(a.x+dx,a.z+dz)-Math.max(next.height,current.height+a.altitude)<1.8) return;
    if (next.height-current.height > (a.altitude+0.6)) return;
    const drag=current.ground==='water'?0.45:current.ground==='soul_sand'?0.55:current.ground==='ice'?1.08:1;
    if (Math.abs(a.x+dx*drag)>=12 || Math.abs(a.z+dz*drag)>=12) return;
    dx*=drag; dz*=drag;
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
  if(b.busy?.type==='dig') b.busy=null;
  b.hp = Math.max(0, b.hp - damage*(1-(b.armor??0)/40));
  push(a, b, 0.65);
}

export class Arena {
  constructor(opponent) {
    this.opponent = opponent;
  }

  reset({ seed, scenario, course = 'classic', level = 0, grade=0, flat=false, build=true, swap=false, style=null }) {
    this.random = rng(seed);
    this.elapsed = 0;
    this.waveStart = 0;
    this.exploded = false;
    this.scenario = scenario;
    this.style=style;
    this.duel=scenario==='duel';
    this.swap=swap;
    const rand = this.random;
    this.me = fighter('mg', rand() * 2 - 1, rand() * 2 - 1);
    this.me.food = 12 + Math.floor(rand() * 9);
    this.me.hp = 12 + Math.floor(rand() * 9);
    this.goal = scenario === 'escape' ? 'escape' : 'kill';
    this.seed = seed;
    const types = enemiesFor(scenario, seed) ?? {
      zombie: ['zombie'],
      skeleton: ['skeleton'],
      pack: ['zombie', 'zombie', 'zombie'],
      mixed: ['zombie', 'skeleton', 'creeper'],
      escape: ['zombie', 'zombie'],
      duel: ['opponent'], terrain: ['zombie'], clutch: [],
    }[scenario];
    this.enemies = types.map((name, i) => {
      const theta = rand() * Math.PI * 2 + i;
      const d = scenario === 'escape' ? 3 + rand() * 2 : 4 + rand() * 6;
      const e = fighter(name, Math.cos(theta) * d, Math.sin(theta) * d);
      e.hp = enemyPower[name]?.[0] ?? 20;
      e.cd = 0.3 + rand();
      return e;
    });
    this.shots = [];
    const gear = loadout(course, scenario, level, seed);
    this.me.arrows = gear.arrows;
    this.me.meals=gear.meals;
    this.me.gold=gear.gold;
    const map=landscape(seed,grade,flat);
    if(this.duel) {
      const enemy=this.enemies[0];
      const side=swap?1:-1;
      Object.assign(this.me,{x:side*5+.5,z:.5,hp:20,food:20});
      Object.assign(enemy,{x:-side*5+.5,z:.5});
      map.reserve([this.me,enemy]);
    } else map.reserve(this.enemies);
    this.terrainType=scenario==='terrain'?'classic':map.type;
    const surface=scenario==='terrain'?ground(seed,true):map.surface;
    this.field=new Construction(surface);
    if(this.version>=5 && build && scenario!=='clutch') this.field.equip(this.me,seed);
    for (const entity of [this.me,...this.enemies]) entity.surface=this.field.surface;
    if (scenario==='clutch') {
      this.me.drop=this.me.altitude=6+seed%25;
      this.me.vy=-0.1;
    }
    this.me.gear = course === 'classic' ? null : gear;
    this.me.held = this.me.gear?.kinds[0];
    this.me.switches = 0;
    this.wave = 1;
    this.waves = gear.waves;
    if(this.duel) {
      const enemy=this.enemies[0];
      Object.assign(enemy,{hp:this.me.hp,cd:0,food:this.me.food,gear:this.me.gear,held:this.me.held,
        switches:0,arrows:this.me.arrows,meals:this.me.meals,gold:this.me.gold});
      if(build && this.version>=5) this.field.equip(enemy,seed);
      const armor=['leather','iron','diamond'][seed%3];
      for(const a of [this.me,enemy]) {
        a.armorItems=['boots','leggings','chestplate','helmet'].map(slot=>({name:armor+'_'+slot}));
        a.armor=[7,15,20][seed%3];
      }
    }
    this.state = this.view(this.me, this.enemies);
  }

  view(me, others) {
    // Apply line of sight before building either player's observations, action
    // mask and relative movement axes. A hidden rival cannot steer an old policy.
    if (this.duel) others = others.filter(e => e.hp > 0 && lineClear(me, e));
    const foes = others
      .filter((e) => e.hp > 0)
      .map((e) => ({
        entity: e,
        d: distance(e, me),
        y: e.surface(e.x,e.z).height+e.altitude-me.surface(me.x,me.z).height-me.altitude,
        hp: this.duel ? null : e.hp,
        ranged: this.duel ? rangedWeapon(e.held) : rangedMob(e.name),
        flying: e.name === 'blaze',
        explosive: e.name === 'creeper',
        visible: this.duel || lineClear(me,e),
        closing: -((e.x-me.x)*e.vx+(e.z-me.z)*e.vz)/(distance(e,me)||1),
        windup: this.duel ? e.busy?.type==='shoot' : e.name === 'creeper' ? (e.fuse ?? 0) > 0 : e.cd < 0.35,
      }))
      .sort((a, b) => danger(b) - danger(a));
    const t = foes[0];
    const x = t?.d ? (t.entity.x - me.x) / t.d : (me.lastHeading?.[0] ?? 1),
      z = t?.d ? (t.entity.z - me.z) / t.d : (me.lastHeading?.[1] ?? 0);
    if (this.duel && t?.d) me.lastHeading = [x, z];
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
    const shot = this.shots
      .filter((p) => p.to === me && distance(me, p) < 1.4)
      .sort((a, b) => a.time - b.time)[0];
    const projectile = shot?.time;
    const kit = me.gear?.kinds;
    const delay = kit ? cooldown(me.gear.items[kit.indexOf(me.held)]) : 650;
    const falling=this.scenario==='clutch';
    const front=me.vx*x+me.vz*z, side=me.vz*x-me.vx*z;
    const rival=this.scenario==='duel' && foes[0]?.visible && foes[0];
    const eating=['eat','golden_apple'].includes(me.busy?.type);
    const supplies={count:me.meals+me.gold, points:5*me.meals+4*me.gold, best:me.meals?5:me.gold?4:0,
      reserve:6*me.meals+9.6*me.gold, gold:me.gold, eating, remaining:eating?me.busy.left:0,
      safe:!shot && !foes.some(f=>f.d<8 || f.ranged)};
    const fall={height:me.altitude, time:falling?Math.sqrt(25*me.altitude):0,
      known:true, ceiling:me.build?me.build.ceiling(me.x,me.z)-me.surface(me.x,me.z).height:4, bucket:falling&&!me.clutch, active:!!me.clutch, allowed:falling, damage:falling?me.drop-3:0};
    return {
      rival:rival?.visible?rivalInfo(rival.entity,me,this.elapsed):undefined,
      build:me.build?.options(me,x,z,others),
      waveSeconds: falling ? 0 : (this.elapsed - this.waveStart) * DT,
      motion:{ground:!me.altitude,forward:front,right:side,up:me.vy,sprint:me.sprint,
        air:1,yawCos:1,critical:me.vy<0 && !me.sprint,regen:me.regen?1/3:0},
      fall, supplies, trainingFall:falling, extraSafe:clearance(me,dirs),
      terrain:terrain(me,x,z), history:me.history.slice(),
      items:(me.gear?.items ?? ['stone_sword',...(me.arrows?['bow']:[])]).map(name=>({name})),
      players:rival?[{f:rival.f,r:rival.r,y:rival.y,closing:rival.closing,facing:1,armed:true,shield:true}]:[],
      projectileData:shot?{f:distance(this.duel?shot:shot.from,me),name:'arrow',visible:true}:undefined,
      held: me.held, kit, loaded: !!me.loaded,
      hp: me.hp,
      food: me.food,
      armor: me.armor??0,
      charge: Math.max(0, 1 - me.cd * 1000 / delay),
      delay,
      shield: true,
      blocking: me.guard > 0,
      bow: kit ? rangedWeapon(me.held) : me.arrows > 0,
      arrows: me.arrows,
      meal: me.meals > 0,
      totem: false,
      committed: !!me.busy && projectile == null && !foes.some((e) => e.d < (e.explosive ? 4 : 3)),
      projectile,
      goal: this.goal,
      foes,
      safe,
      dirs,
      clearShot: !!t?.visible,
    };
  }

  act(a, s, action) {
    const b = s.foes[0]?.entity;
    if (!a.hp || (!b && !this.duel)) return;
    if (!b) {
      if (a.busy?.type === 'shoot') a.busy = null;
      if (action === 'strike' || action === 'shoot') return;
    }
    if (b) {
      if(action==='strike'||action==='shoot') a.attackAt=this.elapsed;
      if(action==='guard') a.guardAt=this.elapsed;
      if(action.startsWith('place_')) a.buildAt=this.elapsed;
    }
    a.facing = b ? { x: b.x - a.x, z: b.z - a.z } : { x: s.dirs.forward[0], z: s.dirs.forward[1] };

    a.guard = action === 'guard' && !a.busy ? a.guard + DT : 0;
    const close=s.foes.some(e=>e.visible && e.d<(e.explosive?4:3));
    if (a.busy && (s.projectile != null || close)) {
      const drawn=a.busy.type==='shoot' && !close && a.hp>6 &&
        a.busy.left <= (a.held==='crossbow' ? .55 : .3)+1e-6;
      if (!drawn) a.busy=null;
      else if(a.held!=='crossbow') a.busy.left=0;
    }
    if (a.busy) {
      if (a.busy.type === 'shoot' && s.safe.back && s.foes.some(e=>e.visible && (e.d<7 || (!e.ranged && e.d<9)))) {
        const [dx, dz] = s.dirs.back;
        move(a, 0.18 * dx, 0.18 * dz);
      }
      a.busy.left -= DT;
      if (a.busy.left < 1e-6) {
        if (a.busy.type === 'dig') {
          this.field.excavate(a,a.busy.target);
        } else if (a.busy.type === 'golden_apple') {
          a.gold--;
          a.regen=20;
          a.food=Math.min(20,a.food+4);
        } else if (a.busy.type === 'eat') {
          a.meals--;
          a.food = Math.min(20, a.food + 5);
        } else if (a.held === 'crossbow') {
          a.loaded = true;
          a.arrows--;
        } else {
          a.arrows--;
          a.cd = 0.65;
          this.shots.push({ from: a, to: b, time: distance(a, b) / 50, x: b.x, z: b.z });
        }
        a.busy = null;
      }
      return;
    }
    if (action==='guard') {
      const safe={...s.safe};
      const height=a.surface(a.x,a.z).height;
      for (const dir of ['forward','left','right']) {
        const [x,z]=s.dirs[dir];
        for (const dist of [.4,.8,1.25]) {
          if (a.surface(a.x+x*dist,a.z+z*dist).height!==height) safe[dir]=false;
        }
      }
      const dir=shieldMove({...s,safe});
      if (dir) {
        const [x,z]=s.dirs[dir];
        move(a,.25*x,.25*z);
      }
    }
    if(action.startsWith('dig_') && s.build?.[action]) {
      const target=s.build[action];
      a.busy={type:'dig',target,left:target.ms/1000-DT};
      return;
    }
    if(s.build?.[action]) return this.field.place(a,action,s.build[action]);
    if (action.startsWith('equip_') && s.kit?.includes(action.slice(6))) {
      a.held = action.slice(6);
      a.cd = cooldown(a.gear.items[s.kit.indexOf(a.held)]) / 1000;
      a.switches++;
      return;
    }
    a.sprint=false;
    if (movement[action]) {
      const keys=movement[action];
      const [dx,dz]=travel(s.dirs,keys);
      a.sprint=keys.includes('sprint');
      if (keys.includes('jump') && !a.altitude) a.vy=0.42;
      const speed=a.sprint?1.12:0.85;
      move(a,dx*speed,dz*speed);
    }
    if (MOVES.includes(action)) {
      const [dx, dz] = s.dirs[action];
      move(a, 0.85 * dx, 0.85 * dz);
    }
    if (action === 'strike' && !rangedWeapon(a.held) && s.foes[0].visible && Math.hypot(distance(a,b),s.foes[0].y)<=3 && a.cd === 0) {
      hurt(a,b,(a.gear ? damage(a.held,a.gear.level):5)*(s.motion.critical?1.5:1));
      a.cd = s.delay / 1000;
    }
    if (action === 'shoot' && a.held === 'crossbow' && a.loaded) {
      a.loaded = false;
      this.shots.push({ from: a, to: b, time: distance(a, b) / 60, x: b.x, z: b.z, damage: 9 });
    } else if (action === 'golden_apple' || action === 'eat' || (action === 'shoot' && s.bow && a.arrows > 0)) {
      a.busy = { type: action, left: action !== 'shoot' ? 1.6 : a.held === 'crossbow' ? 1.35 : 1.1 };
    }
  }

  get cleanup() { return this.field?.stats(this.me.name); }

  step(action) {
    const a = this.me;
    if (this.scenario==='clutch') {
      // Allow a tick for equipping and looking down. Late decisions cannot undo impact.
      if (action==='water_clutch' && a.altitude + a.vy > 0) a.clutch=true;
      updateHeight(a,true);
      this.elapsed++;
      const done=a.altitude===0, success=done && !!a.clutch;
      this.state=this.view(a,[]);
      return {reward:done?(success?12:-12):-0.02, terminated:done,truncated:false,
        info:{success,hp:a.hp,steps:this.elapsed,arrows:a.arrows}};
    }
    const starts=[a,...this.enemies].map(e=>[e,e.x,e.z]);
    const meals=a.meals, gold=a.gold;
    const prevHP = a.hp,
      prevDistance = Math.min(12, ...this.state.foes.map((e) => e.d));
    const total = () => this.enemies.reduce((sum, e) => sum + e.hp, 0);
    const before = total(),
      arrows = a.arrows;
    const rival = this.scenario === 'duel' ? this.view(this.enemies[0], [a]) : null;
    let reply;
    if(rival) {
      if(this.opponent) {
        const decision=choose(rival,'ml',this.opponent,Infinity);
        if(decision.fallback) throw Error(decision.fallback);
        reply=decision.action;
      } else reply=this.style?spar(this.style,rival,this.elapsed):rule(rival);
    }
    const playerFirst = !rival || (this.random()<.5)!==this.swap;
    if (playerFirst) this.act(a, this.state, action);
    for (const e of this.enemies) {
      if (!e.hp) continue;
      if (rival) {
        this.act(e, rival, reply);
        continue;
      }
      const d = distance(e, a);
      e.cd = Math.max(0, e.cd - DT);
      if (rangedMob(e.name) && d < 14 && lineClear(e,a)) {
        // Seeded strafing, with intermittent reversals and retreat at short
        // range. Reuse terrain collision instead of teleporting the shooter.
        if(e.name==='skeleton' && d>.01) {
          const x=(a.x-e.x)/d,z=(a.z-e.z)/d;
          const side=((this.seed+Math.floor(this.elapsed/10))%2?1:-1)*.32;
          const approach=d<6 ? -.3 : d>11 ? .25 : 0;
          move(e,x*approach-z*side,z*approach+x*side);
        }
        if (e.cd === 0) {
          this.shots.push({ from: e, to: a, damage: enemyPower[e.name]?.[1] ?? 4, time: d / 22, x: a.x, z: a.z });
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
      } else if (!e.cd && lineClear(e,a) && Math.abs(e.surface(e.x,e.z).height-a.surface(a.x,a.z).height-a.altitude)<1.9) {
        hurt(e, a, enemyPower[e.name]?.[1] ?? 3);
        e.cd = 1;
      }
    }
    if (!playerFirst) this.act(a, this.state, action);
    this.shots = this.shots.filter((p) => {
      p.time -= DT;
      if (p.time > 0) return true;
      if (distance(p, p.to) < 0.85 && lineClear(p.from,p.to)) hurt(p.from, p.to, p.from.name === 'skeleton' ? 4 : (p.damage ?? 7));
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
    for (const [e,x,z] of starts) {
      e.vx=(e.x-x)/4;
      e.vz=(e.z-z)/4;
      updateHeight(e,false);
      if (e.regen && e.hp>0 && --e.regen%5===0) e.hp=Math.min(20,e.hp+1);
    }
    const dealt = before - total();
    remember(a.history,action,prevHP-a.hp,this.duel?0:dealt);
    if(rival) remember(this.enemies[0].history,reply,dealt,0);
    const waveSeconds = (this.elapsed - this.waveStart) * DT;
    const cleared = total() === 0 && a.hp > 0 && !this.exploded;
    if (cleared && this.wave < this.waves) {
      this.waveStart = this.elapsed;
      this.wave++;
      // Keep inventory, health, cooldowns and hunger between waves.
      const next = enemiesFor(this.scenario, this.seed, this.wave) ?? ['zombie'];
      this.enemies = next.map((name,i) => Object.assign(fighter(name, a.x > 0 ? -6 : 6, i*3),
        {surface:a.surface,hp:enemyPower[name]?.[0] ?? 20}));
    }
    this.state = this.view(a, this.enemies);
    const escape = this.goal === 'escape';
    const minDist = Math.min(...this.state.foes.map((e) => e.d), 12);
    const success = a.hp > 0 && (escape ? minDist >= 9 : total() === 0 && !this.exploded);
    const failure = a.hp === 0 || !!this.exploded;
    if(success && !escape) this.field.finish(a.name);
    const truncated = !success && !failure && this.elapsed >= 150 * this.waves;
    const reward = rewardFor({
      cleared, waveSeconds, timeout:truncated,
      success,
      failure,
      escape,
      lost: prevHP - a.hp,
      dealt,
      fired: arrows - a.arrows,
      progress: escape ? minDist - prevDistance : 0,
    });
    return {
      reward: reward - 0.05*(meals-a.meals) - 0.45*(gold-a.gold) - (action.startsWith('equip_') ? 0.04 : 0),
      terminated: success || failure,
      truncated,
      info: { success, hp: a.hp, steps: this.elapsed, arrows: a.arrows, switches: a.switches, wave: this.wave },
    };
  }
}

export function rewardFor({ success, failure, timeout=false, escape, lost, dealt, fired, progress, cleared = success, waveSeconds }) {
  // A bounded bonus only on a completed combat wave. Do not pay for death or a quick retreat.
  const speed = cleared && !failure && !escape && Number.isFinite(waveSeconds)
    ? 2 / (1 + Math.max(0, waveSeconds) / 10) : 0;
  // No bonus for spamming an attack, holding a shield or getting hit to farm healing.
  return (
    (success ? 12 : failure ? -12 : timeout ? -4 : 0) + speed -
    0.02 -
    0.7 * Math.max(0, lost) -
    0.05 * Math.max(0, fired) +
    (escape ? Math.min(1, Math.max(-1, progress)) * 0.3 : 0.35 * Math.max(0, dealt))
  );
}

export function allowed(s,format) {
  const mask = legal(s,format);
  if (safetyOverride(s)) {
    const fixed = rule(s, mask);
    return (format?.actions??ACTIONS).map((k) => k === fixed);
  }
  return mask;
}
