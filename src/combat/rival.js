import {family,WEAPONS} from './weapons.js';

const materials=['leather','golden','chainmail','copper','iron','diamond','netherite'];
const gear=[...WEAPONS,'shield','totem_of_undying','block'];
const hand=item=>{
  if(!item) return 0;
  const name=family(item.name)??(/dirt|stone|planks/.test(item.name)?'block':item.name);
  return (gear.indexOf(name)+1)/gear.length;
};
export const rivalFields='boots legs chest head main off drawing guarding particles speed strafe attack defense build'.split(' ').map(k=>'rival.'+k);
export function rivalVector(r={}) {
  const {equipment=[],drawing,guarding,particles,speed,strafe,attack,defense,build}=r;
  return [...[2,3,4,5].map(i=>(materials.indexOf(equipment[i]?.name?.split('_')[0])+1)/materials.length),
    hand(equipment[0]),hand(equipment[1]),+!!drawing,+!!guarding,+!!particles,
    speed??0,strafe??0,attack??0,defense??0,build??0];
}

// Sample public animations and motion only while the target is in view.
export function watchOpponent(session,foe,now=Date.now()) {
  if(!foe?.visible || foe.entity!==session.focus) return;
  const q=foe.entity,eq=q.equipment??[],v=q.velocity;
  const idx=session.bot.registry.entitiesByName.player?.metadataKeys?.indexOf('living_entity_flags');
  const flags=q.metadata?.[idx]??0;
  const using=!!(flags&1),held=eq[flags&2?1:0]?.name;
  const guarding=using && held==='shield';
  if(guarding) session.lastGuard=now;
  const rhythm=when=>Math.max(0,1-(now-(when??0))/2000);
  const effects=Object.values(q.effects??{}).some(e=>e.showParticles===true || (e.flags&2)!==0);
  return {equipment:eq,guarding,particles:effects,drawing:using && /bow|trident/.test(held),
    speed:v?Math.hypot(v.x,v.z):0,strafe:v?(foe.offset.x*v.z-foe.offset.z*v.x)/(foe.d||1):0,
    attack:rhythm(session.swings.get(q)),defense:rhythm(session.lastGuard),build:rhythm(session.lastBuild)};
}
