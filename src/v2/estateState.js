// 庄园统一建筑账本（buildings）与持久化农场生产管理（farms）仓储层：
// - 统一登记旧安全屋（shelter）、第二套住宅（house）、麦田（farm）、粮仓（granary）、大院围栏（yard）；
// - 通过角色标签（primary_residence / mine_head / storage / granary / yard）解耦睡觉回家目标与下矿井口；
// - 持久化农场巡检时间 next_inspect_at、自产面包与野外补给统计，支撑重启合并巡检与防重派工。
import { getDefaultDb, parseJsonSafe } from './db.js';
import { computeWorldId, normalizeDimension } from './worldState.js';

export function makeBuildingKey({ type = 'house', dimension = 'overworld', origin, rotation = 0 }) {
  const dim = normalizeDimension(dimension);
  return `${type}:${dim}@${Math.floor(origin.x)},${Math.floor(origin.y)},${Math.floor(origin.z)}:r${rotation ?? 0}`;
}

export function makeFarmKey({ dimension = 'overworld', origin, rotation = 0 }) {
  const dim = normalizeDimension(dimension);
  return `farm:${dim}@${Math.floor(origin.x)},${Math.floor(origin.y)},${Math.floor(origin.z)}:r${rotation ?? 0}`;
}

function hydrateBuildingRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    worldId: row.world_id,
    buildingKey: row.building_key,
    type: row.type,
    name: row.name,
    roles: parseJsonSafe(row.roles_json, []),
    blueprintId: row.blueprint_id,
    blueprintVersion: row.blueprint_version,
    origin: { x: row.origin_x, y: row.origin_y, z: row.origin_z },
    rotation: row.rotation,
    bounds: parseJsonSafe(row.bounds_json, null),
    entrances: parseJsonSafe(row.entrances_json, []),
    phase: row.phase,
    status: row.status,
    progress: parseJsonSafe(row.progress_json, {}),
    scaffolds: parseJsonSafe(row.scaffolds_json, []),
    stagingChests: parseJsonSafe(row.staging_chests_json, []),
    meta: parseJsonSafe(row.meta_json, {}),
    lastVerifiedAt: row.last_verified_at,
    confidence: row.confidence,
    updatedAt: row.updated_at,
  };
}

function hydrateFarmRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    worldId: row.world_id,
    homeId: row.home_id,
    buildingId: row.building_id,
    granaryBuildingId: row.granary_building_id,
    farmKey: row.farm_key,
    name: row.name,
    origin: { x: row.origin_x, y: row.origin_y, z: row.origin_z },
    rotation: row.rotation,
    bays: row.bays,
    capacity: row.capacity,
    plantedCount: row.planted_count,
    matureCount: row.mature_count,
    granaryDoubleChests: row.granary_double_chests,
    status: row.status,
    nextInspectAt: row.next_inspect_at,
    inspectPending: Boolean(row.inspect_pending),
    stats: parseJsonSafe(row.stats_json, {}),
    data: parseJsonSafe(row.data_json, {}),
    lastVerifiedAt: row.last_verified_at,
    confidence: row.confidence,
    updatedAt: row.updated_at,
  };
}

/** 写入或更新建筑档案（支持独占角色切换，如 primary_residence 切换时自动剥离旧屋的该标签但保留 mine_head） */
export function upsertBuildingRecord(db, worldId, input) {
  const conn = db ?? getDefaultDb();
  const wId = worldId ?? computeWorldId({ dimension: input.dimension });
  const now = Date.now();
  const origin = {
    x: Math.floor(input.origin.x),
    y: Math.floor(input.origin.y),
    z: Math.floor(input.origin.z),
  };
  const rotation = Number(input.rotation ?? 0);
  const type = input.type ?? 'house';
  const buildingKey = input.buildingKey ?? makeBuildingKey({ type, dimension: input.dimension, origin, rotation });

  const existingRow = conn.raw.prepare('SELECT * FROM buildings WHERE world_id = ? AND building_key = ?').get(wId, buildingKey);
  const existing = hydrateBuildingRow(existingRow);

  const roles = [...new Set(input.roles ?? existing?.roles ?? [])];
  const bounds = input.bounds ?? existing?.bounds ?? {
    min: origin,
    max: {
      x: origin.x + (input.footprint?.width ?? 1) - 1,
      y: origin.y + (input.footprint?.height ?? 1) - 1,
      z: origin.z + (input.footprint?.depth ?? 1) - 1,
    },
  };
  const entrances = input.entrances ?? existing?.entrances ?? [];
  const phase = input.phase ?? existing?.phase ?? 'planned';
  const status = input.status ?? existing?.status ?? 'planned';
  const progress = input.progress ?? existing?.progress ?? {};
  const scaffolds = input.scaffolds ?? existing?.scaffolds ?? [];
  const stagingChests = input.stagingChests ?? existing?.stagingChests ?? [];
  const meta = { ...(existing?.meta ?? {}), ...(input.meta ?? {}) };
  const confidence = input.confidence ?? existing?.confidence ?? 'cached';
  const lastVerifiedAt = input.verified ? now : (input.lastVerifiedAt ?? existing?.lastVerifiedAt ?? null);

  return conn.transaction(() => {
    if (roles.includes('primary_residence')) {
      const others = conn.raw.prepare('SELECT id, roles_json FROM buildings WHERE world_id = ? AND building_key != ?').all(wId, buildingKey);
      for (const o of others) {
        const oRoles = parseJsonSafe(o.roles_json, []);
        if (oRoles.includes('primary_residence')) {
          const nextRoles = oRoles.filter((r) => r !== 'primary_residence');
          conn.raw.prepare('UPDATE buildings SET roles_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(nextRoles), now, o.id);
        }
      }
    }

    conn.raw.prepare(
      `INSERT INTO buildings (
         world_id, building_key, type, name, roles_json, blueprint_id, blueprint_version,
         origin_x, origin_y, origin_z, rotation, bounds_json, entrances_json,
         phase, status, progress_json, scaffolds_json, staging_chests_json, meta_json,
         last_verified_at, confidence, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(world_id, building_key) DO UPDATE SET
         type = excluded.type,
         name = excluded.name,
         roles_json = excluded.roles_json,
         blueprint_id = COALESCE(excluded.blueprint_id, buildings.blueprint_id),
         blueprint_version = excluded.blueprint_version,
         bounds_json = excluded.bounds_json,
         entrances_json = excluded.entrances_json,
         phase = excluded.phase,
         status = excluded.status,
         progress_json = excluded.progress_json,
         scaffolds_json = excluded.scaffolds_json,
         staging_chests_json = excluded.staging_chests_json,
         meta_json = excluded.meta_json,
         last_verified_at = COALESCE(excluded.last_verified_at, buildings.last_verified_at),
         confidence = excluded.confidence,
         updated_at = excluded.updated_at`,
    ).run(
      wId,
      buildingKey,
      type,
      input.name ?? existing?.name ?? `${type} (${origin.x},${origin.y},${origin.z})`,
      JSON.stringify(roles),
      input.blueprintId ?? existing?.blueprintId ?? null,
      Number(input.blueprintVersion ?? existing?.blueprintVersion ?? 1),
      origin.x,
      origin.y,
      origin.z,
      rotation,
      JSON.stringify(bounds),
      JSON.stringify(entrances),
      phase,
      status,
      JSON.stringify(progress),
      JSON.stringify(scaffolds),
      JSON.stringify(stagingChests),
      JSON.stringify(meta),
      lastVerifiedAt,
      confidence,
      now,
    );

    const saved = conn.raw.prepare('SELECT * FROM buildings WHERE world_id = ? AND building_key = ?').get(wId, buildingKey);
    return hydrateBuildingRow(saved);
  });
}

export function getBuildingById(db, worldId, id) {
  const conn = db ?? getDefaultDb();
  const row = worldId
    ? conn.raw.prepare('SELECT * FROM buildings WHERE world_id = ? AND id = ?').get(worldId, id)
    : conn.raw.prepare('SELECT * FROM buildings WHERE id = ?').get(id);
  return hydrateBuildingRow(row);
}

export function getBuildingByKey(db, worldId, buildingKey) {
  const conn = db ?? getDefaultDb();
  const row = conn.raw.prepare('SELECT * FROM buildings WHERE world_id = ? AND building_key = ?').get(worldId, buildingKey);
  return hydrateBuildingRow(row);
}

export function listBuildings(db, worldId, { type = null } = {}) {
  const conn = db ?? getDefaultDb();
  const rows = type
    ? conn.raw.prepare('SELECT * FROM buildings WHERE world_id = ? AND type = ? ORDER BY id ASC').all(worldId, type)
    : conn.raw.prepare('SELECT * FROM buildings WHERE world_id = ? ORDER BY id ASC').all(worldId);
  return rows.map(hydrateBuildingRow);
}

export function findBuildingByRole(db, worldId, role) {
  return listBuildings(db, worldId).find((b) => b.roles.includes(role)) ?? null;
}

/** 切换默认起居住宅（只迁移 primary_residence 标签，保留旧安全屋的 mine_head 矿井入口与箱子归属） */
export function switchPrimaryResidenceBuilding(db, worldId, buildingId) {
  const conn = db ?? getDefaultDb();
  const target = getBuildingById(conn, worldId, buildingId);
  if (!target) throw new Error(`未找到建筑 #${buildingId}`);
  if (!['habitable', 'completed'].includes(target.status)) {
    throw new Error(`建筑「${target.name}」尚未通过安全可入住验收（当前状态：${target.status}），暂不能切换为默认住宅`);
  }
  const nextRoles = [...new Set([...target.roles, 'primary_residence'])];
  return upsertBuildingRecord(conn, worldId, {
    ...target,
    roles: nextRoles,
  });
}

/** 将安全屋 home 记录镜像同步到 buildings 表 */
export function mirrorHomeToBuilding(db, worldId, home, { isPrimary = true } = {}) {
  if (!home?.origin) return null;
  const conn = db ?? getDefaultDb();
  const bpId = home.blueprintId ?? home.id ?? 'shelter_basic';
  const type = bpId === 'shelter_basic' ? 'shelter' : 'house';
  const buildingKey = makeBuildingKey({ type, dimension: home.dimension, origin: home.origin, rotation: home.rotation ?? 0 });
  const existing = getBuildingByKey(conn, worldId, buildingKey);
  const roles = new Set(existing?.roles ?? ['storage']);
  if (isPrimary) roles.add('primary_residence');
  if (home.basement?.depth || home.basement?.ready || type === 'shelter') roles.add('mine_head');

  const fp = home.footprint ?? { width: 5, depth: 6, height: 3 };
  const outerBounds = home.outerBounds ?? {
    min: { x: home.origin.x, y: home.origin.y, z: home.origin.z },
    max: {
      x: home.origin.x + fp.width - 1,
      y: home.origin.y + (fp.height ?? 3) - 1,
      z: home.origin.z + fp.depth - 1,
    },
  };
  const entrances = home.doorPos
    ? [{ pos: home.doorPos, insidePos: home.insidePos, outsidePos: home.outsidePos, type: 'main' }]
    : [];

  return upsertBuildingRecord(conn, worldId, {
    buildingKey,
    type,
    name: home.name ?? '初级简易安全屋',
    roles: [...roles],
    blueprintId: bpId,
    origin: home.origin,
    rotation: home.rotation ?? 0,
    bounds: outerBounds,
    entrances,
    phase: 'habitable',
    status: existing?.status === 'completed' ? 'completed' : 'habitable',
    meta: { homeSnapshot: home, shaft: home.shaft ?? null },
  });
}

/** 写入或更新农场记录 */
export function upsertFarmRecord(db, worldId, input) {
  const conn = db ?? getDefaultDb();
  const wId = worldId ?? computeWorldId({ dimension: input.dimension });
  const now = Date.now();
  const origin = {
    x: Math.floor(input.origin.x),
    y: Math.floor(input.origin.y),
    z: Math.floor(input.origin.z),
  };
  const rotation = Number(input.rotation ?? 0);
  const farmKey = input.farmKey ?? makeFarmKey({ dimension: input.dimension, origin, rotation });
  const existingRow = conn.raw.prepare('SELECT * FROM farms WHERE world_id = ? AND farm_key = ?').get(wId, farmKey);
  const existing = hydrateFarmRow(existingRow);

  const bays = Number(input.bays ?? existing?.bays ?? 2);
  const capacity = Number(input.capacity ?? (80 * bays));
  const plantedCount = Number(input.plantedCount ?? existing?.plantedCount ?? 0);
  const matureCount = Number(input.matureCount ?? existing?.matureCount ?? 0);
  const granaryDoubleChests = Number(input.granaryDoubleChests ?? existing?.granaryDoubleChests ?? 2);
  const status = input.status ?? existing?.status ?? 'ready';
  const nextInspectAt = input.nextInspectAt !== undefined ? input.nextInspectAt : (existing?.nextInspectAt ?? null);
  const inspectPending = input.inspectPending !== undefined ? (input.inspectPending ? 1 : 0) : (existing?.inspectPending ? 1 : 0);
  const stats = { ...(existing?.stats ?? { harvestRounds: 0, totalWheatHarvested: 0, selfMadeBread: 0, wildFoodTrips: 0 }), ...(input.stats ?? {}) };
  const data = { ...(existing?.data ?? {}), ...(input.data ?? {}) };
  const confidence = input.confidence ?? existing?.confidence ?? 'cached';
  const lastVerifiedAt = input.verified ? now : (input.lastVerifiedAt ?? existing?.lastVerifiedAt ?? null);

  conn.raw.prepare(
    `INSERT INTO farms (
       world_id, home_id, building_id, granary_building_id, farm_key, name,
       origin_x, origin_y, origin_z, rotation, bays, capacity,
       planted_count, mature_count, granary_double_chests, status,
       next_inspect_at, inspect_pending, stats_json, data_json,
       last_verified_at, confidence, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(world_id, farm_key) DO UPDATE SET
       home_id = COALESCE(excluded.home_id, farms.home_id),
       building_id = COALESCE(excluded.building_id, farms.building_id),
       granary_building_id = COALESCE(excluded.granary_building_id, farms.granary_building_id),
       name = excluded.name,
       bays = excluded.bays,
       capacity = excluded.capacity,
       planted_count = excluded.planted_count,
       mature_count = excluded.mature_count,
       granary_double_chests = excluded.granary_double_chests,
       status = excluded.status,
       next_inspect_at = excluded.next_inspect_at,
       inspect_pending = excluded.inspect_pending,
       stats_json = excluded.stats_json,
       data_json = excluded.data_json,
       last_verified_at = COALESCE(excluded.last_verified_at, farms.last_verified_at),
       confidence = excluded.confidence,
       updated_at = excluded.updated_at`,
  ).run(
    wId,
    input.homeId ?? existing?.homeId ?? null,
    input.buildingId ?? existing?.buildingId ?? null,
    input.granaryBuildingId ?? existing?.granaryBuildingId ?? null,
    farmKey,
    input.name ?? existing?.name ?? `小麦农场 (${bays}水源)`,
    origin.x,
    origin.y,
    origin.z,
    rotation,
    bays,
    capacity,
    plantedCount,
    matureCount,
    granaryDoubleChests,
    status,
    nextInspectAt,
    inspectPending,
    JSON.stringify(stats),
    JSON.stringify(data),
    lastVerifiedAt,
    confidence,
    now,
  );

  const saved = conn.raw.prepare('SELECT * FROM farms WHERE world_id = ? AND farm_key = ?').get(wId, farmKey);
  return hydrateFarmRow(saved);
}

export function listFarms(db, worldId) {
  const conn = db ?? getDefaultDb();
  const rows = conn.raw.prepare('SELECT * FROM farms WHERE world_id = ? ORDER BY id ASC').all(worldId);
  return rows.map(hydrateFarmRow);
}

export function getPrimaryFarm(db, worldId) {
  return listFarms(db, worldId)[0] ?? null;
}

export function getFarmById(db, worldId, id) {
  const conn = db ?? getDefaultDb();
  const row = worldId
    ? conn.raw.prepare('SELECT * FROM farms WHERE world_id = ? AND id = ?').get(worldId, id)
    : conn.raw.prepare('SELECT * FROM farms WHERE id = ?').get(id);
  return hydrateFarmRow(row);
}

/** 查询所有到达下次巡检时间且未在巡检派工中的农场 */
export function listDueFarms(db, worldId, now = Date.now()) {
  const conn = db ?? getDefaultDb();
  const rows = conn.raw.prepare(
    `SELECT * FROM farms
     WHERE world_id = ? AND next_inspect_at IS NOT NULL AND next_inspect_at <= ? AND inspect_pending = 0
     ORDER BY next_inspect_at ASC`,
  ).all(worldId, now);
  return rows.map(hydrateFarmRow);
}

export function markFarmInspectionState(db, farmId, { inspectPending, nextInspectAt, confidence } = {}) {
  const conn = db ?? getDefaultDb();
  const row = conn.raw.prepare('SELECT * FROM farms WHERE id = ?').get(farmId);
  if (!row) return null;
  const now = Date.now();
  conn.raw.prepare(
    `UPDATE farms SET
       inspect_pending = ?,
       next_inspect_at = ?,
       confidence = COALESCE(?, confidence),
       updated_at = ?
     WHERE id = ?`,
  ).run(
    inspectPending !== undefined ? (inspectPending ? 1 : 0) : row.inspect_pending,
    nextInspectAt !== undefined ? nextInspectAt : row.next_inspect_at,
    confidence ?? null,
    now,
    farmId,
  );
  return hydrateFarmRow(conn.raw.prepare('SELECT * FROM farms WHERE id = ?').get(farmId));
}

/** 面向大模型上下文的农场与在建建筑紧凑摘要（严控字符数） */
export function describeEstateForPrompt(db, worldId) {
  const conn = db ?? getDefaultDb();
  const parts = [];
  const farms = listFarms(conn, worldId);
  if (farms.length > 0) {
    const f = farms[0];
    const ratio = f.plantedCount > 0 ? Math.round((f.matureCount / f.plantedCount) * 100) : 0;
    const dueTag = f.nextInspectAt && f.nextInspectAt <= Date.now() ? ',待巡检' : '';
    parts.push(`农场:${f.bays}水源(已种${f.plantedCount}/${f.capacity},熟${ratio}%${dueTag}),粮仓${f.granaryDoubleChests}大箱`);
  }
  const buildings = listBuildings(conn, worldId).filter((b) => ['in_progress', 'planned', 'damaged'].includes(b.status) || b.type === 'house');
  if (buildings.length > 0) {
    const summary = buildings.slice(0, 3).map((b) => {
      const pct = b.progress?.percent != null ? `,${b.progress.percent}%` : '';
      const role = b.roles.includes('primary_residence') ? ',主宅' : '';
      return `${b.name}#${b.id}(${b.status}/${b.phase}${pct}${role})`;
    }).join('、');
    parts.push(`建筑:${summary}`);
  }
  return parts.join('；');
}
