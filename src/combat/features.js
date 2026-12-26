import { WEAPONS, family, findWeapon, tiers } from './weapons.js';
import { terrainFields, code } from './terrain.js';

const fields = (prefix, keys) => keys.split(' ').map(k => prefix + '.' + k);
const group = (prefix, count, keys) => Array.from({length:count}, (_,i)=>fields(prefix+'.'+i, keys)).flat();
export const contextFields = [
  ...fields('supply','available count points best saturation gold enchanted healing regen eating remaining safe natural reserve'),
  ...fields('fall','height vy speed time damage bucket allowed water lava known dx dz desc active jumping ceiling'),
  ...fields('motion','forward right up ground sprint sneak water lava fire climbing air yawSin yawCos pitch speed slow strength weak regen poison resistance absorption jumpBoost critical'),
  ...WEAPONS.flatMap(k => fields('gear.'+k,'tier durability damage sharp knockback fire')),
  ...group('enemy',8,'undead archer spider caster nether player armor weapon'),
  ...group('player',3,'present f r y closing facing armed shield'),
  ...group('recent',4,'move attack defend use lost dealt'),
  ...fields('missile','present f r y vf vr vy arrow trident fireball visible'),
  'time.wave',
  ...terrainFields,
];
export const movement = {
  sprint: ['forward','sprint'], jump: ['jump'], jump_forward: ['forward','jump'],
  sprint_jump: ['forward','sprint','jump'], forward_left: ['forward','left'],
  forward_right: ['forward','right'], back_left: ['back','left'], back_right: ['back','right'],
  jump_left: ['left','jump'], jump_right: ['right','jump'], jump_back: ['back','jump'],
};
export const extraActions = [...Object.keys(movement), 'water_clutch','golden_apple'];

export function remember(history, action, lost, dealt) {
  history.unshift([
    +(!!movement[action] || ['left','right','forward','back'].includes(action)),
    +['strike','shoot'].includes(action), +(action === 'guard'),
    +['water_clutch','golden_apple','eat'].includes(action),
    Math.max(0,lost)/20, Math.max(0,dealt)/20,
  ]);
  history.length = Math.min(4,history.length);
}

const weaponId = item => (WEAPONS.indexOf(family(item?.name)) + 1) / WEAPONS.length;
function gear(items,k) {
  const item = findWeapon(items,k);
  if (!item) return [0,0,0,0,0,0];
  const tier = tiers.indexOf(item.name.split('_')[0]);
  const rank = [4,3,2,1,1,0,0][tier] ?? 0;
  const damage = { sword:4+rank, axe:[7,9,9,9,10][rank], pickaxe:2+rank, shovel:2.5+rank,
    hoe:1, trident:9, bow:7, crossbow:9, mace:6, spear:3+rank }[k] ?? 1;
  const ench = name => (item.enchants?.find(e => e.name === name)?.lvl ?? 0);
  return [(tier+1)/7, item.maxDurability ? 1-(item.durabilityUsed ?? 0)/item.maxDurability : 1,
    damage/12, (ench('sharpness') + ench('power'))/5, (ench('knockback')+ench('punch'))/2,
    (ench('fire_aspect') + ench('flame'))/2];
}

export function context(s) {
  const u=s.supplies ?? {}, f=s.fall ?? {}, m=s.motion ?? {}, p=s.projectileData ?? {};
  const x = [
    +(u.count > 0),(u.count ?? 0)/64,(u.points ?? 0)/128,(u.best ?? 0)/10,(u.saturation ?? 0)/20,
    (u.gold ?? 0)/8,(u.enchanted ?? 0)/8,(u.healing ?? 0)/8,(u.regen ?? 0)/8,
    +!!u.eating,(u.remaining ?? 0)/2,+!!u.safe,+(s.food >= 18 && s.hp < 20),(u.reserve ?? 0)/128,
    (f.height ?? 0)/40,m.up ?? 0,Math.hypot(m.forward ?? 0,m.right ?? 0),(f.time ?? 0)/40,
    (f.damage ?? 0)/20,+!!f.bucket,+!!f.allowed,+!!f.water,+!!f.lava,+!!f.known,
    (f.dx ?? 0)/10,(f.dz ?? 0)/10,+((m.up ?? 0)<0),+!!f.active,+((m.up ?? 0)>0),(f.ceiling ?? 0)/4,
    ...['forward','right','up','ground','sprint','sneak','water','lava','fire','climbing','air',
      'yawSin','yawCos','pitch','speed','slow','strength','weak','regen','poison','resistance',
      'absorption','jumpBoost','critical'].map(k => Number(m[k] ?? 0)),
  ];
  for (const k of WEAPONS) x.push(...gear(s.items ?? [],k));
  for (let i=0;i<8;i++) {
    const e=s.foes[i]?.entity, n=e?.name ?? '';
    if (!e) { x.push(0,0,0,0,0,0,0,0); continue; }
    x.push(+/zombie|husk|drowned|phantom/.test(n),+/skeleton|stray|bogged|pillager/.test(n),
      +/spider/.test(n),+/witch|evoker|illusioner/.test(n),+/blaze|ghast|hoglin|magma/.test(n),
      +['mg','opponent','player'].includes(n),(e.equipment?.slice(2).filter(Boolean).length ?? 0)/4,
      weaponId(e.equipment?.[0]));
  }
  for (let i=0;i<3;i++) {
    const q=s.players?.[i];
    if (!q) x.push(0,0,0,0,0,0,0,0);
    else x.push(1,q.f/32,q.r/32,q.y/16,q.closing,q.facing,+q.armed,+q.shield);
  }
  for (let i=0;i<4;i++) x.push(...(s.history?.[i] ?? [0,0,0,0,0,0]));
  x.push(+(s.projectile != null),(p.f ?? 0)/32,(p.r ?? 0)/32,(p.y ?? 0)/16,
    (p.vf ?? 0)/4,(p.vr ?? 0)/4,(p.vy ?? 0)/4,+!!p.name?.includes('arrow'),
    +(p.name === 'trident'),+!!p.name?.includes('fireball'),+!!p.visible);
  const seconds = Math.max(0, s.waveSeconds ?? 0);
  x.push(seconds / (seconds + 10));
  x.push(...(s.terrain ?? Array(terrainFields.length).fill(code('unknown'))));
  if (x.length !== contextFields.length) throw Error('Invalid combat feature layout');
  return x;
}
