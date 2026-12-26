import pathfinder from 'mineflayer-pathfinder';
import { countItem, goTo, sleep, throwIfAborted } from '../../actions/helpers.js';

const extras = /(_sapling|_propagule)$|^(apple|stick|dirt|cobblestone|cobbled_deepslate)$/;

function scan(bot, center, name) {
  const drops = [];
  for (const entity of Object.values(bot.entities)) {
    if (!entity || entity.isValid === false || !['item','Item','item_stack'].includes(entity.name)) continue;
    const pos = entity.position;
    const distance = pos.distanceTo(center);
    if (distance > 12) continue;
    // 实体生成和物品元数据可能分两包到达，下轮再读。
    let item;
    try { item = entity.getDroppedItem?.(); } catch { continue; }
    if (!item) continue;
    const log = item.name === name;
    if (!log && (distance > 8 || !extras.test(item.name))) continue;
    drops.push({ id:entity.id, pos:pos.clone(), name:item.name, count:item.count, log,
      distance:pos.distanceTo(bot.entity.position) });
  }
  return drops;
}

function canFit(bot, name) {
  return bot.inventory.emptySlotCount() > 0 ||
    bot.inventory.items().some(i => i.name === name && i.count < (i.stackSize ?? bot.registry?.itemsByName?.[name]?.stackSize ?? 64));
}

// 每次寻路后重新读实体，避免合并、滚动或延迟入包导致持续追逐旧坐标。
export async function collectTreeDrops(ctx, center, name, before, expected) {
  const { bot, signal } = ctx;
  const gained = () => Math.max(0, countItem(bot, name) - before);
  const attempts = new Map();
  const deadline = Date.now() + 20000;
  let idle = 0;
  await sleep(450, signal);
  while (Date.now() < deadline && idle < 3) {
    throwIfAborted(signal);
    const tried = d => attempts.get(d.id) ?? 0;
    const candidates = scan(bot, center, name)
      .filter(d => tried(d) < (d.log ? 2 : 1) && canFit(bot, d.name))
      .sort((a,b) => Number(b.log)-Number(a.log) || tried(a)-tried(b) || a.distance-b.distance);
    if (!candidates.length) {
      if (gained() >= expected && idle >= 1) break;
      idle++;
      await sleep(350, signal);
      continue;
    }
    idle = 0;
    const drop = candidates[0];
    const attempt = tried(drop) + 1;
    attempts.set(drop.id, attempt);
    const p = drop.pos.floored();
    if (drop.log) ctx.log(`回收 ${name} ×${drop.count}，目标 ${p}，第 ${attempt} 次，已入包 ${gained()}/${expected}`);
    try {
      // GoalNear(1) 在相邻格就会成功，物品仍可能在拾取范围外。
      await goTo(bot, new pathfinder.goals.GoalBlock(p.x,p.y,p.z),
        {signal, timeoutMs:Math.min(3000, Math.max(1, deadline-Date.now()))});
      await sleep(350, signal);
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      throwIfAborted(signal);
      if (drop.log) ctx.log(`原木 ${p} 暂时无法接近，${err.message}`);
    }
  }
  throwIfAborted(signal);
  const remaining = scan(bot, center, name).filter(d=>d.log)
    .map(d=>({position:d.pos.floored(), count:d.count}));
  const missing = Math.max(0, expected-gained());
  const reason = !missing ? null : !canFit(bot,name) ? '背包没有可用空间' :
    remaining.length ? '还有可见原木未拾取' : '12 格内未检测到剩余同种原木';
  ctx.log(`${name} 入包 ${gained()}/${expected}` + (reason ? `，${reason} ${remaining.map(d=>d.position+' ×'+d.count).join('、')}` : ''));
  return {name, missing, reason, remaining};
}
