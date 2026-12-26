// 动作共用的小工具：可取消的等待和寻路、按名字找方块 / 物品 / 玩家。
// 所有错误信息都是中文，因为它们最后会作为“工具结果”交给大模型，再转述给玩家。
import pathfinderPkg from 'mineflayer-pathfinder';
import { createLogger } from '../logger.js';
import { loadHome } from '../autonomy/homeStore.js';

const moveLog = createLogger('move');

const { pathfinder, Movements } = pathfinderPkg;

/** 判断坐标是否位于已登记安全屋（含地基、墙体、屋顶、门及地下室外壁）保护范围内 */
export function isProtectedHomeBlock(home, pos) {
  if (!home?.origin || !home?.footprint || !pos) return false;
  const ox = Math.floor(home.origin.x);
  const oy = Math.floor(home.origin.y);
  const oz = Math.floor(home.origin.z);
  // home.footprint 在 instantiateBlueprint 时已经是旋转后的世界宽深，不可重复旋转
  const w = home.footprint.width;
  const d = home.footprint.depth;
  const h = home.footprint.height || 3;
  if (pos.y >= oy && pos.y <= oy + h) {
    return pos.x >= ox && pos.x < ox + w && pos.z >= oz && pos.z < oz + d;
  }
  const minY = home.basement?.depth ? oy - home.basement.depth - 1 : oy - 2;
  if (pos.y >= minY && pos.y < oy) {
    // 地下部分外扩 1 格，保护地基与地下室四面外壁不被采集或自由挖路破坏
    return pos.x >= ox - 1 && pos.x <= ox + w && pos.z >= oz - 1 && pos.z <= oz + d;
  }
  return false;
}

// ---------- 寻路 ----------

// 插件允许从两个侧面中任选一边绕角，但实际行走时会直奔对角格中心。
// 仅对不挖不搭的路线检查两侧，避免身体撞上墙角或卡在坡脚。
class WalkingMovements extends Movements {
  getMoveDiagonal(node, dir, neighbors) {
    const count = neighbors.length;
    super.getMoveDiagonal(node, dir, neighbors);
    if (this.canDig || neighbors.length === count) return;
    const step = neighbors[count];
    const blocked = (dx, dz) => {
      const feet = this.getBlock(node, dx, 0, dz);
      if (!feet.safe || feet.height > node.y + 0.6) return true;
      if (!this.getBlock(node, dx, 1, dz).safe) return true;
      return step.y > node.y && !this.getBlock(node, dx, 2, dz).safe;
    };
    if (blocked(dir.x, 0) || blocked(0, dir.z)) neighbors.length = count;
  }
}

// 同一位置短时间内多次回弹才干预。复用 goto 的目标和总超时，保留原有禁挖、禁搭、危险区等约束。
function watchCorrections(bot, goal, reject) {
  const pf = bot.pathfinder;
  const original = pf.movements;
  if (!bot.on || !original?.getNeighbors || !pf.setMovements) return () => {};
  let route = [];
  let anchor, since, hits = 0, retries = 0, detour;
  const onPath = result => {
    // pathfinder 行走时会从该数组移除已经走过的节点。
    if (pf.goal === goal) route = result.path ?? [];
  };
  const onCorrection = () => {
    if (pf.goal !== goal || pf.movements !== (detour ?? original) || bot.targetDigBlock) return;
    const pos = bot.entity.position;
    const now = Date.now();
    if (!anchor || now - since > 6000 || pos.distanceTo(anchor) > 0.85) {
      anchor = pos.clone();
      since = now;
      hits = 0;
    }
    if (++hits < 3) return;
    anchor = null;
    const from = pos.floored();
    const next = route.find(p => Math.floor(p.x) !== from.x || Math.floor(p.z) !== from.z);
    const target = next?.floored();
    const where = formatPosition(from);
    if (retries >= 2) {
      reject(new Error('连续被服务器拉回 ' + where + '，两次绕行仍失败，放弃当前路线'));
      pf.setGoal(null);
      return;
    }
    retries++;
    const avoid = retries === 2 && target && from.distanceTo(target) <= 2;
    // 只改本次寻路的副本。第一次慢走且正向上下坡，第二次额外绕开失效的那一步。
    detour = Object.create(original);
    detour.allowSprinting = false;
    detour.allowParkour = false;
    detour.getNeighbors = function (node) {
      return original.getNeighbors.call(this, node).filter(step => {
        if (node.x !== step.x && node.z !== step.z && node.distanceTo(from) <= 3) return false;
        return !avoid || !node.equals(from) || !step.equals(target);
      });
    };
    moveLog.warn('同一位置连续拉回 3 次，位置 ' + where + '，下一格 ' +
      (target ? formatPosition(target) : '未知') + '，绕行 ' + retries + '/2' + (avoid ? '，避开该步' : '，关闭冲刺'));
    route = [];
    pf.setMovements(detour);
  };
  const cleanup = () => {
    bot.removeListener('goal_updated', onGoal);
    bot.removeListener('path_update', onPath);
    bot.removeListener('forcedMove', onCorrection);
    if (detour && pf.movements === detour) pf.setMovements(original);
    detour = null;
  };
  const onGoal = updated => {
    if (updated !== goal) cleanup();
  };
  bot.on('goal_updated', onGoal);
  bot.on('path_update', onPath);
  bot.on('forcedMove', onCorrection);
  return cleanup;
}

/** 装寻路插件。默认是“安全”走法：绝不挖方块、不搭方块，免得破坏别人的建筑 */
export function setupPathfinder(bot) {
  bot.loadPlugin(pathfinder);
  fixDigTime(bot);
  useMovementProfile(bot, 'safe');
}

/**
 * 修 minecraft-data 1.21.6 的一个数据 bug：矿石、黑曜石这类方块的“材质”被写成了
 * incorrect_for_wooden_tool / incorrect_for_stone_tool 之类（其实是“哪些工具挖不了”的标签），
 * 结果镐子的加速完全不算：钻石镐挖黑曜石算出 75 秒（实际 9.4 秒），石镐挖铁矿 4.6 秒（实际 1.15 秒）。
 * bot.dig 会按这个时间傻等，所以挖矿慢了好几倍。这里把这类方块按“镐子能挖”的材质重新算。
 */
function fixDigTime(bot) {
  const original = bot.digTime;
  bot.digTime = (block) => {
    if (typeof block?.material === 'string' && block.material.startsWith('incorrect_for_')) {
      const patched = Object.create(block);
      patched.material = 'mineable/pickaxe';
      return original(patched);
    }
    return original(block);
  };
}

/**
 * 切换走法：
 *   safe —— 只走路，不挖不搭（公网服聊天模式）
 *   free —— 可以挖穿方块、垫方块往上爬、搭路（自主发育模式，只在测试服用）
 */
export function useMovementProfile(bot, profile) {
  const movements = new WalkingMovements(bot);
  // 日常允许冲刺，连续回弹后临时改为慢走。
  movements.allowParkour = false;
  movements.allowSprinting = true;
  if (profile === 'safe') {
    movements.canDig = false;
    movements.allow1by1towers = false;
    movements.scafoldingBlocks = [];
  } else {
    // 自己放的工作台、熔炉、箱子不要挖掉
    for (const name of ['crafting_table', 'furnace', 'chest', 'bed']) {
      const block = bot.registry.blocksByName[name];
      if (block) movements.blocksCantBreak.add(block.id);
    }
    // 垫脚用的方块：泥土、圆石、深板岩圆石、下界岩
    movements.scafoldingBlocks = ['dirt', 'cobblestone', 'cobbled_deepslate', 'netherrack']
      .map((name) => bot.registry.itemsByName[name]?.id)
      .filter(Boolean);
    // 严禁自由寻路拆毁或垫方块穿过已登记的安全屋（防止不走门直接垫圆石破房顶出门）
    const home = loadHome(bot);
    if (home?.origin && home?.footprint) {
      const homeGuard = (block) => (block?.position && isProtectedHomeBlock(home, block.position) ? 100 : 0);
      movements.exclusionAreasBreak.push(homeGuard);
      movements.exclusionAreasPlace.push(homeGuard);
    }
    // 尽量别贴着岩浆走：只在下界或地下深层（y <= 20）才检查，主世界地表免去每次 A* 扩展的方块查询开销
    movements.exclusionAreasStep = [
      (block) => {
        if (block.position.y > 20 && !String(bot.game?.dimension ?? '').includes('nether')) return 0;
        return isNextToLava(bot, block.position) ? 50 : 0;
      },
    ];
  }
  bot.pathfinder.setMovements(movements);
  // 合并长直线会让插件长时间收不到“经过节点”的信号，触发 stuck 重算。
  // 普通行走给物理模拟留出时间，自主挖路仍使用原预算。
  bot.pathfinder.enablePathShortcut = false;
  bot.pathfinder.tickTimeout = profile === 'safe' ? 12 : 30;
  bot.pathfinder.thinkTimeout = profile === 'safe' ? 3500 : 4500;
  bot._movementProfile = profile;
}

function isNextToLava(bot, position) {
  for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, -1, 0]]) {
    if (bot.blockAt(position.offset(dx, dy, dz))?.name === 'lava') return true;
  }
  return false;
}

/** 立刻停下所有移动和挖掘（setGoal(null) 立即生效；pathfinder.stop() 要等下一帧，会误杀新目标） */
export function haltBot(bot) {
  bot.pathfinder?.setGoal(null);
  bot.stopDigging?.();
  bot.clearControlStates();
}

/**
 * 走到目标位置。可以被 signal 取消，超时会放弃；到不了就抛出中文错误。
 * @param {import('mineflayer').Bot} bot
 * @param {object} goal  mineflayer-pathfinder 的 goal
 */
export async function goTo(bot, goal, { signal, timeoutMs = 30000, stuckMs = 20000 } = {}) {
  throwIfAborted(signal);

  const walking = bot.pathfinder.goto(goal);
  walking.catch(() => {}); // 被我们主动打断时它也会报错，这里先接住，避免“未处理的 Promise 错误”

  let timer;
  let watchdog;
  let onAbort;
  let unwatch = () => {};
  const interrupted = new Promise((_, reject) => {
    unwatch = watchCorrections(bot, goal, reject);
    timer = setTimeout(() => {
      if (bot.pathfinder.goal === goal) bot.pathfinder.setGoal(null);
      reject(new Error(`走了 ${Math.round(timeoutMs / 1000)} 秒还没到，放弃了`));
    }, timeoutMs);
    // 卡住检测：stuckMs 内一格都没挪、也没在挖方块 → 别傻等到超时，早点放弃换目标
    let lastPosition = bot.entity.position.clone();
    let lastProgress = Date.now();
    watchdog = setInterval(() => {
      if (bot.entity.position.distanceTo(lastPosition) > 1 || bot.targetDigBlock) {
        lastPosition = bot.entity.position.clone();
        lastProgress = Date.now();
      } else if (Date.now() - lastProgress > stuckMs) {
        if (bot.pathfinder.goal === goal) bot.pathfinder.setGoal(null);
        reject(new Error(`卡住了，${Math.round(stuckMs / 1000)} 秒没挪动`));
      }
    }, 1000);
    onAbort = () => {
      if (bot.pathfinder.goal === goal) bot.pathfinder.setGoal(null);
      reject(abortError(signal));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

  try {
    await Promise.race([walking, interrupted]);
  } catch (err) {
    // goto 超时后插件可能仍在走残余路线。不要清除后续任务的新目标。
    if (bot.pathfinder.goal === goal) bot.pathfinder.setGoal(null);
    if (err.name === 'AbortError') throw err;
    throw new Error(PATH_ERRORS[err.name] ?? err.message);
  } finally {
    clearTimeout(timer);
    clearInterval(watchdog);
    unwatch();
    signal?.removeEventListener('abort', onAbort);
  }

  // pathfinder 在“完全找不到路”时也会当成功返回，所以要自己确认真的到了
  if (!goal.isEnd(bot.entity.position.floored())) {
    if (bot.pathfinder.goal === goal) bot.pathfinder.setGoal(null);
    const hint = bot._movementProfile === 'free' ? '目标暂时不可达' : '我不会挖路、搭路';
    throw new Error(`找不到能走过去的路（${hint}）`);
  }
}

const PATH_ERRORS = {
  NoPath: '找不到能走过去的路（我不会挖路、搭路）',
  Timeout: '路线太复杂，没算出来怎么走',
  GoalChanged: '走到一半被别的事打断了',
  PathStopped: '走到一半被叫停了',
};

// ---------- 挖方块 ----------

/**
 * 挖一个方块，带超时。mineflayer 的 bot.dig 没有超时：服务器不确认的话会一直等下去
 * （测试时挖黑曜石卡了 10 分钟）。超时就停止挖掘并报错。
 */
export async function digWithTimeout(bot, block, timeoutMs = 25000) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      bot.stopDigging();
      reject(new Error(`挖 ${block.name} 超过 ${Math.round(timeoutMs / 1000)} 秒没挖下来`));
    }, timeoutMs);
  });
  const digging = bot.dig(block, true);
  digging.catch(() => {});
  try {
    await Promise.race([digging, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// ---------- 合成 ----------

// 每次只执行一份配方，核对服务端实际产量。超时后不能假定整批未执行。
export async function craftVerified(bot, itemName, findRecipe, times, table, signal) {
  throwIfAborted(signal);
  // 合成前先清理上一次可能遗留在鼠标或 2x2 合成格里的物品，避免把本次合成点击串槽
  if (describeDirtyCraftState(bot)) {
    await cleanupCraftState(bot, signal);
  }
  const before = countItem(bot,itemName);
  const initial = findRecipe();
  if (!initial) throw new Error(`合成 ${itemName} 缺少材料或工作台`);
  const target = before + initial.result.count * times;
  const workbench = table ?? undefined;
  while (countItem(bot,itemName) < target) {
    await sleep(150,signal);
    const start = countItem(bot,itemName);
    if (start >= target) break;
    const recipe = findRecipe();
    if (!recipe) throw new Error(`合成 ${itemName} 材料不足，现有 ${start}，目标 ${target}`);
    let error;
    try {
      await bot.craft(recipe,1,workbench);
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      error = err;
    }
    throwIfAborted(signal);
    // Mineflayer 正常关闭工作台前已同步。随身合成和异常退出则额外核对背包。
    if ((!workbench || error) && !bot.currentWindow && typeof bot._syncWindow === 'function') {
      await bot._syncWindow(bot.inventory);
    }
    await sleep(250,signal);
    // 1.21.11 随身 2x2 合成或窗口同步偶发把产物留在鼠标（selectedItem）或合成格中：
    // 主动关窗 + 把鼠标持物与合成格残留放回背包空槽并重新同步，再核对最终数量
    let dirtyInfo = describeDirtyCraftState(bot);
    if (dirtyInfo) {
      await cleanupCraftState(bot, signal);
      dirtyInfo = describeDirtyCraftState(bot);
    }
    const actual = countItem(bot,itemName);
    const timeout = /updateSlot:0|timeout/i.test(error?.message ?? '');
    if (dirtyInfo || actual < start + recipe.result.count) {
      const reason = timeout ? 'TIMEOUT' : 'CRAFT_UNCONFIRMED';
      const detail = dirtyInfo ? `合成状态未清空（${dirtyInfo}）` : '本批产量不足';
      const err = new Error(`合成 ${itemName} 暂停，${detail}，本批 ${start} → ${actual}，应增加 ${recipe.result.count}，目标 ${target}${error ? '，'+error.message : ''}`);
      err.reason = reason;
      err.details = {partial:actual>before,required:{[itemName]:target},available:{[itemName]:actual},dirty:dirtyInfo};
      throw err;
    }
  }
  return countItem(bot,itemName)-before;
}

/** 清理未关闭的合成窗口、鼠标持物（selectedItem）与 2x2 合成格残留，防止 1.21.11 同步错拍导致物品卡在鼠标上 */
async function cleanupCraftState(bot, signal) {
  for (let pass = 0; pass < 3 && describeDirtyCraftState(bot); pass++) {
    throwIfAborted(signal);
    if (bot.currentWindow && typeof bot.closeWindow === 'function') {
      try { bot.closeWindow(bot.currentWindow); } catch {}
      await sleep(120, signal);
    }
    if (bot.inventory?.selectedItem && typeof bot.putSelectedItemRange === 'function') {
      const start = bot.inventory.inventoryStart ?? 9;
      const end = bot.inventory.inventoryEnd ?? 45;
      try {
        await bot.putSelectedItemRange(start, end, bot.inventory, null);
      } catch (err) {
        if (err.name === 'AbortError') throw err;
      }
      await sleep(100, signal);
    }
    if (typeof bot.putAway === 'function' && Array.isArray(bot.inventory?.slots)) {
      for (let slot = 1; slot <= 4; slot++) {
        if (!bot.inventory.slots[slot]) continue;
        try {
          await bot.putAway(slot);
        } catch (err) {
          if (err.name === 'AbortError') throw err;
        }
      }
    }
    if (!bot.currentWindow && typeof bot._syncWindow === 'function') {
      try { await bot._syncWindow(bot.inventory); } catch {}
    }
    await sleep(120, signal);
  }
}

/** 精确诊断合成后残留状态，便于区分是窗口未关、鼠标持物还是 2x2 合成格残留 */
function describeDirtyCraftState(bot) {
  const parts = [];
  if (bot.currentWindow) {
    parts.push(`窗口未关(${bot.currentWindow.title ?? bot.currentWindow.type ?? 'window'})`);
  }
  if (bot.inventory?.selectedItem) {
    parts.push(`鼠标持物(${bot.inventory.selectedItem.name} x${bot.inventory.selectedItem.count})`);
  }
  const gridItems = (bot.inventory?.slots?.slice(1, 5) ?? []).filter(Boolean);
  if (gridItems.length > 0) {
    parts.push(`合成格残留(${gridItems.map((i) => `${i.name} x${i.count}`).join('、')})`);
  }
  return parts.length ? parts.join('；') : null;
}

// ---------- 取消与等待 ----------

/** 可以被取消的 sleep */
export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(abortError(signal));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError(signal);
}

function abortError(signal) {
  const err = new Error(String(signal?.reason ?? '已取消'));
  err.name = 'AbortError';
  return err;
}

// ---------- 找玩家 / 方块 / 物品 ----------

/** 玩家的实体（看得见才有：太远或不在同一维度时为 null） */
export function findPlayerEntity(bot, playerName) {
  return bot.players[playerName]?.entity ?? null;
}

export function distanceTo(bot, position) {
  return Math.round(bot.entity.position.distanceTo(position));
}

export function formatPosition(position) {
  return `(${Math.floor(position.x)}, ${Math.floor(position.y)}, ${Math.floor(position.z)})`;
}

const NEIGHBORS = [
  [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
];

/** 方块至少有一面露在外面（挨着空气、草、水这类没有碰撞箱的方块）；完全埋在地下的返回 false */
export function isExposed(bot, position) {
  return NEIGHBORS.some(([dx, dy, dz]) => bot.blockAt(position.offset(dx, dy, dz))?.boundingBox === 'empty');
}

// 大模型常用的笼统说法 → 具体的方块 ID
const BLOCK_ALIASES = {
  log: (name) => name.endsWith('_log') && !name.startsWith('stripped_'),
  wood: (name) => name.endsWith('_log') && !name.startsWith('stripped_'),
  ore: (name) => name.endsWith('_ore'),
  leaves: (name) => name.endsWith('_leaves'),
};

/**
 * 把“oak_log / log / logs / 小写大写”之类的说法解析成具体的方块 ID 列表。
 * 规则：完全一致 > 别名（log = 所有原木） > 以 _名字 结尾（iron → iron_ore 不算，必须是 _ore 这种完整后缀）
 */
export function resolveBlockNames(bot, query) {
  const all = Object.keys(bot.registry.blocksByName);
  const name = normalizeName(query);
  if (bot.registry.blocksByName[name]) return [name];
  const singular = name.replace(/s$/, '');
  if (bot.registry.blocksByName[singular]) return [singular];
  const alias = BLOCK_ALIASES[name] ?? BLOCK_ALIASES[singular];
  if (alias) return all.filter(alias);
  return all.filter((blockName) => blockName.endsWith(`_${singular}`));
}

/** 在背包里按名字找物品：完全一致优先，其次以 _名字 结尾，再其次包含 */
export function findInventoryItem(bot, query) {
  const name = normalizeName(query);
  const items = bot.inventory.items();
  return (
    items.find((item) => item.name === name) ??
    items.find((item) => item.name === name.replace(/s$/, '')) ??
    items.find((item) => item.name.endsWith(`_${name.replace(/s$/, '')}`)) ??
    items.find((item) => item.name.includes(name.replace(/s$/, ''))) ??
    null
  );
}

/** 某种物品在背包里一共有几个（同名物品可能分在好几格） */
export function countItem(bot, itemName) {
  return bot.inventory
    .items()
    .filter((item) => item.name === itemName)
    .reduce((sum, item) => sum + item.count, 0);
}

/** 背包快照 { 物品名: 数量 }，用来算“干完活多了什么” */
export function inventorySnapshot(bot) {
  const counts = {};
  for (const item of bot.inventory.items()) {
    counts[item.name] = (counts[item.name] ?? 0) + item.count;
  }
  return counts;
}

/** 两次快照的差：返回“oak_log x5、apple x1”这样的文字，没有变化返回空字符串 */
export function describeGain(before, after) {
  return Object.entries(after)
    .map(([name, count]) => [name, count - (before[name] ?? 0)])
    .filter(([, gained]) => gained > 0)
    .map(([name, gained]) => `${name} x${gained}`)
    .join('、');
}

function normalizeName(query) {
  return String(query ?? '')
    .trim()
    .toLowerCase()
    .replace(/^minecraft:/, '')
    .replace(/\s+/g, '_');
}
