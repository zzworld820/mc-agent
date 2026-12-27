import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve, join } from 'node:path';
import { loadActor } from '../src/combat/model.js';
import { formats, ABI } from '../src/combat/tactics.js';

function check(file,pvp) {
  const actor = loadActor(file);
  if((actor.version===6)!==pvp) throw Error('请使用匹配的 PvE 或 PvP 部署目录');
  const {features:FEATURES,actions:ACTIONS}=actor.format??formats[actor.version]??ABI;
  const action = actor(
    FEATURES.map(() => 0),
    ACTIONS.map(() => true),
  );
  if (!ACTIONS.includes(action)) throw Error('模型输出非法');
}

export function install(folder, command, file, pvp=false) {
  const active = join(folder, 'active.json'),
    previous = join(folder, 'previous.json');
  const source = command === 'rollback' ? previous : file;
  if (!['install', 'rollback'].includes(command) || !source)
    throw Error('Usage: node training/model.mjs install <candidate.json> | rollback');
  check(source,pvp);
  fs.mkdirSync(folder, { recursive: true });
  const temp = fs.mkdtempSync(join(folder, '.deploy-'));
  try {
    const next = join(temp, 'next.json');
    fs.copyFileSync(source, next);
    check(next,pvp);
    if (fs.existsSync(active)) {
      let valid = true;
      try {
        check(active,pvp);
      } catch {
        valid = false;
      }
      if (valid) {
        fs.copyFileSync(active, join(temp, 'last.json'));
        fs.renameSync(join(temp, 'last.json'), previous);
      }
    }
    fs.renameSync(next, active);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const pvp=process.argv[2]?.endsWith('-pvp');
  install(fileURLToPath(new URL(pvp?'../models/combat/pvp/':'../models/combat/', import.meta.url)),
    process.argv[2]?.replace(/-pvp$/,''), process.argv[3], pvp);
  console.log('已更新本机模型。下场战斗生效，未修改默认决策模式。');
}
