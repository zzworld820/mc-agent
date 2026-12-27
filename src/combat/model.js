import fs from 'node:fs';
import { legacyBuild, formats, ABI, V3_ABI, V2_ABI, LEGACY_ABI } from './tactics.js';

// Data-only PyTorch actor. Fixed size bounds keep invalid artifacts out of the tick loop.
export const pvpFile = new URL('../../models/combat/pvp/active.json', import.meta.url);
export const modelFile = new URL('../../models/combat/active.json', import.meta.url);
export function loadActor(path = modelFile) {
  if (fs.statSync(path).size > 5_000_000) throw Error('模型过大');
  const { abi, layers, embedding } = JSON.parse(fs.readFileSync(path, 'utf8'));
  const format = [...Object.values(formats),...Object.values(legacyBuild),V2_ABI,LEGACY_ABI].find(f => JSON.stringify(abi) === JSON.stringify(f));
  if (!format || !Array.isArray(layers) || layers.length !== 3) throw Error('模型输入或输出版本不匹配');
  const grid = format.grid;
  const width = format.features.length + (grid ? grid.cells * 3 * (grid.width - 1) : 0);
  const dims = [width, ...(format.hidden ?? [64,64]), format.actions.length];
  const vector = (v, n) => {
    if (!Array.isArray(v) || v.length !== n || !v.every((k) => Number.isFinite(k) && Math.abs(k) < 1e5))
      throw Error('模型权重损坏');
    return Float32Array.from(v);
  };
  const table = grid && vector(embedding, format.blocks.length * grid.width);
  function encode(x) {
    if (!grid) return x.slice(0, width);
    // V3 expects the first terrain cell where V4 now carries the wave clock.
    if (format === V3_ABI && x.length === ABI.features.length)
      x = [...x.slice(0,grid.offset), ...x.slice(ABI.grid.offset)];
    if (x.length !== format.features.length) throw Error('模型输入长度不匹配');
    const encoded = new Float32Array(width);
    encoded.set(x.slice(0,grid.offset));
    let j = grid.offset;
    for (let i = grid.offset; i < x.length; i++) {
      if ((i - grid.offset) % grid.stride >= 3) encoded[j++] = x[i];
      else {
        const id = x[i] * grid.scale;
        if (!Number.isInteger(id) || id < 0 || id >= format.blocks.length) throw Error('地图类别无效');
        for (let k=0; k<grid.width; k++) encoded[j++] = table[id * grid.width + k];
      }
    }
    return encoded;
  }
  const net = layers.map(({ weight, bias }, i) => ({
    w: vector(weight, dims[i] * dims[i + 1]),
    b: vector(bias, dims[i + 1]),
  }));
  function predict(x, mask) {
    let a = encode(x);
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
        action = format.actions[j];
      }
    }
    return action;
  }
  predict.version = format.version;
  if (format.version>=5) predict.format=format;
  return predict;
}
