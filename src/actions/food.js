import { countItem, sleep } from './helpers.js';
import { fail } from './result.js';

// 部分版本的 foodsByName 还包含鱼桶。不能直接对这些物品使用右键。
const unsafe = new Set(['chicken', 'rotten_flesh', 'spider_eye', 'poisonous_potato',
  'pufferfish', 'chorus_fruit', 'suspicious_stew']);
const meals = new WeakMap();
export const isEating = bot => meals.has(bot);

export function isSafeFood(bot, name) {
  return bot.registry.foodsByName?.[name]?.foodPoints > 0 && !name.endsWith('_bucket') && !unsafe.has(name);
}

export function pickFood(bot, item) {
  const foods = bot.registry.foodsByName;
  const safe = name => isSafeFood(bot, name);
  if (item && !safe(item)) fail('UNSAFE_FOOD', item + ' 不是安全食物');
  const food = bot.inventory.items()
    .filter(i => safe(i.name) && (!item || i.name === item))
    .sort((a,b) => foods[b.name].foodPoints - foods[a.name].foodPoints)[0];
  if (!food) fail('NO_FOOD', item ? '背包里没有 ' + item : '背包里没有安全食物');
  return food;
}

async function consumeOne(bot, food) {
  const name = food.name;
  if (bot.heldItem?.name !== name) await bot.equip(food, 'hand');
  if (bot.heldItem?.name !== name || bot.targetDigBlock || bot.currentWindow || bot.usingHeldItem)
    fail('HAND_BUSY', '进食被其他动作打断，请稍后再试');
  const before = bot.food;
  const count = countItem(bot, name);
  let error;
  try {
    await bot.consume();
  } catch (err) {
    error = err;
    if (bot.usingHeldItem && bot.heldItem?.name === name) bot.deactivateItem();
  }
  // consume 也可能因换手提前结束，必须看到服务端饱食度上升。
  for (let i = 0; i < 15 && bot.food <= before && bot.health > 0; i++) await sleep(50);
  if (bot.health <= 0 || bot.food <= before) {
    const delta = count - countItem(bot,name);
    fail('EAT_UNCONFIRMED', '未确认吃下 ' + name + '，饱食度 ' + before + '→' + bot.food +
      '，物品减少 ' + delta + (error ? '，' + error.message : ''));
  }
  return {message:'吃了 1 个 ' + name + '，饱食度 ' + before + '→' + bot.food + '/20，血量 ' +
    bot.health + '/20', item:name, eaten:1, food:bot.food, health:bot.health};
}

// 自动进食、战斗和模型共用同一次动作。重复调用 consume 会取消上一次。
export async function eatFood(bot, item) {
  const current = meals.get(bot);
  if (current) {
    if (item && item !== current.name) fail('HAND_BUSY','正在吃 ' + current.name);
    return current.promise;
  }
  if (!bot.entity || !(bot.health > 0) || !Number.isFinite(bot.food)) fail('OFFLINE','生命或饱食度未就绪');
  if (bot.food >= 20) return {message:'饱食度已满，无需进食，血量 ' + bot.health + '/20',eaten:0,food:bot.food,health:bot.health};
  if (bot.game.gameMode === 'creative' || bot.game.gameMode === 'spectator') fail('WRONG_MODE','当前游戏模式无法正常进食');
  if (bot.usingHeldItem || bot.targetDigBlock || bot.currentWindow) fail('HAND_BUSY','正在使用物品、挖掘或操作窗口，请稍后再吃');
  const food = pickFood(bot,item);
  const promise = Promise.resolve().then(() => consumeOne(bot,food));
  meals.set(bot,{name:food.name,promise});
  try {
    return await promise;
  } finally {
    meals.delete(bot);
  }
}
