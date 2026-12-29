// Real fights and both training arenas use this exact observation / action ABI.
// Coordinates are relative to the selected target, not camera yaw or world origin.
import { WEAPONS, rangedWeapon, switchAction } from './weapons.js';

import { context, contextFields, movement, extraActions } from './features.js';
import { rivalFields, rivalVector } from './rival.js';
import { buildActions, buildFields, buildVector, digFields, digActions, digVector } from './build.js';
import { BLOCKS } from './terrain.js';

export const MODES = ['rule', 'shadow', 'hybrid', 'ml'];
export const GOALS = ['kill', 'xp', 'boss', 'defend', 'escape'];
export const MOVES = ['forward', 'back', 'left', 'right'];
export const ACTIONS = [...MOVES, 'strike', 'guard', 'shoot', 'eat', 'wait', ...WEAPONS.slice(0, -1).map(switchAction)];
export const MAX_FOES = 8;
const foeFields = [
  'forward',
  'right',
  'height',
  'hp',
  'range',
  'flight',
  'blast',
  'visible',
  'closing',
  'windup',
];
export const FEATURES = [
  'hp',
  'food',
  'armor',
  'swing',
  'shield',
  'blocking',
  'bow',
  'arrows',
  'meal',
  'totem',
  'projectile',
  'count',
  'weaponDelay',
  ...GOALS,
  ...MOVES,
  ...Array.from({ length: MAX_FOES }, (_, i) => foeFields.map((key) => i + '.' + key)).flat(),
];
export const LEGACY_ABI = { version: 1, actions: ACTIONS.slice(0, 9), features: FEATURES.slice() };
FEATURES.push(...WEAPONS.map((k) => 'held.' + k), ...WEAPONS.map((k) => 'available.' + k), 'crossbowLoaded');
export const V2_ABI = { version: 2, actions: ACTIONS.slice(), features: FEATURES.slice() };
ACTIONS.push(...extraActions);
FEATURES.push(...contextFields);
export const ABI = { version: 4, actions: ACTIONS, features: FEATURES,
  blocks: BLOCKS, grid: { offset: FEATURES.indexOf('tile.-2.-2.ground'), cells: 29, stride: 8, scale: 64, width: 4 },
  hidden: [128,128] };
export const V3_ABI = {
  ...ABI, version: 3, features: FEATURES.filter(k => k !== 'time.wave'),
  grid: { ...ABI.grid, offset: ABI.grid.offset - 1 },
};

function extend(base, version, fields, actions=[]) {
  const n=base.grid.offset;
  return {...base,version,features:[...base.features.slice(0,n),...fields,...base.features.slice(n)],
    actions:[...base.actions,...actions],grid:{...base.grid,offset:n+fields.length}};
}

const previous=extend(ABI,5,buildFields,buildActions);
export const legacyBuild={placement:previous,duel:extend(previous,6,rivalFields)};
export const V55_ABI=extend(previous,5,digFields,digActions);
export const PVP_ABI=extend(V55_ABI,6,rivalFields);
export const formats={3:V3_ABI,4:ABI,5:V55_ABI,6:PVP_ABI};

export function cooldown(name = '') {
  if (name.endsWith('_sword')) return 650;
  if (name.endsWith('_axe')) {
    if (/^(stone|wooden)_/.test(name)) return 1250;
    return /^(iron|copper)_/.test(name) ? 1150 : 1000;
  }
  if (name === 'trident') return 950;
  if (name === 'mace') return 1700;
  if (name.endsWith('_spear')) return 1100;
  if (name.endsWith('_pickaxe')) return 850;
  if (name.endsWith('_shovel')) return 1000;
  if (name.endsWith('_hoe')) return /^(wooden|golden)_/.test(name) ? 1000 : name === 'stone_hoe' ? 500 : 350;
  return 250;
}

export function observe(s,format=ABI) {
  if(format.version>=6 && s.foes[0] && !s.foes[0].visible) {
    s={...s,foes:[],players:[],rival:undefined};
  }
  const x = [
    s.hp / 20,
    s.food / 20,
    s.armor / 20,
    s.charge,
    +s.shield,
    +s.blocking,
    +s.bow,
    s.arrows / 64,
    +s.meal,
    +s.totem,
    s.projectile == null ? 0 : 1 / (1 + s.projectile),
    s.foes.length / MAX_FOES,
    s.delay / 1250,
    ...GOALS.map((g) => +(s.goal === g)),
    ...MOVES.map((m) => +s.safe[m]),
  ];
  for (const e of s.foes.slice(0, MAX_FOES)) {
    x.push(
      e.f / 32,
      e.r / 32,
      e.y / 16,
      e.hp == null ? -1 : e.hp / 40,
      +e.ranged,
      +e.flying,
      +e.explosive,
      +e.visible,
      e.closing,
      +e.windup,
    );
  }
  while (x.length < LEGACY_ABI.features.length) x.push(0);
  x.push(...WEAPONS.map((k) => +(s.held === k)), ...WEAPONS.map((k) => +!!s.kit?.includes(k)), +!!s.loaded);
  x.push(...context(s));
  if(format.version>=5) x.splice(ABI.grid.offset,0,...buildVector(s.build));
  if(format.actions.includes('dig_front')) x.splice(previous.grid.offset,0,...digVector(s.build));
  if(format.version>=6) x.splice(format.grid.offset-rivalFields.length,0,...rivalVector(s.rival));
  return x.map((v) => Math.fround(Math.max(-1, Math.min(1, v))));
}

export function danger(e) {
  return (
    (e.explosive ? (e.d < 5 ? 100 : 25) : 0) +
    (e.windup ? 20 : 0) +
    (e.d <= 3 ? 40 : 0) +
    (e.ranged ? 12 : 0) +
    (e.visible ? 10 : 0) +
    (e.hp != null && e.hp <= 5 ? 4 : 0) -
    e.d
  );
}

export function pressure(s) {
  const near = s.foes.filter((e) => e.visible && e.d < 5);
  const blast = near.some((e) => e.explosive);
  const retreat = s.goal === 'escape' || s.hp <= 6 || blast;
  return { near, blast, retreat };
}

// Shielding a single shooter can include a slow, checked advance. Never
// approach while escaping, intercepting a projectile or fighting a player.
export function shieldMove(s) {
  const t=s.foes[0];
  const advance=!s.rival && s.goal==='kill' && s.hp>6 && s.foes.length===1 && t.visible && t.ranged &&
    !t.explosive && t.entity?.type!=='player' && t.entity?.name!=='opponent' &&
    !rangedWeapon(s.held) && !!s.held && s.projectile==null && !t.windup &&
    t.d>2.6;
  if (!advance) return null;
  if (s.safe.forward) return 'forward';
  // Circle a blocked approach without turning the shield away from the shooter.
  if (t.d>4 && t.entity?.name==='skeleton')
    return s.safe.left ? 'left' : s.safe.right ? 'right' : null;
  return null;
}

// Shared action mask. Never ask the agent to learn that a wall or a drop is impassable.
export function modelMask(s, format=ABI) {
  return legal(s, format, true);
}

export function legal(s,format=ABI, autonomous=false) {
  const actions=format.actions;
  if (s.trainingFall) return actions.map(k => k==='wait' || (k==='water_clutch' && s.fall.bucket && !s.fall.active));
  if (s.fall?.active) return actions.map(k => k === 'wait');
  if (s.committed) return actions.map((k) => k === 'wait');
  const e = s.foes[0];
  const { near, retreat: ruleRetreat, blast } = pressure(s);
  const retreat = autonomous ? s.goal === 'escape' : ruleRetreat;
  // A lone archer has no melee switch. Permit starting a shot down to the
  // same safe distance as continuing one, but never into a nearby crowd.
  const soloBow=rangedWeapon(s.held) && s.kit?.every(rangedWeapon) &&
    near.length===1 && near[0]===e && !e.explosive;
  const counter =
    e?.explosive &&
    e.d <= 3 &&
    !e.windup &&
    s.hp > 8 &&
    s.goal !== 'escape' &&
    !near.some((f) => f !== e && f.explosive);
  const a = {
    ...s.safe,
    forward:
      (s.safe.forward || s.route) && !retreat && s.goal !== 'defend' && !!e && (e.d > 2.1 || !e.visible),
    strike:
      s.held !== null &&
      !rangedWeapon(s.held) &&
      !!e?.visible &&
      e.d <= 3 &&
      s.charge >= 1 &&
      (autonomous || !blast || counter) &&
      (!retreat || counter || (!s.safe.back && e.d < 2.6)),
    guard: s.shield && !!(e || s.projectile != null),
    shoot:
      !!e?.visible &&
      !retreat &&
      e.d >= 3 && e.d <= 28 &&
      (!near.length || soloBow || (autonomous && blast)) &&
      s.bow &&
      (s.arrows > 0 || (s.held === 'crossbow' && s.loaded)) &&
      s.clearShot &&
      (autonomous || s.projectile == null),
    eat:
      s.meal &&
      s.food < 20 &&
      s.projectile == null &&
      !s.foes.some((f) => f.visible && (f.d < 8 || f.ranged)),
    wait: true,
  };
  if (!s.rival && a.strike && e.ranged && !e.windup && s.foes.length===1 && s.projectile==null &&
      s.goal==='kill' && s.hp>6 && e.entity?.type!=='player' && e.entity?.name!=='opponent')
    a.guard=false;
  if (
    e &&
    s.goal === 'escape' &&
    (s.safe.back || s.safe.left || s.safe.right) &&
    s.projectile == null &&
    !a.eat
  ) {
    a.guard = false;
    a.wait = false;
  }
  if (!retreat && e && (autonomous || s.projectile == null)) {
    for (const k of s.kit ?? []) {
      if (k !== s.held && (!rangedWeapon(k) || s.arrows > 0 || (k === 'crossbow' && s.loaded)))
        a[switchAction(k)] = true;
    }
  }
  if (s.motion && e && s.projectile == null) {
    for (const [key, controls] of Object.entries(movement)) {
      a[key] = controls.every(k => {
        if (k === 'jump') return s.motion.ground && s.fall?.ceiling >= 3.1;
        if (k === 'sprint') return s.food > 6 && e.d > 4;
        return a[k] && s.safe[k];
      }) && s.extraSafe?.[key] === true;
    }
  }
  a.water_clutch = s.fall?.allowed && s.fall.bucket && s.fall.damage > 0 && s.motion?.up < 0;
  a.golden_apple = s.supplies?.gold > 0 && s.hp < 16 && s.supplies.safe;
  if (format.version>=5 && !ruleRetreat && !blast && s.projectile==null) {
    for(const k of buildActions) a[k]=!!s.build?.[k];
  }
  if (format.version>=5 && s.hp>6 && !near.length && s.projectile==null) {
    for(const k of digActions) a[k]=!!s.build?.[k];
  }
  return actions.map((k) => Boolean(a[k]));
}

// Score future separation from every threat, not only the current lock.
const delta = { forward: [1, 0], back: [-1, 0], left: [0, -1], right: [0, 1] };
export function spacing(s, moves) {
  let best,
    high = -Infinity;
  for (const m of moves) {
    if (!s.safe[m]) continue;
    const [f, r] = delta[m];
    let score = 0;
    for (const e of s.foes) {
      const next = Math.hypot(e.f - f, e.r - r);
      score -= (e.explosive ? 5 : 1) / (0.1 + next);
    }
    if (score > high) {
      best = m;
      high = score;
    }
  }
  return best;
}

export function rule(s, mask = legal(s)) {
  if (s.trainingFall && s.fall.bucket) return 'water_clutch';
  if (s.committed || s.fall?.active) return 'wait';
  const ok = (k) => mask[ACTIONS.indexOf(k)];
  const e = s.foes[0];
  const { near, retreat, blast } = pressure(s);
  const away = spacing(s, ['back', 'left', 'right']);
  const side = spacing(s, ['left', 'right']);
  if (blast && ok('strike')) return 'strike';
  if (blast) return away ?? (ok('guard') ? 'guard' : 'wait');
  if (s.projectile != null) {
    if (ok('guard') && (s.blocking || s.projectile >= 0.28 || !side)) return 'guard';
    if (side) return side;
  }
  if (ok('golden_apple') && s.hp<=8) return 'golden_apple';
  if (ok('eat') && (s.hp < 14 || s.food < 15)) return 'eat';
  if (!e) return 'wait';
  if (retreat) return away ?? (ok('strike') ? 'strike' : ok('guard') ? 'guard' : 'wait');
  if (ok('strike')) return 'strike';
  if (s.held === null || (rangedWeapon(s.held) && (!ok('shoot') || e.d < 6))) {
    const melee = s.kit?.find((k) => !rangedWeapon(k) && ok(switchAction(k)));
    if (melee) return switchAction(melee);
    if (away && !ok('shoot')) return away;
  }
  if (e.d > 8 && !rangedWeapon(s.held) && s.clearShot && ok('equip_bow')) return 'equip_bow';
  // Full draw takes 1.1s. Create a gap first instead of repeatedly cancelling a shot.
  if (e.explosive && (e.d < 6.6 || !ok('shoot')) && away) return away;
  if (!e.explosive && s.foes.some((f) => f.explosive && f.d < 6.6) && e.d > 3 && away) return away;
  if (ok('shoot') && (e.flying || e.ranged || e.explosive || e.d > 8 || s.preferBow || rangedWeapon(s.held))) return 'shoot';
  if (ok('guard') && ((e.windup && e.d < 3.8) || (e.visible && e.d <= 2.8 && near.length === 1)))
    return 'guard';
  if ((near.length > 1 || e.d < 2.5) && away) return away;
  if (s.goal === 'defend') return e.ranged && away ? away : ok('guard') ? 'guard' : (away ?? 'wait');
  if (ok('forward') && (e.d > 3 || !e.visible)) return 'forward';
  if (ok('guard') && e.visible && e.d <= 3) return 'guard';
  return side ?? 'wait';
}

export function underThreat(s) {
  return s.hp <= 6 || s.projectile != null || pressure(s).blast;
}

export function choose(s, mode, actor, maxMs=10) {
  const format=actor?.format ?? formats[actor?.version] ?? ABI;
  const base = rule(s, legal(s,format));
  if (mode === 'rule') return { action: base, base };
  try {
    if (!actor) throw Error('未部署模型');
    const mask = modelMask(s,format);
    const x = observe(s,format);
    if (!x.every(Number.isFinite)) throw Error('战场数据异常');
    const t = performance.now();
    const pick = actor(x, mask);
    if (performance.now() - t > maxMs) throw Error('推理超过 10ms');
    if (!mask[format.actions.indexOf(pick)]) throw Error('动作不可用');
    const override =
      mode === 'shadow' ||
      (mode === 'hybrid' && !underThreat(s) &&
        (s.goal === 'escape' || base === 'strike' || base === 'guard' || base === 'eat' || pick === 'wait'));
    return { action: override ? base : pick, base, pick };
  } catch (err) {
    return { action: base, base, fallback: err.message };
  }
}
