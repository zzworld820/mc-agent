import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startWebServer } from '../src/web/server.js';
import { createActionRegistry } from '../src/actions/index.js';

test('Web 页面和技能清单离线可加载，默认模型只能看到开放的技能', async t=>{
  t.mock.method(http.Server.prototype,'listen',function(){return this;});
  const actions=createActionRegistry({allowSkills:true,allowCombat:true,allowDig:true});
  actions.setOptions({allowCombat:false});
  const disabled=actions.listActions().filter(s=>['shoot_mob','attack_mob'].includes(s.name));
  assert.equal(disabled.length,2);
  assert.ok(disabled.every(s=>!s.enabledForLLM));
  actions.setOptions({allowCombat:true});
  const server=startWebServer({config:{web:{host:'127.0.0.1',port:0}},actions,
    botHandle:{getBot:()=>null,onStatusChange:()=>()=>{}},chat:{onFeed:()=>()=>{}}});
  t.after(()=>server.stop());
  const [route]=server.server.listeners('request');
  async function get(url) {
    let status,body;
    await route({url,headers:{},method:'GET'},{writeHead(code){status=code;},end(text){body=String(text);}});
    assert.equal(status,200,url);
    return body;
  }
  const {skills}=JSON.parse(await get('/api/skills'));
  const attack=skills.find(s=>s.name==='attack_mob');
  assert.ok(attack.enabledForLLM && attack.isAsync);
  assert.deepEqual(attack.parameters.properties.strategy.enum,['default','rule','shadow','hybrid','ml']);
  assert.ok(skills.some(s=>s.name==='combat_status'));
  const pages={};
  for(const url of ['/','/terrain','/storage']){
    const page=pages[url]=await get(url);
    const scripts=Array.from(page.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g),m=>m[1]);
    assert.ok(scripts.length);
    scripts.forEach(source=>new Function(source));
  }
  for(const name of ['compare_sites','plan_expansion','expand_basement','ensure_cobblestone','hunt_food']) {
    const skill=skills.find(s=>s.name===name);
    assert.equal(skill.enabledForLLM,name!=='compare_sites');
    assert.ok(pages[name==='compare_sites'?'/terrain':'/'].includes(name));
  }
});
