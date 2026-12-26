// 世界隔离（world_id + 基地结构指纹）、多基地/分箱账本同步、旧 JSON 无损幂等导入，
// 以及面向大模型的上下文预算化摘要（地上/地下分箱明细、可信度与核实时间）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';
import { inspectHomeStatus, loadHome } from '../autonomy/homeStore.js';
import { storageFile, emptyLedger } from '../autonomy/storage/ledger.js';
import { getDefaultDb, parseJsonSafe } from './db.js';
import { mirrorHomeToBuilding } from './estateState.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATA_DIR = path.resolve(__dirname, '../../data');

const CATEGORY_ZH = {
  mixed: '混放',
  stone: '石材',
  ore: '矿产',
  wood: '木材',
  food: '食物',
  equipment: '装备',
  misc: '杂项',
};

const CONFIDENCE_ZH = {
  verified: '已核实',
  cached: '历史记录',
  unknown: '未知',
  mismatch: '疑似换档',
};

export function normalizeDimension(dim) {
  return String(dim ?? 'overworld').replace(/^minecraft:/, '') || 'overworld';
}

export function serverKeyFromConfig(host = config.minecraft.host, port = config.minecraft.port) {
  return `${host ?? 'localhost'}:${port ?? 25565}`;
}

export function makeHomeKey(home) {
  if (!home?.origin) return 'unknown';
  const o = home.origin;
  const dim = normalizeDimension(home.dimension);
  return `${dim}@${o.x},${o.y},${o.z}:r${home.rotation ?? 0}`;
}

export function computeWorldId({ host, port, dimension, archiveTag = null } = {}) {
  const sk = serverKeyFromConfig(host, port);
  const dim = normalizeDimension(dimension);
  return archiveTag ? `${sk}::${dim}::${archiveTag}` : `${sk}::${dim}`;
}

/**
 * 解析当前世界 ID 并做基地结构指纹核验：
 * - 区块未加载 → confidence = 'unknown'（绝不误判为建筑被毁或换档）
 * - 区块已加载但门/墙/顶/地基全部失效 → suspectedArchiveMismatch = true（禁止自动恢复旧任务）
 */
export function resolveWorldContext(db, bot, { home = null, host = config.minecraft.host, port = config.minecraft.port } = {}) {
  const dim = normalizeDimension(bot?.game?.dimension ?? home?.dimension);
  const serverKey = serverKeyFromConfig(host, port);
  const activeTag = db.getKv(`active_archive::${serverKey}::${dim}`, null);
  const worldId = computeWorldId({ host, port, dimension: dim, archiveTag: activeTag });
  const now = Date.now();

  const resolvedHome = home ?? getPrimaryHome(db, worldId)?.data ?? (bot ? loadHome(bot) : null);
  const fingerprint = resolvedHome?.origin ? makeHomeKey(resolvedHome) : null;

  db.raw.prepare(
    `INSERT INTO worlds (id, server_key, dimension, fingerprint, label, active, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       fingerprint = COALESCE(excluded.fingerprint, worlds.fingerprint),
       updated_at = excluded.updated_at`,
  ).run(worldId, serverKey, dim, fingerprint, activeTag ? `${serverKey} (${dim}/${activeTag})` : `${serverKey} (${dim})`, now, now);

  let status = null;
  let confidence = 'unknown';
  let suspectedArchiveMismatch = false;
  let mismatchReason = null;

  if (resolvedHome?.origin && bot?.entity && bot?.blockAt) {
    status = inspectHomeStatus(bot, resolvedHome);
    if (!status.chunkLoaded) {
      confidence = 'unknown';
    } else {
      const majorDestroyed =
        status.doorExists === false &&
        status.wallsIntact === false &&
        status.roofIntact === false &&
        status.foundationIntact === false;
      if (majorDestroyed) {
        confidence = 'mismatch';
        suspectedArchiveMismatch = true;
        mismatchReason = `已加载区块 (${resolvedHome.origin.x},${resolvedHome.origin.y},${resolvedHome.origin.z}) 与登记基地结构完全不符，疑似更换了存档，已暂停恢复旧任务`;
      } else {
        confidence = 'verified';
      }
    }
  } else if (resolvedHome?.origin) {
    confidence = 'cached';
  }

  return {
    worldId,
    serverKey,
    dimension: dim,
    home: resolvedHome,
    status,
    confidence,
    suspectedArchiveMismatch,
    mismatchReason,
  };
}

/** 切换新存档档案（玩家确认“确实换了新世界”后调用，旧世界账本与任务完整隔离保留） */
export function switchWorldArchive(db, { host = config.minecraft.host, port = config.minecraft.port, dimension = 'overworld', archiveTag }) {
  const serverKey = serverKeyFromConfig(host, port);
  const dim = normalizeDimension(dimension);
  const tag = String(archiveTag || `archive_${Date.now()}`).trim();
  db.setKv(`active_archive::${serverKey}::${dim}`, tag);
  const worldId = computeWorldId({ host, port, dimension: dim, archiveTag: tag });
  const now = Date.now();
  db.raw.prepare(
    `INSERT OR IGNORE INTO worlds (id, server_key, dimension, fingerprint, label, active, created_at, updated_at)
     VALUES (?, ?, ?, NULL, ?, 1, ?, ?)`,
  ).run(worldId, serverKey, dim, `${serverKey} (${dim}/${tag})`, now, now);
  return worldId;
}

/** 写入或更新基地记录（支持多基地与 is_primary 主基地标记） */
export function upsertHomeRecord(db, worldId, home, { name = null, isPrimary = null, status = null, confidence = null } = {}) {
  if (!home?.origin) return null;
  const now = Date.now();
  const homeKey = makeHomeKey(home);
  const existing = db.raw.prepare('SELECT id, is_primary, name, last_verified_at, confidence FROM homes WHERE world_id = ? AND home_key = ?').get(worldId, homeKey);
  const countRow = db.raw.prepare('SELECT COUNT(*) AS c FROM homes WHERE world_id = ?').get(worldId);
  const wantPrimary = isPrimary != null ? (isPrimary ? 1 : 0) : (existing ? existing.is_primary : (countRow.c === 0 ? 1 : 0));
  const resolvedName = name || existing?.name || home.name || `基地 (${home.origin.x},${home.origin.y},${home.origin.z})`;

  const verifiedNow = status?.chunkLoaded === true;
  const resolvedConfidence = confidence ?? (verifiedNow ? 'verified' : status?.chunkLoaded === false ? 'unknown' : existing?.confidence ?? 'cached');
  const lastVerifiedAt = verifiedNow ? now : (existing?.last_verified_at ?? null);
  const facilitiesJson = status?.facilities ? JSON.stringify(status.facilities) : null;

  return db.transaction(() => {
    if (wantPrimary) {
      db.raw.prepare('UPDATE homes SET is_primary = 0 WHERE world_id = ?').run(worldId);
    }
    db.raw.prepare(
      `INSERT INTO homes (
         world_id, home_key, name, is_primary, origin_x, origin_y, origin_z, rotation,
         blueprint, data_json, facilities_json, last_verified_at, confidence, dirty, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
       ON CONFLICT(world_id, home_key) DO UPDATE SET
         name = excluded.name,
         is_primary = excluded.is_primary,
         rotation = excluded.rotation,
         blueprint = excluded.blueprint,
         data_json = excluded.data_json,
         facilities_json = COALESCE(excluded.facilities_json, homes.facilities_json),
         last_verified_at = COALESCE(excluded.last_verified_at, homes.last_verified_at),
         confidence = excluded.confidence,
         dirty = 0,
         updated_at = excluded.updated_at`,
    ).run(
      worldId,
      homeKey,
      resolvedName,
      wantPrimary,
      Math.floor(home.origin.x),
      Math.floor(home.origin.y),
      Math.floor(home.origin.z),
      home.rotation ?? 0,
      home.blueprintId ?? home.id ?? 'shelter_basic',
      JSON.stringify(home),
      facilitiesJson,
      lastVerifiedAt,
      resolvedConfidence,
      now,
    );
    const savedHome = getHomeByKey(db, worldId, homeKey);
    try { mirrorHomeToBuilding(db, worldId, home, { isPrimary: Boolean(wantPrimary) }); } catch {}
    return savedHome;
  });
}

function hydrateHomeRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    worldId: row.world_id,
    homeKey: row.home_key,
    name: row.name,
    isPrimary: Boolean(row.is_primary),
    origin: { x: row.origin_x, y: row.origin_y, z: row.origin_z },
    rotation: row.rotation,
    blueprint: row.blueprint,
    data: parseJsonSafe(row.data_json, null),
    facilities: parseJsonSafe(row.facilities_json, null),
    lastVerifiedAt: row.last_verified_at,
    confidence: row.confidence,
    dirty: Boolean(row.dirty),
    updatedAt: row.updated_at,
  };
}

export function getHomeByKey(db, worldId, homeKey) {
  const row = db.raw.prepare('SELECT * FROM homes WHERE world_id = ? AND home_key = ?').get(worldId, homeKey);
  return hydrateHomeRow(row);
}

export function getPrimaryHome(db, worldId) {
  const row = db.raw.prepare('SELECT * FROM homes WHERE world_id = ? ORDER BY is_primary DESC, updated_at DESC LIMIT 1').get(worldId);
  return hydrateHomeRow(row);
}

export function listHomes(db, worldId) {
  const rows = db.raw.prepare('SELECT * FROM homes WHERE world_id = ? ORDER BY is_primary DESC, id ASC').all(worldId);
  return rows.map(hydrateHomeRow);
}

export function setPrimaryHome(db, worldId, homeId) {
  return db.transaction(() => {
    const row = db.raw.prepare('SELECT id FROM homes WHERE world_id = ? AND id = ?').get(worldId, homeId);
    if (!row) throw new Error(`未找到基地 #${homeId}`);
    db.raw.prepare('UPDATE homes SET is_primary = 0 WHERE world_id = ?').run(worldId);
    db.raw.prepare('UPDATE homes SET is_primary = 1, updated_at = ? WHERE id = ?').run(Date.now(), homeId);
    return getPrimaryHome(db, worldId);
  });
}

/** 同步某基地的仓储账本（大箱双坐标、每个箱子明细、可信度、以及 migration.pending/in_transit）到 SQLite */
export function syncStorageBookToDb(db, worldId, home, book, { verified = false } = {}) {
  if (!home?.origin || !book) return null;
  const homeRec = upsertHomeRecord(db, worldId, home);
  if (!homeRec) return null;
  const now = Date.now();
  const boxes = Array.isArray(book.boxes) ? book.boxes : [];

  db.transaction(() => {
    const keepCodes = new Set();
    for (const box of boxes) {
      if (!box?.id || !box?.position) continue;
      keepCodes.add(box.id);
      const positions = Array.isArray(box.positions) && box.positions.length ? box.positions : [box.position];
      const confidence =
        box.status === 'ok'
          ? (verified || box.updated_at ? 'verified' : 'cached')
          : box.status === 'unknown'
            ? 'unknown'
            : 'cached';
      const lastVerified = box.status === 'ok' ? (box.updated_at ?? now) : (box.updated_at ?? null);
      const dirty = box.status !== 'ok' ? 1 : 0;

      db.raw.prepare(
        `INSERT INTO chests (
           world_id, home_id, chest_code, location, category, position_json, positions_json,
           type, capacity, used, items_json, space_json, status, reason,
           last_verified_at, confidence, dirty, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(world_id, home_id, chest_code) DO UPDATE SET
           location = excluded.location,
           category = excluded.category,
           position_json = excluded.position_json,
           positions_json = excluded.positions_json,
           type = excluded.type,
           capacity = excluded.capacity,
           used = excluded.used,
           items_json = excluded.items_json,
           space_json = excluded.space_json,
           status = excluded.status,
           reason = excluded.reason,
           last_verified_at = COALESCE(excluded.last_verified_at, chests.last_verified_at),
           confidence = excluded.confidence,
           dirty = excluded.dirty,
           updated_at = excluded.updated_at`,
      ).run(
        worldId,
        homeRec.id,
        box.id,
        box.location ?? 'ground',
        box.category ?? 'mixed',
        JSON.stringify(box.position),
        JSON.stringify(positions),
        box.type ?? (positions.length === 2 ? 'double_chest' : 'chest'),
        box.capacity ?? 27 * positions.length,
        box.used ?? 0,
        JSON.stringify(box.items ?? {}),
        JSON.stringify(box.space ?? {}),
        box.status ?? 'unknown',
        box.reason ?? null,
        lastVerified,
        confidence,
        dirty,
        now,
      );
    }

    // 保留迁移断点（含 pending / in_transit）、升级与规划状态，防止重连后丢失在途物资
    db.setKv(`storage_meta::${worldId}::${homeRec.id}`, {
      stage: book.stage ?? 0,
      next: book.next ?? 1,
      migration: book.migration ?? null,
      upgrade: book.upgrade ?? null,
      plan: book.plan ?? null,
      placing: book.placing ?? null,
      updated_at: book.updated_at ?? now,
    });
  });

  return listChestsByHome(db, worldId, homeRec.id);
}

function hydrateChestRow(row) {
  return {
    id: row.id,
    worldId: row.world_id,
    homeId: row.home_id,
    chestCode: row.chest_code,
    location: row.location,
    category: row.category,
    position: parseJsonSafe(row.position_json, null),
    positions: parseJsonSafe(row.positions_json, []),
    type: row.type,
    capacity: row.capacity,
    used: row.used,
    items: parseJsonSafe(row.items_json, {}),
    space: parseJsonSafe(row.space_json, {}),
    status: row.status,
    reason: row.reason,
    lastVerifiedAt: row.last_verified_at,
    confidence: row.confidence,
    dirty: Boolean(row.dirty),
    updatedAt: row.updated_at,
  };
}

export function listChestsByHome(db, worldId, homeId = null) {
  const rows = homeId != null
    ? db.raw.prepare('SELECT * FROM chests WHERE world_id = ? AND home_id = ? ORDER BY location DESC, chest_code ASC').all(worldId, homeId)
    : db.raw.prepare('SELECT * FROM chests WHERE world_id = ? ORDER BY home_id ASC, location DESC, chest_code ASC').all(worldId);
  return rows.map(hydrateChestRow);
}

export function getStorageMeta(db, worldId, homeId) {
  return db.getKv(`storage_meta::${worldId}::${homeId}`, null);
}

/**
 * 幂等导入旧版 JSON 账本（data/home.json、data/storage/*.json、data/mine.json）：
 * - 重复执行不会重复计数、不删除原文件
 * - 完整保留双箱坐标、地下室结构、仓储迁移 pending/in_transit 与矿道返程进度
 */
export function importLegacyJsonToDb(db, { dataDir = DEFAULT_DATA_DIR, host = config.minecraft.host, port = config.minecraft.port } = {}) {
  const report = { homesImported: 0, chestsImported: 0, migrationsPreserved: 0, mineImported: false, skipped: [] };
  const homeFile = path.join(dataDir, 'home.json');
  const storageDir = path.join(dataDir, 'storage');
  const mineFile = path.join(dataDir, 'mine.json');

  const homeByFingerprint = new Map();

  // 1) 导入 data/home.json
  if (fs.existsSync(homeFile)) {
    const allHomes = parseJsonSafe(fs.readFileSync(homeFile, 'utf8'), {});
    const seenKeys = new Set();
    for (const [entryKey, record] of Object.entries(allHomes ?? {})) {
      if (!record?.origin) continue;
      const dim = normalizeDimension(record.dimension ?? entryKey.split('::')[1]);
      const hk = makeHomeKey({ ...record, dimension: dim });
      if (seenKeys.has(hk)) continue;
      seenKeys.add(hk);

      const worldId = computeWorldId({ host, port, dimension: dim });
      const now = Date.now();
      db.raw.prepare(
        `INSERT OR IGNORE INTO worlds (id, server_key, dimension, fingerprint, label, active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
      ).run(worldId, serverKeyFromConfig(host, port), dim, hk, `${serverKeyFromConfig(host, port)} (${dim})`, now, now);

      const saved = upsertHomeRecord(db, worldId, { ...record, dimension: dim }, { confidence: 'cached' });
      if (saved) {
        report.homesImported += 1;
        homeByFingerprint.set(`${dim}/${record.origin.x},${record.origin.y},${record.origin.z}/${record.rotation ?? 0}`, { worldId, home: { ...record, dimension: dim }, homeRec: saved });
      }
    }
  }

  // 2) 导入 data/storage/*.json（按文件名解码出 [host, port, dim, originKey, rotation] 精确匹配对应基地与世界）
  if (fs.existsSync(storageDir)) {
    for (const name of fs.readdirSync(storageDir)) {
      if (!name.endsWith('.json')) continue;
      const fullPath = path.join(storageDir, name);
      const book = parseJsonSafe(fs.readFileSync(fullPath, 'utf8'), null);
      if (!book || book.version !== 1 || !Array.isArray(book.boxes)) {
        report.skipped.push(name);
        continue;
      }
      let decoded = null;
      try {
        decoded = JSON.parse(Buffer.from(name.replace(/\.json$/, ''), 'base64url').toString('utf8'));
      } catch {
        report.skipped.push(name);
        continue;
      }
      if (!Array.isArray(decoded) || decoded.length < 5) {
        report.skipped.push(name);
        continue;
      }
      const [fHost, fPort, fDim, originStr, rotation] = decoded;
      const dim = normalizeDimension(fDim);
      const match = homeByFingerprint.get(`${dim}/${originStr}/${rotation}`);
      const [ox, oy, oz] = String(originStr).split(',').map(Number);

      // 与当前登记基地坐标一致的导入当前世界；历史旧存档坐标隔离进独立 archive world_id，绝不串世界污染！
      const worldId = match
        ? match.worldId
        : computeWorldId({ host: fHost, port: fPort, dimension: dim, archiveTag: `legacy_${originStr.replaceAll(',', '_')}` });
      const now = Date.now();
      db.raw.prepare(
        `INSERT OR IGNORE INTO worlds (id, server_key, dimension, fingerprint, label, active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(worldId, serverKeyFromConfig(fHost, fPort), dim, `${dim}@${originStr}:r${rotation}`, `${fHost}:${fPort} (${dim})`, match ? 1 : 0, now, now);

      const targetHome = match?.home ?? {
        name: `历史基地 (${originStr})`,
        dimension: dim,
        origin: { x: ox, y: oy, z: oz },
        rotation: Number(rotation) || 0,
      };
      const synced = syncStorageBookToDb(db, worldId, targetHome, book);
      if (synced) report.chestsImported += synced.length;
      if (book.migration && !book.migration.completed) report.migrationsPreserved += 1;
    }
  }

  // 3) 导入 data/mine.json（保留原样 stage/index/route/box，供恢复期接续，不重写原逻辑）
  if (fs.existsSync(mineFile)) {
    const job = parseJsonSafe(fs.readFileSync(mineFile, 'utf8'), null);
    if (job && job.base) {
      const parts = String(job.base).split('/');
      const [mHost, mPort, mDim] = parts;
      const worldId = computeWorldId({ host: mHost || host, port: Number(mPort) || port, dimension: mDim || 'overworld' });
      db.setKv(`legacy_mine::${worldId}`, {
        ...job,
        importedAt: Date.now(),
      });
      report.mineImported = true;
    }
  }

  db.setKv('legacy_json_import_last', { ...report, at: Date.now() });
  return report;
}

function formatAge(ts) {
  if (!ts) return '未核实';
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 60) return `${sec}秒前`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}分钟前`;
  return `${Math.round(min / 60)}小时前`;
}

/**
 * 面向大模型的「多基地 + 地上/地下分箱明细」结构化摘要（带字符预算，防止 Token 膨胀）。
 * 优先读 SQLite 账本；若尚未同步则自动回退读取当前基地的 storageFile。
 */
export function describeHomesAndChests(
  bot,
  { db = null, worldId = null, home = null, maxChars = 620, reservedTotals = null } = {},
) {
  if (!bot?.blockAt) return '';
  const conn = db ?? getDefaultDb();
  const dim = normalizeDimension(bot?.game?.dimension ?? home?.dimension);
  const wId = worldId ?? computeWorldId({ dimension: dim });

  let homes = [];
  try {
    homes = listHomes(conn, wId);
  } catch {
    homes = [];
  }

  const activeHome = home ?? loadHome(bot) ?? homes[0]?.data ?? null;
  if (!activeHome?.origin) return '';

  // 确保当前基地及其最新 JSON 账本在库里可见（只读回退，不移动机器人）
  let homeRec = homes.find((h) => h.homeKey === makeHomeKey(activeHome)) ?? null;
  let chests = homeRec ? listChestsByHome(conn, wId, homeRec.id) : [];

  if (!chests.length) {
    try {
      const book = storageFile(activeHome).read();
      if (book?.boxes?.length) {
        homeRec = upsertHomeRecord(conn, wId, activeHome, { confidence: 'cached' });
        chests = syncStorageBookToDb(conn, wId, activeHome, book) ?? [];
        homes = listHomes(conn, wId);
      }
    } catch {
      // 忽略账本缺失
    }
  }

  const parts = [];
  if (homes.length > 1) {
    const primary = homes.find((h) => h.isPrimary) ?? homes[0];
    parts.push(`基地共${homes.length}处（主基地：${primary.name}）`);
  }

  if (chests.length > 0) {
    const ground = chests.filter((c) => c.location === 'ground');
    const basement = chests.filter((c) => c.location === 'basement');
    const granary = chests.filter((c) => c.location === 'granary');
    const formatGroup = (label, list) => {
      if (!list.length) return null;
      const boxTexts = list.map((box) => {
        const cat = CATEGORY_ZH[box.category] ?? box.category;
        const conf = CONFIDENCE_ZH[box.confidence] ?? box.confidence;
        const age = box.lastVerifiedAt ? `/${formatAge(box.lastVerifiedAt)}` : '';
        const entries = Object.entries(box.items ?? {}).sort((a, b) => b[1] - a[1]);
        const top = entries.slice(0, 8).map(([n, c]) => `${n}x${c}`).join('、');
        const more = entries.length > 8 ? `等${entries.length}种` : '';
        const body = entries.length ? `${top}${more}` : '空';
        const warn = box.status !== 'ok' ? `[${box.reason ?? box.status}]` : '';
        return `${box.chestCode}(${cat},${conf}${age}${warn}):${body}`;
      });
      return `${label}${list.length}箱[${boxTexts.join('；')}]`;
    };

    const gText = formatGroup('地上', ground);
    const bText = formatGroup('地下室', basement);
    const grText = formatGroup('粮仓', granary);
    const chestSummary = [gText, bText, grText].filter(Boolean).join('；');
    if (chestSummary) parts.push(`基地仓库：${chestSummary}`);
  }

  if (reservedTotals && Object.keys(reservedTotals).length > 0) {
    const resText = Object.entries(reservedTotals)
      .slice(0, 6)
      .map(([k, v]) => `${k}x${v}`)
      .join('、');
    parts.push(`挂起任务预留底线：${resText}`);
  }

  const out = parts.join('；');
  if (out.length <= maxChars) return out;
  return out.slice(0, Math.max(0, maxChars - 24)) + '…（更多请用 storage_query 查询）';
}

/** 持久化无安全路线矿区黑名单（绑定 world_id） */
export function markUnreachableBoxDb(db, worldId, baseKey, boxId, reason = 'NO_SAFE_PATH', ttlMs = 10 * 60 * 1000) {
  const now = Date.now();
  db.raw.prepare(
    `INSERT INTO unreachable_boxes (world_id, base_key, box_id, reason, until_ts, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(world_id, base_key, box_id) DO UPDATE SET
       reason = excluded.reason, until_ts = excluded.until_ts, updated_at = excluded.updated_at`,
  ).run(worldId, baseKey, boxId, reason, now + ttlMs, now);
}

export function isUnreachableBoxDb(db, worldId, baseKey, boxId) {
  const row = db.raw.prepare(
    'SELECT until_ts FROM unreachable_boxes WHERE world_id = ? AND base_key = ? AND box_id = ?',
  ).get(worldId, baseKey, boxId);
  if (!row) return false;
  if (row.until_ts <= Date.now()) {
    db.raw.prepare('DELETE FROM unreachable_boxes WHERE world_id = ? AND base_key = ? AND box_id = ?').run(worldId, baseKey, boxId);
    return false;
  }
  return true;
}

export function clearUnreachableBoxesDb(db, worldId, baseKey = null) {
  if (baseKey) {
    db.raw.prepare('DELETE FROM unreachable_boxes WHERE world_id = ? AND base_key = ?').run(worldId, baseKey);
  } else {
    db.raw.prepare('DELETE FROM unreachable_boxes WHERE world_id = ?').run(worldId);
  }
}
