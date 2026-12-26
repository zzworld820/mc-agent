// 合成技能：挑最省事的配方 → 把材料备齐（缺什么交给规划器去弄）→ 需要的话放个工作台 → 合成。
import pathfinderPkg from 'mineflayer-pathfinder';
import { countItem, craftVerified, goTo } from '../../actions/helpers.js';
import { INGREDIENT_COST, MINING, MOB_DROPS, SMELTING } from '../knowledge.js';
import { cleanupTempBlocks, placeBlockNear } from './world.js';

const { goals } = pathfinderPkg;

/**
 * 合成到背包里有 count 个 itemName 为止。缺的材料调用 ctx.obtain() 递归去弄。
 */
export async function craftItem(ctx, itemName, count) {
  const { bot } = ctx;
  const itemId = bot.registry.itemsByName[itemName]?.id;
  const variants = itemId === undefined ? [] : bot.recipesAll(itemId, null, true);
  if (variants.length === 0) throw new Error(`${itemName} 没有合成配方`);

  const want = count - countItem(bot, itemName);
  if (want <= 0) return;

  const variant = chooseVariant(bot, variants, want, ctx.preferMaterial);
  const times = Math.ceil(want / variant.result.count);
  const needs = ingredientsOf(bot, variant, times);
  ctx.log(`合成 ${itemName} x${want}，需要：${[...needs].map(([name, n]) => `${name} x${n}`).join('、')}`);

  try {
    // 需要工作台的话先把工作台弄好：做工作台本身也要吃木板，放到最后会把刚备好的材料吃掉
    if (variant.requiresTable) await ensureCraftingTable(ctx);

    // 备料。做一种材料可能会用掉另一种（做木棍会吃掉木板），所以多检查几遍
    for (let pass = 0; pass < 4; pass++) {
      const missing = [...needs].filter(([name, n]) => countItem(bot, name) < n);
      if (missing.length === 0) break;
      // 先做“由别的材料合成的”（比如木棍），最后补基础材料（木板）
      missing.sort(([a], [b]) => (a === 'stick' ? -1 : 0) - (b === 'stick' ? -1 : 0));
      for (const [name, n] of missing) await ctx.obtain(name, n);
    }

    // 备料时可能走远了（去砍树、挖矿），再回到工作台旁边
    // 木棍可在背包合成，但已有工作台时优先利用其关窗同步，避免连续点击随身合成格。
    const nearby = itemName === 'stick' && bot.findBlock({
      matching:bot.registry.blocksByName.crafting_table.id, maxDistance:3.5,
    });
    const table = variant.requiresTable ? await ensureCraftingTable(ctx) : nearby || null;
    const findRecipe = () => {
      const usable = bot.recipesFor(itemId, null, 1, table);
      return usable.find((r) => sameIngredients(r, variant)) ?? usable[0];
    };

    const remaining = count - countItem(bot,itemName);
    if (remaining <= 0) return;
    const recipe = findRecipe();
    if (!recipe) throw new Error(`做 ${itemName} 的材料备齐了，但还是合成不了`);
    const batches = Math.ceil(remaining / recipe.result.count);
    await craftVerified(bot, itemName, findRecipe, batches, table, ctx.signal);
    ctx.log(`合成好了 ${itemName}（现在有 ${countItem(bot, itemName)} 个）`);
  } finally {
    if ((ctx.depth ?? 0) === 0 && ctx.state?.tempBlocks?.length) {
      await cleanupTempBlocks(ctx).catch(() => {});
    }
  }
}

/** 附近（24 格内）有工作台就走过去用，没有就弄一个放下 */
export async function ensureCraftingTable(ctx) {
  const { bot, signal } = ctx;
  const tableId = bot.registry.blocksByName.crafting_table.id;
  const existing = bot.findBlock({ matching: tableId, maxDistance: 24 });
  if (existing) {
    if (existing.position.distanceTo(bot.entity.position) > 3.5) {
      const { x, y, z } = existing.position;
      await goTo(bot, new goals.GoalNear(x, y, z, 2), { signal, timeoutMs: 30000 });
    }
    return bot.blockAt(existing.position);
  }
  await ctx.obtain('crafting_table', 1);
  return placeBlockNear(ctx, 'crafting_table', { temporary: true });
}

/** 一个配方做 times 次需要的材料：Map<物品名, 数量> */
export function ingredientsOf(bot, recipe, times) {
  const needs = new Map();
  for (const entry of recipe.delta) {
    if (entry.count >= 0) continue;
    const name = bot.registry.items[entry.id].name;
    needs.set(name, (needs.get(name) ?? 0) - entry.count * times);
  }
  return needs;
}

function matchesPreferredMaterial(name, prefer) {
  if (!prefer || prefer === 'auto') return false;
  const clean = String(prefer).trim().toLowerCase().replace(/^minecraft:/, '');
  if (!clean) return false;
  const stem = clean.replace(/_(log|planks|wood|stem|hyphae)$/, '');
  return name === clean || name === stem || (stem.length > 0 && name.startsWith(`${stem}_`));
}

/**
 * 同一种东西有很多配方变体，挑“最省事”的那个。
 * - 若 AI 指定了 preferMaterial（例如背包云杉木多时传 "spruce"），优先选用匹配该材料的配方分支；
 * - 否则按“实际缺口数量”模拟扣减背包存量递归估算成本，避免背包有 1 块橡木和 23 块云杉时误以为橡木零成本。
 */
export function chooseVariant(bot, variants, want, preferMaterial = '') {
  const pool = preferMaterial && preferMaterial !== 'auto'
    ? variants.filter((v) => [...ingredientsOf(bot, v, 1).keys()].some((name) => matchesPreferredMaterial(name, preferMaterial)))
    : [];
  const candidates = pool.length > 0 ? pool : variants;
  const nearestWood = nearestTreeWood(bot);
  const baseStock = new Map();
  for (const item of bot.inventory?.items?.() ?? []) {
    baseStock.set(item.name, (baseStock.get(item.name) ?? 0) + item.count);
  }

  let best = candidates[0];
  let bestCost = Infinity;
  for (const variant of candidates) {
    const times = Math.ceil(want / variant.result.count);
    const stock = new Map(baseStock);
    let cost = 0;
    for (const [name, n] of ingredientsOf(bot, variant, times)) {
      cost += estimateNeed(bot, nearestWood, name, n, 0, new Set(), stock);
      if (cost >= bestCost) break;
    }
    if (cost < bestCost) {
      best = variant;
      bestCost = cost;
    }
  }
  return best;
}

const MAX_ESTIMATE_DEPTH = 5;

/** 按实际需求数量模拟扣减背包库存，递归估算补齐缺口的真实成本（防循环） */
function estimateNeed(bot, nearestWood, item, qty, depth, visiting, stock) {
  const have = stock.get(item) ?? 0;
  const use = Math.min(have, qty);
  if (use > 0) stock.set(item, have - use);
  const missing = qty - use;
  if (missing <= 0) return 0;

  let cost = Infinity;
  if (item.endsWith('_log')) {
    const unit = item === `${nearestWood}_log` ? 1 : 3; // 附近就有这种树最省事
    cost = missing * unit;
  } else if (MINING[item] || MOB_DROPS[item]) {
    cost = missing * (INGREDIENT_COST[item] ?? 1);
  } else if (SMELTING[item]) {
    cost = missing * 2 + estimateNeed(bot, nearestWood, SMELTING[item], missing, depth + 1, visiting, stock);
  } else if (depth < MAX_ESTIMATE_DEPTH && !visiting.has(item)) {
    const id = bot.registry.itemsByName[item]?.id;
    const variants = id === undefined ? [] : bot.recipesAll(id, null, true);
    visiting.add(item);
    let winningStock = null;
    for (const variant of variants) {
      const times = Math.ceil(missing / variant.result.count);
      const branchStock = new Map(stock);
      let variantCost = 0.5 * times; // 合成本身算少量成本，远低于出门砍树/挖矿
      for (const [name, n] of ingredientsOf(bot, variant, times)) {
        variantCost += estimateNeed(bot, nearestWood, name, n, depth + 1, visiting, branchStock);
        if (variantCost >= cost) break;
      }
      if (variantCost < cost) {
        cost = variantCost;
        winningStock = branchStock;
      }
    }
    visiting.delete(item);
    if (winningStock) {
      stock.clear();
      for (const [k, v] of winningStock) stock.set(k, v);
    }
  }
  if (INGREDIENT_COST[item] !== undefined && cost !== Infinity) {
    cost = Math.max(cost, missing * INGREDIENT_COST[item]);
  }
  return cost;
}

/** 附近最近的树是什么木头（oak / birch / spruce …） */
export function nearestTreeWood(bot) {
  const logIds = Object.values(bot.registry.blocksByName)
    .filter((block) => block.name.endsWith('_log') && !block.name.startsWith('stripped_'))
    .map((block) => block.id);
  const log = bot.findBlock({ matching: logIds, maxDistance: 48 });
  return log ? log.name.replace(/_log$/, '') : 'oak';
}

function sameIngredients(a, b) {
  const ids = (recipe) =>
    recipe.delta
      .filter((entry) => entry.count < 0)
      .map((entry) => entry.id)
      .sort()
      .join(',');
  return ids(a) === ids(b);
}
