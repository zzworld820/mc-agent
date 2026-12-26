import { Arena } from './arena.mjs';
import { loadActor } from '../src/combat/model.js';
import { choose } from '../src/combat/tactics.js';
import { courses } from './loadout.mjs';

export function compare(actor) {
  const arena=new Arena(), scores={};
  for (const [i,course] of courses.entries()) {
    for (const [j,scenario] of ['zombie','skeleton','pack','terrain','clutch'].entries()) {
      arena.reset({course,scenario,level:1,seed:3000000000+i*10+j});
      while (true) {
        const d=choose(arena.state,'ml',actor,Infinity);
        if (d.fallback) throw Error(d.fallback);
        const r=arena.step(d.action);
        if (!r.terminated && !r.truncated) continue;
        scores[scenario]=(scores[scenario]??0)+Number(r.info.success);
        break;
      }
    }
  }
  return {scores,wins:Object.values(scores).reduce((n,v)=>n+v,0),trials:5*courses.length};
}
console.log(JSON.stringify(process.argv.slice(2).map(file=>compare(loadActor(file)))));
