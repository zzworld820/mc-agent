import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import Recipe from 'prismarine-recipe';
import { world } from './support/world.js';
import { craftVerified } from '../src/actions/helpers.js';
import { craftItem } from '../src/autonomy/skills/craft.js';
import { cleanupTempBlocks, placeBlockNear, trackTempBlock } from '../src/autonomy/skills/world.js';

test('1.21.11 实际配方，3 个梯子、7 根木棍、2 块板和 2 原木补到 12 个梯子',async()=>{
  const {ctx,bot,inventory,home}=world();
  Object.assign(inventory,{ladder:3,stick:7,jungle_planks:2,jungle_log:2});
  const {x,y,z}=home.slots.crafting_table[0];
  const table=bot.blockAt(new Vec3(x,y,z));
  bot.findBlock=({matching})=>Array.isArray(matching)?null:table;
  const recipes=Recipe(bot.registry).Recipe;
  bot.recipesAll=id=>recipes.find(id,null);
  const name=i=>bot.registry.items[i.id].name;
  bot.recipesFor=(id,m,n,t)=>bot.recipesAll(id).filter(r=>(!r.requiresTable||t)&&r.delta.every(i=>(inventory[name(i)]??0)+i.count>=0));
  const done=[];
  bot.craft=async(r,n,t)=>{
    assert.equal(n,1);
    if (r.requiresTable || name(r.result)==='stick') assert.equal(t.name,'crafting_table');
    done.push(name(r.result));
    for (const i of r.delta) inventory[name(i)]=(inventory[name(i)]??0)+i.count;
  };
  ctx.obtain=(id,n)=>craftItem(ctx,id,n);
  await craftItem(ctx,'ladder',12);
  assert.equal(inventory.ladder,12);
  assert.equal(inventory.stick,2);
  assert.equal(done.length,9);
});

test('结果槽超时但同步后已有产物，不能重复扣料',async()=>{
  const {bot,inventory}=world();
  let calls=0;
  bot.craft=async()=>{calls++;throw Error('Event updateSlot:0 did not fire within timeout of 20000ms');};
  bot._syncWindow=async()=>{inventory.stick=4;};
  assert.equal(await craftVerified(bot,'stick',()=>({result:{count:4}}),1),4);
  assert.equal(calls,1);
});

test('结果槽超时且只增加部分数量时暂停，不重复点三轮',async()=>{
  const {bot,inventory}=world();
  let calls=0;
  bot.craft=async()=>{calls++;inventory.stick=2;throw Error('Event updateSlot:0 did not fire within timeout of 20000ms');};
  await assert.rejects(craftVerified(bot,'stick',()=>({result:{count:4}}),4),e=>e.reason==='TIMEOUT' && e.details.available.stick===2);
  assert.equal(calls,1);
});

test('1.21.11 随身合成后产物卡在鼠标（selectedItem）或残留上轮持物时，自动放回背包并正常通过',async()=>{
  const {bot,inventory}=world();
  bot.inventory.inventoryStart=9;
  bot.inventory.inventoryEnd=45;
  bot.inventory.selectedItem={name:'birch_log',count:1};
  bot.putSelectedItemRange=async(_start,_end,win)=>{
    if (!win.selectedItem) return;
    inventory[win.selectedItem.name]=(inventory[win.selectedItem.name]??0)+win.selectedItem.count;
    win.selectedItem=null;
  };
  bot.craft=async()=>{
    assert.equal(bot.inventory.selectedItem,null,'合成前必须先清空上轮残留的鼠标持物');
    // 模拟 1.21.11 合成后产物留在鼠标上而未落入背包槽
    bot.inventory.selectedItem={name:'birch_planks',count:4};
  };
  const gained=await craftVerified(bot,'birch_planks',()=>({result:{count:4}}),1,null);
  assert.equal(gained,4);
  assert.equal(inventory.birch_planks,4);
  assert.equal(inventory.birch_log,1);
  assert.equal(bot.inventory.selectedItem,null);
});

test('背包有 23 块云杉原木和 1 块橡木零头时，自动选云杉合成梯子不去找橡树，且支持 AI 指定 preferMaterial',async()=>{
  const {ctx,bot,inventory,home}=world();
  Object.assign(inventory,{ladder:4,stick:3,oak_planks:1,oak_log:1,spruce_log:23});
  const {x,y,z}=home.slots.crafting_table[0];
  const table=bot.blockAt(new Vec3(x,y,z));
  bot.findBlock=({matching})=>Array.isArray(matching)?null:table;
  const recipes=Recipe(bot.registry).Recipe;
  bot.recipesAll=id=>recipes.find(id,null);
  const name=i=>bot.registry.items[i.id].name;
  bot.recipesFor=(id,m,n,t)=>bot.recipesAll(id).filter(r=>(!r.requiresTable||t)&&r.delta.every(i=>(inventory[name(i)]??0)+i.count>=0));
  const crafted=[];
  bot.craft=async(r)=>{
    crafted.push(name(r.result));
    for (const i of r.delta) inventory[name(i)]=(inventory[name(i)]??0)+i.count;
  };
  ctx.obtain=(id,n)=>{
    if (id.endsWith('_log')) throw new Error('不应出门砍树：' + id);
    return craftItem(ctx,id,n);
  };

  await craftItem(ctx,'ladder',14);
  assert.ok(inventory.ladder>=14);
  assert.ok(crafted.includes('spruce_planks'),'应自动优先使用背包充足的云杉原木');
  assert.equal(inventory.oak_log,1,'不应消耗橡木或出门找橡树');

  // AI 显式指定 preferMaterial 时，即使两种原木都充足也严格按 AI 指定木种合成
  Object.assign(inventory,{birch_log:20,spruce_planks:0,birch_planks:0,stick:0});
  crafted.length=0;
  ctx.preferMaterial='birch';
  await craftItem(ctx,'stick',8);
  assert.ok(crafted.includes('birch_planks'),'应遵从 AI 指定的 birch 材料');
  assert.ok(!crafted.includes('spruce_planks'));
});

test('野外临时放置的工作台和可采收熔炉用完自动打碎回收，无镐时不毁坏熔炉',async()=>{
  const {ctx,bot,inventory,set}=world();
  ctx.state={};
  // 放到远离安全屋的野外
  bot.entity.position=new Vec3(100.5,67,100.5);
  inventory.crafting_table=1;
  inventory.furnace=1;
  const placedTable=await placeBlockNear(ctx,'crafting_table',{temporary:true});
  assert.equal(bot.blockAt(placedTable.position).name,'crafting_table');
  assert.equal(inventory.crafting_table,0);

  const recovered=await cleanupTempBlocks(ctx);
  assert.equal(recovered,1);
  assert.equal(bot.blockAt(placedTable.position).name,'air');
  assert.equal(inventory.crafting_table,1,'临时工作台用完应打碎收回背包');

  // 模拟野外临时熔炉：缺少镐子（canHarvest=false）时不打碎毁坏，有镐子时完整收回
  const furnacePos=new Vec3(102,67,100);
  set(furnacePos,'furnace');
  const origBlockAt=bot.blockAt.bind(bot);
  bot.blockAt=(p)=>{
    const b=origBlockAt(p);
    return b.name==='furnace'
      ? Object.assign(Object.create(b),{position:b.position,name:'furnace',canHarvest:(t)=>t===bot.registry.itemsByName.stone_pickaxe.id})
      : b;
  };
  bot.heldItem=null;
  trackTempBlock(ctx,furnacePos,'furnace','utility');
  assert.equal(await cleanupTempBlocks(ctx),0,'缺镐时不能徒手打碎熔炉');
  assert.equal(bot.blockAt(furnacePos).name,'furnace');

  bot.pathfinder.bestHarvestTool=()=>({name:'stone_pickaxe',type:bot.registry.itemsByName.stone_pickaxe.id});
  trackTempBlock(ctx,furnacePos,'furnace','utility');
  assert.equal(await cleanupTempBlocks(ctx),1,'有镐时应完整打碎收回野外临时熔炉');
  assert.equal(bot.blockAt(furnacePos).name,'air');
  assert.equal(inventory.furnace,2);
});
