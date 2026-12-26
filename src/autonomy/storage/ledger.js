import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { config } from '../../config.js';
import { fail } from '../../actions/result.js';
import { key } from '../mining/survey.js';

export const categories = ['mixed', 'stone', 'ore', 'wood', 'food', 'equipment', 'misc'];
export const stages = [[], ['mixed'], ['mixed', 'stone', 'ore'], ['mixed', 'stone', 'ore', 'wood', 'food', 'equipment']];

export function categoryOf(name, registry) {
  if (/^(stone|cobblestone|deepslate|cobbled_deepslate|tuff|granite|diorite|andesite|calcite|sand|sandstone|gravel|dirt|coarse_dirt|grass_block|clay|dripstone_block|netherrack|obsidian|.*_bricks)$/.test(name)) return 'stone';
  if (/(_ore|_ingot|_nugget)$|^(coal|charcoal|raw_iron|raw_gold|raw_copper|diamond|emerald|redstone|lapis_lazuli|quartz|ancient_debris|amethyst_shard)(?:_block)?$|^(iron|gold|copper|netherite)_block$/.test(name)) return 'ore';
  if (/(_log|_wood|_planks|_stem|_hyphae|_sapling)$|^(stick|ladder|bamboo)$/.test(name)) return 'wood';
  if (registry.foodsByName?.[name] || /_seeds$|^(wheat|sugar_cane|pumpkin|melon)$/.test(name)) return 'food';
  if (/_(sword|pickaxe|axe|hoe|shovel|helmet|boots|leggings|chestplate)$|^(shield|bow|crossbow|arrow|trident|shears|elytra|fishing_rod)$/.test(name)) return 'equipment';
  return 'misc';
}

export const profiles = {
  daily: { pickaxe:1, sword:1, axe:1, food:8, torch:16, cobblestone:16, log:4 },
  mining: { pickaxe:2, sword:1, axe:1, food:16, torch:32, cobblestone:32, ladder:16, log:8 },
  building: { pickaxe:1, axe:1, food:8, torch:16, cobblestone:64, log:32 },
  combat: { sword:1, shield:1, food:16, bow:1, arrow:32 },
  exploration: { pickaxe:1, sword:1, axe:1, food:24, torch:32, cobblestone:32, log:8 },
  custom: {},
};

export function matches(name, group, registry) {
  if (group === 'food') return !!registry.foodsByName?.[name] &&
    !/^(rotten_flesh|pufferfish|poisonous_potato|spider_eye|chorus_fruit|suspicious_stew|chicken)$/.test(name);
  return ['pickaxe','axe','sword','log'].includes(group) ? name.endsWith('_'+group) : name === group;
}

export function add(map, name, count) {
  map[name] = (map[name] ?? 0) + count;
  if (!map[name]) delete map[name];
}

export function counts(stacks) {
  const items = {};
  for (const s of stacks) add(items, s.name, s.count);
  return items;
}

export function usable(box) { return box.status === 'ok'; }

export function availableStage(boxes) {
  const has = c => boxes.some(b => usable(b) && b.category === c && b.location === (c === 'mixed' ? 'ground' : 'basement'));
  return stages.findLastIndex(list => list.every(has));
}

export function summarize(boxes) {
  const items = {};
  let used_slots = 0, total_slots = 0;
  for (const b of boxes.filter(usable)) {
    total_slots += b.capacity;
    used_slots += b.used;
    for (const [name,n] of Object.entries(b.items)) add(items,name,n);
  }
  return { chest_count: boxes.filter(usable).length, total_slots, used_slots, items,
    missing_chests: boxes.filter(b=>b.status==='missing').map(b=>b.id),
    blocked_chests: boxes.filter(b=>b.status==='blocked').map(b=>b.id),
    unavailable: boxes.filter(b=>!usable(b)).map(b=>({id:b.id,reason:b.reason})) };
}

// 单独保存，避免建屋、采矿写进度时覆盖库存。每个基地独立编号（切换新主宅时可沿用 storageAnchor 共享庄园账本）。
export function storageFile(home) {
  const anchor = home.storageAnchor?.origin ? { ...home, ...home.storageAnchor } : home;
  const id = [config.minecraft.host, config.minecraft.port, anchor.dimension, key(anchor.origin), anchor.rotation];
  const filename = Buffer.from(JSON.stringify(id)).toString('base64url');
  const dir = fileURLToPath(new URL('../../../data/storage/', import.meta.url));
  const file = dir + filename + '.json';
  return {
    read() {
      if (!fs.existsSync(file)) return null;
      try {
        const value = JSON.parse(fs.readFileSync(file,'utf8'));
        if (value.version !== 1 || !Array.isArray(value.boxes)) throw new Error('账本版本或数据不正确');
        return value;
      } catch (e) { fail('LEDGER_ERROR', '库存账本读取失败，保留原文件。'+e.message); }
    },
    write(value) {
      fs.mkdirSync(dir,{recursive:true});
      fs.writeFileSync(file+'.tmp', JSON.stringify(value,null,2));
      fs.renameSync(file+'.tmp',file);
    }
  };
}

export function emptyLedger() {
  return { version:1, stage:0, next:1, boxes:[], migration:null, upgrade:null, plan:null, updated_at:null };
}

export function storageSnapshot(home, store) {
  if (!home) return { exists:false };
  const book = (store ?? storageFile(home)).read() ?? emptyLedger();
  return { exists:true, origin:home.origin, basement:!!home.basement?.ready, ...book, ...summarize(book.boxes) };
}
