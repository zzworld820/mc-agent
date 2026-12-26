import {V55_ABI,legal,rule} from '../src/combat/tactics.js';

export const styles=['rush','shield','ranged','kite','builder','attrition'];
export function spar(style,s,n) {
  const mask=legal(s,V55_ABI);
  const d=s.foes[0]?.d??20;
  const ranged=['bow','crossbow'].includes(s.held);
  const melee=[ranged && 'equip_sword','strike','sprint_jump','forward'];
  const shoot=[!ranged && 'equip_bow','shoot',d<6 && 'back','right'];
  const options={
    rush:melee,
    shield:['strike',n%5<3 && d<5 && 'guard',...melee],
    ranged:d<3?melee:shoot,
    kite:['strike',n%4===0 && 'right',d<4 && 'back',...shoot],
    builder:[n%11===0 && 'place_below',n%13===0 && 'place_front',...d>4?shoot:melee],
    attrition:['golden_apple','eat','strike',d<4 && n%5<3 && 'guard',...d>6?shoot:melee],
  }[style];
  return options.find(k=>k && mask[V55_ABI.actions.indexOf(k)])??rule(s,mask);
}

export function rivalInfo(e,observer,step) {
  const rhythm=t=>Math.max(0,1-(step-(t??-100))/10);
  return {
    equipment:[{name:e.held},{name:'shield'},...(e.armorItems??[])],
    drawing:e.busy?.type==='shoot',guarding:e.guard>0,particles:!!e.regen,
    speed:Math.hypot(e.vx,e.vz),
    strafe:((e.x-observer.x)*e.vz-(e.z-observer.z)*e.vx)/(Math.hypot(e.x-observer.x,e.z-observer.z)||1),
    attack:rhythm(e.attackAt),defense:rhythm(e.guardAt),build:rhythm(e.buildAt)
  };
}
