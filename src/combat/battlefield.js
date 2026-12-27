import {dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Vec3 } from 'vec3';
import { offsets, digOffsets } from './build.js';
import { incoming,isFightable,walkable } from './sense.js';

import {permissions,siteKey,stable,toolPlan,planCut,patch,reusable,threatened} from './excavation.js';

const ledgers=new WeakMap();
const material=reusable;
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

// Only confirmed placements and explicitly granted terrain cells can be cut.
// An old log is evidence for inspection, never authority to dig after reconnect.
export class Battlefield {
  constructor(bot,path=bot.trainingArena?null:file) {
    this.bot=bot;
    this.path=path;
    this.mistakes=0;
    this.entries=[];
    this.history=new Map();
    this.server=String(bot._client?.socket?.remoteAddress??'local')+':'+(bot._client?.socket?.remotePort??'');
    this.sites=permissions(this.server);
    if(path && fs.existsSync(path)) {
      for(const line of fs.readFileSync(path,'utf8').split('\n')) {
        if(!line) continue;
        try {
          const e=JSON.parse(line);
          if(e.server!==this.server || e.owner!==bot.username) continue;
          if(['removed','cancelled','restored','filled'].includes(e.status)) this.history.delete(e.id);
          else this.history.set(e.id,e);
        } catch { /* a torn final record cannot authorize removal */ }
      }
    }
    bot.on('blockUpdate',(old,next)=>{
      const p=next?.position??old?.position;
      if(!p) return;
      this.sites.delete(siteKey(bot.game.dimension,p));
      for(const e of this.entries) {
        if(e.status==='open' && e.pos.equals(p) && next?.name!=='air') {
          const cover=this.entries.find(t=>t.status==='placing' && t.pos.equals(p) && t.name===next?.name);
          if(cover) {
            cover.site=e.id;
            this.mark(e,'covered');
          } else this.mark(e,'changed');
        }
        if(e.status==='digging' && e.pos.equals(p) && next?.name!=='air' && !same(e.expected??e.original,next))
          this.mark(e,'disputed');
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
    const suspend=()=>{
      this.sites.clear();
      for(const e of this.entries)
        if(['owned','open','digging','restoring','placing','covered'].includes(e.status)) this.mark(e,'unverified');
    };
    for(const event of ['death','end','respawn','chunkColumnUnload']) bot.on(event,suspend);
    bot.on('entityHurt',victim=>{
      if(victim!==bot.entity) return;
      this.hurtUntil=Date.now()+2500;
      if(this.digging) bot.stopDigging();
    });
  }

  mark(e,status) {
    e.status=status;
    if(status==='removed' && e.site) {
      const site=this.entries.find(t=>t.id===e.site && t.status==='covered');
      if(site) this.mark(site,'open');
    }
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
    if(e.status!=='placing') return;
    const b=this.bot.blockAt(e.pos);
    e.expected=state(b);
    const site=this.entries.find(t=>t.id===e.site && t.status==='covered');
    // A policy placement may already be the exact repair. Never remove it again.
    if(site && consumed && same(site.original,b) && !this.nearPlayer()) {
      this.mark(site,'restored');
      this.mark(e,'filled');
      return;
    }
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
    const cuts=rows.filter(e=>e.source==='excavation');
    const placed=rows.length-cuts.length,cleaned=rows.filter(e=>e.status==='removed'||e.status==='filled').length;
    const dug=cuts.length,restored=cuts.filter(e=>['restored','filled'].includes(e.status)).length;
    const reclaimed=rows.filter(e=>e.reclaimed).length;
    return {placed,cleaned,dug,restored,reclaimed,pending:placed-cleaned+dug-restored,
      rate:placed?cleaned/placed:null,mistakes:this.mistakes};
  }

  allowedSite(block) {
    if(this.bot.trainingArena) return this.arenaSite?.(block)===true;
    return this.sites.get(siteKey(this.bot.game.dimension,block.position))===block.name;
  }

  canExcavate() {
    const b=this.bot;
    return b.entity.onGround && !b.entity.isInWater && b.game.gameMode==='survival' &&
      !b.currentWindow && !this.nearPlayer() && !threatened(b) && !(Date.now()<this.hurtUntil) &&
      (!b.trainingArena || !!this.arenaSite);
  }

  async excavate(plan,check) {
    const b=this.bot,{pos,own}=plan;
    if(!this.canExcavate() || b.targetDigBlock) return;
    const fresh=planCut(this,pos);
    if(!fresh || fresh.own!==own || !same(plan,b.blockAt(pos))) return;
    if(fresh.item && fresh.item!==b.heldItem) await b.equip(fresh.item,'hand');
    check();
    await b.lookAt(pos.offset(.5,.5,.5),true);
    check();
    const block=b.blockAt(pos);
    if(!this.canExcavate() || b.targetDigBlock || !same(plan,block) || !stable(b,pos) ||
      !b.blockAtCursor(4.5)?.position.equals(pos) || !block.canHarvest(b.heldItem?.type??null) ||
      !(b.digTime(block)<=2000) || !(own?this.trusted(own):this.allowedSite(block))) return;
    const e=own??{id:randomUUID(),owner:b.username,server:this.server,dimension:b.game.dimension,
      pos,original:state(block),name:block.name,source:'excavation',round:this.round};
    if(!own) this.entries.push(e);
    this.mark(e,'digging');
    this.digging=e;
    const monitor=()=>{
      let stop=false;
      try { check(); } catch { stop=true; }
      if(stop || e.status!=='digging' || !this.canExcavate() || !same(plan,b.blockAt(pos)) ||
        !stable(b,pos) || !b.blockAtCursor(4.5)?.position.equals(pos)) b.stopDigging();
    };
    b.on('physicsTick',monitor);
    try {
      await b.dig(block,'ignore');
      await b.waitForTicks(4);
      if(e.status!=='digging') return;
      if(this.nearPlayer() || b.game.dimension!==e.dimension || b.blockAt(pos)?.name!=='air') {
        this.mark(e,'unverified');
        return;
      }
      if(own) e.reclaimed=true;
      this.mark(e,own?'removed':'open');
      // Mineflayer predicts air before the server confirms inventory. Only
      // actual inventory stacks will unlock placement on a subsequent tick.
    } catch(err) {
      if(e.status==='digging') {
        const intact=same(plan,b.blockAt(pos)) && !this.nearPlayer() && e.dimension===b.game.dimension;
        this.mark(e,intact?(own?'owned':'cancelled'):'unverified');
      }
      if(!/Digging aborted/.test(err.message)) throw err;
    } finally {
      b.off('physicsTick',monitor);
      this.digging=null;
    }
  }

  async restore(e,safe) {
    const b=this.bot;
    const target=await patch(b,e,safe);
    if(!target || !safe() || e.status!=='open' || b.blockAt(e.pos)?.name!=='air') return;
    this.mark(e,'restoring');
    try {
      await b.placeBlock(target.ref,target.face);
      await b.waitForTicks(3);
    } catch(err) {
      this.error=err.message;
    } finally {
      if(e.status==='restoring') this.mark(e,safe() && target.consumed() &&
        same(e.original,b.blockAt(e.pos))?'restored':'unverified');
    }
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
    if(this.canExcavate()) {
      for(const [action,delta] of Object.entries(digOffsets(x,z))) {
        const plan=planCut(this,p.offset(...delta));
        if(plan) info[action]=plan;
      }
    }
    if(info.bucket) info.collect_water=this.entries.find(e=>e.name==='water' && this.trusted(e));
    return info;
  }

  async perform(action,pos,check) {
    const b=this.bot;
    if(action.startsWith('dig_')) return this.excavate(pos,check);
    if(action==='collect_water') return this.remove(pos,()=>{check();return true;});
    const wet=action==='place_water',jump=action==='place_below';
    const site=this.entries.find(e=>e.status==='open' && e.pos.equals(pos));
    const items=b.inventory.items();
    const item=(!wet && site && items.find(i=>i.name===site.original.name)) ||
      items.find(i=>wet?i.name==='water_bucket':material.has(i.name));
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
    } else {
      const block=b.blockAt(e.pos);
      if(!b.canDigBlock(block) || !stable(b,e.pos)) return;
      const plan=toolPlan(b,block);
      if(!plan) return;
      if(plan.item && plan.item!==b.heldItem) await b.equip(plan.item,'hand');
    }
    await b.lookAt(e.pos.offset(.5,.5,.5),true);
    if(!safe()||!this.trusted(e)) return;
    if(wet) {
      if(b.heldItem?.name!=='bucket') return;
      const hit=b.world.raycast(b.entity.position.offset(0,1.62,0),
        e.pos.offset(.5,.5,.5).minus(b.entity.position.offset(0,1.62,0)).normalize(),4.5,
        block=>(fluid(block.name)&&Number(block.getProperties?.().level)===0)||block.boundingBox==='block');
      if(!hit?.position.equals(e.pos)) return;
    } else if(!b.blockAtCursor(4.5)?.position.equals(e.pos) || !stable(b,e.pos) ||
      !b.blockAt(e.pos).canHarvest(b.heldItem?.type??null)) return;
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
      if(e.status!=='collecting' && e.status!=='digging') return;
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
    if(this.entries.some(e=>e.status==='owned'||e.status==='open') && b.waitForTicks) {
      // A killed entity may remain in the client for its death animation.
      for(let i=0;i<22 && !safe() && !stop() && b.health>0 && !(Date.now()<this.hurtUntil);i++) await b.waitForTicks(1);
    }
    if(!safe()) return;
    const ordered=this.entries.filter(e=>e.status==='owned').sort((a,b)=>Number(fluid(b.name))-Number(fluid(a.name)) || b.pos.y-a.pos.y);
    for(const entry of ordered) {
      if(!safe()) return;
      await this.remove(entry,safe);
    }
    // Collect on flat ground, or step into our own verified one-block cut.
    const sites=this.entries.filter(e=>e.status==='open').sort((a,b)=>a.pos.y-b.pos.y);
    if((!ordered.length && !sites.length) || !safe()) return;
    if(sites.length && b.waitForTicks) await b.waitForTicks(8);
    for(const e of Object.values(b.entities)) {
      if(e.name!=='item'||!e.isValid||e.position.distanceTo(b.entity.position)>3||!safe()) continue;
      const start=b.entity.position.clone();
      const d=e.position.minus(start),r=Math.hypot(d.x,d.z);
      const pit=sites.find(t=>t.status==='open' && t.pos.equals(e.position.floored()) &&
        t.pos.distanceTo(b.entity.position.floored())<=1.5 && t.pos.y===Math.floor(b.entity.position.y)-1);
      const clear=()=>pit && pit.status==='open' && stable(b,pit.pos) &&
        [0,1,2,3].every(y=>b.blockAt(pit.pos.offset(0,y,0))?.name==='air');
      if(r<.5 || !(clear() || walkable(b,d.x/r,d.z/r,r))) continue;
      await b.lookAt(pit?pit.pos.offset(.5,.5,.5):e.position,true);
      if(!safe() || (pit && !clear())) return;
      b.setControlState('forward',true);
      try {
        for(let i=0;i<9 && safe() && e.isValid;i++) {
          if(pit && (!clear() || b.entity.position.floored().equals(pit.pos))) break;
          await b.waitForTicks(1);
        }
      } finally {b.setControlState('forward',false);}
      if(pit) {
        for(let i=0;i<10 && safe() && !b.entity.onGround;i++) await b.waitForTicks(1);
      } else if(sites.length && safe()) {
        // Step back after collecting a wall drop: otherwise the bot's own
        // hitbox can prevent re-placing the block even with a clear ray.
        const back=start.minus(b.entity.position),length=Math.hypot(back.x,back.z);
        if(length<.15 || !walkable(b,back.x/length,back.z/length,length)) continue;
        await b.lookAt(start.offset(0,1,0),true);
        if(!safe()) return;
        b.setControlState('forward',true);
        try {
          for(let i=0;i<9 && safe() && b.entity.position.distanceTo(start)>.22;i++)
            await b.waitForTicks(1);
        } finally {b.setControlState('forward',false);}
        await b.waitForTicks(3);
      }
    }
    for(const e of sites) {
      if(!safe()) return;
      await this.restore(e,safe);
      for(let i=0;i<10 && safe() && !b.entity.onGround;i++) await b.waitForTicks(1);
    }
  }
}
