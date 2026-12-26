import fs from 'node:fs';
import { ABI, ACTIONS, FEATURES } from './tactics.js';

// Data-only PyTorch actor. Fixed size bounds keep invalid artifacts out of the tick loop.
export const modelFile = new URL('../../models/combat/active.json', import.meta.url);
export function loadActor(path = modelFile) {
  if (fs.statSync(path).size > 3_000_000) throw Error('模型过大');
  const { abi, layers } = JSON.parse(fs.readFileSync(path, 'utf8'));
  if (JSON.stringify(abi) !== JSON.stringify(ABI) || layers?.length !== 3)
    throw Error('模型输入或输出版本不匹配');
  const dims = [FEATURES.length, 64, 64, ACTIONS.length];
  const vector = (v, n) => {
    if (!Array.isArray(v) || v.length !== n || !v.every((k) => Number.isFinite(k) && Math.abs(k) < 1e5))
      throw Error('模型权重损坏');
    return Float32Array.from(v);
  };
  const net = layers.map(({ weight, bias }, i) => ({
    w: vector(weight, dims[i] * dims[i + 1]),
    b: vector(bias, dims[i + 1]),
  }));
  return function predict(x, mask) {
    let a = x;
    for (let l = 0; l < net.length; l++) {
      const { w, b } = net[l];
      const y = new Float32Array(b);
      for (let j = 0, k = 0; j < b.length; j++) {
        let value = b[j];
        for (let i = 0; i < a.length; i++) value += a[i] * w[k++];
        y[j] = l === net.length - 1 ? value : Math.tanh(value);
      }
      a = y;
    }
    let best = -Infinity,
      action;
    for (let j = 0; j < a.length; j++) {
      if (!Number.isFinite(a[j])) throw Error('推理数值异常');
      if (mask[j] && a[j] > best) {
        best = a[j];
        action = ACTIONS[j];
      }
    }
    return action;
  };
}
