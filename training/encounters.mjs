// The two environments share compositions, never server commands from a client.
export const formations = {
  duo: ['zombie','zombie'], creeper: ['creeper'], crossfire: ['skeleton','skeleton'],
  flank: ['zombie','zombie','skeleton'], elite: ['vindicator','pillager','witch'],
  nether: ['wither_skeleton','blaze','piglin_brute'], raid: ['ravager','evoker'],
  siege: ['zombie','zombie','skeleton'],
};
export function enemiesFor(name, seed, wave=1) {
  if (name==='elite' || name==='nether') return [formations[name][seed%3]];
  if (name==='siege') return [formations.siege, ['vindicator','pillager'], formations.raid][wave-1];
  if (name==='pack' && seed%5===4) return Array(5).fill('zombie');
  return Object.hasOwn(formations,name) ? formations[name] : undefined;
}
export const rangedMob = name => ['skeleton','witch','evoker','blaze','pillager'].includes(name);
export const enemyPower = {
  vindicator:[24,9],pillager:[24,5],witch:[26,6],wither_skeleton:[20,7],
  blaze:[20,6],piglin_brute:[50,10],ravager:[100,12],evoker:[24,7],
};
