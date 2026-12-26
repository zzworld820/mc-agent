// One local challenge world, one contestant at a time. No training samples or PvP.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { FabricArena, FabricServer } from './fabric.mjs';
import { CombatSession } from '../src/combat/session.js';
import { loadActor } from '../src/combat/model.js';

const mg = 'MGTrainer';
const mobs = ['vindicator','warden','zombie','skeleton','creeper','ravager','piglin_brute','evoker','iron_golem'];
const tiers = {
  easy: { armor:'diamond', steak:64, gold:8, rest:10 },
  standard: { armor:'iron', steak:16, gold:2, rest:5 },
  extreme: { armor:null, steak:3, gold:0, rest:0 }
};
const validPlayer = name => typeof name === 'string' && /^[a-zA-Z0-9_]{1,16}$/.test(name) && !/^mgtrainer/i.test(name);
const inside = e => e.isValid !== false && Math.abs(e.position.x) < 13 && Math.abs(e.position.z) < 13 &&
  e.position.y >= 99 && e.position.y <= 104;
const tell = message => 'tellraw @a ' + JSON.stringify({text:message,color:'aqua'});

export function validateRound(spec, players) {
  const { player, mob, tier, source } = spec;
  if (!mobs.includes(mob) || !Object.hasOwn(tiers,tier) || typeof tier !== 'string')
    throw Error('无效的挑战配置');
  if (player !== mg && (!validPlayer(player) || !players.includes(player))) throw Error('参赛玩家不在线');
  if (source !== 'rule' && (player !== mg || typeof source !== 'string' || !/^\d{16,20}-[a-f0-9]{8}$/.test(source)))
    throw Error('无效的 MG 策略');
  return tiers[tier];
}

export function kit(spec) {
  const {player:p} = spec;
  const {armor, steak, gold} = validateRound(spec,[p]);
  return [
    'clear '+p, 'effect clear '+p,
    'tp '+p+' 0.5 100 0.5 0 0',
    'gamemode adventure '+p,
    'effect give '+p+' minecraft:instant_health 1 5 true',
    'effect give '+p+' minecraft:saturation 1 20 true',
    'item replace entity '+p+' weapon.mainhand with minecraft:iron_sword[minecraft:unbreakable={}]',
    'item replace entity '+p+' weapon.offhand with minecraft:shield',
    ...['iron_axe','bow'].map(item=>'give '+p+' minecraft:'+item+'[minecraft:unbreakable={}]'),
    'give '+p+' minecraft:arrow 64',
    'give '+p+' minecraft:cooked_beef '+steak,
    ...(gold ? ['give '+p+' minecraft:golden_apple '+gold] : []),
    ...(armor ? ['head','chest','legs','feet'].map((slot,i)=>
      'item replace entity '+p+' armor.'+slot+' with minecraft:'+armor+'_'+['helmet','chestplate','leggings','boots'][i]) : []),
  ];
}

export function waveCommands(spec, wave) {
  validateRound(spec,[spec.player]);
  if (!Number.isSafeInteger(wave) || wave<1) throw Error('无效的波次');
  const count = spec.tier==='easy' ? 1 : spec.tier==='standard' ? Math.min(4,1+Math.floor((wave-1)/3)) : 3;
  return Array.from({length:count},(_,i)=>{
    const angle = ((wave-1)*137 + 360*i/count) * Math.PI/180;
    const x = Math.round(8*Math.sin(angle))+.5, z = Math.round(8*Math.cos(angle))+.5;
    return 'summon minecraft:'+spec.mob+' '+x+' 100 '+z+' {PersistenceRequired:1b,CanPickUpLoot:0b,IsImmuneToZombification:1b}';
  });
}

// Scores come from the game, never infer kills from entity disappearance or chat.
export function watchScores(client, player) {
  const score = { ready:null, deaths:null, kills:null, equipped:null };
  const listener = ({itemName,scoreName,value})=>{
    if (itemName !== player || !Number.isInteger(value)) return;
    if (scoreName==='mg_ready') score.ready=value;
    if (scoreName==='mg_death') score.deaths=value;
    if (scoreName==='mg_kills') score.kills=value;
    if (scoreName==='mg_kit') score.equipped=value;
  };
  client.on('scoreboard_score',listener);
  return {score, close:()=>client.off('scoreboard_score',listener)};
}

export class Challenge {
  constructor(arena, io) {
    this.arena=arena;
    this.io=io;
    this.b=arena.bot;
  }

  players() {
    return Object.keys(this.b.players).filter(validPlayer);
  }

  send(...lines) { this.arena.commands(...lines); }

  async run(spec, actor) {
    const {player:p,mob} = spec, human=p!==mg;
    const {rest}=validateRound(spec,this.players());
    const {score,close}=watchScores(this.b._client,p);
    let session, entered=false, started, spawned=0, wave=0, lastKill, kills=0, left=false;
    const leave = u=>{ if (u.username===p) left=true; };
    this.b.on('playerLeft',leave);
    const info = () => ({...spec, wave, kills:score.kills??0,
      waveSeconds:spawned ? Math.floor((Date.now()-spawned)/1000) : 0,
      seconds:started ? Math.floor((Date.now()-started)/1000) : 0});
    const check = () => {
      if (this.arena.error || this.arena.server.error) throw this.arena.error ?? this.arena.server.error;
      if (this.io.stop() || this.io.cancel()) return '取消';
      if (human && (left || !this.players().includes(p))) return '离线';
      if (score.deaths>0 || (!human && entered && this.arena.died)) return '阵亡';
      if (started && Date.now()-started>=1200000) return '时间到';
      if (started && Date.now()-lastKill>=120000) return '连续两分钟未击杀';
    };
    const finish = reason => ({...info(),reason,ended:Date.now(),ranked:!!started &&
      ['阵亡','时间到','连续两分钟未击杀'].includes(reason)});
    try {
      this.send('scoreboard objectives remove mg_ready','scoreboard objectives remove mg_death',
        'scoreboard objectives remove mg_kills','scoreboard objectives remove mg_kit',
        'scoreboard objectives add mg_ready trigger','scoreboard objectives setdisplay sidebar mg_ready',
        'scoreboard players set '+p+' mg_ready 0');
      if (human) {
        this.send('scoreboard players enable '+p+' mg_ready',
          'tellraw '+p+' '+JSON.stringify({text:'输入 /trigger mg_ready 确认参赛。将重置挑战背包和状态。',color:'yellow'}));
        const deadline=Date.now()+90000;
        while (score.ready!==1) {
          const end=check();
          if (end || Date.now()>deadline) return finish(end || '未确认');
          this.io.publish('ready',info());
          await sleep(200);
        }
      }
      const interrupted=check();
      if (interrupted) return finish(interrupted);
      this.arena.died=false;
      entered=true;
      this.send('execute as '+p+' run spectate',
        'kill @e[type=!minecraft:player,distance=0..48,x=0,y=100,z=0]',
        'fill -12 99 -12 12 99 12 minecraft:stone',
        'scoreboard objectives add mg_death deathCount',
        'scoreboard objectives add mg_kills minecraft.killed:minecraft.'+mob+' "击杀"',
        'scoreboard objectives add mg_kit dummy',
        'scoreboard objectives setdisplay list mg_death','scoreboard objectives setdisplay sidebar mg_kills',
        'scoreboard objectives setdisplay below_name mg_kit',
        'scoreboard players set '+p+' mg_death 0','scoreboard players set '+p+' mg_kills 0',
        ...kit(spec),
        'execute as '+p+' if entity @s[gamemode=adventure] if items entity @s weapon.mainhand minecraft:iron_sword if items entity @s weapon.offhand minecraft:shield if items entity @s hotbar.* minecraft:cooked_beef run scoreboard players set @s mg_kit 1');
      for(let n=3;n>0;n--) {
        this.io.publish('countdown',{...info(),countdown:n});
        this.send('title @a times 0 20 0','title @a title '+JSON.stringify({text:String(n)}));
        await sleep(1000);
        const end=check();
        if (end) return finish(end);
      }
      if (score.kills!==0 || score.deaths!==0 || score.equipped!==1)
        throw Error('未确认装备或计分板，请检查训练服日志');
      if (!human) {
        session=new CombatSession(this.b,{signal:new AbortController().signal,modern:true,adaptive:true,
          actor,mode:actor?'ml':'rule',allowClutch:false});
        await session.prepare();
        session.arenaTargets=new WeakSet();
      }
      this.send('title @a clear');
      started=lastKill=Date.now();
      let due=started, seen=false, updated=0;
      for (;;) {
        if (score.kills>kills) { kills=score.kills; lastKill=Date.now(); }
        const end=check();
        if (end) return finish(end);
        const now=Date.now();
        const enemies=Object.values(this.b.entities).filter(e=>e.name===mob && inside(e));
        for (const e of enemies) session?.arenaTargets.add(e);
        if (spawned && enemies.length) seen=true;
        if (spawned && !seen && now-spawned>5000) throw Error('未检测到刷怪，请检查挑战场');
        if (spawned && seen && !enemies.length) {
          spawned=0;
          due=now+rest*1000;
        }
        if (!spawned && now>=due) {
          this.send(tell('第 '+(++wave)+' 波 · 累计击杀 '+score.kills),...waveCommands(spec,wave));
          spawned=now;
          session?.beginWave();
          seen=false;
        }
        if (session) {
          try {
            const s=session.state();
            const choice=session.decide(s);
            if (actor && choice.fallback) throw Error('模型推理失败，成绩无效');
            await session.apply(s,choice.action);
          } catch(err) {
            if (this.arena.died || score.deaths>0) return finish('阵亡');
            throw err;
          }
        }
        if (now>=updated) {
          this.io.publish('playing',info());
          updated=now+500;
        }
        await sleep(Math.max(10,200-(Date.now()-now)));
      }
    } finally {
      close();
      this.b.off('playerLeft',leave);
      session?.close();
      this.send('scoreboard objectives remove mg_ready');
      if (entered) this.send('title @a clear','gamemode spectator '+p,'effect clear '+p,'clear '+p,
        'kill @e[type=!minecraft:player,distance=0..48,x=0,y=100,z=0]',
        'tp '+p+' 0.5 101 0.5');
    }
  }
}

function save(file, data) {
  fs.writeFileSync(file+'.tmp', JSON.stringify(data));
  fs.renameSync(file+'.tmp',file);
}
async function main(dir) {
  const server=new FabricServer(1,true);
  const arena=new FabricArena(server);
  const stop=()=>fs.existsSync(path.join(dir,'stop')) || process.ppid!==Number(process.env.MG_CENTER_PID);
  server.cancelled=stop;
  const command=path.join(dir,'play.json'), state=path.join(dir,'status.json');
  const records=path.join(dir,'../scores.json');
  let round, last, message;
  const io={
    stop,
    cancel:()=>fs.existsSync(path.join(dir,'cancel-'+round)),
    publish(phase,live) {
      save(state,{phase,round,live,last,message,players:game.players()});
    },
  };
  let game;
  try {
    await arena.start();
    game=new Challenge(arena,io);
    arena.commands('tp MGTrainer 0.5 101 0.5','gamemode spectator @a');
    while (!stop()) {
      if (server.error || arena.error) throw server.error ?? arena.error;
      io.publish('lobby');
      if (!fs.existsSync(command)) { await sleep(400); continue; }
      const spec=JSON.parse(fs.readFileSync(command));
      round=spec.round;
      message=undefined;
      io.publish('preparing',spec);
      fs.unlinkSync(command);
      try {
        validateRound(spec,game.players());
        const actor=spec.source==='rule' ? null : loadActor(path.join(dir,'../..',spec.source,'candidate.json'));
        if (actor && ![3,4,5].includes(actor.version)) throw Error('请使用 V3 至 V5.5 模型');
        last=await game.run(spec,actor);
        if (last.ranked) {
          const scores=fs.existsSync(records)?JSON.parse(fs.readFileSync(records)):[];
          save(records,[last,...scores].slice(0,200));
        }
        arena.commands(tell(last.player+' · '+last.reason+' · 击杀 '+last.kills+' · '+last.seconds+' 秒'));
      } catch(e) {
        console.error(e);
        message=e.message;
      }
      round=undefined;
    }
  } catch(e) {
    if (!stop()) throw e;
  } finally {
    try { await arena.close(); } finally { await server.close(); }
  }
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  main(path.resolve(process.argv[2])).catch(err=>{ console.error(err); process.exitCode=1; });
}
