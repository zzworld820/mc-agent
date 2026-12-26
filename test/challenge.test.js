import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Challenge, kit, validateRound, waveCommands, watchScores } from '../training/challenge.mjs';
import { serverProperties } from '../training/fabric.mjs';

const spec = { player:'Alice', mob:'vindicator', tier:'standard', source:'rule' };
const client = new EventEmitter();
const update=(itemName,scoreName,value)=>client.emit('scoreboard_score',{itemName,scoreName,value});

test('挑战服独立，按在线名单发装备，玩家和 MG 的装备及刷怪相同',()=>{
  assert.match(serverProperties(1,'127.0.0.1',true),/level-name=mg_challenge\npvp=false/);
  assert.match(serverProperties(), /level-name=mg_training/);
  for (const player of ['@a','A\nstop','MGTrainer2','Alice Alice','__proto__']) {
    assert.throws(()=>validateRound({...spec,player},['Alice']));
  }
  assert.throws(()=>validateRound({...spec,mob:'player'},['Alice']));
  assert.throws(()=>kit({...spec,source:'../'}));
  const bot={...spec,player:'MGTrainer'};
  assert.deepEqual(kit(spec).map(line=>line.replace('Alice','MGTrainer')),kit(bot));
  assert.deepEqual(waveCommands(spec,4),waveCommands(bot,4));
  assert.equal(waveCommands(spec,1).length,1);
  assert.equal(waveCommands(spec,4).length,2);
  assert.equal(waveCommands(spec,31).length,4);
  assert.equal(waveCommands({...spec,mob:'warden',tier:'easy'},19).length,1);
  assert.equal(waveCommands({...spec,tier:'extreme'},1).length,3);
  assert.match(kit(spec).join('\n'),/cooked_beef 16/);
  assert.ok(!kit({...spec,tier:'extreme'}).some(l=>/armor\.|golden_apple/.test(l)));
});

test('只采用对应玩家的服务器计分，移除监听后不会串局',()=>{
  const {score,close}=watchScores(client,'Alice');
  update('Other','mg_kills',10);
  update('Alice','other',12);
  assert.equal(score.kills,null);
  update('Alice','mg_kills',2);
  close();
  update('Alice','mg_kills',6);
  assert.equal(score.kills,2);
});

function fake(cancel) {
  const bot = Object.assign(new EventEmitter(),{players:{Alice:{},Viewer:{}},entities:{},_client:client});
  const log=[];
  const arena={bot,server:{},commands(...lines){
    log.push(...lines);
    if(lines.some(l=>l.includes('mg_kit 1'))) {
      update('Alice','mg_kills',0);
      update('Alice','mg_death',0);
      update('Alice','mg_kit',1);
    }
    if(lines.some(l=>l.startsWith('summon '))) {
      update('Alice','mg_kills',1);
      update('Alice','mg_death',1);
    }
  }};
  const io={stop:()=>false,cancel,publish(phase) {
    if(phase==='ready' && !cancel()) update('Alice','mg_ready',1);
  }};
  return {game:new Challenge(arena,io),log};
}
test('旁观玩家未确认时取消不清背包、不切换模式、不生成怪物',async()=>{
  const {game,log}=fake(()=>true);
  const row=await game.run(spec);
  assert.equal(row.ranked,false);
  assert.ok(!log.some(l=>/^(clear|gamemode|summon|tp) /.test(l)));
  assert.equal(client.listenerCount('scoreboard_score'),0);
});
test('本人确认后倒计时、开局、按死亡结算并恢复旁观',async()=>{
  const {game,log}=fake(()=>false);
  const row=await game.run(spec);
  assert.deepEqual([row.kills,row.wave,row.ranked,row.reason],[1,1,true,'阵亡']);
  assert.ok(log.includes('gamemode spectator Alice'));
  assert.ok(log.includes('gamemode adventure Alice'));
  assert.ok(!log.some(l=>l.includes('Viewer')));
  assert.ok(log.some(l=>l.includes('minecraft.killed:minecraft.vindicator')));
  assert.equal(client.listenerCount('scoreboard_score'),0);
});
