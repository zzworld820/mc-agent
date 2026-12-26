// Real fights and both training arenas use this exact observation / action ABI.
// Coordinates are relative to the selected target, not camera yaw or world origin.
export const MODES = ['rule', 'shadow', 'hybrid', 'ml'];
export const GOALS = ['kill', 'xp', 'boss', 'defend', 'escape'];
export const MOVES = ['forward', 'back', 'left', 'right'];
export const ACTIONS = [...MOVES, 'strike', 'guard', 'shoot', 'eat', 'wait'];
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
export const ABI = { version: 1, actions: ACTIONS, features: FEATURES };

export function cooldown(name = '') {
  if (name.endsWith('_sword')) return 650;
  if (name.endsWith('_axe')) {
    if (/^(stone|wooden)_/.test(name)) return 1250;
    return /^(iron|copper)_/.test(name) ? 1150 : 1000;
  }
  return 250;
}

export function observe(s) {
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
  while (x.length < FEATURES.length) x.push(0);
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

// Shared action mask. Never ask the agent to learn that a wall or a drop is impassable.
export function legal(s) {
  if (s.committed) return ACTIONS.map((k) => k === 'wait');
  const e = s.foes[0];
  const { near, retreat, blast } = pressure(s);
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
      !!e?.visible &&
      e.d <= 3 &&
      s.charge >= 1 &&
      (!blast || counter) &&
      (!retreat || counter || (!s.safe.back && e.d < 2.6)),
    guard: s.shield && !!(e || s.projectile != null),
    shoot:
      !!e?.visible &&
      !retreat &&
      e.d >= 5 &&
      e.d <= 28 &&
      !near.length &&
      s.bow &&
      s.arrows > 0 &&
      s.clearShot &&
      s.projectile == null,
    eat:
      s.meal &&
      s.food < 20 &&
      s.projectile == null &&
      !s.foes.some((f) => f.visible && (f.d < 8 || f.ranged)),
    wait: true,
  };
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
  return ACTIONS.map((k) => Boolean(a[k]));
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
  if (s.committed) return 'wait';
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
  if (ok('eat') && (s.hp < 14 || s.food < 15)) return 'eat';
  if (!e) return 'wait';
  if (retreat) return away ?? (ok('strike') ? 'strike' : ok('guard') ? 'guard' : 'wait');
  if (ok('strike')) return 'strike';
  // Full draw takes 1.1s. Create a gap first instead of repeatedly cancelling a shot.
  if (e.explosive && (e.d < 6.6 || !ok('shoot')) && away) return away;
  if (!e.explosive && s.foes.some((f) => f.explosive && f.d < 6.6) && e.d > 3 && away) return away;
  if (ok('shoot') && (e.flying || e.ranged || e.explosive || e.d > 8 || s.preferBow)) return 'shoot';
  if (ok('guard') && ((e.windup && e.d < 3.8) || (e.visible && e.d <= 2.8 && near.length === 1)))
    return 'guard';
  if ((near.length > 1 || e.d < 2.5) && away) return away;
  if (s.goal === 'defend') return e.ranged && away ? away : ok('guard') ? 'guard' : (away ?? 'wait');
  if (ok('forward') && (e.d > 3 || !e.visible)) return 'forward';
  if (ok('guard') && e.visible && e.d <= 3) return 'guard';
  return side ?? 'wait';
}

export function safetyOverride(s) {
  return s.hp <= 6 || s.projectile != null || pressure(s).blast;
}

export function choose(s, mode, actor) {
  const mask = legal(s);
  const base = rule(s, mask);
  if (mode === 'rule') return { action: base, base };
  try {
    if (!actor) throw Error('未部署模型');
    const x = observe(s);
    if (!x.every(Number.isFinite)) throw Error('战场数据异常');
    const t = performance.now();
    const pick = actor(x, mask);
    if (performance.now() - t > 10) throw Error('推理超过 10ms');
    if (!mask[ACTIONS.indexOf(pick)]) throw Error('动作不可用');
    const emergency = safetyOverride(s);
    // Hybrid keeps exact attack windows and urgent reactions in the deterministic controller.
    const override =
      mode === 'shadow' ||
      emergency ||
      (mode === 'hybrid' &&
        (s.goal === 'escape' || base === 'strike' || base === 'guard' || base === 'eat' || pick === 'wait'));
    return { action: override ? base : pick, base, pick };
  } catch (err) {
    return { action: base, base, fallback: err.message };
  }
}
