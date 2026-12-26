import {dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Vec3 } from 'vec3';
import { offsets } from './build.js';
import { incoming,isFightable,walkable } from './sense.js';

const ledgers=new WeakMap();
const material=new Set(['dirt','cobblestone','cobbled_deepslate']);
const fluid=name=>name==='water'||name==='lava';
const support=/^(stone|dirt|grass_block|cobblestone|cobbled_deepslate|deepslate|andesite|granite|diorite)$/;
const file=new URL('../../data/combat/battlefield.jsonl',import.meta.url);
const state=b=>b && {name:b.name,id:b.stateId};
const same=(a,b)=>a && b && a.name===b.name && a.id===b.stateId;
const up=new Vec3(0,1,0);
export function battlefield(bot) {
  if(!ledgers.has(bot)) ledgers.set(bot,new Battlefield(bot));
  return ledgers.get(bot);
}

// Only continuously observed, inventory-confirmed placements can be removed.
// An old log is evidence for inspection, never authority to dig after reconnect.
export class Battlefield {
  constructor(bot,path=bot.trainingArena?null:file) {
    this.bot=bot;
    this.path=path;
    this.mistakes=0;
    this.entries=[];
    this.history=new Map();
    this.server=String(bot._client?.socket?.remoteAddress??'local')+':'+(bot._client?.socket?.remotePort??'');
    if(path && fs.existsSync(path)) {
      for(const line of fs.readFileSync(path,'utf8').split('\n')) {
        if(!line) continue;
        try {
          const e=JSON.parse(line);
          if(e.server!==this.server || e.owner!==bot.username) continue;
          if(['removed','cancelled'].includes(e.status)) this.history.delete(e.id);
          else this.history.set(e.id,e);
        } catch { /* a torn final record cannot authorize removal */ }
      }
    }
    bot.on('blockUpdate',(old,next)=>{
      for(const e of this.entries) {
        if(e.status!=='owned' || !e.pos.equals(next?.position??old?.position??up)) continue;
        if(!same(e.expected,next) || !same(e.expected,old)) this.mark(e,'changed');
      }
    });
    bot.on('diggingCompleted',block=>{
      if(!this.digging) return;
      if(!block?.position?.equals(this.digging.pos)) {
        this.mistakes++;
        this.mark(this.digging,'disputed');
      }
    });
    const suspend=()=>{for(const e of this.entries) if(e.status==='owned') this.mark(e,'unverified');};
    for(const event of ['death','end','respawn','chunkColumnUnload']) bot.on(event,suspend);
    bot.on('entityHurt',victim=>{
      if(victim!==bot.entity) return;
      this.hurtUntil=Date.now()+2500;
      if(this.digging) bot.stopDigging();
    });
  }

  mark(e,status) {
    e.status=status;
    if(this.path) {
      fs.mkdirSync(dirname(this.path instanceof URL?fileURLToPath(this.path):this.path),{recursive:true});
      fs.appendFileSync(this.path,JSON.stringify({...e,at:Date.now()})+'\n',{mode:0o600,flush:true});
    }
  }

  begin(pos,name,source='policy') {
    const b=this.bot,original=state(b.blockAt(pos));
    if(original?.name!=='air' || !(material.has(name)||fluid(name))) return;
    const e={id:randomUUID(),owner:b.username,server:this.server,dimension:b.game.dimension,
      pos,original,name,source,round:this.round};
    this.mark(e,'placing');
    this.entries.push(e);
    return e;
  }

  confirm(e,consumed) {
    const b=this.bot.blockAt(e.pos);
    e.expected=state(b);
    this.mark(e,consumed && b?.name===e.name && (!fluid(e.name)||Number(b.getProperties?.().level)===0) &&
      !this.nearPlayer()?'owned':b?.name==='air'?'cancelled':'unverified');
  }

  nearPlayer() {
    const b=this.bot;
    return Object.values(b.entities).some(q=>q.type==='player' && q!==b.entity && q.isValid!==false &&
      b.players?.[q.username]?.gamemode!==3 && q.position.distanceTo(b.entity.position)<9);
  }

  trusted(e) {
    const b=this.bot;
    return e.status==='owned' && e.dimension===b.game.dimension && e.owner===b.username &&
      e.original.name==='air' && (material.has(e.name)||fluid(e.name)) && !this.nearPlayer() &&
      e.pos.distanceTo(b.entity.position)<4 && same(e.expected,b.blockAt(e.pos));
  }

  stats(round) {
    const rows=[...this.history.values(),...this.entries].filter(e=>e.status!=='cancelled' && (!round||e.round===round));
    const placed=rows.length,cleaned=rows.filter(e=>e.status==='removed').length;
    return {placed,cleaned,pending:placed-cleaned,rate:placed?cleaned/placed:null,mistakes:this.mistakes};
  }

  options(x,z) {
    const b=this.bot,p=b.entity.position.floored(),items=b.inventory.items();
    const info={count:items.reduce((n,i)=>n+(material.has(i.name)?i.count:0),0),
      water:items.some(i=>i.name==='water_bucket'),bucket:items.some(i=>i.name==='bucket'),
      headroom:[0,1,2,3].find(i=>b.blockAt(p.offset(0,i,0))?.name!=='air')??4};
    if(!b.entity.onGround || b.currentWindow || b.targetDigBlock || this.nearPlayer()) return info;
    for(const [dir,[dx,dz]] of Object.entries(offsets(x,z))) {
      const dest=p.offset(dx,0,dz);
      if(b.blockAt(dest)?.name!=='air'||!support.test(b.blockAt(dest.minus(up))?.name) ||
        (dir==='below' && info.headroom<4) || Object.values(b.entities).some(e=>e!==b.entity &&
        e.position?.distanceTo(dest.offset(.5,.5,.5))<.9 && e.type!=='object')) continue;
      if(info.count) info['place_'+dir]=dest;
      if(dir==='front' && info.water && !String(b.game.dimension).includes('nether')) info.place_water=dest;
    }
    if(info.bucket) info.collect_water=this.entries.find(e=>e.name==='water' && this.trusted(e));
    return info;
  }

  async perform(action,pos,check) {
    const b=this.bot;
    if(action==='collect_water') return this.remove(pos,()=>{check();return true;});
    const wet=action==='place_water',jump=action==='place_below';
    const item=b.inventory.items().find(i=>wet?i.name==='water_bucket':material.has(i.name));
    if(!item) return;
    const count=()=>b.inventory.items().filter(i=>i.name===item.name).reduce((n,i)=>n+i.count,0);
    const before=count();
    await b.equip(item,'hand');
    check();
    if(jump) {
      b.setControlState('jump',true);
      try {for(let i=0;i<8 && b.entity.position.y-pos.y<1.03;i++) await b.waitForTicks(1);}
      finally {b.setControlState('jump',false);}
      if(b.entity.position.y-pos.y<1) return;
    }
    await b.lookAt(pos.offset(.5,0,.5),true);
    check();
    const below=b.blockAt(pos.minus(up)),hit=b.blockAtCursor(4.5);
    if(!support.test(below?.name) || hit?.face!==1 || !hit.position.equals(below.position) ||
        b.heldItem?.name!==item.name || this.nearPlayer()) return;
    const e=this.begin(pos,wet?'water':item.name);
    if(!e) return;
    try {
      if(wet) b.activateItem();
      else await b.placeBlock(below,up);
      await b.waitForTicks(3);
    } catch(err) {
      if(!/Server refused to place/.test(err.message)) throw err;
    } finally {this.confirm(e,count()<before);}
  }

  async remove(e,safe) {
    const b=this.bot;
    if(!this.trusted(e)||!safe()) return;
    const wet=fluid(e.name);
    if(wet) {
      const bucket=b.inventory.items().find(i=>i.name==='bucket');
      if(!bucket) return;
      await b.equip(bucket,'hand');
    } else if(!b.canDigBlock(b.blockAt(e.pos))) return;
    await b.lookAt(e.pos.offset(.5,.5,.5),true);
    if(!safe()||!this.trusted(e)) return;
    if(wet) {
      if(b.heldItem?.name!=='bucket') return;
      const hit=b.world.raycast(b.entity.position.offset(0,1.62,0),
        e.pos.offset(.5,.5,.5).minus(b.entity.position.offset(0,1.62,0)).normalize(),4.5,
        block=>(fluid(block.name)&&Number(block.getProperties?.().level)===0)||block.boundingBox==='block');
      if(!hit?.position.equals(e.pos)) return;
    } else if(!b.blockAtCursor(4.5)?.position.equals(e.pos)) return;
    // Recheck after aiming. Inventory changes and player edits can arrive during each await.
    if(!this.trusted(e)||!safe()) return;
    this.mark(e,wet?'collecting':'digging');
    try {
      if(wet) b.activateItem();
      else {
        this.digging=e;
        const monitor=()=>{
          if(!safe()||this.nearPlayer()||!same(e.expected,b.blockAt(e.pos))) b.stopDigging();
        };
        b.on('physicsTick',monitor);
        try {await b.dig(b.blockAt(e.pos),'ignore');}
        finally {b.off('physicsTick',monitor);this.digging=false;}
      }
      await b.waitForTicks(4);
      const after=b.blockAt(e.pos);
      const gone=after?.name==='air' || wet && after?.name===e.name && Number(after.getProperties().level)>0;
      this.mark(e,gone && (!wet || b.inventory.items().some(i=>i.name===e.name+'_bucket'))?'removed':'unverified');
    } catch(err) {
      this.mark(e,'unverified');
      this.error=err.message;
    }
  }

  async cleanup(stop=()=>false) {
    const b=this.bot;
    const safe=()=>!stop() && b.health>0 && !b.currentWindow && !(Date.now()<this.hurtUntil) &&
      !this.nearPlayer() && !incoming(b,Object.values(b.entities)) &&
      !Object.values(b.entities).some(e=>isFightable(e) && e.isValid!==false && e.position.distanceTo(b.entity.position)<16);
    if(this.entries.some(e=>e.status==='owned') && b.waitForTicks) {
      // A killed entity may remain in the client for its death animation.
      for(let i=0;i<22 && !safe() && !stop() && b.health>0 && !(Date.now()<this.hurtUntil);i++) await b.waitForTicks(1);
    }
    if(!safe()) return;
    const ordered=this.entries.filter(e=>e.status==='owned').sort((a,b)=>Number(fluid(b.name))-Number(fluid(a.name)) || b.pos.y-a.pos.y);
    for(const entry of ordered) {
      if(!safe()) return;
      await this.remove(entry,safe);
    }
    // Collect nearby drops only with verified, flat footing. Never tunnel or chase off a ledge.
    if(!ordered.length || !safe()) return;
    for(const e of Object.values(b.entities)) {
      if(e.name!=='item'||!e.isValid||e.position.distanceTo(b.entity.position)>3||!safe()) continue;
      const d=e.position.minus(b.entity.position),r=Math.hypot(d.x,d.z);
      if(r<.5 || !walkable(b,d.x/r,d.z/r,r)) continue;
      await b.lookAt(e.position,true);
      if(!safe()) return;
      b.setControlState('forward',true);
      try {for(let i=0;i<9 && safe() && e.isValid;i++) await b.waitForTicks(1);}
      finally {b.setControlState('forward',false);}
    }
  }
}
