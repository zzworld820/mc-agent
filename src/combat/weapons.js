// Fixed order is part of the model ABI. Combat tools are last-resort melee options.
export const WEAPONS = [
  'sword', 'axe', 'bow', 'crossbow', 'trident', 'mace', 'spear', 'pickaxe', 'shovel', 'hoe', 'fist',
];
export const rangedWeapon = (kind) => kind === 'bow' || kind === 'crossbow';
export const switchAction = (kind) => 'equip_' + kind;
export const tiers = ['netherite', 'diamond', 'iron', 'stone', 'copper', 'golden', 'wooden'];

export function family(name) {
  if (!name) return 'fist';
  const kind = name.replace(/^(netherite|diamond|iron|stone|copper|golden|wooden)_/, '');
  return WEAPONS.includes(kind) ? kind : null;
}

export function findWeapon(items, kind) {
  return items.filter((i) => family(i.name) === kind)
    .sort((a, b) => tiers.indexOf(a.name.split('_')[0]) - tiers.indexOf(b.name.split('_')[0]))[0];
}
