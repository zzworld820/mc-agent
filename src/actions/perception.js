import { fail } from './result.js';
// 感知类动作：看看周围、找某种方块、看背包。都是瞬间完成的，不用排任务。
// 大模型自己看不见游戏世界，需要什么信息就调用这些工具“睁眼看”，而不是瞎猜。
import { distanceTo, formatPosition, isExposed, resolveBlockNames } from './helpers.js';
import { describeStorage } from '../autonomy/homeContext.js';

// look_around 会特别留意的方块（资源点、功能方块、危险方块）
const NOTABLE_BLOCK = (name) =>
  name.endsWith('_log') ||
  name.endsWith('_ore') ||
  ['crafting_table', 'furnace', 'chest', 'barrel', 'bed', 'water', 'lava'].includes(name) ||
  name.endsWith('_bed');

const LOOK_RADIUS = 16;
const MAX_FIND_DISTANCE = 64;

/** @type {import('./index.js').Action[]} */
export const perceptionActions = [
  {
    name: 'look_around',
    description:
      '看看周围 16 格：附近的玩家、生物（标出敌对的）、地上的掉落物、值得注意的方块（树、矿、工作台、箱子、水、岩浆）。不确定周围情况时先用它。',
    parameters: { type: 'object', properties: {} },
    run({ bot }) {
      const lines = [];

      const entities = Object.values(bot.entities).filter(
        (entity) => entity !== bot.entity && entity.position.distanceTo(bot.entity.position) <= LOOK_RADIUS,
      );

      const players = entities.filter((entity) => entity.type === 'player');
      lines.push(
        players.length
          ? `玩家：${players.map((p) => `${p.username}（${distanceTo(bot, p.position)} 格）`).join('、')}`
          : '附近没有玩家',
      );

      const mobs = entities.filter((entity) => ['hostile', 'animal', 'passive', 'mob', 'water_creature'].includes(entity.type));
      if (mobs.length) {
        lines.push(
          `生物：${summarize(mobs.map((m) => `${m.name}${m.type === 'hostile' ? '（敌对）' : ''}`))}，最近的 ${nearestLabel(bot, mobs)}`,
        );
      }

      const drops = entities.filter((entity) => entity.name === 'item');
      if (drops.length) {
        const names = drops.map((drop) => drop.getDroppedItem()?.name ?? '未知物品');
        lines.push(`地上的掉落物：${summarize(names)}`);
      }

      const blockPositions = bot.findBlocks({
        matching: (block) => NOTABLE_BLOCK(block.name),
        maxDistance: LOOK_RADIUS,
        count: 300,
      });
      if (blockPositions.length) {
        const nearestByName = new Map();
        for (const position of blockPositions) {
          const name = bot.blockAt(position)?.name;
          if (!name) continue;
          const info = nearestByName.get(name) ?? { count: 0, nearest: position };
          info.count += 1;
          if (bot.entity.position.distanceTo(position) < bot.entity.position.distanceTo(info.nearest)) info.nearest = position;
          nearestByName.set(name, info);
        }
        const described = [...nearestByName.entries()].map(
          ([name, { count, nearest }]) => `${name} x${count}（最近 ${formatPosition(nearest)}，${distanceTo(bot, nearest)} 格）`,
        );
        lines.push(`方块：${described.join('；')}`);
      } else {
        lines.push('附近没有树、矿或功能方块');
      }

      return lines.join('\n');
    },
  },

  {
    name: 'find_block',
    description:
      '找最近的某种方块，返回坐标和距离。block 用 Minecraft 英文 ID，例如 oak_log、iron_ore、crafting_table；也可以写 log（任意原木）、ore（任意矿石）。',
    parameters: {
      type: 'object',
      properties: {
        block: { type: 'string', description: '方块的 Minecraft 英文 ID' },
        max_distance: { type: 'number', description: '最远找多少格，默认 48，最大 64' },
      },
      required: ['block'],
    },
    run({ bot }, { block, max_distance: maxDistance = 48 }) {
      const names = resolveBlockNames(bot, block);
      if (names.length === 0) fail('INVALID_ARGUMENT',`不认识方块「${block}」，请用 Minecraft 英文 ID`);

      const ids = names.map((name) => bot.registry.blocksByName[name].id);
      const positions = bot.findBlocks({
        matching: ids,
        maxDistance: Math.min(Number(maxDistance) || 48, MAX_FIND_DISTANCE),
        count: 3,
      });
      if (positions.length === 0) fail('NOT_FOUND',`附近 ${maxDistance} 格内没找到 ${block}`);

      return positions
        .map(
          (position) =>
            `${bot.blockAt(position).name} 在 ${formatPosition(position)}，${distanceTo(bot, position)} 格${isExposed(bot, position) ? '' : '（四面被挡住，够不着）'}`,
        )
        .join('；');
    },
  },

  {
    name: 'check_inventory',
    description: '看看自己背包里有什么、身上穿着哪些盔甲和副手盾牌、手上拿着什么、血量和饱食度。',
    parameters: { type: 'object', properties: {} },
    run({ bot }) {
      const items = bot.inventory.items();
      const held = bot.heldItem ? `${bot.heldItem.name}` : '空手';
      const equip = describeEquipment(bot);
      const equipPart = equip ? `，${equip}` : '';
      const status = `血量 ${Math.round(bot.health)}/20，饱食度 ${bot.food}/20，手上：${held}${equipPart}`;
      const storage = describeStorage(bot);
      const storagePart = storage ? `\n${storage}` : '';
      if (items.length === 0) return `背包是空的。${status}${storagePart}`;

      const list = formatInventoryItems(bot, items);
      return `背包：${list}。空格子 ${bot.inventory.emptySlotCount()} 个。${status}${storagePart}`;
    },
  },
];

/** 格式化背包物品清单，工具/武器/护甲附带剩余耐久，避免模型以为快坏的镐子还能满耐久用 */
export function formatInventoryItems(bot, items = bot?.inventory?.items?.() ?? []) {
  const byName = new Map();
  for (const item of items) {
    const entry = byName.get(item.name) ?? { count: 0, maxDur: 0, leftDur: 0 };
    entry.count += item.count;
    const maxDur = bot?.registry?.itemsByName?.[item.name]?.maxDurability ?? 0;
    if (maxDur > 0) {
      entry.maxDur += maxDur;
      entry.leftDur += Math.max(0, maxDur - (item.durabilityUsed ?? 0));
    }
    byName.set(item.name, entry);
  }
  return [...byName.entries()]
    .map(([name, info]) =>
      info.maxDur > 0
        ? `${name} x${info.count}(耐久${info.leftDur}/${info.maxDur})`
        : `${name} x${info.count}`,
    )
    .join('、');
}

/** 汇总身上已穿戴的护甲（头/胸/腿/脚）与副手装备，避免模型误以为身上没穿甲 */
export function describeEquipment(bot) {
  const slots = bot?.inventory?.slots;
  if (!Array.isArray(slots)) return '';
  const slotOf = (dest, fallback) => {
    const idx = typeof bot.getEquipmentDestSlot === 'function' ? bot.getEquipmentDestSlot(dest) : fallback;
    return slots[idx]?.name ?? null;
  };
  const armor = [
    ['头盔', slotOf('head', 5)],
    ['胸甲', slotOf('torso', 6)],
    ['护腿', slotOf('legs', 7)],
    ['靴子', slotOf('feet', 8)],
  ].filter(([, name]) => Boolean(name));
  const offhand = slotOf('off-hand', 45);
  const parts = [];
  parts.push(armor.length ? `已穿戴：${armor.map(([k, n]) => `${k}=${n}`).join('、')}` : '已穿戴：无盔甲');
  if (offhand) parts.push(`副手：${offhand}`);
  return parts.join('，');
}

// ["zombie","zombie","cow"] → "zombie x2、cow x1"
function summarize(names) {
  const counts = {};
  for (const name of names) counts[name] = (counts[name] ?? 0) + 1;
  return Object.entries(counts)
    .map(([name, count]) => `${name} x${count}`)
    .join('、');
}

function nearestLabel(bot, entities) {
  const nearest = entities.reduce((a, b) =>
    a.position.distanceTo(bot.entity.position) <= b.position.distanceTo(bot.entity.position) ? a : b,
  );
  return `${nearest.name}（${distanceTo(bot, nearest.position)} 格）`;
}
