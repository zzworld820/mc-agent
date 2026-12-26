import test from 'node:test';
import assert from 'node:assert/strict';
import {Vec3} from 'vec3';
import {Arena} from '../training/arena.mjs';
import {styles} from '../training/rivals.mjs';
import {match} from '../training/league.mjs';
import {PVP_ABI,observe} from '../src/combat/tactics.js';
import {watchOpponent,rivalVector} from '../src/combat/rival.js';
import {hostilePlayer} from '../src/actions/combat.js';
import {scan} from '../src/combat/sense.js';

test('paired duel has symmetric loadouts and identical terrain',()=>{
  const a=new Arena(),b=new Arena();
  a.version=b.version=6;
  const base={scenario:'duel',grade:12,seed:846,course:'arsenal'};
  a.reset(base); b.reset({...base,swap:true});
  assert.equal(a.me.x,b.enemies[0].x);
  assert.equal(a.me.held,a.enemies[0].held);
  assert.equal(a.me.blocks,a.enemies[0].blocks);
  for(let x=-10;x<=10;x++) for(let z=-10;z<=10;z++)
    assert.deepEqual(a.me.surface(x,z),b.me.surface(x,z));
  assert.equal(observe(a.state,PVP_ABI).length,PVP_ABI.features.length);
  const bot=()=> 'wait';
  bot.version=6;
  for(const style of styles) assert(match(bot,style,7,false).steps<=150);
});

test('only verified visible attackers enter PvP scan and only public evidence enters the vector',()=>{
  const q={type:'player',name:'player',username:'A',id:1,position:new Vec3(2,0,0),equipment:[{name:'bow'},{name:'shield'}],
    metadata:[1],get inventory(){throw Error('private');},get health(){throw Error('private');}};
  const bot={entity:{position:new Vec3(0,0,0)},entities:{1:q},players:{A:{gamemode:0}},
    world:{raycast:()=>null},registry:{entitiesByName:{player:{metadataKeys:['living_entity_flags']}}}};
  assert(hostilePlayer(bot,q));
  assert.equal(scan(bot,q).foes.length,0);
  const scanRival=()=>scan(bot,q,undefined,undefined,undefined,undefined,true).foes;
  const f=scanRival()[0];
  assert.equal(f.hp,null);
  const read=()=>watchOpponent({bot,focus:q,swings:new Map()},f);
  assert(read().drawing);
  assert(rivalVector(read()).every(Number.isFinite));
  bot.world.raycast=()=>({});
  assert.equal(scanRival().length,0);
  bot.players.A.gamemode=3;
  assert(!hostilePlayer(bot,q));
});
