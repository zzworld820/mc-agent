// v2 统一 SQLite 持久化底座：基于 Node 22.13+ 原生 node:sqlite（零外部依赖、WAL 模式、单连接短事务）。
// 所有 SQL 访问收敛在本薄仓储模块，未来如需切换 better-sqlite3 只需改本文件。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_DB_PATH = path.resolve(__dirname, '../../data/agent.db');

export const MIN_NODE_MAJOR = 22;
export const MIN_NODE_MINOR = 13;

/** 启动检查：确保当前 Node.js 版本支持免标志原生 node:sqlite（>= 22.13.0） */
export function assertNodeSqliteVersion(versionStr = process.versions.node) {
  const [major = 0, minor = 0] = String(versionStr).split('.').map((v) => Number.parseInt(v, 10) || 0);
  if (major < MIN_NODE_MAJOR || (major === MIN_NODE_MAJOR && minor < MIN_NODE_MINOR)) {
    throw new Error(
      `McAgent v2 需要 Node.js >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0 以支持内置 node:sqlite，当前版本为 v${versionStr}`,
    );
  }
  return { major, minor, version: versionStr };
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS worlds (
  id TEXT PRIMARY KEY,
  server_key TEXT NOT NULL,
  dimension TEXT NOT NULL,
  fingerprint TEXT,
  label TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS homes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  world_id TEXT NOT NULL,
  home_key TEXT NOT NULL,
  name TEXT NOT NULL,
  is_primary INTEGER NOT NULL DEFAULT 0,
  origin_x INTEGER NOT NULL,
  origin_y INTEGER NOT NULL,
  origin_z INTEGER NOT NULL,
  rotation INTEGER NOT NULL DEFAULT 0,
  blueprint TEXT,
  data_json TEXT NOT NULL,
  facilities_json TEXT,
  last_verified_at INTEGER,
  confidence TEXT NOT NULL DEFAULT 'cached',
  dirty INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  UNIQUE(world_id, home_key)
);
CREATE INDEX IF NOT EXISTS idx_homes_world ON homes(world_id, is_primary DESC, updated_at DESC);

CREATE TABLE IF NOT EXISTS chests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  world_id TEXT NOT NULL,
  home_id INTEGER NOT NULL,
  chest_code TEXT NOT NULL,
  location TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'mixed',
  position_json TEXT NOT NULL,
  positions_json TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'chest',
  capacity INTEGER NOT NULL DEFAULT 27,
  used INTEGER NOT NULL DEFAULT 0,
  items_json TEXT NOT NULL DEFAULT '{}',
  space_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'unknown',
  reason TEXT,
  last_verified_at INTEGER,
  confidence TEXT NOT NULL DEFAULT 'cached',
  dirty INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  UNIQUE(world_id, home_id, chest_code),
  FOREIGN KEY(home_id) REFERENCES homes(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_chests_world_home ON chests(world_id, home_id, location);

CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  world_id TEXT NOT NULL,
  parent_id INTEGER,
  root_id INTEGER,
  depth INTEGER NOT NULL DEFAULT 1,
  order_index INTEGER NOT NULL DEFAULT 0,
  owner TEXT,
  is_whisper INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  phase TEXT,
  result TEXT,
  reason TEXT,
  priority INTEGER NOT NULL DEFAULT 3,
  wake_at INTEGER,
  reminder_only INTEGER NOT NULL DEFAULT 0,
  retry_count INTEGER NOT NULL DEFAULT 0,
  no_progress_count INTEGER NOT NULL DEFAULT 0,
  llm_calls INTEGER NOT NULL DEFAULT 0,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  max_llm_calls INTEGER NOT NULL DEFAULT 40,
  max_duration_ms INTEGER NOT NULL DEFAULT 1800000,
  max_no_progress INTEGER NOT NULL DEFAULT 4,
  started_at INTEGER,
  goal_spec_json TEXT,
  progress_json TEXT,
  reservation_json TEXT,
  meta_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY(parent_id) REFERENCES tasks(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_tasks_world_status ON tasks(world_id, status, wake_at);
CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_id, order_index, id);
CREATE INDEX IF NOT EXISTS idx_tasks_root ON tasks(root_id);

CREATE TABLE IF NOT EXISTS furnace_locks (
  world_id TEXT NOT NULL,
  pos_key TEXT NOT NULL,
  pos_json TEXT NOT NULL,
  task_id INTEGER,
  owner TEXT,
  is_whisper INTEGER NOT NULL DEFAULT 0,
  input_item TEXT,
  output_item TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 1,
  started_at INTEGER NOT NULL,
  wake_at INTEGER NOT NULL,
  reminder_only INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'smelting',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(world_id, pos_key)
);
CREATE INDEX IF NOT EXISTS idx_furnace_wake ON furnace_locks(world_id, status, wake_at);

CREATE TABLE IF NOT EXISTS confirmations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  world_id TEXT NOT NULL,
  task_id INTEGER,
  player TEXT NOT NULL,
  dimension TEXT NOT NULL,
  pos_json TEXT,
  block_name TEXT,
  risk_level TEXT NOT NULL DEFAULT 'medium',
  question TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  expires_at INTEGER NOT NULL,
  resolved_reply TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_confirmations_world ON confirmations(world_id, status, expires_at);

CREATE TABLE IF NOT EXISTS feedback_tickets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  world_id TEXT NOT NULL,
  type TEXT NOT NULL,
  task_id INTEGER,
  skill TEXT,
  rating INTEGER,
  category TEXT NOT NULL,
  dedup_key TEXT NOT NULL,
  occurrences INTEGER NOT NULL DEFAULT 1,
  summary TEXT NOT NULL,
  reason TEXT NOT NULL,
  suggestion TEXT NOT NULL DEFAULT '',
  state_snapshot_json TEXT,
  resolved INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tickets_world ON feedback_tickets(world_id, resolved, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_tickets_dedup ON feedback_tickets(world_id, dedup_key, resolved);

CREATE TABLE IF NOT EXISTS skill_stats (
  world_id TEXT NOT NULL,
  skill TEXT NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0,
  successes INTEGER NOT NULL DEFAULT 0,
  partials INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  total_duration_ms INTEGER NOT NULL DEFAULT 0,
  reasons_json TEXT NOT NULL DEFAULT '{}',
  last_failed_args_key TEXT,
  repeat_fail_count INTEGER NOT NULL DEFAULT 0,
  repeat_alert_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(world_id, skill)
);

CREATE TABLE IF NOT EXISTS unreachable_boxes (
  world_id TEXT NOT NULL,
  base_key TEXT NOT NULL,
  box_id TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT 'NO_SAFE_PATH',
  until_ts INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(world_id, base_key, box_id)
);
CREATE INDEX IF NOT EXISTS idx_unreachable_until ON unreachable_boxes(world_id, until_ts);

CREATE TABLE IF NOT EXISTS buildings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  world_id TEXT NOT NULL,
  building_key TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'house',
  name TEXT NOT NULL,
  roles_json TEXT NOT NULL DEFAULT '[]',
  blueprint_id TEXT,
  blueprint_version INTEGER NOT NULL DEFAULT 1,
  origin_x INTEGER NOT NULL,
  origin_y INTEGER NOT NULL,
  origin_z INTEGER NOT NULL,
  rotation INTEGER NOT NULL DEFAULT 0,
  bounds_json TEXT NOT NULL,
  entrances_json TEXT NOT NULL DEFAULT '[]',
  phase TEXT NOT NULL DEFAULT 'planned',
  status TEXT NOT NULL DEFAULT 'planned',
  progress_json TEXT NOT NULL DEFAULT '{}',
  scaffolds_json TEXT NOT NULL DEFAULT '[]',
  staging_chests_json TEXT NOT NULL DEFAULT '[]',
  meta_json TEXT NOT NULL DEFAULT '{}',
  last_verified_at INTEGER,
  confidence TEXT NOT NULL DEFAULT 'cached',
  updated_at INTEGER NOT NULL,
  UNIQUE(world_id, building_key)
);
CREATE INDEX IF NOT EXISTS idx_buildings_world ON buildings(world_id, type, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS farms (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  world_id TEXT NOT NULL,
  home_id INTEGER,
  building_id INTEGER,
  granary_building_id INTEGER,
  farm_key TEXT NOT NULL,
  name TEXT NOT NULL,
  origin_x INTEGER NOT NULL,
  origin_y INTEGER NOT NULL,
  origin_z INTEGER NOT NULL,
  rotation INTEGER NOT NULL DEFAULT 0,
  bays INTEGER NOT NULL DEFAULT 2,
  capacity INTEGER NOT NULL DEFAULT 160,
  planted_count INTEGER NOT NULL DEFAULT 0,
  mature_count INTEGER NOT NULL DEFAULT 0,
  granary_double_chests INTEGER NOT NULL DEFAULT 2,
  status TEXT NOT NULL DEFAULT 'ready',
  next_inspect_at INTEGER,
  inspect_pending INTEGER NOT NULL DEFAULT 0,
  stats_json TEXT NOT NULL DEFAULT '{}',
  data_json TEXT NOT NULL DEFAULT '{}',
  last_verified_at INTEGER,
  confidence TEXT NOT NULL DEFAULT 'cached',
  updated_at INTEGER NOT NULL,
  UNIQUE(world_id, farm_key)
);
CREATE INDEX IF NOT EXISTS idx_farms_world ON farms(world_id, status, next_inspect_at);

CREATE TABLE IF NOT EXISTS kv_meta (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

export function parseJsonSafe(raw, fallback = null) {
  if (raw == null || raw === '') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function openAgentDb({ filePath = DEFAULT_DB_PATH, memory = false } = {}) {
  assertNodeSqliteVersion();
  const target = memory || filePath === ':memory:' ? ':memory:' : filePath;
  if (target !== ':memory:') {
    fs.mkdirSync(path.dirname(target), { recursive: true });
  }
  const raw = new DatabaseSync(target);
  if (target !== ':memory:') {
    raw.exec('PRAGMA journal_mode = WAL;');
    raw.exec('PRAGMA synchronous = NORMAL;');
  }
  raw.exec('PRAGMA foreign_keys = ON;');
  raw.exec('PRAGMA busy_timeout = 3000;');
  raw.exec(SCHEMA_SQL);

  let closed = false;
  let txDepth = 0;

  function transaction(fn) {
    if (txDepth > 0) return fn();
    txDepth += 1;
    raw.exec('BEGIN IMMEDIATE;');
    try {
      const out = fn();
      raw.exec('COMMIT;');
      return out;
    } catch (err) {
      try { raw.exec('ROLLBACK;'); } catch {}
      throw err;
    } finally {
      txDepth -= 1;
    }
  }

  function getKv(key, fallback = null) {
    const row = raw.prepare('SELECT value_json FROM kv_meta WHERE key = ?').get(key);
    return row ? parseJsonSafe(row.value_json, fallback) : fallback;
  }

  function setKv(key, value) {
    const now = Date.now();
    raw.prepare(
      `INSERT INTO kv_meta (key, value_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    ).run(key, JSON.stringify(value), now);
    return value;
  }

  function deleteKv(key) {
    raw.prepare('DELETE FROM kv_meta WHERE key = ?').run(key);
  }

  function close() {
    if (closed) return;
    closed = true;
    try { raw.close(); } catch {}
  }

  return {
    raw,
    path: target,
    isMemory: target === ':memory:',
    transaction,
    getKv,
    setKv,
    deleteKv,
    close,
    get closed() {
      return closed;
    },
  };
}

let defaultDb = null;

/** 获取全局默认数据库连接（单元测试环境下自动使用 :memory: 防止污染正式 data/agent.db） */
export function getDefaultDb() {
  if (defaultDb && !defaultDb.closed) return defaultDb;
  const inTest = Boolean(process.env.NODE_TEST_CONTEXT);
  defaultDb = openAgentDb({ memory: inTest });
  return defaultDb;
}

/** 仅供测试替换或重置全局默认连接 */
export function setDefaultDb(db) {
  defaultDb = db;
  return defaultDb;
}
