// Optional UI suite: node training/test_web.cjs with Playwright and Chromium installed.
// Requests never reach a live controller, including the queue confirmation test.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {chromium}=require('playwright');
const web=process.env.MG_WEB_DIR||path.join(__dirname,'web');
const root='http://training.test/';
const now=1798413000;
const machines=['mac','ubuntu'];
const devices=Object.fromEntries(machines.map(n=>[n,{compute:true,automatic:true,storage:true,cpu:90,reserve:2}]));
const host={cpu:25,ramUsed:2**32,ramTotal:2**34,diskFree:2**34,cores:10};
const nodes=Object.fromEntries(machines.map(name=>[name,{name,host,busy:true,library:[]}]));
const logs=Array.from({length:80},(_,i)=>({time:now-i,id:'ubuntu/run-'+i+'/console.log'}));
const tasks=[{id:'old-run',version:'V5.5',state:'finished',created:now-100,history:['ubuntu/run-4']}];
const desk={devices,nodes,coordinator:'ubuntu',tasks,logs,recipes:[],events:[],experiments:[],moves:[],storage:{models:'mac'},progress:{},last:{}};
const models={};
for(const [i,size] of ['XL','XXL','3XL'].entries()){
  const stage={kind:'stage',standard:'test',round:1,at:now-100,seconds:3600,win:50,n:2,
    rows:[true,false].map(win=>({win,hp:5,ms:10,ticks:20}))};
  models[size]={size,host:i===2?'mac':'ubuntu',phase:'training',steps:1024,arch:['MLP','CNN+GRU','CNN+LSTM'][i],
    rate:500,stages:[stage],job:{},checkpoint:{steps:512,at:now-5},power:{}};
}
const pve={models,start:now-12000,now,deadline:now+40000,errors:[],bench:[]};
const fleet={nodes:machines.map(name=>({name,host,online:true,local:name==='mac',job:'pve',
  pve:Object.values(models).filter(m=>m.host===name)}))};
async function verify(browser,width){
  const page=await browser.newPage({viewport:{width,height:width===390?844:900},hasTouch:width===390});
  page.setDefaultTimeout(4000);
  const errors=[],writes=[];
  let outage=false, extra=false;
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',route=>{
    const req=route.request(),uri=new URL(req.url()),file=uri.pathname.slice(1)||'index.html';
    if(req.method()!=='GET'){
      writes.push([file,req.postDataJSON()]);
      return route.fulfill({json:{}});
    }
    if(['app.js','desk.js','style.css','pve.css','pve.js','index.html'].includes(file)){
      const body=fs.readFileSync(path.join(web,file),'utf8').replace('<html ','<html data-local-access ');
      return route.fulfill({body,contentType:file.endsWith('js')?'text/javascript':file.endsWith('css')?'text/css':'text/html'});
    }
    const state={node:req.headers()['x-mg-node']||'mac',runs:[],library:[],live:{},limits:{sim:{normal:1}}};
    const response={state,desk,fleet,pve};
    if(outage){
      response.fleet={nodes:[fleet.nodes[0],{name:'ubuntu',online:false}]};
      response.pve={...pve,models:Object.fromEntries(Object.entries(models).map(([k,m])=>[k,{...m,stages:[],offline:m.host==='ubuntu'}]))};
    }
    if(extra)response.desk={...desk,tasks:[...tasks,{id:'pending',strategy:'auto',version:'V5.5',state:'queued',created:now,done:0,value:10,mode:'sim'}]};
    return route.fulfill({json:response[file.split('/')[1]]||{}});
  });
  const read=s=>page.locator(s).innerText();
  const tap=s=>width===390?page.tap(s):page.click(s);
  const open=async param=>{
    await page.goto(root+param);
    await page.waitForFunction(()=>document.querySelector('#desk-time').textContent.startsWith('更新'));
  };
  await open('');
  await page.waitForSelector('#stage-mini .exam-row');
  assert.equal(await page.locator('#live-list button').count(),3);
  assert.equal(await page.locator('#desk aside button').count(),5);
  await page.selectOption('#scope','mac');
  assert.equal(await page.locator('#live-list button').count(),1);
  await tap('#trend button');
  await page.waitForSelector('#pv-chart [data-line]',{state:'attached'});
  assert.equal(await page.locator('#pv-chart [data-line]').count(),3);
  await page.goBack();
  assert.equal(await page.inputValue('#scope'),'mac');
  await tap('#past');
  await page.selectOption('#record-kind','日志');
  await tap('#next-page');
  assert.match(await read('#result-count'),/80 条 · 2/);
  await page.reload();
  await page.waitForSelector('#records-list button');
  assert.match(await read('#result-count'),/80 条 · 2/);
  await page.fill('#quick-search','old-run');
  await page.press('#quick-search','Enter');
  await tap('#records-list button');
  assert.match(await read('#record-body'),/old-run/);
  await tap('#close-record');
  await page.goBack();
  assert.match(await read('#result-count'),/80 条 · 2/);
  extra=true;
  await open('?page=queue');
  assert.doesNotMatch(await read('#queue-rows'),/old-run/);
  assert.match(await read('#queue-rows'),/已占用/);
  await tap('#create-task');
  await page.selectOption('#q-strategy','manual');
  await page.selectOption('#q-prefer','ubuntu');
  assert.match(await read('#q-description'),/ubuntu 已占用/);
  page.once('dialog',d=>d.dismiss());
  await tap('#desk-task button.primary');
  assert.deepEqual(writes,[]);
  page.once('dialog',d=>d.accept());
  await tap('#desk-task button.primary');
  await page.waitForSelector('#desk-task',{state:'hidden'});
  assert.equal(writes.length,1);
  assert.equal(writes[0][1].prefer,'ubuntu');
  assert.equal(writes[0][1].action,'add');
  outage=true;
  await open('');
  await page.waitForSelector('#attention');
  assert.match(await read('#attention'),/离线/);
  assert.equal(await page.locator('#stage-mini .exam-row').count(),0);
  await open('?node=ubuntu&page=models');
  await page.waitForSelector('#archives');
  assert.equal(await page.inputValue('#node-selector'),'ubuntu');
  assert.equal(await page.evaluate(()=>document.body.scrollWidth),width);
  assert.equal(writes.length,1);
  assert.deepEqual(errors,[]);
  await page.close();
  console.log('Verified navigation, history, queue and offline views at',width);
}
(async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROME});
  try{for(const width of [1440,390])await verify(browser,width);}
  finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
