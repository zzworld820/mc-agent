import pathfinder from 'mineflayer-pathfinder';
import { onBasementFloor } from '../mining/geometry.js';
import { countItem, goTo, sleep, throwIfAborted } from '../../actions/helpers.js';
import { fail, SkillError } from '../../actions/result.js';
import { isInsideHome } from '../homeStore.js';
import { leaveHomeIfInside } from '../skills/homeDoor.js';
import { goHome, verifyHome } from '../skills/shelter.js';
import { down, up } from '../mining/basement.js';
import { goto, guard } from '../mining/work.js';
import { hazard, key, solid, vec } from '../mining/survey.js';
import { boxParts, room, inside, access } from './layout.js';
import { counts } from './ledger.js';

const direction = { deposit:1, withdraw:-1 };

export function capacity(box,name,registry) {
  const size=registry.itemsByName[name]?.stackSize ?? 1;
  return (box.capacity-box.used)*size + (box.space[name] ?? 0);
}

function snapshot(box,win) {
  const stacks=win.containerItems();
  if (win.inventoryStart !== 27*box.positions.length) fail('STOCK_MISMATCH','箱子容量与已登记结构不符 '+box.id);
  const space={};
  for(const item of stacks) {
    if (item.stackSize>1 && !item.nbt && !item.components?.length)
      space[item.name]=(space[item.name] ?? 0)+item.stackSize-item.count;
  }
  Object.assign(box,{capacity:win.inventoryStart,used:stacks.length,items:counts(stacks),space,
    status:'ok',reason:null,updated_at:Date.now()});
}

// Mineflayer 等待下一次 windowOpen。超时后不对后续其他任务打开的窗口执行 close。
async function open(ctx,block) {
  const {bot,signal}=ctx;
  if (bot.currentWindow) fail('BUSY','已有打开的容器');
  let timer;
  const opening=bot.openContainer(block);
  const timeout=new Promise((resolve,reject)=>{
    timer=setTimeout(()=>reject(new SkillError('CHEST_BLOCKED','等待开箱超时 '+block.position)),6500);
  });
  try {
    return await Promise.race([opening,timeout]);
  } catch (e) {
    throwIfAborted(signal);
    fail('CHEST_BLOCKED','无法打开容器 '+block.position+' '+e.message);
  } finally {
    clearTimeout(timer);

  }
}

export class ContainerAccess {
  constructor(ctx,home) {
    this.ctx=ctx;
    this.bot=ctx.bot;
    this.home=home;
  }

  checkSafe(location) {
    const { ctx, bot } = this;
    if (location === 'ground' || location === 'granary') {
      // 在安全的地面小屋或围栏粮仓内开箱取食物/补给，即使残血或饥饿也允许取粮自救
      throwIfAborted(ctx.signal);
      if (!bot.entity || bot.health <= 0) fail('OFFLINE', '角色已死亡或离线');
      if (ctx.dimension && bot.game.dimension !== ctx.dimension) fail('DIMENSION_CHANGED', '维度已改变');
      if (bot.entity.isInLava || bot.entity.isInWater) fail(bot.entity.isInLava ? 'LAVA_DETECTED' : 'WATER_DETECTED', '当前已进入流体，请立即脱险', { safe: false });
      return;
    }
    guard(ctx);
  }

  async crossGranaryGate(area, enterGranary) {
    const { ctx, bot } = this;
    const { goals } = pathfinder;
    const from = enterGranary ? area.outsidePos : area.entry;
    const to = enterGranary ? area.entry : area.outsidePos;
    if (!from || !to) {
      const dest = enterGranary ? area.entry : (to ?? area.entry);
      await goTo(bot, new goals.GoalBlock(dest.x, dest.y, dest.z), { signal: ctx.signal, timeoutMs: 15000 });
      return;
    }
    if (!bot.entity.position.floored().equals(from)) {
      await goTo(bot, new goals.GoalBlock(from.x, from.y, from.z), { signal: ctx.signal, timeoutMs: 15000 });
    }
    const gate = area.gatePos ? bot.blockAt(area.gatePos) : null;
    if (gate?.name?.endsWith('_fence_gate') && gate.getProperties?.().open === false) {
      await bot.activateBlock(gate);
      await (ctx.wait ?? sleep)(120);
    }
    await goTo(bot, new goals.GoalBlock(to.x, to.y, to.z), { signal: ctx.signal, timeoutMs: 10000 });
    const gateAfter = area.gatePos ? bot.blockAt(area.gatePos) : null;
    if (gateAfter?.name?.endsWith('_fence_gate') && gateAfter.getProperties?.().open === true) {
      await bot.activateBlock(gateAfter);
      await (ctx.wait ?? sleep)(80);
    }
  }

  async enter(location) {
    const {ctx,bot,home}=this;
    this.checkSafe(location);
    const at=bot.entity.position.floored();
    const underground=home.basement?.ready && onBasementFloor(home,at);
    const granaryArea=home?.granary?.bounds ? room(home,'granary') : null;
    const inGranary=granaryArea ? inside(granaryArea,at) : false;

    if (location==='granary') {
      const area=room(home,'granary');
      if (underground) await up(ctx,home);
      if (isInsideHome(bot,home)) await leaveHomeIfInside(ctx,home);
      if (!inside(area,bot.entity.position.floored())) {
        await this.crossGranaryGate(area,true);
      }
      this.checkSafe(location);
      return;
    }

    if (inGranary && granaryArea) {
      await this.crossGranaryGate(granaryArea,false);
    }

    if (location==='basement') {
      if (!home.basement?.ready) fail('NO_BASEMENT','地下室未通过验收');
      if (!underground) await down(ctx,home);
    } else if (underground) {
      await up(ctx,home);
      verifyHome(bot,home);
    } else if (!isInsideHome(bot,home)) {
      await goHome(ctx,{home});
    }
    this.checkSafe(location);
  }

  async stand(location,target) {
    const {ctx,bot}=this;
    await this.enter(location);
    const primary=Array.isArray(target) ? target[0] : target;
    const positions=access(bot,room(this.home,location),target);
    if (positions.some(q=>q.equals(bot.entity.position.floored()))) return;
    let error;
    const prevRetreat = ctx.retreat;
    if (location === 'ground') ctx.retreat = true;
    try {
      for (const q of positions) {
        try {
          if (location === 'granary') {
            await goTo(bot, new pathfinder.goals.GoalBlock(q.x, q.y, q.z), { signal: ctx.signal, timeoutMs: 10000 });
          } else {
            await goto(ctx, q);
          }
          return;
        }
        catch (e) { this.checkSafe(location); error=e; }
      }
    } finally {
      ctx.retreat = prevRetreat;
    }
    fail('CHEST_UNREACHABLE','无法到达箱子旁 '+primary+' '+(error?.message ?? '没有安全站位'),{obstacle:primary});
  }

  async visit(box,operation) {
    const {bot,ctx,home}=this;
    const p=vec(box.position);
    const validate=()=>{
      const parts=boxParts(bot,p);
      if (!parts.length) fail('CHEST_MISSING',box.id+' 已丢失 '+p);
      if (parts.map(key).join('/')!==box.positions.map(key).join('/'))
        fail('STOCK_MISMATCH',box.id+' 结构已变化，请重新扫描');
      for (const q of parts) {
        if (!inside(room(home,box.location),q)) fail('CHEST_BLOCKED','箱子超出基地范围');
        if (hazard(bot.blockAt(q))) fail('CHEST_BLOCKED','箱子所在位置有危险 '+q);
        const cover=bot.blockAt(q.offset(0,1,0));
        if (!cover || hazard(cover) || (bot.blockAt(q).name==='chest' && solid(cover)))
          fail('CHEST_BLOCKED','开盖受阻 '+q);
      }
    };
    try {
      await this.enter(box.location);
      validate();
      await this.stand(box.location,box.positions.map(vec));
      validate();
      this.checkSafe(box.location);
      const win=await open(ctx,bot.blockAt(p));
      try {
        snapshot(box,win);
        this.checkSafe(box.location);
        if (operation) await operation(win);
        if (operation) await (ctx.wait ?? sleep)(120);
        snapshot(box,win);
      } finally {
        await win.close();
      }
    } catch(e) {
      const transient = e.name === 'AbortError' ||
        ['LOW_HEALTH','LOW_FOOD','HOSTILE_NEARBY','BUSY','CANCELLED','OFFLINE','LAVA_DETECTED','WATER_DETECTED'].includes(e.reason);
      if (e.reason==='CHEST_MISSING') { box.status='missing'; box.reason=e.reason; }
      else if (e.reason==='CHEST_BLOCKED') { box.status='blocked'; box.reason=e.reason; }
      else if (!transient) { box.status='unknown'; box.reason=e.reason ?? 'STOCK_MISMATCH'; }
      throw e;
    }
  }

  async transfer(box,op,name,limit,checkpoint) {
    const {bot,ctx}=this;
    let n=0, before, stock, failure;
    await this.visit(box,async win=>{
      // 容器打开期间先读窗口的背包区。关窗后 Mineflayer 才同步 bot.inventory。
      before=counts(win.items())[name] ?? 0;
      stock=box.items[name] ?? 0;
      const size=bot.registry.itemsByName[name].stackSize ?? 1;
      n=op==='deposit' ? Math.min(limit,before,capacity(box,name,bot.registry)) :
        Math.min(limit,stock,win.emptySlotCount()*size);
      if (!n) return;
      checkpoint?.({box:box.id,op,name,n,before,stock});
      this.checkSafe(box.location);
      try { await win[op](bot.registry.itemsByName[name].id,null,n); }
      catch (error) { failure=error; }
    });
    const delta=(before-countItem(bot,name))*direction[op];
    const change=((box.items[name] ?? 0)-stock)*direction[op];
    if (delta!==change || delta!==n || failure) {
      fail('STOCK_MISMATCH','转账数量未核实，请重新扫描 '+box.id+' '+name+' '+(failure?.message ?? ''),
        {expected:n,inventory_change:delta,container_change:change,partial:delta>0});
    }
    return n;
  }
}
