import { offsets } from '../src/combat/build.js';

const key=(x,z)=>Math.floor(x)+','+Math.floor(z);
export class Construction {
  constructor(surface) {
    this.base=surface;
    this.columns=new Map();
    this.log=[];
    this.surface=(x,z)=>this.columns.get(key(x,z))?.at(-1)??surface(x,z);
  }

  equip(a) {
    a.blocks=16;
    a.water=true;
    a.build=this;
  }

  options(a,x,z,others) {
    const h=this.surface(a.x,a.z).height;
    const b={count:a.blocks,water:a.water,bucket:!a.water,headroom:4-h};
    for(const [dir,[dx,dz]] of Object.entries(offsets(x,z))) {
      const X=Math.floor(a.x)+dx,Z=Math.floor(a.z)+dz,col=this.surface(X,Z);
      if(a.altitude || Math.max(Math.abs(X),Math.abs(Z))>11 || col.height!==h ||
         col.ground==='water' || others.some(e=>e.hp>0 && key(e.x,e.z)===key(X,Z))) continue;
      const pos={x:X,z:Z,height:h};
      if(a.blocks && h<2) b['place_'+dir]=pos;
      if(dir==='front' && a.water) b.place_water=pos;
    }
    const source=this.log.find(e=>!e.removed && e.owner===a.name && e.ground==='water');
    if(source && Math.hypot(source.x+.5-a.x,source.z+.5-a.z)<=3) b.collect_water=source;
    return b;
  }

  place(a,action,p) {
    if(action==='collect_water') {
      if(this.remove(p)) a.water=true;
      return;
    }
    const water=action==='place_water';
    const k=key(p.x,p.z);
    const original=this.surface(p.x,p.z);
    if(original.height!==p.height || original.ground==='water') return;
    const entry={...p,owner:a.name,original,ground:water?'water':'stone',height:p.height+Number(!water)};
    if(!this.columns.has(k)) this.columns.set(k,[]);
    this.columns.get(k).push(entry);
    this.log.push(entry);
    if(water) a.water=false;
    else a.blocks--;
  }

  remove(e) {
    const column=this.columns.get(key(e.x,e.z));
    if(e.removed || column.at(-1)!==e) return false;
    column.pop();
    e.removed=true;
    return true;
  }

  finish(owner) {
    for(const wet of [true,false]) for(const e of [...this.log].reverse())
      if(e.owner===owner && (e.ground==='water')===wet) this.remove(e);
  }

  stats(owner) {
    const all=this.log.filter(e=>e.owner===owner);
    const placed=all.length,cleaned=all.filter(e=>e.removed).length;
    return {placed,cleaned,pending:placed-cleaned,rate:placed?cleaned/placed:null,mistakes:0};
  }
}
