import { battlefield } from './battlefield.js';
import { landing } from './perception.js';
import { incoming, isFightable, walkable } from './sense.js';
import { eatFood } from '../actions/food.js';

const guards=new WeakMap();
export const rescuing=bot=>!!guards.get(bot)?.active;
export const rescueStats=bot=>guards.get(bot)?.stats;

export function lethal(f,hp,vy) {
  return hp>0 && vy<0 && f.known && f.allowed && f.bucket && f.damage>=hp;
}

function danger(bot) {
  const all=Object.values(bot.entities);
  return !!incoming(bot,all) || all.some(e=>e!==bot.entity && e.isValid!==false &&
    (isFightable(e)||e.type==='player'&&bot.players?.[e.username]?.gamemode!==3) &&
    e.position.distanceTo(bot.entity.position)<12);
}

export function setupRescue(bot,interrupt=()=>{}) {
  if(guards.has(bot)) return guards.get(bot);
  const g={allowClutch:true,stats:{attempts:0,success:0,pending:[]}};
  guards.set(bot,g);
  let busy=false;
  const reset=()=>{ g.active=false; g.apex=null; g.place=null; g.sent=false; };
  async function landed() {
    const p=g.place;
    if(!p || bot.blockAt(p)?.name!=='water') return;
    if(bot.entity.isInWater || bot.entity.position.distanceTo(p)<1.8) g.stats.success++;
    if(g.record) battlefield(bot).confirm(g.record,bot.inventory.items().some(i=>i.name==='bucket'));
    const entry={dimension:bot.game.dimension,x:p.x,y:p.y,z:p.z};
    g.stats.pending.push(entry);
    if(danger(bot)) {
      const yaw=bot.entity.yaw;
      if(walkable(bot,Math.sin(yaw),Math.cos(yaw))) {
        bot.setControlState('back',true);
        await bot.waitForTicks(6);
        bot.setControlState('back',false);
      }
      return;
    }
    const bucket=bot.inventory.items().find(i=>i.name==='bucket');
    if(g.record) {
      await battlefield(bot).remove(g.record,()=>!danger(bot) && g.active);
      if(g.record.status==='removed') g.stats.pending.pop();
    } else if(bucket && p.distanceTo(bot.entity.position)<3.5) {
      await bot.equip(bucket,'hand');
      await bot.lookAt(p.offset(.5,.5,.5),true);
      if(!danger(bot) && bot.blockAt(p)?.name==='water' && bot.heldItem?.name==='bucket') {
        bot.activateItem();
        await bot.waitForTicks(4);
        if(bot.blockAt(p)?.name==='air' && bot.inventory.items().some(i=>i.name==='water_bucket'))
          g.stats.pending.pop();
      }
    }
    if(!danger(bot) && bot.health<20 && bot.food<20) await eatFood(bot);
  }
  async function tick() {
    const e=bot.entity;
    if(busy || !e?.velocity || !bot.inventory || !bot.health || ['creative','spectator'].includes(bot.game?.gameMode)) return;
    busy=true;
    try {
      if(e.onGround||e.isInWater) {
        if(g.active) await landed();
        reset();
        g.apex=e.position.y;
        return;
      }
      g.apex=Math.max(e.position.y,g.apex??e.position.y);
      if(e.velocity.y>=0 || g.sent) return;
      const f=landing(bot,bot.inventory.items(),g);
      if(!g.active) {
        if(!lethal(f,bot.health,e.velocity.y)) return;
        g.active=true;
        g.stats.attempts++;
        interrupt();
        bot.clearControlStates();
        if(bot.targetDigBlock) bot.stopDigging();
        if(bot.usingHeldItem) bot.deactivateItem();
        if(bot.currentWindow) bot.closeWindow(bot.currentWindow);
        await bot.equip(bot.inventory.items().find(i=>i.name==='water_bucket'),'hand');
      }
      if(!f.allowed || f.height>2.7 || e.onGround || e.isInWater) return;
      await bot.lookAt(f.pos.offset(.5,1,.5),true);
      const hit=bot.blockAtCursor(4.5);
      if(g.active && hit?.face===1 && hit.position.equals(f.pos) && bot.heldItem?.name==='water_bucket') {
        g.place=f.pos.offset(0,1,0);
        g.record=bot.username?battlefield(bot).begin(g.place,'water','rescue'):null;
        g.sent=true;
        bot.activateItem();
      }
    } catch(err) {
      g.stats.error=err.message;
      reset();
    } finally { busy=false; }
  }
  bot.on('physicsTick',tick);
  bot.on('death',reset);
  bot.once?.('end',()=>{reset();bot.off('physicsTick',tick);bot.off('death',reset);guards.delete(bot);});
  return g;
}
