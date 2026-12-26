// 语音口语化与自然断句模块：
//   1. 将后台技能启动时的程序化日志（「已开始技能：整棵砍 2 棵树」）转为温柔御姐口吻的自然口语；
//   2. 清理英文物品 ID、坐标和系统前缀，让阿方开口像真人队友而不是念日志；
//   3. 按中文自然语意断句，供流式 TTS 边播第 1 句边预合成第 2 句。

const ZH_ITEMS = {
  oak_log: '橡木', birch_log: '白桦木', spruce_log: '云杉木', jungle_log: '丛林木',
  acacia_log: '金合欢木', dark_oak_log: '深色橡木', cherry_log: '樱花木', mangrove_log: '红树木',
  oak_planks: '橡木板', birch_planks: '白桦木板', spruce_planks: '云杉木板', jungle_planks: '丛林木板',
  planks: '木板', log: '木头', stick: '木棍',
  coal: '煤炭', coal_ore: '煤矿', raw_iron: '铁矿', iron_ore: '铁矿', iron_ingot: '铁锭',
  raw_gold: '金矿', gold_ingot: '金锭', diamond: '钻石', diamond_ore: '钻石矿',
  cobblestone: '圆石', stone: '石头', dirt: '泥土', sand: '沙子', gravel: '沙砾',
  crafting_table: '工作台', furnace: '熔炉', chest: '箱子', torch: '火把', ladder: '梯子',
  bed: '床', white_bed: '白床', black_bed: '黑床', gray_bed: '灰床', light_gray_bed: '浅灰床',
  brown_bed: '棕床', red_bed: '红床', pink_bed: '粉床', blue_bed: '蓝床', green_bed: '绿床', yellow_bed: '黄床',
  wool: '羊毛', white_wool: '白羊毛', black_wool: '黑羊毛', gray_wool: '灰羊毛', light_gray_wool: '浅灰羊毛',
  brown_wool: '棕羊毛', pink_wool: '粉羊毛', red_wool: '红羊毛',
  door: '木门', oak_door: '木门', birch_door: '木门', spruce_door: '木门',
  wooden_pickaxe: '木镐', stone_pickaxe: '石镐', iron_pickaxe: '铁镐', diamond_pickaxe: '钻石镐',
  wooden_axe: '木斧', stone_axe: '石斧', iron_axe: '铁斧',
  wooden_sword: '木剑', stone_sword: '石剑', iron_sword: '铁剑', diamond_sword: '钻石剑',
  bread: '面包', apple: '苹果', beef: '生牛肉', cooked_beef: '熟牛排',
  porkchop: '生猪肉', cooked_porkchop: '熟猪排', mutton: '生羊肉', cooked_mutton: '熟羊肉',
  chicken: '生鸡肉', cooked_chicken: '熟鸡肉', sweet_berries: '甜浆果', golden_carrot: '金胡萝卜',
  sheep: '羊', cow: '牛', pig: '猪', rabbit: '兔子',
  zombie: '僵尸', skeleton: '骷髅', creeper: '苦力怕', spider: '蜘蛛', enderman: '末影人',
};

const ZH_NUMBERS = ['', '一', '两', '三', '四', '五', '六', '七', '八', '九', '十'];
let phraseCursor = 0;

function pick(list) {
  const item = list[phraseCursor % list.length];
  phraseCursor = (phraseCursor + 1) % 10000;
  return item;
}

export function toChineseItemName(id) {
  if (!id) return '';
  const clean = String(id).replace(/^minecraft:/, '').trim().toLowerCase();
  return ZH_ITEMS[clean] || clean.replace(/_/g, ' ');
}

function formatZhCount(n, unit = '个') {
  const num = Number(n);
  if (!Number.isFinite(num) || num <= 0) return '';
  if (num >= 1 && num <= 10) return `${ZH_NUMBERS[num]}${unit}`;
  return `${num} ${unit}`;
}

/**
 * 将后台技能启动事件转为自然口语回复，与系统任务日志彻底分离。
 * 若大模型在调工具的同时已经附带了自然回复（llmText），优先使用模型自己的口语。
 */
export function humanizeTaskStart(skill, args = {}, fallbackMessage = '', llmText = '') {
  const cleanLlm = String(llmText ?? '').trim();
  if (cleanLlm && !/^(已开始|已启动|开始任务|【任务结果】)/.test(cleanLlm) && cleanLlm.length <= 80) {
    return cleanLlm;
  }

  const a = args && typeof args === 'object' ? args : {};
  const itemZh = toChineseItemName(a.item || a.block || a.resource || a.wood);

  switch (skill) {
    case 'chop_tree': {
      const trees = Number(a.trees) || 1;
      const cnt = formatZhCount(trees, '棵');
      return pick([
        `好呀，我去砍${cnt}树，等我一会儿～`,
        `行，这就去砍${cnt}树，马上回来。`,
        `交给我吧，我去砍${cnt}树带回来。`,
      ]);
    }
    case 'mine_resource':
    case 'dig_to_target': {
      const ore = toChineseItemName(a.resource || 'coal') || '矿';
      return pick([
        `交给我吧，我下去挖点${ore}，很快回来。`,
        `好呀，我这就下矿道挖点${ore}，等我一下～`,
        `行，我下去采点${ore}，马上带回来。`,
      ]);
    }
    case 'excavate_box':
      return pick([
        '好嘞，我开始把这片矿采干净，采完就回去。',
        '嗯，我这就开工挖矿，一会儿带回基地。',
      ]);
    case 'scan_ore': {
      const ore = toChineseItemName(a.resource || 'coal') || '矿';
      return pick([
        `我先帮你扫一眼附近哪儿有${ore}。`,
        `稍等，我感应一下周围的${ore}在哪。`,
      ]);
    }
    case 'plan_mine_path':
      return '稍等，我先挑一条安全点的矿道过去。';
    case 'build_shelter':
      return pick([
        '好呀，我先在附近挑块平地，把安全屋搭起来。',
        '交给我吧，我这就去找块好地方盖安全屋，等我一会儿～',
      ]);
    case 'build_basement':
      return pick([
        '行，我这就下去把地下室修好。',
        '好呀，我开始整地下室，稍微等我一下～',
      ]);
    case 'expand_basement':
    case 'ensure_cobblestone':
      return '好呀，我下去多扩一排地下室，顺便攒点圆石。';
    case 'repair_home':
      return a.dry_run
        ? '我先绕着屋里屋外检查一圈，看看哪儿缺了。'
        : pick(['交给我，我把家里缺的地方都修补好。', '好呀，我这就把房子和地下室修整一下。']);
    case 'furnish_home':
      return pick([
        '好呀，我去把屋里的家具设施补齐。',
        '行，我看看屋里还缺啥家具，顺手摆上。',
      ]);
    case 'go_home':
    case 'return_to_base':
      return pick([
        '好，我这就回安全屋去。',
        '嗯，我先回基地啦，马上到。',
      ]);
    case 'clear_doorway':
      return a.exit_after
        ? pick(['好呀，我把门口挡路的清掉就出来～', '行，我这就敲开门口走出去。'])
        : pick(['好呀，我去把门口挡路的方块清掉。', '行，我这就把门口清通。']);
    case 'go_to':
      return pick([
        '好呀，我这就往那边走。',
        '嗯，我马上走过去，稍等一下～',
      ]);
    case 'come_to_player':
      return pick([
        '来啦来啦，我这就过去找你。',
        '好呀，等我几秒，马上走到你身边。',
      ]);
    case 'follow_player':
      return pick([
        '好呀，我跟着你走，你带路吧。',
        '嗯，我跟紧你啦。',
      ]);
    case 'hunt_food':
    case 'gather_food':
      return pick([
        '行，我出去转一圈找点吃的，很快就回来。',
        '好呀，我去附近打点猎物囤点粮，等我一下～',
      ]);
    case 'storage_scan':
    case 'storage_check':
    case 'storage_query':
      return '嗯，我先去箱子那儿帮你清点一下库存。';
    case 'storage_deposit':
    case 'organize_inventory':
      return pick([
        '好呀，我帮你把东西规整到箱子里。',
        '交给我吧，我把物资都分类收好。',
      ]);
    case 'storage_withdraw':
      return '好，我去箱子里把需要的东西取出来。';
    case 'storage_expand':
    case 'storage_upgrade':
      return pick([
        '行，我去把仓库扩一扩，多摆几个箱子。',
        '好呀，我这就给仓库升级扩容。',
      ]);
    case 'smart_craft':
    case 'obtain_item': {
      const target = itemZh || '材料';
      return pick([
        `好呀，我这就去准备点${target}。`,
        `交给我吧，我去帮你弄${target}，稍等一下～`,
      ]);
    }
    case 'collect_block': {
      const target = itemZh || '材料';
      const cnt = a.count ? formatZhCount(a.count, '块') : '一点';
      return `好呀，我去挖${cnt}${target}，马上回来。`;
    }
    case 'pick_up_items':
      return pick([
        '好呀，我去把地上的东西捡起来。',
        '行，我把附近的掉落物都收进包里。',
      ]);
    case 'descend_ladder':
      return '好，我先顺着梯子下地下室。';
    case 'climb_ladder':
      return '嗯，我这就爬回地面上去。';
    case 'smelt_item':
      return a.wait
        ? `行，我去熔炉边上把${itemZh || '东西'}烧好。`
        : pick([
            `好呀，我先把${itemZh || '材料'}和煤一次塞进炉子烧着，一会儿烧好再来全取。`,
            `行，我把${itemZh || '东西'}全丢进熔炉开烧，不用干等。`,
          ]);
    case 'collect_furnace':
      return pick([
        '好嘞，我去熔炉把烧好的成品全取出来。',
        '我去炉子那儿把烧好的东西一次全收进包。',
      ]);
    case 'rest_or_sleep':
      return '好呀，天也不早了，我这就去睡一觉。';
    case 'explore_area':
    case 'explore_random':
    case 'scan_terrain':
      return '行，我去周围转一圈探探地形。';
    case 'plan_site':
    case 'verify_site':
      return '稍等，我先核算一下这块地适不适合盖房子。';
    case 'prepare_site':
    case 'clear_site':
    case 'level_ground':
      return '好呀，我先帮你把这块地整平清理好。';
    case 'place_block':
      return `好，我这就把${itemZh || '方块'}放好。`;
    default: {
      const stripped = String(fallbackMessage || '')
        .replace(/^(?:已开始技能[：:]\s*|已启动\s*)/, '')
        .trim();
      if (!stripped) return '好呀，交给我来处理，等我一会儿～';
      return `好呀，我这就去${polishSpokenText(stripped, 36)}，等我一下～`;
    }
  }
}

/**
 * 将回复文本整理为适合御姐音口语播报的自然中文：
 * 去除系统日志前缀、Markdown 符号、坐标串，并把常见英文方块/物品 ID 翻成中文。
 */
export function polishSpokenText(rawText, maxChars = 160) {
  let text = String(rawText ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^【任务结果】「[^」]+」(?:完成|部分完成|失败)[：:]\s*/, '')
    .replace(/^(?:已开始技能[：:]\s*|已启动\s*)/, '')
    .replace(/\b-?\d+,-?\d+,-?\d+:-?\d+,-?\d+,-?\d+\b/g, '这片矿区')
    .replace(/\b([a-z]+(?:_[a-z]+)+)\b/gi, (m) => {
      const zh = ZH_ITEMS[m.toLowerCase()];
      return zh || m;
    })
    .replace(/\b(coal|stone|dirt|sand|gravel|torch|ladder|chest|furnace|bread|apple|sheep|cow|pig|rabbit|stick|log|planks|bed|door)\b/gi, (m) => {
      const zh = ZH_ITEMS[m.toLowerCase()];
      return zh || m;
    })
    .replace(/[#*_~|>]/g, ' ')
    .replace(/\(\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s*\)/g, '')
    .replace(/×\s*(\d+)/g, ' $1 个')
    .replace(/\bx(\d+)\b/gi, ' $1 个')
    .replace(/[（(]\s*[）)]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!text) return '';
  if (text.length > maxChars) {
    const cut = text.slice(0, maxChars);
    const lastPunct = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('！'), cut.lastIndexOf('？'), cut.lastIndexOf('，'), cut.lastIndexOf('～'));
    text = (lastPunct > maxChars * 0.5 ? cut.slice(0, lastPunct + 1) : cut) + '……';
  }
  return text;
}

/**
 * 将较长的口语文本按自然停顿切分成短句，便于流式 TTS 边播第 1 句边预合成下一句。
 * 过短的零碎片段（< 6 字）会自动并入相邻句子，避免播报显得破碎。
 */
export function splitSpeechSentences(text, { minLen = 6, maxLen = 46 } = {}) {
  const clean = String(text ?? '').trim();
  if (!clean) return [];
  if (clean.length <= maxLen && !/[。！？!?；;\n]/.test(clean.slice(0, -1))) {
    return [clean];
  }

  const rawParts = clean
    .split(/(?<=[。！？!?；;\n])/)
    .map((s) => s.trim())
    .filter(Boolean);

  // 对单句超过 maxLen 的长句，按逗号/顿号再温和拆一次
  const expanded = [];
  for (const part of rawParts) {
    if (part.length <= maxLen) {
      expanded.push(part);
      continue;
    }
    const sub = part.split(/(?<=[，,、：:])/).map((s) => s.trim()).filter(Boolean);
    let buf = '';
    for (const piece of sub) {
      if (buf && buf.length + piece.length > maxLen) {
        expanded.push(buf);
        buf = piece;
      } else {
        buf += piece;
      }
    }
    if (buf) expanded.push(buf);
  }

  // 合并过短片段，保持呼吸节奏自然
  const merged = [];
  for (const part of expanded) {
    if (merged.length > 0 && (part.length < minLen || merged[merged.length - 1].length < minLen)) {
      if (merged[merged.length - 1].length + part.length <= maxLen + 12) {
        merged[merged.length - 1] += part;
        continue;
      }
    }
    merged.push(part);
  }
  return merged.length ? merged : [clean];
}
