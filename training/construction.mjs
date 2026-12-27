import { offsets, digOffsets, practice } from '../src/combat/build.js';

const key=(x,z)=>Math.floor(x)+','+Math.floor(z);
export class Construction {
  constructor(surface) {
    this.base=surface;
    this.columns=new Map();
    this.log=[];
    this.roofs=new Map();
    this.actors=new Map();
    this.surface=(x,z)=>this.columns.get(key(x,z))?.at(-1)??surface(x,z);
  }

  equip(a,seed) {
    const lesson=practice(seed);
    a.blocks=lesson.blocks;
    a.canDig=lesson.dig;
    if(lesson.roof) this.roofs.set(key(a.x,a.z),{height:2});
    this.actors.set(a.name,a);
    a.water=true;
    a.build=this;
  }

  ceiling(x,z) {
    return this.roofs.get(key(x,z))?.height??4;
  }

  options(a,x,z,others) {
    const h=this.surface(a.x,a.z).height;
    const b={count:a.blocks,water:a.water,bucket:!a.water,headroom:this.ceiling(a.x,a.z)-h};
    for(const [dir,[dx,dz]] of Object.entries(offsets(x,z))) {
      const X=Math.floor(a.x)+dx,Z=Math.floor(a.z)+dz,col=this.surface(X,Z);
      if(a.altitude || Math.max(Math.abs(X),Math.abs(Z))>11 || col.height!==h ||
         col.ground==='water' || others.some(e=>e.hp>0 && key(e.x,e.z)===key(X,Z))) continue;
      const pos={x:X,z:Z,height:h};
      if(a.blocks && h<2 && this.ceiling(X,Z)-h>=3) b['place_'+dir]=pos;
      if(dir==='front' && a.water) b.place_water=pos;
    }
    // The column simulator only removes exposed tops. Never mine the sealed
    // floor, fluids, the other player's construction, or through a wall.
    if(a.canDig && !a.altitude && !a.busy && Number.isInteger(h)) {
      for(const [action,[dx,dy,dz]] of Object.entries(digOffsets(x,z))) {
        const X=Math.floor(a.x)+dx,Z=Math.floor(a.z)+dz,k=key(X,Z);
        if(Math.max(Math.abs(X),Math.abs(Z))>11) continue;
        const roof=action==='dig_above';
        const col=roof?this.roofs.get(k):this.surface(X,Z);
        if(roof ? col?.height!==h+dy :
          col.height!==h+dy+1 || col.height<=-1 || col.ground!=='stone' ||
          (col.owner && col.owner!==a.name) ||
          [[1,0],[-1,0],[0,1],[0,-1]].some(([i,j])=>this.surface(X+i,Z+j).ground==='water')) continue;
        b[action]={x:X,z:Z,original:col,roof,ms:col.owner&&!col.dug?300:600};
      }
    }
    const source=this.log.find(e=>!e.removed && e.owner===a.name && e.ground==='water');
    if(source && Math.hypot(source.x+.5-a.x,source.z+.5-a.z)<=3) b.collect_water=source;
    return b;
  }

  excavate(a,p) {
    const {x,z,original,roof}=p,k=key(x,z);
    if(!a.canDig || a.altitude || (roof?this.roofs.get(k):this.surface(x,z))!==original) return;
    if(original.owner && !original.dug) {
      if(original.owner!==a.name || !this.remove(original)) return;
      original.reclaimed=true;
    } else {
      const entry={x,z,original,roof,owner:a.name,dug:true,ground:'stone',height:original.height-1};
      if(roof) this.roofs.delete(k);
      else this.push(entry);
      this.log.push(entry);
    }
    // Adjacent drops are collected when the timed action finishes.
    a.blocks++;
  }

  push(entry) {
    const k=key(entry.x,entry.z);
    if(!this.columns.has(k)) this.columns.set(k,[]);
    this.columns.get(k).push(entry);
  }

  place(a,action,p) {
    if(action==='collect_water') {
      if(this.remove(p)) a.water=true;
      return;
    }
    const water=action==='place_water';
    const original=this.surface(p.x,p.z);
    if((water?!a.water:!a.blocks) || original.height!==p.height || original.ground==='water') return;
    if(!water && original.dug && original.owner===a.name && this.remove(original)) {
      a.blocks--;
      this.log.push({...p,owner:a.name,ground:'stone',removed:true});
      return;
    }
    const entry={...p,owner:a.name,original,ground:water?'water':'stone',height:p.height+Number(!water)};
    this.push(entry);
    this.log.push(entry);
    if(water) a.water=false;
    else a.blocks--;
  }

  remove(e) {
    const column=this.columns.get(key(e.x,e.z));
    if(e.removed) return false;
    if(e.roof) {
      this.roofs.set(key(e.x,e.z),e.original);
      e.removed=true;
      return true;
    }
    if(column?.at(-1)!==e) return false;
    column.pop();
    e.removed=true;
    return true;
  }

  finish(owner) {
    const a=this.actors.get(owner);
    for(const wet of [true,false]) for(const e of [...this.log].reverse()) {
      if(e.owner!==owner || (e.ground==='water')!==wet || (e.dug && !a.blocks)) continue;
      if(!this.remove(e)) continue;
      if(wet) a.water=true;
      else a.blocks+=e.dug?-1:1;
    }
  }

  stats(owner) {
    const all=this.log.filter(e=>e.owner===owner);
    const sites=all.filter(e=>e.dug),placed=all.length-sites.length;
    const cleaned=all.filter(e=>!e.dug && e.removed).length;
    const dug=sites.length,restored=sites.filter(e=>e.removed).length;
    const reclaimed=all.filter(e=>e.reclaimed).length;
    return {placed,cleaned,dug,restored,reclaimed,pending:placed-cleaned+dug-restored,
      rate:placed?cleaned/placed:null,mistakes:0};
  }
}
