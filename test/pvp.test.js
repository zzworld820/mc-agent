import test from 'node:test';
import assert from 'node:assert/strict';
import {Vec3} from 'vec3';
import {Arena} from '../training/arena.mjs';
import {styles} from '../training/rivals.mjs';
import {match} from '../training/league.mjs';
import {PVP_ABI,formats,legal,observe} from '../src/combat/tactics.js';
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
  assert.equal(match(bot,bot,7,false).firstHit,null);
  assert.ok(match(bot,'rush',7,false).firstHit>0);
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

test('cover hides changes in position, equipment and actions from every duel policy',()=>{
  const a=new Arena();
  a.version=6;
  a.reset({scenario:'duel',seed:22,course:'arsenal',flat:true});
  const me=a.me,q=a.enemies[0];
  assert.equal(a.state.foes.length,1);
  const floor=me.surface;
  me.surface=q.surface=(x,z)=>Math.floor(x)===0 ? {height:3,ground:'stone'} : floor(x,z);
  const sample=()=>{
    const s=a.view(me,[q]);
    assert.deepEqual(s.foes,[]);
    assert.equal(s.rival,undefined);
    return [s.dirs,...[4,5,6].map(v=>[observe(s,formats[v]),legal(s,formats[v])])];
  };
  const hidden=sample();
  Object.assign(q,{x:2.5,z:4.5,held:'bow',guard:2,vx:1});
  assert.deepEqual(sample(),hidden);
  a.act(q,a.view(q,[me]),'guard');
  assert.equal(q.guardAt,undefined);
  me.busy={type:'shoot',left:.1};
  const start=me.z;
  a.act(me,a.view(me,[q]),'left');
  assert.equal(a.shots.length,0);
  assert.notEqual(me.z,start);
  me.surface=q.surface=floor;
  assert.equal(a.view(me,[q]).foes.length,1);
});
