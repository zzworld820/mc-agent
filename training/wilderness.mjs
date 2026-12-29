// Only for the dedicated one-worker Fabric training process. The Java server must
// exit before its own freshly-created directory is eligible for removal.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { FabricArena } from './fabric.mjs';
import { CombatSession } from '../src/combat/session.js';
import { loadout } from './loadout.mjs';

const root = fileURLToPath(new URL('./server/', import.meta.url));
export function createWorld(parent=root) {
  if (fs.lstatSync(parent).isSymbolicLink() || !fs.statSync(path.join(parent,'.mg-arena')).isFile())
    throw Error('不是独立训练目录');
  const folder=fs.mkdtempSync(path.join(parent,'mg_wild_'));
  const marker=path.join(folder,'.mg-owner'), token=randomUUID(), stat=fs.lstatSync(folder);
  fs.writeFileSync(marker,token,{flag:'wx',mode:0o600});
  return {name:path.basename(folder), dispose() {
    const current=fs.lstatSync(folder);
    if (!current.isDirectory() || current.ino!==stat.ino || current.dev!==stat.dev ||
        !fs.lstatSync(marker).isFile() || fs.readFileSync(marker,'utf8')!==token)
      throw Error('临时世界身份不符，保留现场');
    fs.rmSync(folder,{recursive:true});
  }};
}

export function invasion(seed, wave) {
  let n=(seed ^ Math.imul(wave,0x9e3779b1))>>>0;
  const roll=max=>{ n=(Math.imul(n,1664525)+1013904223)>>>0; return Math.floor(n/4294967296*max); };
  const pool=['zombie','skeleton','spider','creeper','pillager','vindicator','witch','wither_skeleton'];
  const bosses=['ravager','evoker','warden'];
  const size=1+roll(Math.min(5,1+Math.floor(wave/3)));
  return Array.from({length:size},(_,i)=>({
    name: wave>=8 && i===0 && (wave%10===0 || roll(8)===0) ? bosses[roll(3)] :
      pool[roll(Math.min(pool.length,2+Math.floor(wave/2)))],
    power:roll(Math.min(4,1+Math.floor(wave/4))), angle:roll(360), radius:6+roll(5)
  }));
}

// Modern Java score packets no longer include the legacy "action" field
// required by Mineflayer's scoreUpdated event. Only trust this bot's objective.
export function trackKills(client, player, update) {
  const listener = ({itemName, scoreName, value}) => {
    if (scoreName === 'mg_wild' && itemName === player && Number.isSafeInteger(value) && value >= 0)
      update(value);
  };
  client.on('scoreboard_score', listener);
  return () => client.off('scoreboard_score', listener);
}

export class Wilderness {
  wild = true;
  get state() { return this.arena.state; }
  get cleanup() { return this.arena.cleanup; }

  async close() {
    if (!this.arena) return;
    const a=this.arena;
    this.arena=null;
    this.unwatch?.();
    this.unwatch=null;
    await a.close();
    if (a.server.child) await a.server.exited;
    this.world.dispose();
  }

  async reset({seed}) {
    await this.close();
    // Remote worlds are allocated and disposed exclusively by arena_host.py.
    this.world=process.env.MG_ARENA_SSH ? {name:'mg_wild_remote',dispose(){}} : createWorld();
    const a=this.arena=new FabricArena();
    a.version=this.version;
    a.server.world=this.world.name;
    a.server.seed=this.seed=seed;
    this.wave=0;
    this.kills=0;
    this.next=0;
    this.trace=[];
    this.lastHostile=0;
    await a.start();
    const p=a.username,b=a.bot;
    const level=seed%5;
    const gear=loadout('arsenal','survival',level,seed);
    const armor=['','leather','chainmail','iron','diamond'][Math.floor(seed/5)%5];
    a.commands('gamemode creative '+p, 'spreadplayers ~ ~ 1 40 false '+p,
      'clear '+p, 'item replace entity '+p+' weapon.mainhand with minecraft:'+gear.items[0],
      'item replace entity '+p+' weapon.offhand with minecraft:shield',
      ...gear.items.slice(1,2+seed%4).map(name=>'give '+p+' minecraft:'+name),
      'give '+p+' minecraft:water_bucket 1','give '+p+' minecraft:arrow '+(4+seed%29),'give '+p+' minecraft:bread '+(1+seed%16));
    if(this.version>=5) a.commands('give '+p+' minecraft:dirt 16',
      'give '+p+' minecraft:iron_pickaxe','give '+p+' minecraft:iron_shovel');
    if (armor) for (const [slot,item] of Object.entries({head:'helmet',chest:'chestplate',legs:'leggings',feet:'boots'}))
      a.commands('item replace entity '+p+' armor.'+slot+' with minecraft:'+armor+'_'+item);
    if (gear.gold) a.commands('give '+p+' minecraft:golden_apple 1');
    await a.until(()=>b.game.gameMode==='creative' && b.inventory.slots[45]?.name==='shield' &&
      b.inventory.items().some(i=>i.name==='bread'), '随机装备发放失败',30000);
    let timeout;
    try {
      await Promise.race([b.waitForChunksToLoad(), new Promise((_,reject) => {
        timeout=setTimeout(()=>reject(Error('随机世界区块加载超时')),30000);
      })]);
    } finally {
      clearTimeout(timeout);
    }
    a.commands('tp @a[gamemode=spectator] '+p,'gamemode survival '+p);
    await a.until(()=>b.game.gameMode==='survival','进入生存模式失败');
    a.died=false;
    a.elapsed=0;
    const ses=a.session=new CombatSession(b,{version:this.version,signal:new AbortController().signal,modern:true,
      adaptive:true,allowClutch:false,goal:'kill'});
    // Only the disposable world created for this round, never a connected player world.
    if(ses.field) ses.field.arenaSite=block=>a.server.world===this.world.name &&
      ['stone','deepslate','dirt'].includes(block.name);
    ses.arenaTargets=new WeakSet();
    await ses.prepare();
    // Count only kills credited to this player, not despawns or other mobs' kills.
    this.unwatch=trackKills(b._client,p,value=>{ this.kills=Math.max(this.kills,value); });
    a.commands('scoreboard objectives add mg_wild minecraft.custom:minecraft.mob_kills',
      'scoreboard players set '+p+' mg_wild 0','scoreboard objectives setdisplay sidebar mg_wild');
    this.started=performance.now();
    this.spawn();
    await sleep(350);
    a.state=ses.state();
  }

  spawn() {
    const a=this.arena;
    const wave=invasion(this.seed,++this.wave);
    for (const [i,m] of wave.entries()) {
      const tag='mg_wave_'+this.wave+'_'+i;
      const theta=m.angle*Math.PI/180;
      const x=Math.round(Math.cos(theta)*m.radius),z=Math.round(Math.sin(theta)*m.radius);
      a.commands('execute at '+a.username+' positioned ~'+x+' ~ ~'+z+
        ' positioned over motion_blocking_no_leaves run summon minecraft:'+m.name+
        ' ~ ~ ~ {Tags:["'+tag+'"],PersistenceRequired:1b}');
      if (m.power) a.commands('effect give @e[tag='+tag+'] minecraft:'+
        (i%2?'speed':'strength')+' 180 '+(m.power-1)+' true');
    }
    this.next=a.elapsed+Math.max(50,145-4*this.wave);
    a.session.beginWave();
  }

  stats() {
    return {seed:this.seed,wave:this.wave,kills:this.kills,seconds:Math.floor((performance.now()-this.started)/1000)};
  }

  async step(action) {
    const a=this.arena, prev=a.state, before=this.kills;
    const cur=await a.play(action);
    const died=a.died || cur.hp<=0;
    const active=cur.foes.length>0;
    if (active) this.lastHostile=a.elapsed;
    for (const e of Object.values(a.bot.entities)) if(e.name==='warden') a.session.arenaTargets.add(e);
    if (!died && (a.elapsed>=this.next || (!active && a.elapsed-this.lastHostile>=25))) {
      if (cur.foes.length<10) this.spawn();
      else this.next=a.elapsed+25;
      this.lastHostile=a.elapsed;
    }
    this.trace.push({step:a.elapsed,action,hp:cur.hp,foes:cur.foes.map(e=>e.entity.name)});
    if (this.trace.length>50) this.trace.shift();
    const reward=(died?-50:active?.016:-.01)+2*(this.kills-before)-.7*Math.max(0,prev.hp-cur.hp);
    return {reward,terminated:died,truncated:false,info:{success:false,hp:cur.hp,steps:a.elapsed,
      arrows:cur.arrows,switches:a.session.stats.switches,...this.stats(),...(died?{trace:this.trace}:{})}};
  }
}
