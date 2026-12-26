import { safeShot } from '../autonomy/skills/archery.js';
export { safeShot };
import { isSafeFood } from '../actions/food.js';
import { cooldown, danger, MAX_FOES, MOVES } from './tactics.js';

// Protect players and passive/neutral mobs even when a caller specifies their ID.
const excluded = new Set([
  'enderman',
  'piglin',
  'piglin_brute',
  'zombified_piglin',
  'warden',
  'wither',
  'elder_guardian',
  'ender_dragon',
  'creaking',
  'giant',
  'breeze_wind_charge',
]);
const hostile = new Set(['hoglin', 'zoglin', 'magma_cube', 'slime', 'ghast', 'phantom']);
export const BOSSES = ['wither', 'elder_guardian', 'ender_dragon'];
const ranged = new Set([
  'skeleton',
  'stray',
  'bogged',
  'parched',
  'blaze',
  'pillager',
  'witch',
  'ghast',
  'breeze',
  'shulker',
  'guardian',
  'evoker',
  ...BOSSES,
]);
const flying = new Set(['phantom', 'vex', 'blaze', 'ghast', 'wither', 'ender_dragon']);
const missiles = new Set(['arrow', 'spectral_arrow', 'trident', 'fireball', 'small_fireball']);
const hazard = /lava|water|magma|powder_snow|fire|cactus|berry_bush|campfire|pointed_dripstone|portal/;
const tiers = ['netherite', 'diamond', 'iron', 'stone', 'copper', 'golden', 'wooden'];
const weapons = ['sword', 'axe'].flatMap((t) => tiers.map((m) => m + '_' + t));

export function isFightable(e) {
  return (
    !!e &&
    e.type !== 'player' &&
    !e.username &&
    !excluded.has(e.name) &&
    (e.type === 'hostile' || hostile.has(e.name))
  );
}

export function bestWeapon(bot, prefer = 'auto') {
  const items = bot.inventory.items();
  const names =
    prefer === 'axe' ? [...weapons.slice(tiers.length), ...weapons.slice(0, tiers.length)] : weapons;
  for (const name of names) {
    const item = items.find((i) => i.name === name);
    if (item) return item;
  }
}

export async function equipBestWeapon(bot) {
  const item = bestWeapon(bot);
  if (item && bot.heldItem?.name !== item.name) await bot.equip(item, 'hand');
  return item?.name ?? null;
}

export function meta(bot, e, field) {
  const index = bot.registry.entitiesByName[e.name]?.metadataKeys?.indexOf(field);
  return e.metadata?.[index];
}

export function hpOf(bot, e) {
  const h = meta(bot, e, 'health') ?? e.health;
  return Number.isFinite(h) ? h : null;
}

export function visible(bot, e) {
  const eye = bot.entity.position.offset(0, 1.62, 0);
  const ray = e.position.offset(0, (e.height ?? 1.8) * 0.55, 0).minus(eye);
  return ray.norm() < 0.1 || !bot.world.raycast(eye, ray.normalize(), ray.norm());
}

// Local walking only. Reject unknown, unsafe, narrow and unsupported destinations.
// Check both edges of the bot for the next ~1.25 blocks (includes braking).
export function walkable(bot, dx, dz) {
  const p = bot.entity.position;
  if (!bot.entity.onGround) return false;
  for (const n of [0.38, 0.78, 1.25]) {
    for (const edge of [-0.3, 0, 0.3]) {
      const feet = p.offset(dx * n - dz * edge, 0.05, dz * n + dx * edge).floored();
      for (let y = -1; y <= 1; y++) {
        const b = bot.blockAt(feet.offset(0, y, 0));
        if (!b || hazard.test(b.name) || b.boundingBox !== (y < 0 ? 'block' : 'empty')) return false;
        if (
          y < 0 &&
          b.shapes &&
          !b.shapes.some((v) => v[0] === 0 && v[2] === 0 && v[3] === 1 && v[4] === 1 && v[5] === 1)
        )
          return false;
      }
    }
  }
  return true;
}

// Estimate time to intersection, including drag/gravity. Incoming only, so a
// departing arrow or an arrow embedded in a block does not trigger a shield.
export function incoming(bot, entities) {
  let first;
  const p = bot.entity.position;
  for (const e of entities) {
    if (!missiles.has(e.name) || !e.velocity || e.velocity.norm() < 0.05 || e.position.distanceTo(p) > 48)
      continue;
    let at = e.position;
    let v = e.velocity;
    const fire = e.name.includes('fireball');
    for (let i = 0; i < 16; i++) {
      const center = p.offset(0, 0.95, 0).plus(bot.entity.velocity?.scaled(Math.min(i, 3)) ?? p.scaled(0));
      const to = center.minus(at);
      if (to.dot(v) <= 0) break;
      const t = Math.min(1, to.dot(v) / v.dot(v));
      const miss = to.minus(v.scaled(t));
      const time = (i + t) / 20;
      if (first && time >= first.time) break;
      if (Math.hypot(miss.x, miss.z) < 0.72 && Math.abs(miss.y) < 1.25) {
        if (visible(bot, e)) first = { time, entity: e };
        break;
      }
      at = at.plus(v);
      if (!fire) v = v.scaled(0.99).offset(0, -0.05, 0);
    }
  }
  return first;
}

export function scan(bot, focus, swings = new Map(), now = Date.now(), dead) {
  const all = Object.values(bot.entities);
  const foes = [];
  for (const entity of all) {
    if (
      dead?.has(entity) ||
      entity.isValid === false ||
      !(isFightable(entity) || (entity === focus && BOSSES.includes(entity.name)))
    )
      continue;
    const offset = entity.position.minus(bot.entity.position);
    const d = offset.norm();
    if (d > 32 || (entity !== focus && d > 16) || hpOf(bot, entity) === 0) continue;
    const last = swings.get(entity);
    foes.push({
      entity,
      d,
      offset,
      hp: hpOf(bot, entity),
      ranged: ranged.has(entity.name),
      flying: flying.has(entity.name),
      explosive: entity.name === 'creeper',
      windup:
        meta(bot, entity, 'swell_dir') === 1 ||
        (last != null && now - last > 750 && now - last < 1100 && d < 3.8),
      visible: visible(bot, entity),
      closing: d > 0 && entity.velocity ? -offset.dot(entity.velocity) / d : 0,
    });
  }
  // Keep the requested target unless something closer must be dealt with first.
  const score = (e) => danger(e) + (focus === e.entity ? 30 : 0) - (e.visible ? 0 : 70);
  foes.sort((a, b) => score(b) - score(a));
  return { foes: foes.slice(0, MAX_FOES), missile: incoming(bot, all) };
}

export function sense(bot, session, now = Date.now()) {
  const { foes, missile } = scan(bot, session.focus, session.swings, now, session.dead);
  const t = foes[0];
  const look = t?.offset ?? missile?.entity.position.minus(bot.entity.position);
  const len = look && Math.hypot(look.x, look.z);
  const x = len ? look.x / len : 1,
    z = len ? look.z / len : 0;
  // yaw=0 faces -Z, hence right=+X.
  const dirs = [
    [x, z],
    [-x, -z],
    [z, -x],
    [-z, x],
  ];
  const safe = Object.fromEntries(MOVES.map((m, i) => [m, walkable(bot, ...dirs[i])]));
  for (const e of foes) {
    e.f = x * e.offset.x + z * e.offset.z;
    e.r = x * e.offset.z - z * e.offset.x;
    e.y = e.offset.y;
  }
  // A safe pathfinder can route around obstacles. A raw movement key never may.
  const route = !!t && !!bot.pathfinder && bot._movementProfile === 'safe' && (!t.visible || t.d > 4);
  const items = bot.inventory.items();
  const hand = bot.inventory.slots[45]?.name;
  const delay = cooldown(bestWeapon(bot, session.weapon)?.name);
  const shield = hand === 'shield' && now >= session.disabledUntil;
  const protection = {
    netherite: [3, 8, 6, 3],
    diamond: [3, 8, 6, 3],
    iron: [2, 6, 5, 2],
    chainmail: [2, 5, 4, 1],
    copper: [2, 4, 3, 1],
    golden: [2, 5, 3, 1],
    leather: [1, 3, 2, 1],
  };
  const armor = bot.inventory.slots
    .slice(5, 9)
    .reduce((v, i, index) => v + (protection[i?.name?.split('_')[0]]?.[index] ?? 0), 0);
  const clearShot = !!t && t.d >= 3 && t.d <= 28 && t.visible && safeShot(bot, t.entity);
  const committed =
    !missile &&
    bot.health > 6 &&
    ((session.use === 'eat' && bot.food === session.beforeFood && !foes.some((e) => e.visible && e.d < 5)) ||
      (session.use === 'shoot' &&
        session.aim === t?.entity &&
        clearShot &&
        !foes.some((e) => e.visible && e.d < (e.explosive ? 4 : 3))));
  return {
    foes,
    missile,
    safe,
    route,
    hp: bot.health,
    food: bot.food,
    armor,
    committed,
    shield,
    blocking: session.use === 'guard',
    totem: hand === 'totem_of_undying',
    projectile: missile?.time,
    goal: session.goal,
    delay,
    preferBow: session.weapon === 'bow',
    bow: items.some((i) => i.name === 'bow'),
    arrows: items.filter((i) => i.name === 'arrow').reduce((v, i) => v + i.count, 0),
    charge: Math.min(1, Math.max(0, (now - session.lastHit) / delay)),
    meal: items.some((i) => isSafeFood(bot, i.name)),
    clearShot,
  };
}
