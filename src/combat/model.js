import fs from 'node:fs';
import { recurrent } from './memory.js';
import { legacyBuild, formats, ABI, V3_ABI, V2_ABI, LEGACY_ABI } from './tactics.js';

// Data-only PyTorch actor. Fixed size bounds keep invalid artifacts out of the tick loop.
export const pvpFile = new URL('../../models/combat/pvp/active.json', import.meta.url);
export const modelFile = new URL('../../models/combat/active.json', import.meta.url);
export function loadActor(path = modelFile) {
  const bytes = fs.statSync(path).size;
  if (bytes > 54_000_000) throw Error('模型过大');
  const { abi, layers, embedding, network, memory } = JSON.parse(fs.readFileSync(path, 'utf8'));
  const format = [...Object.values(formats),...Object.values(legacyBuild),V2_ABI,LEGACY_ABI].find(f => JSON.stringify(abi) === JSON.stringify(f));
  if (!format || !Array.isArray(layers)) throw Error('模型输入或输出版本不匹配');
  const grid = format.grid;
  const width = format.features.length + (grid ? grid.cells * 3 * (grid.width - 1) : 0);
  const hidden=network ? network.hidden : (format.hidden ?? [64,64]);
  // Expanded limits only apply to compact 3XL / 4XL factory exports.
  const large = network && ['[1536,1536,768,256]', '[2048,2048,1536,512]'].includes(JSON.stringify(hidden));
  const recurrentSize=network?.arch==='CNN+GRU'?'XXL':network?.arch==='CNN+LSTM'?'3XL':null;
  if (recurrentSize || memory || network?.arch) {
    const size=recurrentSize || 'XL';
    const dims={XL:[1024,512,512,256],XXL:[1024,1024,512,256],'3XL':[1536,1536,768,256]}[size];
    if (format!==formats[5] || network?.activation!=='tanh' || network.size!==size ||
        JSON.stringify(hidden)!==JSON.stringify(dims) || !!memory!==!!recurrentSize ||
        (!recurrentSize && network.arch!=='MLP')) throw Error('模型身份或记忆结构不匹配');
  }
  if (!large && !recurrentSize && bytes > 18_000_000) throw Error('模型过大');
  if (!Array.isArray(hidden) || hidden.length<1 || hidden.length>5 || layers.length!==hidden.length+1 ||
      !hidden.every(n=>Number.isInteger(n)&&n>=16&&n<=(large?2048:1024)) ||
      (network && (network.encoding!=='f32le' || !['relu','tanh'].includes(network.activation))))
    throw Error('模型网络结构不受支持');
  const dims = [recurrentSize?grid.offset+920:width, ...hidden, format.actions.length];
  if (layers.reduce((sum,_,i)=>sum+(dims[i]+1)*dims[i+1],0)>(large?10_000_000:recurrentSize?3_500_000:3_000_000)) throw Error('模型过大');
  const vector = (v, n) => {
    if (network) {
      if (typeof v!=='string'||v.length!==4*Math.ceil(4*n/3)) throw Error('模型向量长度错误');
      const raw=Buffer.from(v,'base64');
      if(raw.length!==4*n) throw Error('模型向量损坏');
      const out=new Float32Array(n);
      for(let i=0;i<n;i++){
        const k=raw.readFloatLE(4*i);
        if(!Number.isFinite(k)||Math.abs(k)>=1e5) throw Error('模型权重损坏');
        out[i]=k;
      }
      return out;
    }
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
  const step = memory && recurrent(memory,network,grid,vector);
  function predict(x, mask) {
    let a = encode(x);
    if(step) a=step(a);
    for (let l = 0; l < net.length; l++) {
      const { w, b } = net[l];
      const y = new Float32Array(b);
      for (let j = 0, k = 0; j < b.length; j++) {
        let value = b[j];
        for (let i = 0; i < a.length; i++) value += a[i] * w[k++];
        y[j] = l === net.length - 1 ? value : network?.activation==='relu' ? Math.max(0,value) : Math.tanh(value);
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
    predict.logits=a;
    return action;
  }
  predict.reset=()=>step?.reset();
  predict.arch=network?.arch;
  predict.version = format.version;
  if (format.version>=5) predict.format=format;
  return predict;
}
