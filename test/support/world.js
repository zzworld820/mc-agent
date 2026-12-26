import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import physicsLib from 'prismarine-physics';
import Registry from 'prismarine-registry';
import Block from 'prismarine-block';
import { loadBlueprint,instantiateBlueprint } from '../../src/autonomy/blueprints.js';
import { key,vec } from '../../src/autonomy/mining/survey.js';

const registry=Registry('1.21.11'), B=Block(registry);
export function world(rot=0,ground='stone') {
  const plan=instantiateBlueprint(loadBlueprint(),new Vec3(-10,67,2),rot);
  const home={...plan,blueprintId:plan.id,dimension:'overworld'};
  const blocks=new Map();
  function set(p,name,props={}) {
    if (name==='chest') props={waterlogged:false,...props};
    const b=B.fromProperties(registry.blocksByName[name].id,props,0);
    b.position=p;
    blocks.set(key(p),b);
  }
  for(const {pos} of plan.blocks) set(pos,'birch_planks');
  set(plan.doorPos,'birch_door',{open:false,half:'lower'});
  set(plan.doorPos.offset(0,1,0),'birch_door',{open:false,half:'upper'});
  set(vec(plan.slots.crafting_table[0]),'crafting_table');
  const inventory={iron_pickaxe:1,ladder:64,dirt:16,torch:16,birch_trapdoor:1,bread:8,iron_sword:1,stone_pickaxe:1};
  const controls={jump:false,sneak:false,left:false,right:false,forward:false,back:false,sprint:false};
  const bot={version:'1.21.11',registry,game:{dimension:'overworld',gameMode:'survival'},health:20,food:20,
    entity:{position:home.insidePos.offset(0.5,0,0.5),velocity:new Vec3(0,0,0),effects:{},onGround:true,yaw:0,pitch:0},
    inventory:{slots:[],items:()=>Object.entries(inventory).filter(([,n])=>n>0).map(([name,count])=>({name,count,type:registry.itemsByName[name].id})),emptySlotCount:()=>12},
    blockAt(p) {p=p.floored();if (!blocks.has(key(p))) set(p,p.y<67?ground:'air');return blocks.get(key(p));},
    equip(i){ this.heldItem=i; },unequip(){this.heldItem=null;},recipesFor(){return[];},
    digTime(){return 50;},async dig(b){
      assert.notEqual(b.name,'ladder');
      const material=b.name==='stone'?'cobblestone':b.name==='coal_ore'?'coal':b.name;
      inventory[material]=(inventory[material]??0)+1;
      set(b.position,'air');
    },
    async placeBlock(b,d){
      const p=b.position.plus(d),name=bot.heldItem.name;
      assert.equal(bot.blockAt(p).name,'air');
      const facing=d.x===1?'east':d.x===-1?'west':d.z===1?'south':'north';
      const props=name==='ladder'?{facing,waterlogged:false}:name.endsWith('trapdoor')?{facing,open:false,half:'bottom',waterlogged:false}:{};
      set(p,name,props);
      inventory[name]--;
    },
    async activateBlock(b){set(b.position,b.name,{...b.getProperties(),open:!b.getProperties().open});},
    pathfinder:{goto:async goal=>{
      bot.entity.position=new Vec3(goal.x+0.5,goal.y,goal.z+0.5);
      bot.entity.velocity=new Vec3(0,0,0);
    },setGoal(){}},
    async look(yaw,pitch){Object.assign(bot.entity,{yaw,pitch});},
    setControlState(k,v){controls[k]=v;},
    clearControlStates(){for(const k in controls)controls[k]=false;},
  };
  const sim={getBlock:p=>bot.blockAt(p)};
  const physics=physicsLib.Physics(registry,sim);
  let ticks=0;
  const ctx={bot,details:{},signal:new AbortController().signal,log(){},persistHome(){},
    async wait(ms) {
      for(let i=0;i<Math.ceil(ms/50);i++){
        if (++ticks>6500) throw Error('模拟超时 '+bot.entity.position+' '+JSON.stringify(controls));
        physics.simulatePlayer(new physicsLib.PlayerState(bot,controls),sim).apply(bot);
        if (process.env.TRACE_STEP) console.log(ticks,bot.entity.position.toString(),bot.entity.yaw,JSON.stringify(controls));
      }
    }};
  let journal;
  ctx.journal={read:()=>structuredClone(journal),write:j=>{journal=structuredClone(j);}};
  bot.world={getColumn(){return {sections:Array(24).fill({palette:[registry.blocksByName.coal_ore.defaultState]})};},
    getBlockType:p=>blocks.get(key(p))?.type ?? registry.blocksByName.stone.id};
  let book;
  ctx.storageStore={read:()=>structuredClone(book),write:j=>{book=structuredClone(j);}};
  const stock=new Map();
  const chestAt=p=>{
    if (!stock.has(key(p))) stock.set(key(p),{});
    return stock.get(key(p));
  };
  let closed=0;
  bot.openContainer=async block=>{
    const container=chestAt(block.position);
    const bag={...inventory};
    const stacks=()=>Object.entries(container).flatMap(([name,n])=>{
      const {stackSize}=registry.itemsByName[name];
      return Array.from({length:Math.ceil(n/stackSize)},(_,i)=>({name,stackSize,count:Math.min(n-i*stackSize,stackSize)}));
    });
    return {
      inventoryStart:['left','right'].includes(block.getProperties().type)?54:27,
      containerItems:stacks,items:()=>bot.inventory.items(),emptySlotCount:()=>bot.inventory.emptySlotCount(),
      async deposit(type,meta,n){
        const name=registry.items[type].name;
        assert.ok(bag[name]>=n);
        bag[name]-=n;
        container[name]=(container[name]??0)+n;
      },
      async withdraw(type,meta,n){
        const name=registry.items[type].name;
        assert.ok(container[name]>=n);
        bag[name]=(bag[name]??0)+n;
        container[name]-=n;
      },
      close(){Object.assign(inventory,bag); closed++;},
    };
  };
  return {ctx,home,bot,set,inventory,chestAt,closed:()=>closed};
}

