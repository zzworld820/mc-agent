// Same Mac, inputs and masks for every final actor. No world seeds are involved.
import {loadActor} from '../src/combat/model.js';
import {formats} from '../src/combat/tactics.js';
import {cpus} from 'node:os';
import fs from 'node:fs';

const frames=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
const out={};
for(const file of process.argv.slice(3)){
  const actor=loadActor(file);
  const times=[];
  for(const pass of [false,true]){
    actor.reset();
    for(const frame of frames){
      if(frame.reset)actor.reset();
      const t=performance.now();
      const action=actor(frame.obs,frame.mask);
      const duration=performance.now()-t;
      if(!frame.mask[formats[5].actions.indexOf(action)])throw Error('Illegal action');
      if(pass)times.push(duration);
    }
  }
  times.sort((a,b)=>a-b);
  out[file.split('/').at(-1).split('.')[0]]={hardware:cpus()[0].model,n:times.length,
    mean:times.reduce((s,v)=>s+v,0)/times.length,p95:times[Math.ceil(times.length*.95)-1]};
}
console.log(JSON.stringify(out));
