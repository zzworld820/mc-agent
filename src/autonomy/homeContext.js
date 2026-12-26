import { inspectHomeStatus, isInsideHome, loadHome, toVec3 } from './homeStore.js';
import { inRoomXZ, basementArea, onBasementFloor } from './mining/geometry.js';
import { shaftLayout } from './mining/survey.js';
import { add, storageFile } from './storage/ledger.js';

export function homeRegion(bot, home) {
  const p = bot.entity.position.floored();
  const o = home.origin;
  const depth = home.basement?.depth ?? 0;
  if (depth && p.y >= o.y - depth && p.y <= o.y) {
    const { a } = shaftLayout(home);
    if (p.x === a.x && p.z === a.z && p.y < o.y) return '梯井';
    if (onBasementFloor(home,p) || (p.y < o.y && inRoomXZ(home,p))) return '地下室';
  }
  return isInsideHome(bot, home) ? '地面屋内' : '屋外或矿道';
}

export function describeHome(bot, home = loadHome(bot)) {
  if (!home?.origin || !home.bounds || !home.footprint || !home.doorPos || !home.insidePos || !bot.blockAt)
    return '当前没有可用的基地信息';
  const s = inspectHomeStatus(bot, home);
  const info = ['所在区域=' + homeRegion(bot, home), '家=' + toVec3(home.origin), '门=' + toVec3(home.doorPos)];
  if (home.basement?.depth) {
    const { a, b } = shaftLayout(home);
    const area=basementArea(home);
    info.push('地下室 '+area.width+'×'+area.depth+'，' + (home.basement.ready ? '已验收' : '未验收') +
      '，井下候梯点=' + b.offset(0,-home.basement.depth,0) + '，地面井口=' + a);
  }
  if (!s.chunkLoaded) return info.concat('基地未加载，设施和损伤未知').join('；');
  const state = v => v == null ? '未知' : v ? '正常' : '异常';
  info.push('门闭合=' + state(s.doorClosed), '墙=' + state(s.wallsIntact),
    '顶=' + state(s.roofIntact), '地基=' + state(s.foundationIntact),
    '设施=' + JSON.stringify(s.facilities));
  if (s.workbench) info.push('工作台=' + toVec3(s.workbench));
  return info.join('；');
}

/** 汇总基地仓库账本里的已知库存（只读本地账本不移动，包含上次盘点后因临时中断标记为 unknown 的缓存，避免 AI 放着家里圆石/原木不用而跑到野外重挖） */
export function describeStorage(bot, home = loadHome(bot), store = null) {
  if (!home?.origin || !bot?.blockAt) return '';
  let book;
  try {
    book = (store ?? storageFile(home)).read();
  } catch {
    return '';
  }
  if (!book?.boxes?.length) return '';

  const items = {};
  let hasStale = false;
  let okCount = 0;
  for (const box of book.boxes) {
    if (box.status === 'ok') {
      okCount++;
      for (const [name, n] of Object.entries(box.items ?? {})) add(items, name, n);
    } else if (box.status === 'unknown' && box.items && Object.keys(box.items).length > 0) {
      hasStale = true;
      for (const [name, n] of Object.entries(box.items)) add(items, name, n);
    }
  }

  const entries = Object.entries(items).sort((a, b) => b[1] - a[1]);
  if (!entries.length) {
    return okCount > 0 ? `基地仓库（${okCount} 箱）：目前为空` : '';
  }
  const top = entries.slice(0, 20).map(([name, n]) => `${name} x${n}`).join('、');
  const suffix = entries.length > 20 ? ` 等共 ${entries.length} 种` : '';
  const tag = hasStale ? '基地仓库（上次盘点，部分待核实，可直接 storage_withdraw 取用）' : '基地仓库（上次盘点）';
  return `${tag}：${top}${suffix}`;
}
