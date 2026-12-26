import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { world } from './support/world.js';
import { createActionRegistry } from '../src/actions/index.js';
import { eatFood, isEating } from '../src/actions/food.js';
import { itemActions } from '../src/actions/items.js';
import { setupSurvival } from '../src/behaviors/survival.js';
import { smelt, collectFurnace, describeFurnaceJobs, clearFurnaceJobs } from '../src/autonomy/skills/smelt.js';
import { describeEquipment } from '../src/actions/perception.js';

function injuredBot() {
  const {bot,inventory}=world();
  Object.assign(bot,{health:6,food:17,_client:new EventEmitter()});
  const events=new EventEmitter();
  bot.on=events.on.bind(events);
  bot.emit=events.emit.bind(events);
  delete inventory.bread;
  inventory.golden_carrot=64;
  bot.consume=async()=>{
    assert.equal(bot.heldItem.name,'golden_carrot');
    inventory.golden_carrot--;
    bot.food=20;
    bot.emit('health');
  };
  return {bot,inventory};
}

test('自动补吃未赶上 health 的食物，Web 同时点进食只吃一次',async t=>{
  const {bot,inventory}=injuredBot();
  const registry=createActionRegistry({});
  assert.ok(registry.toolDefinitions.some(t=>t.function.name==='eat_food'));
  assert.ok(registry.listActions().some(a=>a.name==='eat_food'));
  let now=1000;
  t.mock.method(Date,'now',()=>now);
  setupSurvival(bot,{tasks:{current:null},allowCombat:false});
  inventory.golden_carrot=0;
  bot.emit('health');
  await new Promise(resolve=>setImmediate(resolve));
  inventory.golden_carrot=64;
  now+=1100;
  bot.emit('physicsTick');
  assert.equal(isEating(bot),true);
  const result=await itemActions.find(a=>a.name==='eat_food').run({bot},{item:'golden_carrot'});
  assert.equal(result.food,20);
  assert.equal(result.health,6);
  assert.equal(result.eaten,1);
  assert.equal(inventory.golden_carrot,63);
  assert.equal(isEating(bot),false);
  assert.equal((await eatFood(bot)).eaten,0);
  assert.equal(inventory.golden_carrot,63);
});

test('换手、挖掘和开箱时暂停，手空出来再吃',async t=>{
  const {bot,inventory}=injuredBot();
  setupSurvival(bot,{tasks:{current:null},allowCombat:false});
  for (const field of ['targetDigBlock','usingHeldItem','currentWindow']) {
    bot[field]=true;
    bot.emit('health');
    await assert.rejects(eatFood(bot),{reason:'HAND_BUSY'});
    bot[field]=null;
  }
  bot.emit('physicsTick');
  await eatFood(bot);
  assert.equal(inventory.golden_carrot,63);
});

test('使用食物后未收到饱食度增加，不能报进食成功',async()=>{
  const {bot}=injuredBot();
  bot.consume=async()=>{};
  await assert.rejects(eatFood(bot),{reason:'EAT_UNCONFIRMED'});
  assert.equal(isEating(bot),false);
});

test('危险食物、非食物和鱼桶不能用作口粮',async()=>{
  const {bot,inventory}=injuredBot();
  inventory.golden_carrot=0;
  for (const name of ['dirt','chicken','pufferfish_bucket','rotten_flesh']) {
    inventory[name]=1;
    await assert.rejects(eatFood(bot,name),{reason:'UNSAFE_FOOD'});
  }
  await assert.rejects(eatFood(bot),{reason:'NO_FOOD'});
});

import { huntFood, foodSource, cookAtHome } from '../src/autonomy/skills/hunt.js';
function huntingWorld() {
  const w=world();
  const {bot,home}=w;
  const events=new EventEmitter();
  bot.on=events.on.bind(events);
  bot.removeListener=events.removeListener.bind(events);
  bot.emit=events.emit.bind(events);
  bot.time={timeOfDay:1000};
  bot.entities={1:{name:'cow',id:1,isValid:true,position:home.doorPos.offset(0,0,6)}};
  const calls=[];
  const services={home,async advise(ctx,phase){calls.push(phase);return {go:true,cook:false};},
    async leave(){calls.push('leave');},async returnHome(){calls.push('home');},
    async collect(){calls.push('collect');w.inventory.beef=3;}};
  return {...w,calls,services};
}
test('采猎预检不移动，白天采猎后先回家再问加工意见',async()=>{
  const {ctx,services,calls,home}=huntingWorld();
  assert.equal(foodSource(home).name,'wild');
  const preview=await huntFood(ctx,{dry_run:true},services);
  assert.equal(preview.allowed,true);
  assert.deepEqual(calls,['before']);
  const r=await huntFood(ctx,{count:2},services);
  assert.equal(r.received,3);
  assert.deepEqual(calls,['before','before','leave','collect','home','after']);
  assert.equal(r.returned,true);
  await assert.rejects(cookAtHome(ctx,home,{}),{reason:'NO_FURNACE'});
});
test('夜间、低血量禁止出发，追猎时天黑立即停止并返家',async()=>{
  const {ctx,services,calls,bot}=huntingWorld();
  bot.time.timeOfDay=13000;
  await assert.rejects(huntFood(ctx,{},services),{reason:'DUSK'});
  bot.time.timeOfDay=300;
  bot.health=5;
  await assert.rejects(huntFood(ctx,{},services),{reason:'LOW_HEALTH'});
  bot.health=20;
  services.collect=async()=>{bot.time.timeOfDay=13000;bot.emit('physicsTick');};
  await assert.rejects(huntFood(ctx,{},services),{reason:'DUSK'});
  assert.deepEqual(calls,['before','leave','home']);
});
test('采猎受战斗开关限制，模型建议不能绕过本地硬条件',async()=>{
  const registry=createActionRegistry({allowSkills:true,allowCombat:false});
  assert.ok(!registry.toolDefinitions.some(t=>t.function.name==='hunt_food'));
  registry.setOptions({allowCombat:true});
  assert.ok(registry.toolDefinitions.some(t=>t.function.name==='hunt_food'));
  const {ctx,services,calls,bot}=huntingWorld();
  services.advise=async()=>{bot.health=5;return {go:true};};
  await assert.rejects(huntFood(ctx,{},services),{reason:'LOW_HEALTH'});
  assert.deepEqual(calls,[]);
});

test('加工只用家中空炉和背包燃料，已有物品不覆盖',async()=>{
  const {ctx,bot,inventory,home,set}=huntingWorld();
  const p=home.slots.furnace[0];
  const pos=home.insidePos.offset(p.x-home.insidePos.x,0,p.z-home.insidePos.z);
  set(pos,'furnace');
  inventory.beef=2;
  inventory.coal=1;
  let output=null,occupied=true;
  bot.openFurnace=async()=>({
    outputItem:()=>output,inputItem:()=>occupied?{name:'iron_ore'}:null,fuelItem:()=>null,
    putFuel(type,meta,n){assert.equal(type,bot.registry.itemsByName.coal.id);inventory.coal-=n;},
    putInput(type,meta,n){inventory.beef-=n;output={name:'cooked_beef',count:n};},
    takeOutput(){inventory.cooked_beef=output.count;output=null;},close(){}
  });
  ctx.wait=async()=>{};
  await assert.rejects(cookAtHome(ctx,home,{}),/熔炉有物品/);
  assert.equal(inventory.coal,1);
  occupied=false;
  assert.equal(await cookAtHome(ctx,home,{}),2);
  assert.equal(inventory.cooked_beef,2);
  assert.equal(inventory.coal,0);
});

test('出发和回家各一次 high，模型只能给建议',async t=>{
  const {config}=await import('../src/config.js');
  const original=config.llm;
  config.llm={baseUrl:'https://api.deepseek.com',model:'deepseek-flash',apiKey:'fixture',timeoutMs:1000};
  t.after(()=>{config.llm=original;});
  const calls=[];
  t.mock.method(globalThis,'fetch',async(_,opts)=>{
    const request=JSON.parse(opts.body);
    calls.push(request);
    return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify(calls.length===1?{go:true,weapon:'iron_sword'}:{cook:false})}}]});
  });
  const {ctx,services}=huntingWorld();
  delete services.advise;
  await huntFood(ctx,{count:2},services);
  assert.deepEqual(calls.map(c=>c.reasoning_effort),['high','high']);
  assert.ok(calls.every(c=>!c.tools));
  assert.equal(JSON.parse(calls[1].messages[1].content).received,3);
});

test('范围内没有猎物时直接短路返回 NO_PREY，不调用模型',async()=>{
  const {ctx,bot,services,calls}=huntingWorld();
  bot.entities={};
  await assert.rejects(huntFood(ctx,{},services),{reason:'NO_PREY'});
  assert.deepEqual(calls,[]);
});

test('单只猎物不可达/超时自动换下一只，最多换 3 次；遇危险立刻撤退',async()=>{
  // 1. 第 1 只羊寻路超时 → 自动换第 2 只牛成功采猎
  {
    const w=huntingWorld();
    const {ctx,bot,home,services,inventory}=w;
    bot.entities={
      1:{name:'sheep',id:1,isValid:true,position:home.doorPos.offset(0,0,5)},
      2:{name:'cow',id:2,isValid:true,position:home.doorPos.offset(0,0,8)},
    };
    const seen=[];
    services.collect=async(_c,_h,target)=>{
      seen.push(target.id);
      if (target.id===1) throw new Error('走了 10 秒还没到，放弃了');
      inventory.beef=(inventory.beef??0)+3;
    };
    const r=await huntFood(ctx,{count:2},services);
    assert.deepEqual(seen,[1,2]);
    assert.equal(r.status,'success');
    assert.equal(r.received,3);
  }

  // 2. 最多换 3 次目标（共尝试 4 只），第 4 只再失败则停止并安全返家
  {
    const w=huntingWorld();
    const {ctx,bot,home,services,calls}=w;
    bot.entities={
      1:{name:'sheep',id:1,isValid:true,position:home.doorPos.offset(0,0,4)},
      2:{name:'sheep',id:2,isValid:true,position:home.doorPos.offset(0,0,5)},
      3:{name:'sheep',id:3,isValid:true,position:home.doorPos.offset(0,0,6)},
      4:{name:'sheep',id:4,isValid:true,position:home.doorPos.offset(0,0,7)},
      5:{name:'cow',id:5,isValid:true,position:home.doorPos.offset(0,0,8)},
    };
    const seen=[];
    services.collect=async(_c,_h,target)=>{
      seen.push(target.id);
      throw new Error('走了 10 秒还没到，放弃了');
    };
    await assert.rejects(huntFood(ctx,{count:2},services),/走了 10 秒还没到/);
    assert.deepEqual(seen,[1,2,3,4]);
    assert.ok(calls.includes('home'));
  }

  // 3. 遇到危险（HOSTILE_NEARBY）绝不换目标，立刻撤退返家
  {
    const w=huntingWorld();
    const {ctx,bot,home,services,calls}=w;
    bot.entities={
      1:{name:'sheep',id:1,isValid:true,position:home.doorPos.offset(0,0,5)},
      2:{name:'cow',id:2,isValid:true,position:home.doorPos.offset(0,0,8)},
    };
    const seen=[];
    services.collect=async(_c,_h,target)=>{
      seen.push(target.id);
      const err=new Error('附近有 creeper');
      err.reason='HOSTILE_NEARBY';
      throw err;
    };
    await assert.rejects(huntFood(ctx,{count:2},services),{reason:'HOSTILE_NEARBY'});
    assert.deepEqual(seen,[1]);
    assert.ok(calls.includes('home'));
  }
});

test('异步熔炉一次性投料立刻返回并登记状态栏，烧好后由 collectFurnace 一次全取',async()=>{
  clearFurnaceJobs();
  const {ctx,bot,inventory,home,set}=world();
  const p=home.slots.furnace[0];
  const fPos=home.insidePos.offset(p.x-home.insidePos.x,0,p.z-home.insidePos.z);
  set(fPos,'furnace');
  bot.findBlock=()=>bot.blockAt(fPos);
  inventory.raw_iron=23;
  inventory.coal=5;
  let inSlot=null, outSlot=null;
  bot.openFurnace=async()=>({
    outputItem:()=>outSlot,
    inputItem:()=>inSlot,
    fuelItem:()=>null,
    async putFuel(type,meta,n){ assert.equal(n,3); inventory.coal-=n; },
    async putInput(type,meta,n){ assert.equal(n,23); inventory.raw_iron-=n; inSlot={name:'raw_iron',count:n}; },
    async takeOutput(){ inventory.iron_ingot=(inventory.iron_ingot??0)+outSlot.count; outSlot=null; },
    close(){},
  });

  const res=await smelt(ctx,'iron_ingot',23,null,{wait:false,owner:'zz'});
  assert.equal(res.async,true);
  assert.equal(res.count,23);
  assert.equal(inventory.raw_iron,0);
  assert.equal(inventory.coal,2);
  assert.match(describeFurnaceJobs(),/iron_ingot x23/);

  // 模拟全部烧完，调 collectFurnace 一次全取并清空状态
  inSlot=null;
  outSlot={name:'iron_ingot',count:23};
  const msg=await collectFurnace(ctx,{owner:'zz'});
  assert.match(msg,/iron_ingot x23/);
  assert.equal(inventory.iron_ingot,23);
  assert.equal(describeFurnaceJobs(),'');
  clearFurnaceJobs();
});

test('水中空闲本能层自动按住跳跃踩水防溺死，上岸后松手，且装备栏汇报已穿戴铁甲与盾牌',()=>{
  const {bot,set}=world();
  const events=new EventEmitter();
  bot.on=events.on.bind(events);
  bot.emit=events.emit.bind(events);
  bot._client=new EventEmitter();
  let jumpState=false;
  bot.setControlState=(k,v)=>{ if (k==='jump') jumpState=v; };
  setupSurvival(bot,{tasks:{current:null},allowCombat:false});

  // 掉进水里空闲思考时，本能层立刻按住 jump 浮水换气
  const waterPos=bot.entity.position.floored();
  set(waterPos,'water');
  bot.entity.isInWater=true;
  events.emit('physicsTick');
  assert.equal(jumpState,true,'水中空闲必须本能踩水上浮防溺水');

  // 回到陆地后自动松开 jump
  set(waterPos,'air');
  bot.entity.isInWater=false;
  const origNow=Date.now;
  Date.now=()=>origNow()+300;
  try { events.emit('physicsTick'); } finally { Date.now=origNow; }
  assert.equal(jumpState,false,'离开水域应松开跳跃键');

  // 验证装备栏汇总已穿戴盔甲和副手盾牌
  bot.inventory.slots[5]={name:'iron_helmet'};
  bot.inventory.slots[6]={name:'iron_chestplate'};
  bot.inventory.slots[8]={name:'iron_boots'};
  bot.inventory.slots[45]={name:'shield'};
  const eq=describeEquipment(bot);
  assert.match(eq,/胸甲=iron_chestplate/);
  assert.match(eq,/副手：shield/);
});
