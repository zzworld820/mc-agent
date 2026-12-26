import { WEAPONS, rangedWeapon } from '../src/combat/weapons.js';

// Defaults keep the original CLI benchmark intact. Only fixed names reach the server console.
export const courses = [...WEAPONS, 'arsenal'];
export const levels = ['wooden', 'stone', 'iron', 'diamond', 'netherite'];

export function loadout(course, scenario, level = 0, seed = 0) {
  if (!Number.isInteger(level) || level < 0 || level >= levels.length) throw Error('Invalid tier');
  if (!Number.isInteger(seed) || seed < 0) throw Error('Invalid loadout seed');
  if (course !== 'classic' && !courses.includes(course)) throw Error('Unknown weapon course');
  const classic = course === 'classic';
  const tier = classic ? 'stone' : levels[level];
  let kinds = [course];
  if (classic) kinds = scenario === 'zombie' ? ['sword'] : ['sword', 'bow'];
  if (course === 'arsenal') {
    // Rotate the initial hand. Some duels start with only one arrow, forcing a transition.
    kinds = ['sword', 'axe', 'bow', 'crossbow', ['trident', 'spear', 'mace'][seed % 3]];
    kinds.push(...kinds.splice(0, seed % kinds.length));
  }
  const items = kinds.map((kind) =>
    ['trident', 'mace', 'bow', 'crossbow', 'fist'].includes(kind) ? kind : tier + '_' + kind);
  let arrows = kinds.some(rangedWeapon) ? (classic ? 8 : 32) : 0;
  if (course === 'arsenal' && seed % 2 === 0) arrows = 1;
  const waves = scenario==='siege' && !classic ? 3 : !classic && scenario === 'zombie' ? 1 + Math.floor(level / 2) : 1;
  const meals = classic ? (scenario === 'zombie' ? 0 : 2) : [0,1,3,16][seed % 4];
  const gold = !classic && seed % 5 === 1 ? 1 : 0;
  return { kinds, items, level, arrows, waves, meals, gold };
}

// Flat-ground approximations for curriculum sampling only. Fabric calculates actual damage.
export function damage(kind, level) {
  const bonus = [0, 1, 2, 3, 4][level];
  return ({
    sword: 4 + bonus, axe: [7, 9, 9, 9, 10][level], trident: 9, mace: 6,
    spear: 3 + bonus, pickaxe: 2 + bonus, shovel: 2.5 + bonus, hoe: 1, fist: 1,
  })[kind] ?? 0;
}
