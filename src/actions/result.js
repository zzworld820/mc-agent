import { inventorySnapshot } from './helpers.js';

export class SkillError extends Error {
  constructor(reason, message, details = {}) {
    super(message);
    this.reason = reason;
    this.details = details;
  }
}

export function fail(reason, message, details) {
  throw new SkillError(reason, message, details);
}

// 旧技能抛出的普通 Error 保留原文。显式的业务错误码始终优先。
function legacyCode(message) {
  for (const [pattern, code] of [
    [/背包满|背包已满/, 'INVENTORY_FULL'], [/卡住|拉回/, 'STUCK'],
    [/超时|超过.*秒|路线太复杂|timeout/i, 'TIMEOUT'],
    [/岩浆/, 'LAVA_DETECTED'], [/流水|水域/, 'WATER_DETECTED'],
    [/镐子|工具不足/, 'INSUFFICIENT_TOOL'], [/不够|不足|缺少|缺料/, 'INSUFFICIENT_MATERIAL'],
    [/缺口|验收|关门|穿门/, 'HOME_UNSAFE'], [/找不到.*路|不可达|够不着/, 'UNREACHABLE'],
    [/找不到|没找到|看不到/, 'NOT_FOUND'],
  ]) if (pattern.test(message)) return code;
  return 'EXECUTION_FAILED';
}

export function feedback(skill, bot, { value, error, cancelled, progress, before, details = {} }) {
  const data = { ...details, ...(typeof value === 'object' ? value : {}), ...error?.details };
  const message = String(cancelled ?? error?.message ?? data.message ?? value ?? '已完成');
  const status = cancelled != null ? 'cancelled' : error ? (data.partial ? 'partial' : 'failed') : data.status ?? 'success';
  const reason = status === 'cancelled' ? 'CANCELLED' : error ? error.reason ?? legacyCode(message) : data.reason ?? null;
  const inventory_delta = {};
  if (before && bot?.inventory) {
    const now = inventorySnapshot(bot);
    for (const name of new Set([...Object.keys(before), ...Object.keys(now)])) {
      const change = (now[name] ?? 0) - (before[name] ?? 0);
      if (change) inventory_delta[name] = change;
    }
  }
  const pos = bot?.entity?.position?.floored();
  return {
    progress: progress || null, required: {}, available: {}, safe: null, can_resume: false,
    position: pos ? { x: pos.x, y: pos.y, z: pos.z } : null, inventory_delta,
    ...data, skill, status, reason, message, partial:status==='partial',
  };
}
