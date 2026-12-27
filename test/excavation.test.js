import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {Vec3} from 'vec3';
import {Arena} from '../training/arena.mjs';
import {Battlefield} from '../src/combat/battlefield.js';
import {formats,legal,legacyBuild,observe} from '../src/combat/tactics.js';
import {digActions} from '../src/combat/build.js';
import {permissions,siteKey,toolPlan} from '../src/combat/excavation.js';

for(const version of [5,6]) test('ABI '+version+' digs, reuses a drop and repairs without duplicating inventory',()=>{
  const a=new Arena(),format=formats[version];
  a.version=version;
  const start=seed=>a.reset({seed,flat:true,course:'sword',scenario:version===6?'duel':'zombie'});
  start(12);
  const old=version===5?legacyBuild.placement:legacyBuild.duel;
  assert.equal(observe(a.state,old).length,old.features.length);
  assert.deepEqual(format.actions,[...old.actions,...digActions]);
  const can=k=>legal(a.state,format)[format.actions.indexOf(k)];
  assert(!can('place_below'));
  assert(can('dig_front_down'));
  assert(!can('dig_above'));
  assert(!can('dig_front'));
  const p=a.state.build.dig_front_down;
  a.step('dig_front_down');
  assert.equal(a.me.blocks,0);
  assert(a.state.committed);
  a.step('wait');
  a.step('wait');
  assert.equal(a.me.blocks,1);
  assert.equal(a.field.surface(p.x,p.z).height,-1);
  assert(!can('dig_front_down'));
  assert(can('place_below'));
  a.step('place_below');
  assert.equal(a.me.blocks,0);
  assert.equal(a.field.surface(a.me.x,a.me.z).height,1);
  a.field.finish('mg');
  a.field.finish('mg');
  assert.equal(a.me.blocks,0);
  assert.equal(a.cleanup.dug,1);
  assert.equal(a.cleanup.restored,1);
  assert.equal(a.cleanup.pending,0);
  assert.equal(a.field.surface(p.x,p.z).height,0);
  start(16);
  assert(can('dig_above'));
  assert(!can('place_below'));
  start(0);
  assert(digActions.every(k=>!can(k)));
});

test('simulated cut is interrupted by incoming fire and cannot steal rival cover',()=>{
  const a=new Arena();
  a.version=6;
  a.reset({scenario:'duel',course:'sword',seed:4});
  const q=a.enemies[0],s=a.state;
  a.act(a.me,s,'dig_below');
  a.act(a.me,{...s,projectile:.1},'guard');
  assert(!a.me.busy);
  assert.equal(a.cleanup.dug,0);
  const pos=s.build.place_front;
  a.field.place(q,'place_front',pos);
  assert(!a.view(a.me,[q]).build.dig_front);
  assert.equal(a.field.stats(q.name).pending,1);
});

function fixture() {
  const pos=new Vec3(0,9,0),blocks=new Map();
  function put(p,name) {
    blocks.set(p.toString(),{position:p,name,stateId:name==='air'?0:1,canHarvest:t=>t===2,digTime:()=>400});
  }
  const pick={type:2,name:'iron_pickaxe'},b=Object.assign(new EventEmitter(),{
    username:'mg',entity:{position:new Vec3(.5,10,.5),onGround:true},entities:{},health:20,
    game:{gameMode:'survival',dimension:'overworld'},inventory:{items:()=>[pick]},
    blockAt:p=>blocks.get(p.toString())??{position:p,name:p.y<10?'stone':'air'},
    canDigBlock:()=>true,world:{raycast:()=>({position:pos})},blockAtCursor:()=>({position:pos}),
    equip:async i=>{b.heldItem=i;},lookAt:async()=>{},waitForTicks:async()=>{},digTime:()=>400,
    dig:async block=>{put(pos,'air');b.emit('blockUpdate',block,b.blockAt(pos));}
  });
  put(pos,'cobblestone');
  const field=new Battlefield(b,null);
  const grant=()=>field.sites.set(siteKey('overworld',pos),'cobblestone');
  const plan=()=>field.options(1,0).dig_below;
  return {b,pos,put,field,grant,plan};
}

test('live mask requires exact consent, support, clear surroundings, proper tool and no nearby player',()=>{
  const {b,pos,put,grant,plan}=fixture();
  assert(!plan());
  grant();
  assert.equal(plan().item.name,'iron_pickaxe');
  put(pos.offset(1,0,0),'lava');
  assert(!plan());
  put(pos.offset(1,0,0),'stone');
  put(pos.offset(0,-1,0),'air');
  assert(!plan());
  put(pos.offset(0,-1,0),'stone');
  put(pos.offset(0,1,0),'sand');
  assert(!plan());
  put(pos.offset(0,1,0),'air');
  b.entities.player={type:'player',position:new Vec3(2,10,0)};
  assert(!plan());
  delete b.entities.player;
  b.inventory.items=()=>[];
  assert(!plan());
  const dirt={canHarvest:()=>true,digTime:t=>t?100:200};
  b.inventory.items=()=>[{name:'iron_shovel',type:3}];
  assert.equal(toolPlan(b,dirt).item,undefined);
  assert.equal(permissions('other:123').size,0);
});

test('revalidate during equip and never repair over a player edit',async()=>{
  const {b,field,pos,put,grant,plan}=fixture();
  grant();
  const pick=plan();
  const equip=b.equip;
  b.equip=async i=>{await equip(i);put(pos,'chest');};
  await field.perform('dig_below',pick,()=>{});
  assert.equal(b.blockAt(pos).name,'chest');
  assert.equal(field.entries.length,0);
  put(pos,'cobblestone');
  b.equip=equip;
  await field.perform('dig_below',plan(),()=>{});
  assert.equal(field.stats().pending,1);
  assert.equal(field.options(1,0).count,0);
  const air=b.blockAt(pos);
  put(pos,'chest');
  b.emit('blockUpdate',air,b.blockAt(pos));
  put(pos,'air');
  b.placeBlock=()=>assert.fail('must not overwrite');
  await field.cleanup();
  assert.equal(field.entries[0].status,'changed');
  assert.equal(field.stats().restored,0);
});

test('hit interrupts digging and releases listeners, self-repair is never undone by cleanup',async()=>{
  const {b,field,pos,put,grant,plan}=fixture();
  grant();
  const dig=b.dig;
  let stopped=false;
  b.stopDigging=()=>{stopped=true;};
  b.dig=async()=>{b.emit('entityHurt',b.entity);throw Error('Digging aborted');};
  await field.perform('dig_below',plan(),()=>{});
  assert(stopped);
  assert(!plan());
  assert.equal(b.listenerCount('physicsTick'),0);
  assert.equal(field.stats().pending,0);
  field.hurtUntil=0;
  b.dig=dig;
  await field.perform('dig_below',plan(),()=>{});
  const entry=field.begin(pos,'cobblestone');
  const air=b.blockAt(pos);
  put(pos,'cobblestone');
  b.emit('blockUpdate',air,b.blockAt(pos));
  field.confirm(entry,true);
  b.dig=()=>assert.fail('already restored');
  await field.cleanup();
  assert.equal(field.stats().restored,1);
  assert.equal(field.stats().pending,0);
});
