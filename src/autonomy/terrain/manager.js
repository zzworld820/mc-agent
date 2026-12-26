import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Vec3 } from 'vec3';
import { config } from '../../config.js';
import { throwIfAborted } from '../../actions/helpers.js';
import { fail } from '../../actions/result.js';
import { hazard,solid } from '../mining/survey.js';

const root=fileURLToPath(new URL('../../../data/terrain/',import.meta.url));
const fields=['surface_height','surface_block','ground_height','ground_block'];
const vegetation=/^(short_grass|tall_grass|fern|large_fern|vine|snow|wildflowers|leaf_litter|pink_petals|bush|dead_bush|short_dry_grass|tall_dry_grass|dandelion|poppy|blue_orchid|allium|azure_bluet|oxeye_daisy|cornflower|lily_of_the_valley|sunflower|lilac|rose_bush|peony|.*_tulip|.*_sapling|bamboo|sugar_cane)$/;
export const plant=name=>vegetation.test(name);
export const tree=name=>/_(log|leaves)$/.test(name);
export const terrainBlock=b=>solid(b) && /^(grass_block|dirt|coarse_dirt|rooted_dirt|podzol|mycelium|stone|granite|diorite|andesite|deepslate|tuff|moss_block)$/.test(b.name);
const chunkKey=(x,z)=>(x>>4)+'_'+(z>>4);
const offset=(x,z)=>(z&15)*16+(x&15);
const instances=new WeakMap();

export function terrainFor(bot) {
  let t=instances.get(bot);
  if (!t || t.dimension!==bot.game.dimension) {
    t=new TerrainManager(bot);
    instances.set(bot,t);
  }
  return t;
}

/**
 * 面向大模型选址的地形数据瘦身：
 * 移除含树冠的 surface_height / surface_block 两张冗余矩阵（省约 50% 地形 Token 且避免树冠高度误导选址），
 * 仅保留去树真实地面 ground_height / ground_block 与轻量 tree_columns 计数；Web /terrain 内部仍保留完整四张矩阵。
 */
export function compactTerrainMapForLlm(map) {
  if (!map || !Array.isArray(map.ground_height)) return map;
  let treeColumns = 0;
  const usedIds = new Set();
  for (let r = 0; r < map.ground_height.length; r++) {
    const ghRow = map.ground_height[r];
    const shRow = map.surface_height?.[r];
    const gbRow = map.ground_block?.[r];
    for (let c = 0; c < ghRow.length; c++) {
      if (ghRow[c] != null && shRow?.[c] != null && shRow[c] > ghRow[c]) treeColumns++;
      if (gbRow?.[c] != null) usedIds.add(gbRow[c]);
    }
  }
  const block_dictionary = {};
  for (const id of usedIds) {
    if (map.block_dictionary?.[id]) block_dictionary[id] = map.block_dictionary[id];
  }
  const { surface_height: _sh, surface_block: _sb, ...rest } = map;
  return { ...rest, block_dictionary, tree_columns: treeColumns };
}

export class TerrainManager {
  constructor(bot,dir=root) {
    this.bot=bot;
    this.dimension=bot.game.dimension;
    const id=[config.minecraft.host,config.minecraft.port,this.dimension,bot.version];
    this.dir=dir && path.join(dir,Buffer.from(JSON.stringify(id)).toString('base64url'));
    this.chunks=new Map();
    this.plans=new Map();
    this.latest=null;
    this.preview=null;
  }
  read(name) {
    if (!this.dir) return null;
    const file=path.join(this.dir,name+'.json');
    return fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):null;
  }
  write(name,value) {
    if (!this.dir) return;
    fs.mkdirSync(this.dir,{recursive:true});
    const file=path.join(this.dir,name+'.json');
    fs.writeFileSync(file+'.tmp',JSON.stringify(value));
    fs.renameSync(file+'.tmp',file);
  }
  chunk(id) {
    if (!this.chunks.has(id)) this.chunks.set(id,this.read(id)??[]);
    return this.chunks.get(id);
  }
  check(ctx) {
    throwIfAborted(ctx.signal);
    if (this.bot.game.dimension!==this.dimension || !this.bot.entity) fail('DIMENSION_CHANGED','机器人离线或已更换维度');
  }
  // 只读服务器发来的方块。未加载列绝不当成空气或零高度。
  column(x,z) {
    const {game,world,registry}=this.bot;
    const min=game.minY??-64;
    const chunk=world?.getColumn?.(x>>4,z>>4);
    if (world?.getColumn && !chunk) return null;
    const p=new Vec3(x,0,z);
    let top;
    for (p.y=min+(game.height??384)-1;p.y>=min;p.y--) {
      const section=chunk?.sections?.[(p.y-min)>>4];
      if(section?.solidBlockCount===0) {p.y-=p.y&15;continue;}
      const b=world?.getBlockType ? registry.blocks[world.getBlockType(p)] : this.bot.blockAt(p);
      if (!b) return null;
      if (/^(air|void_air|cave_air)$/.test(b.name)) continue;
      const id=b.type??b.id;
      top??=[p.y,id];
      if (!plant(b.name) && !tree(b.name)) return [...top,p.y,id,Date.now()];
    }
    return null;
  }
  async scan(ctx,{x,z,radius=32,resolution=1}={},history=false) {
    const pos=this.bot.entity.position.floored();
    x??=pos.x; z??=pos.z;
    if (!Number.isInteger(radius)||radius<1||radius>128||!Number.isInteger(resolution)||resolution<1||resolution>16 ||
        !Number.isInteger(x)||!Number.isInteger(z)) fail('INVALID_ARGUMENT','半径 1–128，采样间隔 1–16');
    const extent=Math.floor(radius/resolution)*resolution;
    const width=2*extent/resolution+1;
    const out={agent_position:pos,agent_yaw:this.bot.entity.yaw,dimension:this.dimension,
      map_origin:[x-extent,z-extent],center:[x,z],width,length:width,resolution,radius,history,
      axes:'row +Z south, column +X east; null = unknown',block_dictionary:{},unknown:0,
      oldest:null,newest:null,scanned_at:Date.now()};
    for(const k of fields) out[k]=[];
    const dirty=new Set();
    let tick=Date.now();
    for(let dz=-radius;dz<=radius;dz++) {
      this.check(ctx);
      const row=dz%resolution===0;
      if(row) for(const k of fields) out[k].push([]);
      for(let dx=-radius;dx<=radius;dx++) {
        const take=row && dx%resolution===0;
        if (history && !take) continue;
        const X=x+dx,Z=z+dz,id=chunkKey(X,Z),i=offset(X,Z);
        const cell=history?this.chunk(id)[i]:this.column(X,Z);
        if (!history && cell) {
          this.chunk(id)[i]=cell;
          dirty.add(id);
        }
        if (take) {
          fields.forEach((k,j)=>out[k].at(-1).push(cell?.[j]??null));
          if (!cell) out.unknown++;
          else {
            out.oldest=Math.min(out.oldest??Infinity,cell[4]);
            out.newest=Math.max(out.newest??0,cell[4]);
            for (const type of [cell[1],cell[3]]) out.block_dictionary[type]=this.bot.registry.blocks[type]?.name??'unknown';
          }
        }
        if(Date.now()-tick>7) {
          await new Promise(r=>setImmediate(r));
          this.check(ctx);tick=Date.now();
        }
      }
    }
    for(const id of dirty) this.write(id,this.chunk(id));
    this.latest=out;
    if(out.unknown===width*width) fail(history?'NO_HISTORY':'UNLOADED','范围内没有可用地形数据');
    return out;
  }
  async analyze(ctx,{x,z,width=20,length=20,underground_depth=6}) {
    const heights=[],risks={},trees=[],water=[];
    let artificial=0,unknown=0,cavities=0,lava=false;
    for(let i=0;i<width;i++) {
      this.check(ctx);
      for(let j=0;j<length;j++) {
        const cell=this.column(x+i,z+j);
        if(!cell){unknown++;continue;}
        const p=new Vec3(x+i,cell[2],z+j);
        const b=this.bot.blockAt(p);
        heights.push(p.y);
        if (b.name==='water') water.push(Math.hypot(i-width/2,j-length/2));
        if (!terrainBlock(b) && !hazard(b)) artificial++;
        if (this.bot.blockAt(p.offset(0,1,0))?.name.endsWith('_log')) trees.push(p.offset(0,1,0));
        for(let d=0;d<=underground_depth;d++){
          const q=this.bot.blockAt(p.offset(0,-d,0));
          const code=hazard(q);
          if(code) risks[code]=(risks[code]??0)+1;
          if(code==='LAVA_DETECTED') lava=true;
          if(q && !solid(q) && !code) cavities++;
        }
      }
      await new Promise(r=>setImmediate(r));
    }
    if(!heights.length) fail('UNLOADED','分析区未加载');
    const min=Math.min(...heights),max=Math.max(...heights);
    return {x,z,width,length,min_height:min,max_height:max,height_difference:max-min,
      average_height:heights.reduce((a,b)=>a+b,0)/heights.length,tree_count:trees.length,
      water_distance:water.length?Math.round(Math.min(...water)):null,underground_cavities:cavities,
      artificial_blocks:artificial,lava_detected:lava,unknown,risks};
  }
}
