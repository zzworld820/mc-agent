import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import Registry from 'prismarine-registry';
import Chunk from 'prismarine-chunk';
import World from 'prismarine-world';
import { readFileSync } from 'node:fs';
import { createTaskManager } from '../src/actions/taskManager.js';
import { createActionRegistry } from '../src/actions/index.js';
import { fail } from '../src/actions/result.js';
import { splitVeins, scanOre, scanGround } from '../src/autonomy/mining/survey.js';
import { boxNearCave, boxRisk, checkDig, clearUnreachableBoxes, isBoxUnreachable, markBoxUnreachable, planPath } from '../src/autonomy/mining/plan.js';
import { formatInventoryItems } from '../src/actions/perception.js';
import { supplies, requireSupplies, checkFloor, excavateLayer, hasIronGear, passage } from '../src/autonomy/mining/work.js';
import { feedbackHint } from '../src/chat/effort.js';
import { mineUntil } from '../src/autonomy/skills/mine.js';
import { world } from './support/world.js';

const registry=Registry('1.21.11');
const start=new Vec3(0,30,0);
const stone={name:'stone',boundingBox:'block'};
const air={name:'air',boundingBox:'empty'};

test('真实区块：负坐标、负 Y 的深层钻石与普通钻石合并',async()=>{
  const world=new (World('1.21.11'))().sync;
  const p=new Vec3(-2,-32,-3);
  world.setColumn(-1,-1,new (Chunk(registry))());
  world.setBlockStateId(p,registry.blocksByName.deepslate_diamond_ore.defaultState);
  world.setBlockStateId(p.offset(0,1,0),registry.blocksByName.diamond_ore.defaultState);
  const report=await scanOre({bot:{world,registry,game:{minY:-64}}},'diamond',16,p);
  assert.equal(report.boxes[0].count,2);
  assert.equal(report.boxes.length,1);
});

test('跨三轴分片（上限 16 格），负坐标不重复、不丢矿、不保留空片',()=>{
  const points=[];
  for (let i=0;i<20;i++) points.push(start.offset(i-9,0,0));
  for (let i=1;i<=18;i++) points.push(start.offset(-9,i,0),start.offset(-9,0,i));
  const boxes=splitVeins([...points,points[0]]);
  assert.equal(boxes.length,4);
  assert.equal(boxes.reduce((sum,b)=>sum+b.count,0),points.length);
  assert.ok(boxes.every(b=>b.size.every(d=>d<=16) && b.count));
});

test('路径优先直行，遇水绕行，封死则无路',()=>{
  const end=start.offset(9,0,0);
  assert.equal(planPath(()=>stone,start,end).length,10);
  const risk=start.offset(4,0,0);
  const path=planPath(p=>p.equals(risk)?{name:'water'}:stone,start,end);
  assert.ok(path.length>10 && path.every(n=>n.pos.distanceTo(risk)>1));
  assert.equal(planPath(p=>p.x===1?null:stone,start,end,{maxNodes:80}),null);
});

test('外围两格岩浆、挖前水淹、未加载及重力方块明确失败',()=>{
  const box=splitVeins([start])[0];
  assert.equal(boxRisk(p=>p.equals(start.offset(2,0,0))?{name:'lava'}:stone,box).reason,'LAVA_DETECTED');
  assert.equal(boxRisk(p=>p.x>0?air:stone,box).reason,'CAVITY');
  for(const [b,reason] of [[null,'UNLOADED'],[{name:'gravel'},'UNSTABLE_BLOCK'],[{name:'water'},'WATER_DETECTED'],[{name:'slab',getProperties:()=>({waterlogged:true})},'WATER_DETECTED']]){
    assert.throws(()=>checkDig(p=>p.equals(start.offset(0,1,0))?b:stone,start),{reason});
  }
  assert.throws(()=>checkDig(()=>({name:'chest'}),start),{reason:'PROTECTED_BLOCK'});
});

test('地质扫描覆盖 336 格，深坑不跨越',async()=>{
  const bot={blockAt:p=>p.y<start.y-1?air:stone};
  const survey=scanGround(bot,{origin:start,footprint:{width:5,depth:6}},{strict:true});
  assert.equal(survey.checked,336);
  assert.equal(survey.first.reason,'CAVITY');
  await assert.rejects(checkFloor({bot},start.offset(0,-1,0)),{reason:'CAVITY'});
});

test('梯子数量、工具等级和耐久不足阻止施工，火把为可选',()=>{
  const bot={registry,health:20,food:20,inventory:{items:()=>[{name:'ladder',count:3},{name:'stone_pickaxe',durabilityUsed:127,count:1}],emptySlotCount:()=>8}};
  const required={ladder:8,torch:2,iron_uses:1,pick_uses:6};
  const r=supplies(bot,required);
  assert.deepEqual(r.missing,{ladder:5,iron_uses:1,pick_uses:2});
  assert.equal(r.optional_torches,2);
  assert.throws(()=>requireSupplies(bot,required),{reason:'INSUFFICIENT_LADDER'});
  assert.doesNotThrow(()=>requireSupplies(bot,{torch:2}));
});

test('饱食度与血量健康时食物为可选，偏低时食物为硬性条件',()=>{
  const bot={registry,health:20,food:20,inventory:{items:()=>[],emptySlotCount:()=>8}};
  const healthy=supplies(bot,{food:1});
  assert.deepEqual(healthy.missing,{});
  assert.equal(healthy.optional_food,1);
  assert.doesNotThrow(()=>requireSupplies(bot,{food:1}));

  bot.food=13;
  assert.throws(()=>requireSupplies(bot,{food:1}),{reason:'INSUFFICIENT_FOOD'});

  bot.food=20;
  bot.health=15;
  assert.throws(()=>requireSupplies(bot,{food:1}),{reason:'INSUFFICIENT_FOOD'});
});

test('任务失败和部分完成的结构化数据与历史一致，取消不触发自动续做',async()=>{
  const tasks=createTaskManager();
  const events=[];
  tasks.onFinish(o=>events.push(o.feedback));
  const t=tasks.start({skill:'mine_resource',label:'采煤'},async({details})=>{
    details.progress={target:8,collected:3};
    fail('INSUFFICIENT_LADDER','缺少梯子',{partial:true,can_resume:true,required:{ladder:5},available:{ladder:0}});
  });
  await t.finished;
  assert.deepEqual(events[0],tasks.getHistory()[0].feedback);
  assert.equal(events[0].status,'partial');
  assert.equal(events[0].progress.collected,3);
  assert.equal(events[0].reason,'INSUFFICIENT_LADDER');
  const failed=tasks.start({skill:'build_shelter',label:'建屋'},async()=>{throw new Error('未知施工错误原文');});
  await failed.finished;
  assert.equal(failed.feedback.reason,'EXECUTION_FAILED');
  assert.equal(failed.feedback.message,'未知施工错误原文');
  const cancel=tasks.start({label:'测试'},async()=>assert.fail('已取消，不应执行'));
  tasks.cancel('手动停止');
  await cancel.finished;
  assert.equal(cancel.feedback.status,'cancelled');
  assert.equal(events.length,2);
});

test('Web 技能、LLM 开关、脚本语法与离线错误',async()=>{
  const registry=createActionRegistry({allowSkills:true,allowDig:false});
  const names=()=>registry.toolDefinitions.map(t=>t.function.name);
  assert.ok(names().includes('scan_ore') && !names().includes('build_basement'));
  assert.equal((await registry.runDetailed('mine_resource',{})).reason,'DISABLED');
  registry.setOptions({allowDig:true});
  const html=readFileSync(new URL('../src/web/public/index.html',import.meta.url),'utf8');
  for(const [,name] of html.matchAll(/mineRun\('([a-z_]+)'\)/g)) assert.ok(names().includes(name),name);
  assert.ok(names().includes('excavate_box'));
  assert.equal((await registry.runDetailed('mine_resource',{})).reason,'OFFLINE');
  new Function(html.split('<script>').pop().split('</script>')[0]);
});

test('实际 Web 处理器和任务回调提供一致的失败详情',async t=>{
  const {default:http}=await import('node:http');
  const {EventEmitter}=await import('node:events');
  const {startWebServer}=await import('../src/web/server.js');
  const {config}=await import('../src/config.js');
  const {Readable}=await import('node:stream');
  const actions=createActionRegistry({allowSkills:true,allowDig:true});
  const bot=Object.assign(new EventEmitter(),{
    _client:new EventEmitter(),entity:{position:start}, game:{dimension:'overworld',minY:-64},registry,version:'1.21.11',
    inventory:{items:()=>[]}, world:{getColumn:()=>null},
    loadPlugin() {this.pathfinder={setMovements(){}};},
  });
  actions.attach(bot);
  const noop=()=>()=>{};
  let handler;
  t.mock.method(http,'createServer',fn=>{
    handler=fn;
    return {listen(){},on(){},close(){}};
  });
  const server=startWebServer({config,actions,chat:{onFeed:noop,isThinking:()=>false,getHistory:()=>[]},
    botHandle:{getBot:()=>null,getStatus:()=>({}),onStatusChange:noop}});
  t.after(()=>server.stop());
  async function request(url,body) {
    const req=Object.assign(Readable.from(body?[JSON.stringify(body)]:[]),{method:body?'POST':'GET',url,headers:{}});
    let response;
    await handler(req,{writeHead(){},end(text){response=text.startsWith('<')?text:JSON.parse(text);}});
    return response;
  }
  const catalog=await request('/api/skills');
  assert.ok(catalog.skills.find(s=>s.name==='scan_ore' && s.group==='skills'));
  assert.match(await request('/terrain'),/地形管理/);
  assert.equal((await request('/api/terrain')).online,false);
  assert.match(await request('/'),/modelSecret/);
  assert.equal((await request('/api/model-settings',{apiKey:'fixture'})).error.includes('localhost'),true);
  const page=await request('/storage');
  assert.match(page,/仓储管理/);
  assert.match(page,/\/api\/skills/);
  assert.match(await request('/'),/href="\/storage"/);
  assert.equal(catalog.skills.filter(s=>s.category==='storage').length,10);
  new Function(page.split('<script>')[1].split('</script>')[0]);
  assert.equal((await request('/api/storage')).online,false);
  const malformed=await request('/api/skills/storage_withdraw/run',{args:{items:{coal:-3}}});
  assert.equal(malformed.feedback.reason,'INVALID_ARGUMENT');
  const invalid=await request('/api/skills/scan_ore/run',{args:{radius:-1}});
  assert.equal(invalid.ok,false);
  assert.equal(invalid.feedback.reason,'INVALID_ARGUMENT');
  const finished=new Promise(resolve=>actions.tasks.onFinish(resolve));
  const result=await request('/api/skills/scan_ore/run',{args:{resource:'coal',radius:12}});
  assert.equal(result.feedback.status,'started');
  const event=await finished;
  const state=await request('/api/state');
  assert.equal(state.task.history[0].id,result.feedback.task_id);
  assert.equal(event.feedback.task_id,result.feedback.task_id);
  assert.equal(event.feedback.reason,'ORE_NOT_FOUND');
  assert.deepEqual(state.task.history[0].feedback,event.feedback);
});

test('挨着地洞的矿区标记 near_cave，且开采边缘矿石自动挖一补一封墙不踏入地洞',async()=>{
  const box=splitVeins([start])[0];
  assert.equal(Boolean(boxNearCave(()=>stone,box)),false);
  assert.equal(Boolean(boxNearCave(p=>p.x>1?air:stone,box)),true);

  const {ctx,bot,set,inventory}=world(0,'stone');
  const entry=new Vec3(10,40,10);
  const orePos=new Vec3(11,40,10);
  // 站位 entry 挖空，紧邻的 orePos 是铁矿，orePos 东侧 (x>=12) 是大片地洞空腔
  set(entry,'air');
  set(entry.offset(0,1,0),'air');
  set(orePos,'iron_ore');
  set(orePos.offset(0,1,0),'stone');
  for (let x=12;x<=13;x++) for (let z=9;z<=11;z++) for (let y=40;y<=41;y++) set(new Vec3(x,y,z),'air');
  bot.entity.position=entry.offset(0.5,0,0.5);
  inventory.cobblestone=10;

  const sealed=new Set();
  await excavateLayer(ctx,{min:orePos,max:orePos},40,entry,new Set(),41,{sealed});
  assert.ok(ctx.details.sealed_cave_ores>=1,'挨着地洞的矿石应挖一补一封墙');
  assert.ok(sealed.size>=1);
  assert.notEqual(bot.blockAt(orePos).name,'air','挖完铁矿后应立刻补上方块把地洞封死');
  assert.ok(bot.entity.position.floored().equals(entry),'不得踏入地洞暴露给怪物');

  // 降到下一层 Y=39 时，不得把上一层 Y=40 刚补好的圆石封墙再挖穿报 PROTECTED_BLOCK
  const lowerEntry=new Vec3(10,39,10);
  const lowerOre=new Vec3(11,39,10);
  set(lowerEntry,'air');
  set(lowerOre,'iron_ore');
  set(orePos,'cobblestone');
  bot.entity.position=lowerEntry.offset(0.5,0,0.5);
  await excavateLayer(ctx,{min:lowerOre,max:lowerOre},39,lowerEntry,new Set(),40,{sealed});
  assert.equal(bot.blockAt(orePos).name,'cobblestone','上一层的封墙圆石必须保留不被挖穿');
  assert.notEqual(bot.blockAt(lowerOre).name,'air','下层挨着地洞的矿石同样挖一补一封死');

  const hint=feedbackHint('mine_resource',{status:'partial',reason:'HOSTILE_NEARBY',returned:true});
  assert.match(hint,/无需再调用 return_to_base/);
});

test('野外自由挖掘 mineUntil 遇低血量或视线内敌对怪立刻中止，不再硬扛致死',async()=>{
  const {bot,ctx,set}=world();
  const base=new Vec3(20,60,20);
  for (let dx=-3;dx<=3;dx++) for (let dz=-3;dz<=3;dz++) {
    set(base.offset(dx,0,dz),'air');
    set(base.offset(dx,1,dz),'air');
  }
  bot.entity.position=base.offset(0.5,0,0.5);
  bot.health=9;
  await assert.rejects(
    mineUntil(ctx,['stone'],()=>false,{searchDistance:16}),
    {reason:'LOW_HEALTH'},
  );

  bot.health=20;
  const zombie={name:'zombie',type:'hostile',position:base.offset(3.5,0,0.5),height:1.8};
  bot.nearestEntity=(fn)=>fn(zombie)?zombie:null;
  await assert.rejects(
    mineUntil(ctx,['stone'],()=>false,{searchDistance:16}),
    {reason:'HOSTILE_NEARBY'},
  );
  bot.nearestEntity=()=>null;
});

test('前期无铁甲采矿：优先绕行实心安全格，紧贴侧面/脚下/头顶镂空的矿石自动封墙或补顶，绝不踏入险地',async()=>{
  const {bot,ctx,set,inventory}=world();
  // 1) 未穿齐铁甲 → hasIronGear 为 false；穿齐 3 件铁甲 → true
  assert.equal(hasIronGear(bot),false);
  bot.inventory.slots[5]={name:'iron_helmet'};
  bot.inventory.slots[6]={name:'iron_chestplate'};
  bot.inventory.slots[7]={name:'iron_leggings'};
  assert.equal(hasIronGear(bot),true);
  bot.inventory.slots[5]=bot.inventory.slots[6]=bot.inventory.slots[7]=null;
  assert.equal(hasIronGear(bot),false);

  // 2) 2×2 铁矿区 (x=10..11, z=10..11, y=40)，入口在 (10,40,9)；
  //    东侧 x=12 是一条 1 格宽的侧面镂空裂缝（向下通向深洞 y=39..41 全空）；
  //    安全格 (10,40,10) 头顶 (10,42,10) 也是镂空空气；
  //    应：先走安全西侧 (10,40,10) 并封顶 (10,42,10) → 再走 (10,40,11) → 站在西侧对东侧贴空洞的两列 (11,40,10) 与 (11,40,11) 全部挖一补一封墙！
  const entry=new Vec3(10,40,9);
  set(entry,'air');
  set(entry.offset(0,1,0),'air');
  for (let x=10;x<=11;x++) for (let z=10;z<=11;z++) {
    set(new Vec3(x,40,z),'iron_ore');
    set(new Vec3(x,41,z),'iron_ore');
  }
  set(new Vec3(10,42,10),'air'); // 头顶镂空
  for (let z=10;z<=11;z++) for (let y=39;y<=41;y++) set(new Vec3(12,y,z),'air'); // 东侧 1 格宽深缝镂空
  bot.entity.position=entry.offset(0.5,0,0.5);
  inventory.cobblestone=32;

  const sealed=new Set();
  const skipped=new Set();
  await excavateLayer(ctx,{min:new Vec3(10,40,10),max:new Vec3(11,40,11)},40,entry,new Set(),41,{
    sealed, skipped, careful:true, sealTop:true,
  });
  assert.ok(ctx.details.sealed_ceilings>=1,'头顶镂空应自动补顶');
  assert.notEqual(bot.blockAt(new Vec3(10,42,10)).name,'air','(10,42,10) 头顶镂空已补上');
  assert.ok(sealed.has('11,40,10') && sealed.has('11,40,11'),'东侧两列紧贴空洞的矿石均应挖一补一封墙');
  assert.notEqual(bot.blockAt(new Vec3(11,40,10)).name,'air');
  assert.notEqual(bot.blockAt(new Vec3(11,40,11)).name,'air');

  // 3) 脚下镂空矿格 (x=10, z=12, y=40 下面 y=39 和 y=38 都是空气)：绝不踏上悬空地板，站在安全格挖一补一
  const floorDrop=new Vec3(10,40,12);
  set(floorDrop,'iron_ore');
  set(floorDrop.offset(0,1,0),'stone');
  set(floorDrop.offset(0,-1,0),'air');
  set(floorDrop.offset(0,-2,0),'air');
  bot.entity.position=new Vec3(10.5,40,11.5);
  const sealedDrop=new Set();
  await excavateLayer(ctx,{min:floorDrop,max:floorDrop},40,new Vec3(10,40,11),new Set(),41,{
    sealed:sealedDrop, careful:true,
  });
  assert.ok(sealedDrop.has('10,40,12'),'脚下镂空矿格应挖一补一，绝不踏入悬空');
  assert.ok(bot.entity.position.floored().equals(new Vec3(10,40,11)),'未踏上悬空格');

  // 4) 通道前进时侧面 1 格宽镂空裂缝（sealSides: true）自动补墙
  const tStart=new Vec3(20,40,20);
  const tNext=new Vec3(21,40,20);
  set(tStart,'air'); set(tStart.offset(0,1,0),'air');
  set(tNext,'stone'); set(tNext.offset(0,1,0),'stone');
  set(new Vec3(21,40,21),'air'); set(new Vec3(21,40,22),'air'); // 南侧 1 格宽向外连通裂缝
  bot.entity.position=tStart.offset(0.5,0,0.5);
  await passage(ctx,tNext,{sealSides:true,own:new Set(['20,40,20','20,41,20','21,40,20','21,41,20'])});
  assert.ok(ctx.details.sealed_side_hollows>=1,'侧面 1 格镂空应自动补墙');
  assert.notEqual(bot.blockAt(new Vec3(21,40,21)).name,'air');
});

test('无安全路线矿区自动缓存跳过避免反复扫描循环，且背包工具汇报剩余耐久',()=>{
  const home={origin:{x:-38,y:60,z:-18},basement:{depth:8}};
  const badId='-20,42,-12:-19,43,-10';
  clearUnreachableBoxes(home);
  assert.equal(isBoxUnreachable(home,badId),false);
  markBoxUnreachable(home,badId,'NO_SAFE_PATH');
  assert.equal(isBoxUnreachable(home,badId),true);
  clearUnreachableBoxes(home);
  assert.equal(isBoxUnreachable(home,badId),false);

  const mockBot={
    registry:{itemsByName:{stone_pickaxe:{maxDurability:131},cobblestone:{maxDurability:0}}},
    inventory:{items:()=>[{name:'stone_pickaxe',count:1,durabilityUsed:70},{name:'cobblestone',count:32}]},
  };
  const summary=formatInventoryItems(mockBot);
  assert.match(summary,/stone_pickaxe x1\(耐久61\/131\)/);
  assert.match(summary,/cobblestone x32/);
});
