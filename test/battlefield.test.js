import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Vec3} from 'vec3';
import {Battlefield} from '../src/combat/battlefield.js';
import {V55_ABI,legal,observe} from '../src/combat/tactics.js';
import {Arena} from '../training/arena.mjs';

test('new actions are masked by resources, change terrain and leave legacy controls intact',()=>{
  const a=new Arena();
  a.version=5;
  a.reset({scenario:'zombie',seed:4});
  const can=k=>legal(a.state,V55_ABI)[V55_ABI.actions.indexOf(k)];
  assert.equal(observe(a.state,V55_ABI).length,V55_ABI.features.length);
  assert(can('place_below'));
  a.step('place_below');
  assert.equal(a.me.blocks,15);
  assert.equal(a.me.surface(a.me.x,a.me.z).height,1);
  assert(!can('collect_water'));
  a.field.finish('mg');
  assert.equal(a.cleanup.cleaned,1);
  a.reset({scenario:'zombie',seed:4,build:false});
  assert(!can('place_front'));
});

test('uncertain ownership survives reload as a warning, never as permission to dig',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mg-build-'));
  t.after(()=>rmSync(dir,{recursive:true}));
  const file=join(dir,'audit.jsonl'),p=new Vec3(0,1,0);
  let block={position:p,name:'air',stateId:0};
  const bot=Object.assign(new EventEmitter(),{entities:{},entity:{position:p},health:20,
    game:{dimension:'overworld'},username:'MG',blockAt:()=>block,dig:()=>assert.fail('unexpected dig')});
  const f=new Battlefield(bot,file);
  for(const name of ['chest','furnace','oak_planks']) {
    block.name=name;
    assert(!f.begin(p,'dirt'));
  }
  block.name='air';
  const e=f.begin(p,'dirt');
  block={...block,name:'dirt',stateId:10};
  f.confirm(e,true);
  assert(f.trusted(e));
  bot.emit('blockUpdate',block,{...block,name:'air',stateId:0});
  bot.emit('blockUpdate',{...block,name:'air'},block);
  assert(!f.trusted(e));
  await f.cleanup();
  const restarted=new Battlefield(bot,file);
  await restarted.cleanup();
  assert.equal(restarted.stats().pending,1);
  assert.equal(restarted.stats().mistakes,0);
});
