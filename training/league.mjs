import fs from 'node:fs';
import {pathToFileURL} from 'node:url';
import {Arena} from './arena.mjs';
import {loadActor} from '../src/combat/model.js';
import {choose} from '../src/combat/tactics.js';
import {styles} from './rivals.mjs';

export function match(left,right,seed,swap) {
  const a=new Arena(typeof right==='string'?null:right);
  if(typeof right==='string' && !styles.includes(right)) throw Error('Unknown sparring style');
  a.version=6;
  a.reset({scenario:'duel',seed,grade:12,course:'arsenal',level:2,swap,
    style:typeof right==='string'?right:null});
  let firstHit = null;
  for(;;) {
    const d=choose(a.state,'ml',left,Infinity);
    if(d.fallback) throw Error(d.fallback);
    const r=a.step(d.action);
    if (firstHit === null && (a.me.hp < 20 || a.enemies[0].hp < 20)) firstHit = r.info.steps;
    if(!r.terminated && !r.truncated) continue;
    const hp=[a.me.hp,a.enemies[0].hp];
    const winner=hp[0]>0 && hp[1]<=0?1:hp[1]>0 && hp[0]<=0?-1:0;
    return {seed,swap,terrain:a.terrainType,steps:r.info.steps,winner,hp,firstHit};
  }
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const {left,opponents,seed,pairs}=JSON.parse(fs.readFileSync(0,'utf8'));
  const actor=loadActor(left);
  const records=opponents.map(({file,style,id})=>{
    const other=file?loadActor(file):style;
    const games=[];
    for(let i=0;i<pairs;i++) for(const swap of [false,true]) games.push(match(actor,other,seed+i,swap));
    return {id,games};
  });
  console.log(JSON.stringify(records));
}
