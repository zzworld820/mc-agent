import { fail } from '../../actions/result.js';
import { air, cells, hazard, horizontal, natural, shaftLayout, solid, tier, vec } from './survey.js';

// 第一层石头计入净高，顶部至少留一层地板。施工前验证整间房和梯井。
export function planDepth(bot,home,maxDepth=16,shaftOnly=false) {
  const s=home.basement ?? {};
  const o=vec(home.origin), {a,b,support}=shaftLayout(home);
  const {width,depth}=home.footprint;
  const layer=d=>cells({min:o.offset(0,-d,0),max:o.offset(width-1,-d,depth-1)});
  const shaft=p=>[a,b].some(q=>q.x===p.x && q.z===p.z);
  const fixed=shaftOnly ? Math.max(4,s.depth||0) : s.targetDepth || (s.layers ? Math.max(4,s.depth) : null);
  let rejected;
  for(let d=1;d<=Math.max(maxDepth,fixed||0);d++) {
    for(const c of [a,b]) {
      const p=c.offset(0,-d,0);
      for(const q of [p,...horizontal.map(dir=>p.plus(dir))]) {
        const block=bot.blockAt(q);
        const open=s.started && d<=s.depth+1 && (shaft(q) || (s.targetDepth && d>=s.targetDepth-2) || s.layers);
        const reason=hazard(block) ?? (!solid(block) && !open ? 'CAVITY' : null);
        if(reason) fail(reason,'梯井不安全 '+q,{obstacle:q});
        if(shaft(q) && d>(s.depth||0) && !natural(block) && !(open && (air(block)||block.name==='ladder')))
          fail('PROTECTED_BLOCK','梯井被占用 '+q,{obstacle:q});
      }
      if (!solid(bot.blockAt(support.offset(0,-d,0)))) fail('NO_SUPPORT','梯背缺少支撑，第 '+d+' 格');
    }
    if (d<4 || d<(s.depth||0) || (fixed && d!==fixed)) continue;
    if(!fixed && ![...layer(d-2)].some(p=>bot.blockAt(p)?.name==='stone' && !p.equals(support.offset(0,2-d,0)))) continue;
    const rect={min:o.offset(0,-d,0), max:o.offset(width-1,2-d,depth-1)};
    let risk, stone=0;
    const check=shaftOnly ? [a,b].map(p=>p.offset(0,-d-1,0)) : cells(rect,1);
    for(const p of check) {
      const block=bot.blockAt(p);
      const inside=p.x>=rect.min.x && p.x<=rect.max.x && p.z>=rect.min.z && p.z<=rect.max.z;
      const level=p.y>=rect.min.y && p.y<=rect.max.y;
      if (!inside && !level) continue;
      const previouslyDug=s.started && (shaft(p) || (inside && level && (s.targetDepth || s.layers))) && p.y>=o.y-s.depth-1 && p.y>=rect.min.y;
      const reason=hazard(block) ?? (!solid(block) && !previouslyDug ? 'CAVITY' :
        inside && level && !natural(block) && !(previouslyDug && (air(block)||block.name==='ladder'||block.name==='torch')) ? 'PROTECTED_BLOCK' : null);
      if(reason) {risk={reason,obstacle:p};break;}
      if (inside && level && block.name==='stone' && !(p.x===support.x && p.z===support.z)) stone++;
    }
    if(!risk) {
      const required={ladder:0,pick_uses:0,stone_uses:0,iron_uses:0,slots:3};
      const tool=p=>{
        const block=bot.blockAt(p);
        if(!natural(block) || /dirt|grass_block|clay/.test(block.name)) return;
        required.pick_uses++;
        if(tier(block)>=1) required.stone_uses++;
        if(tier(block)>=2) required.iron_uses++;
      };
      for(let i=(s.depth||0)+1;i<=d;i++){
        const pos=a.offset(0,-i,0);
        if(bot.blockAt(pos)?.name!=='ladder') required.ladder++;
        tool(pos);
        tool(b.offset(0,-i,0));
      }
      if(!shaftOnly) for(const p of cells(rect)) {
        if(!shaft(p) && (p.x!==support.x || p.z!==support.z)) tool(p);
      }
      required.pick_uses=Math.max(1,required.pick_uses);
      return {depth:d,top:o.y-d+2,bottom:o.y-d,stone,required};
    }
    rejected??=risk;
  }
  if(rejected) fail(rejected.reason,'没有安全的三层石室，首个风险 '+rejected.obstacle,rejected);
  fail('NO_STONE','向下 '+maxDepth+' 格内没有可用的三层石室，未开挖');
}
