import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chatCompletion } from '../src/chat/llm.js';
import { Vec3 } from 'vec3';
import Chunk from 'prismarine-chunk';
import World from 'prismarine-world';
import { world } from './support/world.js';
import { TerrainManager } from '../src/autonomy/terrain/manager.js';
import { siteSkill } from '../src/autonomy/terrain/site.js';
import { findBuildSite } from '../src/autonomy/skills/shelter.js';
import { loadBlueprint } from '../src/autonomy/blueprints.js';
import { createActionRegistry } from '../src/actions/index.js';
import { skillActions } from '../src/actions/skills.js';
import { createTaskManager } from '../src/actions/taskManager.js';
import { loadModel,publicModel,saveModel,localRequest } from '../src/modelSettings.js';

function temp(t) {
  const d=fs.mkdtempSync(path.join(os.tmpdir(),'mc-terrain-'));
  t.after(()=>fs.rmSync(d,{recursive:true,force:true}));
  return d;
}
function land(t) {
  const w=world(0,'dirt');
  const {bot,ctx}=w;
  bot.entities={};
  bot.entity.position=new Vec3(10.5,67,10.5);
  Object.assign(bot.game,{minY:0,height:90});
  bot.world={getColumn:()=>true,getBlockType:p=>bot.blockAt(p).type};
  const dir=temp(t);
  return {...w,dir,terrain:new TerrainManager(bot,dir)};
}
test('真实区块扫描分离树冠与裸地，跨负坐标，历史数据在卸载后可用',async t=>{
  const {ctx,bot,terrain,dir}=land(t);
  const reg=bot.registry;
  const chunks=new (World('1.21.11'))().sync;
  bot.world=chunks;
  bot.game.minY=-64;bot.game.height=384;
  chunks.setColumn(-1,-1,new (Chunk(reg))());
  const p=new Vec3(-1,-22,-1);
  chunks.setBlockStateId(p,reg.blocksByName.grass_block.defaultState);
  chunks.setBlockStateId(p.offset(0,1,0),reg.blocksByName.birch_log.defaultState);
  chunks.setBlockStateId(p.offset(0,6,0),reg.blocksByName.birch_leaves.defaultState);
  const args={x:-1,z:-1,radius:2};
  const map=await terrain.scan(ctx,args);
  assert.equal(map.unknown,24);
  assert.equal(map.surface_height[2][2],-16);
  assert.equal(map.ground_height[2][2],-22);
  assert.equal(map.block_dictionary[map.ground_block[2][2]],'grass_block');
  assert.equal(map.surface_block[3][3],null);
  bot.world={getColumn:()=>null};
  const history=await new TerrainManager(bot,dir).scan(ctx,args,true);
  assert.deepEqual(history.ground_height,map.ground_height);
  await assert.rejects(terrain.scan(ctx,args),{reason:'UNLOADED'});
});
test('默认半径为 32，采样间隔不影响本地逐格记忆，取消能中断扫描',async t=>{
  const {terrain,ctx,bot}=land(t);
  bot.world.getBlockType=p=>bot.registry.blocksByName[p.y<67?'stone':'air'].id;
  const result=await terrain.scan(ctx,{resolution:4});
  assert.equal(result.width,17);
  const map=await terrain.scan(ctx,{},true);
  assert.equal(map.width,65);
  assert.deepEqual(map.map_origin,[-22,-22]);
  assert.equal(map.unknown,0);
  const ctrl=new AbortController();ctrl.abort();
  await assert.rejects(terrain.scan({...ctx,signal:ctrl.signal},{}),{name:'AbortError'});
});
test('施工方案旋转、清草、削高填低和重启后复验',async t=>{
  const {terrain,bot,ctx,set,dir}=land(t);
  const args={x:11,z:10,width:2,length:3,rotation:90,margin:0};
  set(new Vec3(12,67,10),'dirt');
  set(new Vec3(13,66,10),'air');
  set(new Vec3(12,67,11),'short_grass');
  const plan=await siteSkill(terrain,ctx,'plan_site',args);
  assert.equal(plan.area.width,3);
  assert.equal(plan.area.length,2);
  assert.equal(plan.target_y,66);
  assert.equal(plan.blocks_to_dig,1);
  assert.equal(plan.blocks_to_fill,1);
  assert.equal(plan.plants_to_clear,1);
  const saved={plan_id:plan.plan_id};
  await assert.rejects(siteSkill(terrain,ctx,'verify_site',saved),{reason:'SITE_NOT_READY'});
  await siteSkill(terrain,ctx,'clear_site',saved);
  await siteSkill(terrain,ctx,'level_ground',saved);
  const check=await siteSkill(new TerrainManager(bot,dir),ctx,'verify_site',saved);
  assert.equal(check.ready_to_build,true);
});
test('一键整地重检，阻止水、地下空洞、建筑和未加载区块',async t=>{
  const {terrain,bot,ctx,set}=land(t);
  const args={x:11,z:10,width:2,length:3,margin:0};
  const plan=await siteSkill(terrain,ctx,'plan_site',args);
  for(const [block,reason] of [['water','WATER_DETECTED'],['lava','LAVA_DETECTED'],['air','CAVITY'],['chest','PROTECTED_BLOCK']]){
    set(new Vec3(12,63,11),block);
    await assert.rejects(siteSkill(terrain,ctx,'prepare_site',{plan_id:plan.plan_id}),{reason});
  }
  assert.equal(ctx.details.dug,undefined);
  bot.world.getColumn=()=>null;
  await assert.rejects(siteSkill(terrain,ctx,'plan_site',args),{reason:'UNLOADED'});
});
test('分析地形并锁定指定位置与朝向，不另找地块',async t=>{
  const {terrain,bot,ctx,set}=land(t);
  const args={x:11,z:10,width:6,length:5,margin:0};
  const data=await terrain.analyze(ctx,args);
  assert.equal(data.average_height,66);
  assert.equal(data.height_difference,0);
  assert.ok((await siteSkill(terrain,ctx,'prepare_site',args)).ready_to_build);
  const opts={origin:new Vec3(11,67,10),rotation:1};
  const site=findBuildSite(bot,loadBlueprint(),opts);
  assert.equal(site.plan.rotation,1);
  assert.equal(site.plan.origin.x,11);
  set(opts.origin,'chest');
  assert.equal(findBuildSite(bot,loadBlueprint(),opts).ok,false);
});
test('模型配置只允许同源本机写入，保存后可重新加载，返回值无密钥',async t=>{
  const file=path.join(temp(t),'model.json');
  const defaults={model:'old',apiKey:'',baseUrl:'https://api.deepseek.com',timeoutMs:1000};
  const req={method:'POST',socket:{remoteAddress:'::ffff:127.0.0.1'},headers:{host:'localhost:3000',origin:'http://localhost:3000','content-type':'application/json'}};
  assert.ok(localRequest(req));
  assert.ok(!localRequest({...req,socket:{remoteAddress:'192.168.1.2'}}));
  assert.ok(!localRequest({...req,headers:{...req.headers,origin:'https://outside.example'}}));
  const result=saveModel({...defaults,apiKey:'fixture-secret',model:'deepseek-chat'},defaults,file);
  assert.ok(!JSON.stringify(result).includes('fixture-secret'));
  assert.equal(fs.statSync(file).mode&0o777,0o600);
  saveModel({...defaults,model:'changed'},defaults,file);
  const next=loadModel(defaults,file);
  assert.equal(next.apiKey,'fixture-secret');
  assert.equal(next.timeoutMs,1000);
  assert.equal(next.model,'changed');
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    assert.equal(url,'https://api.deepseek.com/chat/completions');
    assert.equal(options.headers.Authorization,'Bearer fixture-secret');
    assert.equal(JSON.parse(options.body).model,'changed');
    return {ok:true,json:async()=>({choices:[{message:{content:'收到'}}]})};
  });
  assert.equal((await chatCompletion(next,[])).text,'收到');
  assert.ok(!('apiKey' in publicModel(next)));
  assert.throws(()=>saveModel({...defaults,baseUrl:'https://other.example'},defaults,file));
  assert.throws(()=>saveModel({...defaults,apiKey:'fixture',baseUrl:'http://other.example'},defaults,file));
});
test('地形页可加载，十个地形工具进入 Web 和模型，禁挖时只读工具可用',()=>{
  const registry=createActionRegistry({allowSkills:true,allowDig:true,allowTerrainLLM:true});
  const list=registry.listActions().filter(s=>s.category==='terrain');
  assert.equal(list.length,10);
  for(const s of list) assert.ok(s.enabledForLLM);
  registry.setOptions({allowDig:false});
  const names=registry.toolDefinitions.map(t=>t.function.name);
  assert.ok(names.includes('scan_terrain')&&!names.includes('prepare_site')&&!names.includes('build_shelter'));
  const html=fs.readFileSync('src/web/public/terrain.html','utf8');
  new Function(html.split('<script>')[1].split('</script>')[0]);
});
test('树干跨出整地边界时报告坐标且不砍树',async t=>{
  const {terrain,bot,ctx,set}=land(t);
  const root=new Vec3(11,67,10);
  set(root,'birch_log');
  set(root.offset(1,1,0),'birch_log');
  set(root.offset(1,2,0),'birch_leaves',{persistent:false});
  await assert.rejects(siteSkill(terrain,ctx,'prepare_site',{x:11,z:10,width:1,length:1,margin:0}),e=>
    e.reason==='TREE_OUTSIDE_SITE' && e.details.obstacle.x===12);
  assert.equal(bot.blockAt(root).name,'birch_log');
});

import { describeSite, blueprintSite } from '../src/autonomy/terrain/blueprintSite.js';
import { terrainActions } from '../src/actions/terrain.js';
import { terrainFor } from '../src/autonomy/terrain/manager.js';

test('房型参数由实际蓝图决定，旋转后只加一次外围',()=>{
  const bp={id:'long_house',layers:Array.from({length:5},()=>Array(9).fill('#######')),site:{margin:2}};
  const info=describeSite(bp,270);
  assert.deepEqual(info.house,{width:9,length:7});
  assert.deepEqual(info.site,{width:13,length:11,columns:143});
  assert.deepEqual(info.offsets,{minX:-2,maxX:10,minZ:-2,maxZ:8});
  assert.equal(info.clearance,5);
  assert.equal(describeSite(bp,180).site.width,11);
  assert.throws(()=>blueprintSite('missing'),{reason:'INVALID_ARGUMENT'});
});

test('扫描回传房型，规划忽略模型手填的小尺寸，并拦截外围水域',async t=>{
  const {bot,ctx,dir,set}=land(t);
  const terrain=terrainFor(bot);
  terrain.dir=dir;
  const blueprint='shelter_basic',rotation=90;
  const details={};
  let work;
  const tasks={start(meta,fn){work=fn({...ctx,details,setProgress(){}});}};
  terrainActions.find(a=>a.name==='scan_terrain').run({bot,tasks,player:'zz'},{blueprint,rotation,radius:4});
  await work;
  assert.deepEqual(details.building.house,{width:6,length:5});
  assert.deepEqual(details.building.site,{width:8,length:7,columns:56});
  const args={x:12,z:12,blueprint,rotation,width:1,length:1,margin:0};
  const plan=await siteSkill(terrain,ctx,'plan_site',args);
  assert.deepEqual(plan.area,{x:11,z:11,width:8,length:7});
  assert.deepEqual(plan.building,details.building);
  set(new Vec3(18,66,17),'water');
  await assert.rejects(siteSkill(terrain,ctx,'verify_site',{plan_id:plan.plan_id}),{reason:'WATER_DETECTED'});
});

import { nearestSite, prepareNearest } from '../src/autonomy/terrain/nearest.js';
import { buildSystemPrompt } from '../src/chat/persona.js';

test('默认模型只可自动建房，手动表单保留地形与坐标，开关可恢复',async()=>{
  const registry=createActionRegistry({allowSkills:true,allowDig:true});
  const names=registry.toolDefinitions.map(t=>t.function.name);
  const terrain=registry.listActions().filter(s=>s.category==='terrain');
  assert.equal(terrain.length,10);
  assert.ok(terrain.every(s=>!s.enabledForLLM && !names.includes(s.name)));
  const build=registry.toolDefinitions.find(t=>t.function.name==='build_shelter').function;
  assert.equal(build.parameters.properties.radius.default,32);
  assert.ok(!build.parameters.properties.x && !build.parameters.properties.check_ground);
  assert.ok(registry.listActions().find(s=>s.name==='build_shelter').parameters.properties.x);
  assert.equal((await registry.runDetailed('plan_site',{})).reason,'DISABLED');
  assert.equal((await registry.runDetailed('build_shelter',{x:1,z:1})).reason,'DISABLED');
  assert.equal((await registry.runDetailed('plan_site',{},{force:true})).reason,'OFFLINE');
  assert.doesNotMatch(buildSystemPrompt('阿方'),/scan_terrain|plan_site/);
  assert.match(buildSystemPrompt('阿方',true),/scan_terrain/);
});

test('第一处平地即停止，门前第二格遇水时原地换门向',async t=>{
  const {terrain,ctx,set}=land(t);
  const bp=loadBlueprint();
  const first=await nearestSite(terrain,ctx,bp);
  assert.deepEqual([first.x,first.z,first.rotation,first.target_y],[8,7,0,66]);
  set(new Vec3(10,66,14),'water');
  const next=await nearestSite(terrain,ctx,bp);
  assert.deepEqual([next.x,next.z,next.rotation],[8,7,180]);
});

test('避开地下水，逐格外扩，半径耗尽不施工，支持取消',async t=>{
  const {terrain,ctx,set,bot}=land(t);
  const bp=loadBlueprint();
  set(new Vec3(10,61,10),'water');
  await assert.rejects(nearestSite(terrain,ctx,bp,{radius:3}),e=>e.reason==='NO_BUILD_SITE' && e.details.data.rejected.WATER_DETECTED>0);
  const next=await nearestSite(terrain,ctx,bp,{radius:6});
  const size=blueprintSite(next.blueprint,next.rotation);
  const {minX,minZ,maxX,maxZ}=size.offsets;
  assert.ok(next.x+minX>10||next.x+maxX<10||next.z+minZ>10||next.z+maxZ<10);
  assert.equal(bot.blockAt(new Vec3(10,61,10)).name,'water');
  await assert.rejects(nearestSite(terrain,{...ctx,signal:AbortSignal.abort()},bp),{name:'AbortError'});
});

test('自动选址清理植被后锁定原址，通过建房地基复验',async t=>{
  const {bot,ctx,dir,set}=land(t);
  terrainFor(bot).dir=dir;
  const bp=loadBlueprint();
  set(new Vec3(9,67,10),'short_grass');
  const locked=await prepareNearest(ctx,bp,{radius:32,autoGather:false});
  assert.equal(bot.blockAt(new Vec3(9,67,10)).name,'air');
  assert.equal(locked.rotation,0);
  const site=findBuildSite(bot,bp,locked);
  assert.ok(site.ok,site.reason);
  assert.deepEqual(site.plan.origin,{...locked.origin});
});

import { buildShelter } from '../src/autonomy/skills/shelter.js';

test('自动建房入口只锁定一个地块，缺材料时在砌墙前报告',async t=>{
  const {bot,ctx,dir,inventory}=land(t);
  terrainFor(bot).dir=dir;
  inventory.crafting_table=1;
  inventory.birch_door=1;
  const messages=[];
  ctx.log=msg=>messages.push(msg);
  await assert.rejects(buildShelter(ctx,{autoGather:false}),/建筑结构方块不够/);
  assert.ok(messages.some(m=>m.includes('半径 32 格')));
  assert.equal(messages.filter(m=>m.includes('选定 ')).length,1);
  assert.ok(messages.some(m=>m.includes('选址成功')));
  assert.equal(bot.blockAt(new Vec3(8,67,7)).name,'air');
});

test('复现 (-574,66,25) 整地后高处白桦树叶，净空外树冠不阻止建房',async t=>{
  const {bot,ctx,set,terrain}=land(t);
  const origin=new Vec3(-574,66,25);
  const bp=loadBlueprint();
  for(let x=-1;x<=5;x++) for(let z=-1;z<=7;z++) set(origin.offset(x,0,z),'air');
  for(const p of [origin.offset(0,4,0),origin.offset(2,4,6),origin.offset(2,4,7)]) {
    set(p,'birch_leaves',{persistent:false,waterlogged:false});
  }
  const result=await siteSkill(terrain,ctx,'verify_site',{blueprint:bp.id,x:origin.x,z:origin.z,rotation:0,target_y:65});
  assert.ok(result.ready_to_build);
  const check=()=>findBuildSite(bot,bp,{origin,rotation:0});
  assert.equal(check().ok,true);
  const low=origin.offset(0,3,0);
  set(low,'birch_leaves',{persistent:false,waterlogged:false});
  const blocked=check();
  assert.equal(blocked.code,'SITE_OBSTRUCTED');
  assert.equal(blocked.block,'birch_leaves');
  assert.deepEqual(blocked.obstacle,low);
  set(low,'air');
  const water=origin.offset(2,-1,7);
  set(water,'water');
  assert.equal(check().code,'WATER_DETECTED');
  assert.deepEqual(check().obstacle,water);
  await assert.rejects(buildShelter(ctx,{origin,rotation:0}), e=>
    e.reason==='WATER_DETECTED' && e.details.block==='water' && e.details.obstacle.equals(water));
  set(water,'grass_block');
  const underground=origin.offset(2,-5,3);
  set(underground,'water');
  assert.equal(check().code,'WATER_DETECTED');
  assert.deepEqual(check().obstacle,underground);
});

import { compareSites } from '../src/autonomy/terrain/comparison.js';
test('同起点选址对照，max 只读，越界坐标不能通过',async t=>{
  const {terrain,ctx}=land(t);
  let answer={x:8,z:8,rotation:0};
  t.mock.method(globalThis,'fetch',async (url,{body})=>{
    const request=JSON.parse(body);
    assert.equal(request.reasoning_effort,'max');
    assert.equal(request.tools,undefined);
    assert.equal(JSON.parse(request.messages[1].content).map.width,17);
    return {ok:true,json:async()=>({choices:[{message:{content:JSON.stringify(answer)}}],usage:{total_tokens:123}})};
  });
  const llm={baseUrl:'https://api.deepseek.com',apiKey:'fake',model:'deepseek-flash',timeoutMs:1000};
  const first=await compareSites(terrain,ctx,loadBlueprint(),8,llm);
  assert.ok(first.data.algorithm.ok && first.data.model.ok);
  assert.equal(first.data.model.tokens,123);
  answer={x:-100,z:-100};
  const second=await compareSites(terrain,ctx,loadBlueprint(),8,llm);
  assert.equal(second.data.model.reason,'OUT_OF_RANGE');
  assert.deepEqual(second.data.results,{runs:2,algorithm:2,model:1});
  assert.equal(ctx.details.dug,undefined);
});

test('build_shelter 显式 location_mode=auto 时忽略残留 x/z，改走自动选址',async t=>{
  const {bot,dir,set,inventory}=land(t);
  terrainFor(bot).dir=dir;
  inventory.crafting_table=1;
  inventory.birch_door=1;
  // 在残留坐标 (10, 10) 处放置不稳定方块；若误当成指定坐标会立即报 UNSTABLE_BLOCK
  set(new Vec3(10,66,10),'sand');
  const tasks=createTaskManager();
  const done=new Promise(resolve=>tasks.onFinish(resolve));
  const action=skillActions.find(s=>s.name==='build_shelter');
  action.run({bot,tasks,options:{allowDig:true,allowSkills:true}},{
    location_mode:'auto',x:10,z:10,rotation:0,auto_prepare:true,check_ground:true,
    blueprint:'shelter_basic',material:'auto',auto_gather:false,
  });
  const finished=await done;
  assert.notEqual(finished.feedback?.reason,'UNSTABLE_BLOCK');
});
