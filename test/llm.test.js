import test from 'node:test';
import assert from 'node:assert/strict';
import { createActionRegistry } from '../src/actions/index.js';
import { chatCompletion } from '../src/chat/llm.js';

test('所有工具名唯一，随机探索与定向探索可分别调用', () => {
  const registry = createActionRegistry({allowDig:true, allowSkills:true, allowCombat:true, allowAutonomy:true, allowTerrainLLM:true});
  const names = registry.toolDefinitions.map(t => t.function.name);
  assert.equal(new Set(names).size, names.length);
  assert.ok(names.includes('explore_area') && names.includes('explore_random'));
});

test('400 诊断只在终端显示脱敏信息', async t => {
  const config = {baseUrl:'https://example.test',model:'test',apiKey:'fake-key',timeoutMs:1000};
  const output = [];
  t.mock.method(console,'error',(...args)=>output.push(args.join(' ')));
  t.mock.method(globalThis,'fetch',async()=>Response.json({error:{
    code:'invalid_request_error', param:'tools', message:'duplicate name fake-key sk-abcdef'
  }},{status:400}));
  await assert.rejects(chatCompletion(config,[]), e=>e.message.includes('400') && !e.message.includes('duplicate'));
  assert.match(output[0], /tools duplicate name/);
  assert.doesNotMatch(output[0], /fake-key|abcdef/);
});

import { runAgentLoop } from '../src/chat/agentLoop.js';
import { createChatHandler } from '../src/chat/chatHandler.js';
import { getRecentLogs } from '../src/logger.js';

const llm = {baseUrl:'https://api.deepseek.com',model:'deepseek-flash',apiKey:'fake-key',timeoutMs:1000};
function mockReplies(t, choices) {
  const requests = [];
  t.mock.method(globalThis,'fetch',async (_, opts)=>{
    requests.push(JSON.parse(opts.body));
    assert.ok(choices.length, '出现额外模型请求');
    return Response.json({choices:[choices.shift()],usage:{completion_tokens:42,completion_tokens_details:{reasoning_tokens:0}}});
  });
  return requests;
}
function call(name, args='{}', finish_reason='tool_calls') {
  return {finish_reason,message:{role:'assistant',content:null,tool_calls:[{id:'a',type:'function',function:{name,arguments:args}}]}};
}
const empty = {finish_reason:'stop',message:{role:'assistant',content:''}};

test('地形扫描只由回调续做一次，原始建房请求与地图一起进入选址',async t=>{
  const requests = mockReplies(t,[call('scan_terrain'),call('plan_site','{"x":-568,"z":18}')]);
  let finish;
  const calls = [];
  const actions = {tasks:{onFinish(fn){finish=fn;}},toolDefinitions:[],
    async runDetailed(name,args) {
      calls.push([name,args]);
      return {status:'started',task_id:calls.length,message:'已启动'+name};
    }};
  const chat=createChatHandler({npc:{name:'阿方',memorySize:10,allowTerrainLLM:true},llm,actions});
  chat.attach({username:'AgentBot',on(){},chat(){}});
  const msg='选个合适地方盖房子吧';
  await chat.sendFromWeb(msg,{echoToGame:false});
  assert.equal(requests.length,1);
  assert.equal(requests[0].max_tokens,16384);
  assert.equal(requests[0].thinking.type,'enabled');
  assert.equal(requests[0].reasoning_effort,'max');
  await finish({task:{owner:'WebUser',label:'扫描地形',skill:'scan_terrain'},ok:true,result:'扫描完成',
    feedback:{status:'success',building:{blueprint:'shelter_basic',rotation:90},data:{map_origin:[-600,-2],resolution:2}}});
  assert.equal(requests.length,2);
  assert.ok(requests[1].messages.some(m=>m.content.includes(msg)));
  assert.match(requests[1].messages.at(-1).content,/map_origin/);
  assert.deepEqual(calls,[['scan_terrain',{}],['plan_site',{x:-568,z:18,blueprint:'shelter_basic',rotation:90}]]);
  assert.ok(getRecentLogs().some(l=>l.message.includes('finish_reason=tool_calls completion_tokens=42 reasoning_tokens=0')));
});

test('截断调用绝不执行，空结果最多再请求一次',async t=>{
  const requests=mockReplies(t,[call('build_shelter','{"x":','length'),empty]);
  const result=await runAgentLoop({llm,actions:{runDetailed:assert.fail},messages:[],context:{}});
  assert.match(result,/暂停/);
  assert.equal(requests.length,2);
});
test('空结果重试成功且其他服务不附带 DeepSeek 参数',async t=>{
  const requests=mockReplies(t,[empty,{finish_reason:'stop',message:{content:'已收到'}}]);
  const result=await runAgentLoop({llm:{...llm,baseUrl:'https://example.test'},actions:{},messages:[],context:{}});
  assert.equal(result,'已收到');
  assert.equal(requests[0].thinking,undefined);
});

test('每轮刷新状态，后台动作启动后等待回调，不抢占任务',async t=>{
  const first=call('inventory');
  first.message.reasoning_content='test-only';
  const second=call('repair_home');
  second.message.tool_calls.push(...call('mine_blocks').message.tool_calls);
  const requests=mockReplies(t,[first,second]);
  const called=[];
  const actions={runDetailed:async name=>{
    called.push(name);
    return name==='inventory'?{status:'success'}:{status:'started',message:'已开始修复'};
  }};
  const reply=await runAgentLoop({llm,actions,context:{},messages:[{role:'system',content:''}],
    getSystem:()=>String(called.length)});
  assert.equal(reply,'已开始修复');
  assert.deepEqual(called,['inventory','repair_home']);
  assert.equal(requests[1].messages[0].content,'1');
  assert.equal(requests[1].messages[1].reasoning_content,'test-only');
});

test('深度思考可关闭，修家工具已注册',async t=>{
  const requests=mockReplies(t,[empty]);
  await chatCompletion({...llm,thinking:false},[]);
  assert.equal(requests[0].thinking.type,'disabled');
  assert.equal(requests[0].reasoning_effort,undefined);
  const registry=createActionRegistry({allowSkills:true});
  assert.ok(registry.toolDefinitions.some(t=>t.function.name==='repair_home'));
});

import { classifyEffort, nextEffort, gameClock } from '../src/chat/effort.js';
test('分档、失败升档、成功回落与游戏时钟',async t=>{
  const requests=mockReplies(t,[empty,empty,empty,empty]);
  for(const [msg,effort] of [['你好','high'],['砍一棵树','high'],['先回家再合成木剑','high'],['做大做强','max']]){
    assert.equal(classifyEffort(msg),effort);
    await chatCompletion({...llm,effort},[]);
    assert.equal(requests.at(-1).thinking.type,'enabled');
    assert.equal(requests.at(-1).reasoning_effort,effort);
  }
  assert.equal(nextEffort('high',{status:'failed'}),'max');
  assert.equal(nextEffort('high',{status:'partial'}),'max');
  assert.equal(nextEffort('max',{status:'success'}),'high');
  assert.equal(nextEffort('high',{status:'cancelled'}),'high');
  assert.equal(gameClock(0).time,'06:00');
  assert.equal(gameClock(12000).secondsToDusk,0);
});

test('同一玩家中途闲聊不替换任务目标，失败后按原任务升档',async t=>{
  const reply={finish_reason:'stop',message:{role:'assistant',content:'好的'}};
  const requests=mockReplies(t,[call('chop_tree'),reply,reply]);
  let finish;
  const actions={tasks:{onFinish(fn){finish=fn;}},toolDefinitions:[],
    async runDetailed(){return {status:'started',task_id:55,message:'开始砍树'};}};
  const chat=createChatHandler({npc:{name:'阿方',memorySize:10},llm,actions});
  chat.attach({username:'AgentBot',on(){},chat(){}});
  await chat.sendFromWeb('砍一棵树',{echoToGame:false});
  await chat.sendFromWeb('你好',{echoToGame:false});
  await finish({task:{id:55,owner:'WebUser',label:'砍树',skill:'chop_tree'},ok:false,result:'没有树',feedback:{status:'failed'}});
  assert.equal(requests[1].thinking.type,'enabled');
  assert.equal(requests[1].reasoning_effort,'high');
  assert.equal(requests[2].reasoning_effort,'max');
  assert.match(requests[2].messages.at(-1).content,/砍一棵树/);
});

test('私聊和关闭公屏的语音不触发公开播报，异步任务结束仍遵守原设置', async t => {
  const answer = { finish_reason:'stop', message:{role:'assistant',content:'完成了'} };
  mockReplies(t, [call('chop_tree'),answer,call('chop_tree'),answer,answer]);
  let finish, whisper, taskId = 0;
  const spoken = [], publicChat = [], whispers = [];
  const actions = {describeActivity:()=>'', tasks:{ onFinish(fn){ finish=fn; } },toolDefinitions:[],
    async runDetailed(){return {status:'started',task_id:++taskId,message:'开始砍树'};}};
  const chat = createChatHandler({npc:{name:'阿方',memorySize:10},llm,actions});
  chat.attach({ username:'AgentBot', entity:{}, players:{}, inventory:{items:()=>[]}, on(event,fn){ if(event==='whisper') whisper=fn; },
    chat(text){publicChat.push(text);}, whisper(_,text){whispers.push(text);} });
  chat.onAssistantReply(msg => spoken.push(msg));
  const complete = (id, isWhisper) => finish({task:{ id, owner:'zz',isWhisper, label:'砍树',skill:'chop_tree' },
    ok:true,result:'成功',feedback:{status:'success'}});
  whisper('zz','砍树');
  await complete(1, true);
  await chat.sendFromVoice('砍树',{player:'zz',echoToGame:false});
  await complete(2, false);
  assert.equal(whispers.length,2);
  assert.deepEqual(publicChat,[]);
  assert.deepEqual(spoken,[]);
  await chat.sendFromVoice('你好',{player:'zz'});
  assert.equal(spoken.length,1);
  assert.equal(publicChat.length,1);
});

test('语音断线时仍在等待模型，迟到的工具调用不再执行', async t => {
  const controller = new AbortController();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    controller.abort();
    return Response.json({choices:[call('chop_tree')]});
  });
  const actions = { tasks:{ onFinish(){} }, toolDefinitions:[], async runDetailed(){ calls++; } };
  const chat = createChatHandler({npc:{name:'阿方',memorySize:10},llm,actions});
  assert.equal(await chat.sendFromVoice('砍树',{signal:controller.signal}), '');
  assert.equal(calls,0);
});
