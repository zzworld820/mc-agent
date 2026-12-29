import {test} from 'node:test';
import assert from 'node:assert/strict';
import {pveMap,lineClear} from '../training/ground.mjs';
import {Arena} from '../training/arena.mjs';
test('PvE fields survive spawn clearance, match commands and repeat',()=>{
  for(const type of ['flat','hills','cover','water','trench','complex']) for(let i=0;i<100;i++){
    const points=[{x:0,z:0},{x:6,z:-3},{x:-5,z:1}];
    const m=pveMap(i,type,points);
    assert.deepEqual(m.commands(0),pveMap(i,type,points).commands(0));
    assert.equal(m.type,type);
    assert.equal(new Set([...m.cells.values()].map(c=>c.kind)).size,type==='complex'?3:type==='flat'?0:1);
    for(const p of points) assert.equal(m.surface(p.x,p.z).height,0);
    if(type==='water') assert.ok(m.commands(0).some(c=>c.endsWith('minecraft:water')));
    const a=new Arena();
    a.version=5;
    a.reset({seed:457,scenario:'mixed',field:type,fieldSeed:i,course:'arsenal'});
    assert.equal(a.terrainType,type);
    for(const e of a.enemies) assert.equal(e.surface(e.x,e.z).height,0);
    if(type==='cover'){
      const {x,z}=m.cells.values().next().value;
      const f=dx=>({x:x+dx,z:z+.5,altitude:0,surface:(a,b)=>a>=x&&a<x+1?m.surface(a,b):{height:0}});
      assert.equal(lineClear(f(-1),f(2)),false);
    }
  }
});
