import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { formats } from '../src/combat/tactics.js';
import { loadActor } from '../src/combat/model.js';

test('V5.5 选拔可读取 3XL 和 4XL 紧凑模型，其他超宽结构仍被拒绝', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-selection-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'actor.json');
  const abi = formats[5];
  const zeros = n => Buffer.alloc(n * 4).toString('base64');
  const embedding = zeros(abi.blocks.length * abi.grid.width);
  for (const hidden of [[1536,1536,768,256], [2048,2048,1536,512]]) {
    const dims = [881, ...hidden, abi.actions.length];
    const network = { encoding: 'f32le', activation: 'tanh', hidden };
    const layers = dims.slice(1).map((n,i) => ({weight: zeros(n * dims[i]), bias: zeros(n)}));
    fs.writeFileSync(file, JSON.stringify({abi, embedding, network, layers}));
    const actor = loadActor(file);
    assert.equal(actor(abi.features.map(()=>0), abi.actions.map((_,i)=>i===2)), abi.actions[2]);
  }
  fs.writeFileSync(file, JSON.stringify({abi, network: {hidden: [2048], activation:'tanh',encoding:'f32le'}, layers:[{},{}]}));
  assert.throws(()=>loadActor(file), /结构不受支持/);
});
