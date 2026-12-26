// 极简日志：带时间和模块名，同时维护最近 300 条内存日志、订阅接口供 Web 控制台查看，
// 并在正式运行时实时镜像写入 data/logs/latest.log（方便直接读取排查，无需手动复制终端）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_LOGS = 300;
const entries = [];
const listeners = new Set();
let nextId = 1;

const LOG_DIR = fileURLToPath(new URL('../data/logs', import.meta.url));
export const LATEST_LOG_PATH = path.join(LOG_DIR, 'latest.log');
const IS_TEST_RUN = Boolean(process.env.NODE_TEST_CONTEXT) || process.argv.includes('--test');
let fileLogReady = false;

function initFileLog() {
  if (IS_TEST_RUN || fileLogReady) return;
  fileLogReady = true;
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const prevPath = path.join(LOG_DIR, 'prev.log');
    if (fs.existsSync(LATEST_LOG_PATH)) {
      fs.copyFileSync(LATEST_LOG_PATH, prevPath);
    }
    const header = `=== mc-agent 启动 ${new Date().toLocaleString('zh-CN', { hour12: false })} ===\n`;
    fs.writeFileSync(LATEST_LOG_PATH, header, 'utf8');
  } catch {
    // 日志文件初始化失败不影响主进程运行
  }
}

function appendFileLog(line) {
  if (IS_TEST_RUN) return;
  if (!fileLogReady) initFileLog();
  try {
    fs.appendFileSync(LATEST_LOG_PATH, line + '\n', 'utf8');
  } catch {
    // 忽略磁盘写入异常
  }
}

function timestamp() {
  return new Date().toLocaleTimeString('zh-CN', { hour12: false });
}

function formatArgs(args) {
  return args
    .map((arg) => {
      if (typeof arg === 'string') return arg;
      if (arg instanceof Error) return arg.message;
      try {
        return JSON.stringify(arg);
      } catch {
        return String(arg);
      }
    })
    .join(' ');
}

function record(level, moduleName, args) {
  const time = timestamp();
  const message = formatArgs(args);
  const icon = level === 'warn' ? ' ⚠️' : level === 'error' ? ' ❌' : '';
  appendFileLog(`[${time}] [${moduleName}]${icon} ${message}`);
  const entry = {
    id: nextId++,
    time,
    ts: Date.now(),
    level,
    module: moduleName,
    message,
  };
  entries.push(entry);
  if (entries.length > MAX_LOGS) entries.shift();
  for (const listener of listeners) {
    try {
      listener(entry);
    } catch {
      // 忽略订阅者异常，避免影响主日志流程
    }
  }
  return entry;
}

export function getRecentLogs(limit = 150) {
  return entries.slice(-limit);
}

export function subscribeLogs(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function createLogger(moduleName) {
  const prefix = () => `[${timestamp()}] [${moduleName}]`;
  return {
    info: (...args) => {
      record('info', moduleName, args);
      console.log(prefix(), ...args);
    },
    warn: (...args) => {
      record('warn', moduleName, args);
      console.warn(prefix(), '⚠️', ...args);
    },
    error: (...args) => {
      record('error', moduleName, args);
      console.error(prefix(), '❌', ...args);
    },
  };
}
