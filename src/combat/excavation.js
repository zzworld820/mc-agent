import {Vec3} from 'vec3';
import {incoming,isFightable} from './sense.js';

// No blanket "natural block" heuristic. Real worlds require explicit grants
// for known disposable cells. A world update consumes the grant for this session.
export const reusable=new Set(['dirt','cobblestone','cobbled_deepslate','stone','deepslate']);
export function permissions(server) {
  const sites=new Map();
  try {
    const config=JSON.parse(process.env.MG_COMBAT_DIG_SITES??'[]');
    if(!Array.isArray(config)) return sites;
    for(const {server:host,dimension,x,y,z,name} of config) {
      if(server===host && typeof dimension==='string' && [x,y,z].every(Number.isSafeInteger) && reusable.has(name))
        sites.set(siteKey(dimension,{x,y,z}),name);
    }
  } catch { sites.clear(); }
  return sites;
}
export const siteKey=(dim,p)=>[dim,p.x,p.y,p.z].join(':');
const faces=[new Vec3(0,1,0),new Vec3(0,-1,0),new Vec3(1,0,0),new Vec3(-1,0,0),new Vec3(0,0,1),new Vec3(0,0,-1)];
const solid=/^(stone|dirt|grass_block|cobblestone|cobbled_deepslate|deepslate|andesite|granite|diorite|bedrock)$/;
const space=/^(air|cave_air)$/;

export function stable(bot,pos) {
  // Avoid cutting supports for attachments, falling blocks, unknown chunks,
  // waterlogged blocks or liquids. Feet and floor cuts require a solid landing.
  for(const face of faces) {
    const block=bot.blockAt(pos.plus(face));
    if(!block || !(solid.test(block.name)||space.test(block.name))) return false;
    if(face.y===-1 && pos.y<=bot.entity.position.y && !solid.test(block.name)) return false;
  }
  return true;
}

export function threatened(bot) {
  const all=Object.values(bot.entities);
  return bot.health<=6 || !!incoming(bot,all) || all.some(e=>isFightable(e) && e.isValid!==false &&
    e.position.distanceTo(bot.entity.position)<(e.name==='creeper'?5:3));
}

export function toolPlan(bot,block) {
  let best;
  const held=bot.heldItem;
  // Changing hands costs time. Keeping the current hand (including empty)
  // wins ties, but never use an item that destroys the drop.
  for(const item of [held,...bot.inventory.items().filter(i=>/_(pickaxe|shovel)$/.test(i.name))]) {
    if(!block.canHarvest(item?.type??null)) continue;
    const ms=Math.max(50,block.digTime(item?.type??null,false,false,false,item?.enchants??[],bot.entity.effects))+
      (item===held?0:150);
    if(ms<=2000 && (!best || ms<best.ms)) best={item,ms};
  }
  return best;
}

export function planCut(field,pos) {
  const b=field.bot,block=b.blockAt(pos);
  if(!reusable.has(block?.name) || !b.canDigBlock(block) || !stable(b,pos)) return;
  const own=field.entries.find(e=>e.pos.equals(pos) && field.trusted(e));
  if(!own && !field.allowedSite(block)) return;
  const eye=b.entity.position.offset(0,1.62,0),ray=pos.offset(.5,.5,.5).minus(eye);
  if(!b.world.raycast(eye,ray.normalize(),4.5)?.position.equals(pos)) return;
  const plan=toolPlan(b,block);
  if(plan) return {pos,own,name:block.name,id:block.stateId,ms:plan.ms,item:plan.item};
}

// Find an actual visible face bordering the empty cell. A wall or ceiling
// may need a lateral attachment, not a supporting block directly below it.
export async function patch(bot,entry,safe) {
  const {pos,original}=entry;
  const available=()=>safe() && entry.status==='open' && bot.blockAt(pos)?.name==='air' &&
    bot.game.dimension===entry.dimension && pos.distanceTo(bot.entity.position)<4;
  const item=bot.inventory.items().find(i=>i.name===original.name);
  if(!item || !available() || !bot.entity.onGround) return false;
  const count=()=>bot.inventory.items().reduce((v,i)=>v+(i.name===original.name?i.count:0),0);
  const before=count();
  await bot.equip(item,'hand');
  if(!available()) return false;
  if(bot.entity.position.floored().equals(pos)) {
    if([1,2,3].some(y=>bot.blockAt(pos.offset(0,y,0))?.name!=='air')) return false;
    bot.setControlState('jump',true);
    try {
      for(let i=0;i<8 && available() && bot.entity.position.y-pos.y<1.03;i++) await bot.waitForTicks(1);
    } finally { bot.setControlState('jump',false); }
    if(bot.entity.position.y-pos.y<1) return false;
  }
  for(const face of faces) {
    if(!available()) return false;
    const ref=bot.blockAt(pos.minus(face));
    if(!solid.test(ref?.name)) continue;
    await bot.lookAt(pos.offset(.5,.5,.5).minus(face.scaled(.5)),true);
    const hit=bot.blockAtCursor(4.5);
    if(!available() || bot.heldItem?.name!==item.name) return false;
    if(hit?.position.equals(ref.position) && hit.face===facesToProtocol(face)) {
      return {ref,face,consumed:()=>count()<before};
    }
  }
  return false;
}

function facesToProtocol(v) {
  return v.y ? (v.y>0?1:0) : v.z ? (v.z>0?3:2) : (v.x>0?5:4);
}
