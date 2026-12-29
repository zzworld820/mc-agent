// Dedicated vanilla-rules Fabric. No commands or files from outside this run.
import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {FabricArena,FabricServer} from './fabric.mjs';
import {createWorld,trackKills} from './wilderness.mjs';
import {CombatSession} from '../src/combat/session.js';
import {loadActor} from '../src/combat/model.js';
import {choose} from '../src/combat/tactics.js';
import {Vec3} from 'vec3';

const dir=path.resolve(process.argv[2]);
const file=name=>path.join(dir,name);
const read=name=>JSON.parse(fs.readFileSync(file(name)));
function write(name,data){
  fs.writeFileSync(file(name+'.tmp'),JSON.stringify(data),{mode:0o600});
  fs.renameSync(file(name+'.tmp'),file(name));
}
const start=read('scene.json'),exam=!!start.exam;
const server=new FabricServer();
Object.assign(server,{privateHome:file('server')+'/',privatePort:exam?25580:25579,host:'127.0.0.1',remote:false});
const arena=new FabricArena(server),player=arena.username;
const send=(...args)=>arena.commands(...args);
const state={address:'127.0.0.1:'+server.privatePort};
function publish(patch){
  Object.assign(state,patch,{at:Date.now()/1000});
  write('state.json',state);
}
let cancel=false;
process.on('SIGTERM',()=>{cancel=true;});
const stop=()=>cancel || fs.existsSync(file('stop')) || !!(state.until && Date.now()/1000>=state.until);
server.cancelled=stop;
const spectators=()=>Object.keys(arena.bot.players).filter(n=>n!==player && /^[a-zA-Z0-9_]{1,16}$/.test(n));
const mobs={zombie:['zombie'],skeleton:['skeleton'],creeper:['creeper'],mixed:['zombie','skeleton','creeper']};
const equipment=['iron_sword','iron_axe','bow','crossbow','iron_pickaxe','dirt 16','arrow 24','bread 5','water_bucket'];
const armors=['head','chest','legs','feet'].map((slot,i)=>[slot,'iron_'+['helmet','chestplate','leggings','boots'][i]]);
const region={};
let world,kills=0,lastCamera='',removeTracker;
const outputs=[];
server.onLine=line=>{
  outputs.push(line);
  if(outputs.length>60)outputs.shift();
  if(/biome|located|cloned|spectat|Unknown|Incorrect|not loaded|failed/i.test(line))console.error(line);
};

async function locate(name) {
  outputs.length=0;
  send('execute at '+player+' run locate biome minecraft:'+name);
  const until=Date.now()+22000;
  while(Date.now()<until&&!stop()){
    for(const line of outputs){
      const m=line.match(/(?:biome|minecraft:).*?\[(-?\d+), (?:~|-?\d+), (-?\d+)\]/i);
      if(m)return [+m[1],+m[2]];
      if(/could not find|not found/i.test(line))return null;
    }
    await sleep(100);
  }
  return null;
}

async function arrive(x,z){
  const b=arena.bot;
  send('gamemode spectator '+player,'tp '+player+' '+x+' 140 '+z);
  await arena.until(()=>Math.abs(b.entity.position.x-x)<2&&Math.abs(b.entity.position.z-z)<2&&!!b.blockAt(new Vec3(x,60,z)),'地形加载超时',45000);
  await sleep(550);
}
const block=(x,y,z)=>arena.bot.blockAt(new Vec3(x,y,z),false);
function surface(x,z){
  for(let y=200;y>32;y--){
    const b=block(x,y,z);
    if(!b)return null;
    if(b.name==='water'||b.name==='lava')return {x,y,z,liquid:b.name};
    if(b.boundingBox!=='block'||/leaves|_log|bamboo|mushroom|cactus/.test(b.name))continue;
    if([1,2].every(n=>block(x,y+n,z)?.boundingBox==='empty')) return {x,y:y+1,z};
    return null;
  }
  return null;
}

function survey(x,z,kind){
  const choices=[],water=[];
  let trees=0;
  for(let dx=-16;dx<=16;dx+=2) for(let dz=-16;dz<=16;dz+=2){
    const v=surface(x+dx,z+dz);
    if(!v)continue;
    if(v.liquid==='water')water.push(v);
    if(!v.liquid){
      choices.push(v);
      for(let i=2;i<11;i++)if(/leaves|_log/.test(block(v.x,v.y+i,v.z)?.name||'')){trees++;break;}
    }
  }
  const distance=(a,b)=>Math.hypot(a.x-b.x,a.z-b.z);
  choices.sort((a,b)=>distance(a,{x,z})-distance(b,{x,z}));
  for(const origin of choices){
    const ring=choices.filter(p=>distance(origin,p)>=5&&distance(origin,p)<=9&&Math.abs(p.y-origin.y)<=3);
    const around=choices.filter(p=>distance(origin,p)<10);
    const relief=Math.max(...around.map(p=>p.y))-Math.min(...around.map(p=>p.y));
    const river=water.some(p=>distance(origin,p)<=6);
    if((kind==='river'&&!river)||(kind==='hill'&&relief<3)||(kind==='forest'&&trees<4))continue;
    const spawn=[];
    for(const p of ring)if(spawn.every(q=>distance(p,q)>=4)&&spawn.length<3)spawn.push(p);
    if(spawn.length<3)continue;
    return {origin,spawn,relief,trees,river,terrain:[trees>=4?'林地':'开阔地',river?'近水':'',relief>=3?'山坡':'', '高差 '+relief+' 格'].filter(Boolean).join(' · ')};
  }
}

async function site(kind) {
  if(kind==='arena')return {origin:{x:0,y:100,z:0},spawn:[{x:6,y:100,z:0},{x:-6,y:100,z:0},{x:0,y:100,z:-6}],terrain:'平地竞技场'};
  const b=arena.bot;
  const p=b.entity.position.floored();
  let target=[p.x,p.z];
  const wanted={forest:'forest',hill:'windswept_hills',river:'river'}[kind];
  if(wanted){
    publish({message:'正在搜索指定地形'});
    const coords=await locate(wanted);
    if(coords)target=coords;
  }
  for(const [dx,dz] of [[0,0],[24,0],[-24,0],[0,24],[0,-24],[64,64]]){
    await arrive(target[0]+dx,target[1]+dz);
    const found=survey(target[0]+dx,target[1]+dz,kind);
    if(found)return found;
  }
  throw Error('未找到符合条件的指定地形与安全出生点 · '+kind);
}

function pos(p){return [p.x+.5,p.y,p.z+.5].join(' ');}
async function clone(save){
  const {x,y,z}=region.origin;
  const from=y-8,store=y<180?y+76:y-64;
  const src=save?from:store,dst=save?store:from;
  outputs.length=0;
  send('clone '+[x-15,src,z-15,x+15,src+23,z+15,x-15,dst,z-15].join(' ')+' replace force');
  await arena.until(()=>outputs.some(s=>/cloned|blocks copied|copied .*blocks/i.test(s)),'地形快照未获服务器确认',5000);
}
async function open(){
  if(start.world!=='arena'){
    world=createWorld(server.privateHome);
    server.world=world.name;
    server.seed=start.seed;
  }
  publish({message:'准备独立场地中'});
  await arena.start();
  send('gamemode creative '+player,'gamerule minecraft:advance_weather false','weather clear',
    'gamerule minecraft:random_tick_speed 0','gamerule minecraft:immediate_respawn true',
    'gamerule minecraft:spectators_generate_chunks false','gamerule minecraft:spawn_mobs false',
    'scoreboard objectives add mg_wild minecraft.custom:minecraft.mob_kills','scoreboard objectives setdisplay sidebar mg_wild');
  removeTracker=trackKills(arena.bot._client,player,value=>{kills=value;});
  // Allow the trainer to load a location returned by the biome search.
  send('gamerule minecraft:spectators_generate_chunks true');
  Object.assign(region,await site(start.world));
  const {x,y,z}=region.origin;
  send('forceload add '+[x-16,z-16,x+16,z+16].join(' '),
    'setworldspawn '+x+' '+y+' '+z,'spawnpoint '+player+' '+x+' '+y+' '+z,
    'gamemode creative '+player,'tp '+player+' '+pos(region.origin)+' 0 0',
    'gamerule minecraft:spectators_generate_chunks false');
  if(start.world==='arena')send('fill -12 99 -12 12 99 12 stone','fill -12 100 -12 12 104 12 air');
  await sleep(1000);
  await clone(true);
  publish({message:'场地已就绪，请以旁观者身份连接',terrain:region.terrain,ready:true,seed:start.seed});
}

function camera(force=false){
  if(exam)return;
  const mode=read('view.json').camera;
  const viewers=spectators();
  const signature=mode+' '+viewers.join(',');
  if(force||lastCamera!==signature) {
    for(const name of viewers){
      send('gamemode spectator '+name,'execute as '+name+' run spectate','tp '+name+' '+player);
      if(mode==='first')send('spectate '+player+' '+name);
    }
    lastCamera=signature;
  }
  if(mode==='follow')for(const name of viewers)
    send('execute at '+player+' run tp '+name+' ~4 ~4 ~4 facing entity '+player+' eyes');
}
async function reset(mob){
  const b=arena.bot;
  arena.session?.close();
  await arena.until(()=>b.isAlive&&b.health>0,'训练角色未重生',18000);
  b.clearControlStates();
  b.setQuickBarSlot(0);
  send('gamemode creative '+player,'kill @e[type=!minecraft:player]',
    'clear '+player,'effect clear '+player,'tp '+player+' '+pos(region.origin)+' 0 0',
    'time set '+(start.world==='night'?'midnight':'night'),'weather clear',
    'effect give '+player+' instant_health 1 8 true','effect give '+player+' saturation 1 10 true',
    'item replace entity '+player+' hotbar.0 with minecraft:iron_sword',
    'item replace entity '+player+' weapon.offhand with minecraft:shield',
    ...equipment.slice(1).map(item=>'give '+player+' minecraft:'+item),
    ...armors.map(([slot,item])=>'item replace entity '+player+' armor.'+slot+' with minecraft:'+item),
    'scoreboard players set '+player+' mg_wild 0');
  await clone(false);
  await arena.until(()=>b.health===20&&b.food===20&&b.heldItem?.name==='iron_sword'&&b.inventory.slots[45]?.name==='shield',
                    '装备或状态重置失败');
  await sleep(1100);
  const ses=arena.session=new CombatSession(b,{signal:new AbortController().signal,modern:true,mode:'ml',
    version:5,adaptive:true,allowClutch:false,goal:'kill'});
  if(ses.field){
    ses.field.entries=[];ses.field.error=null;
    ses.field.arenaSite=v=>['stone','dirt','grass_block'].includes(v.name);
  }
  await ses.prepare();
  arena.elapsed=0;
  arena.died=false;
  kills=0;
  const group=mobs[mob];
  const commands=group.map((name,i)=>{
    const extra=name==='skeleton'?',equipment:{mainhand:{id:"minecraft:bow",count:1}}':'';
    return 'summon minecraft:'+name+' '+pos(region.spawn[i])+' {PersistenceRequired:1b,CanPickUpLoot:0b'+extra+'}';
  });
  send(...commands,'gamemode survival '+player);
  const targets=()=>Object.values(b.entities).filter(e=>e.isValid&&group.includes(e.name));
  await arena.until(()=>b.game.gameMode==='survival'&&group.every(k=>targets().some(e=>e.name===k)),'怪物生成失败');
  ses.arenaTargets=new WeakSet(targets());
  ses.beginWave();
  arena.state=ses.state();
  camera(true);
}

async function battle(actor,meta,mob,id){
  actor.reset();
  publish({message:exam?'原版实战验收':'正在还原同一场地',size:meta.size,steps:meta.steps,
           snapshot:meta.at,existing:meta.existing,mob,hp:null});
  await reset(mob);
  const b=arena.bot,started=performance.now();
  let damage=0,stuck=0,still=0,ms=0,previous=b.entity.position.clone(),ticks=0;
  const initial={seed:start.seed,world:start.world,terrain:region.terrain,origin:region.origin,spawn:region.spawn,
    mob,monsters:mobs[mob],kit:[...equipment,'shield',...armors.map(a=>a[1])],weather:'clear',time:start.world==='night'?'midnight':'night'};
  const limit=start.limit??(start.world==='night'?45:30);
  let result='超时';
  while(!stop()&&(performance.now()-started)/1000<limit){
    if(!exam && read('scene.json').id!==id){result='切换';break;}
    const before=arena.state.hp;
    const t=performance.now();
    // Inference errors are visible and fatal. Never turn into a rule-based contestant.
    const pick=choose(arena.state,'ml',actor,Infinity);
    ms+=performance.now()-t;
    if(pick.fallback)throw Error('推理失败 · '+pick.fallback);
    const cur=await arena.play(pick.action);
    ticks++;
    damage+=Math.max(0,before-cur.hp);
    const moving=/forward|back|left|right|sprint|jump/.test(pick.action);
    if(moving&&b.entity.position.distanceTo(previous)<.1)still++;
    else still=0;
    if(still>=10)stuck++;
    previous=b.entity.position.clone();
    if(ticks%3===1){
      camera();
      publish({message:exam?'原版实战验收':'正在观摩 · '+spectators().length+' 人',hp:cur.hp,kills,action:pick.action,ticks});
    }
    if(arena.died||cur.hp<=0){result='阵亡';break;}
    if(kills>=mobs[mob].length){result='胜利';break;}
    if(Math.abs(previous.x-region.origin.x)>13||Math.abs(previous.z-region.origin.z)>13||Math.abs(previous.y-region.origin.y)>6){
      result='出界';break;
    }
    if(ticks>10&&!cur.foes.length&&!Object.values(b.entities).some(e=>e.isValid&&mobs[mob].includes(e.name))){
      result='未确认击杀';break;
    }
  }
  const seconds=(performance.now()-started)/1000;
  arena.session.close();
  const row={...initial,size:meta.size,version:meta.kind,sha:meta.sha,steps:meta.steps,kills,
    hp:arena.state.hp,damage,stuck,seconds,ticks,latency:ticks?ms/ticks:null,result,win:result==='胜利'};
  publish({result:meta.size+' · '+result+' · '+kills+' 击杀',hp:row.hp});
  console.log('RESULT '+JSON.stringify(row));
  return row;
}

async function run(){
  await open();
  if(!exam){
    const timeout=Date.now()+(start.entryTimeout??180)*1000;
    while(!stop()&&!spectators().length){
      if(Date.now()>timeout){publish({message:'无人入场，观摩自动结束'});return;}
      if(arena.error||server.error)throw arena.error??server.error;
      await sleep(300);
    }
    if(stop())return;
    publish({until:Date.now()/1000+(start.duration??600),message:'已入场，准备对局'});
  }
  let round=0,current,actors=[];
  const rows=[];
  while(!stop()){
    const scene=read('scene.json');
    if(!current||current.id!==scene.id){
      current=scene;round=0;
      actors=scene.actors.map(meta=>{
        if(!/^(XL|XXL|3XL)(-(best|final))?\.json$/.test(meta.file))throw Error('快照路径无效');
        const actor=loadActor(file(meta.file));
        if(actor.arch!==meta.arch)throw Error('权重架构不匹配');
        return {meta,actor};
      });
    }
    const mob=scene.mob==='auto'?Object.keys(mobs)[round%4]:scene.mob;
    for(const {actor,meta} of actors){
      if(stop()||read('scene.json').id!==scene.id)break;
      const row=await battle(actor,meta,mob,scene.id);
      rows.push(row);
      if(exam)write('results.json',rows);
      if(!exam)await sleep(850);
    }
    if(exam)return;
    round++;
  }
  publish({message:'观摩时间结束，已关服'});
}

try{
  await run();
}catch(error){
  if(!stop()){
    console.error(error);
    publish({error:error.message,message:'场地不可用 · '+error.message});
    process.exitCode=1;
  }
}finally{
  removeTracker?.();
  await arena.close().catch(console.error);
  await server.close();
  if(world)world.dispose();
}
