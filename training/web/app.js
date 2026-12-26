'use strict';
const el = id => document.getElementById(id);
const text = (id, value) => { el(id).textContent = value; };
const names = {
  sword:'剑', axe:'斧', bow:'弓', crossbow:'弩', trident:'三叉戟', mace:'重锤', spear:'长矛',
  pickaxe:'镐', shovel:'锹', hoe:'锄', fist:'徒手', arsenal:'多武器切换',
  zombie:'僵尸', skeleton:'骷髅', pack:'僵尸群', mixed:'混合敌人', escape:'撤离',
  duel:'模拟对战', terrain:'变地形', clutch:'落地水', opponent:'对手', creeper:'苦力怕', sim:'模拟', fabric:'实战',
  starting:'正在初始化', training:'训练中', evaluating:'模拟验证中', stopping:'正在停止',
  saving:'正在保存', stopped:'已关闭', paused:'已暂停', failed:'训练失败', interrupted:'意外中断', finished:'已完成',
};
const fmt = n => n == null ? '—' : n.toLocaleString('zh-CN');
const mg = i => 'MG ' + String(i + 1).padStart(2,'0');
const stamp = r => new Date(r.started * 1000).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
let token = sessionStorage.getItem('mg-training') || '';
let data, timer, pending = false, version = 0;
function options(id, pairs, preferred) {
  const field = el(id);
  const key = JSON.stringify(pairs);
  if (field.dataset.key === key) {
    if (preferred && pairs.some(([k]) => k === preferred)) field.value = preferred;
    return;
  }
  const previous = field.value;
  field.replaceChildren(...pairs.map(([k,v]) => new Option(v,k)));
  field.dataset.key = key;
  const choice = preferred ?? previous;
  if (pairs.some(([k]) => k === choice)) field.value = choice;
}

function node(tag, value) {
  const item = document.createElement(tag);
  if (value != null) item.textContent = value;
  return item;
}

function table(id, rows) {
  el(id).replaceChildren(...rows.map((fields, i) => {
    const tr = node('tr');
    if (id === 'workers') tr.dataset.index = i;
    for (const field of fields) {
      const td = node('td');
      td.append(field ?? '—');
      tr.append(td);
    }
    return tr;
  }));
}

const tierInfo = {
  easy:'钻石套 · 牛排 64 份 · 金苹果 8 个 · 每波 1 只 · 间隔 10 秒',
  standard:'铁套 · 牛排 16 份 · 金苹果 2 个 · 每 3 波增加 1 只，最多 4 只 · 间隔 5 秒',
  extreme:'无甲 · 牛排 3 份 · 无金苹果 · 每波 3 只 · 无休息时间'
};
function showChallenge() {
  const c = data.challenge || {phase:'closed'};
  const {phase,live,last} = c;
  const running = !!c.id, lobby=phase==='lobby';
  const mg = 'MGTrainer';
  const actors = data.runs.filter(r=>r.exported && [3,4].includes(r.abi));
  const policy = id=>id==='rule' ? '规则' : actors.some(a=>a.id===id) ? stamp(actors.find(a=>a.id===id)) : id.slice(-8);
  const who = r=>r.player===mg ? 'MG · '+policy(r.source) : r.player;
  const enemy = mob=>Array.from(el('enemy').options).find(o=>o.value===mob)?.textContent;
  const result = r=>who(r)+' · '+enemy(r.mob)+' · 第 '+r.wave+' 波 · '+r.kills+' 击杀 · '+r.seconds+' 秒';
  const phases = {closed:'',starting:'正在开服',lobby:'等待上场',preparing:'准备中',ready:'等待本人确认',countdown:'倒计时',playing:'挑战中',stopping:'正在关服'};
  text('round-status',phases[phase]);
  if (running && !el('challenge').open && el('challenge').dataset.session!==c.id) el('challenge').open=true;
  el('challenge').dataset.session=c.id||'';
  options('contestant',[['','选择在线玩家'],...(c.players||[]).map(p=>[p,p]),[mg,'MG']], live?.player);
  options('policy',[['rule','规则策略'],...actors.map(r=>[r.id,stamp(r)+' · V'+r.abi+' · '+names[r.backend]])],live?.source);
  if (live) {el('enemy').value=live.mob; el('tier').value=live.tier;}
  const player=el('contestant').value;
  el('policy-label').hidden=player!==mg;
  for(const id of ['enemy','tier','contestant','policy']) el(id).disabled=pending || (running && !lobby);
  el('open-arena').hidden=running;
  el('open-arena').disabled=pending || !!data.active || !data.fabric;
  el('close-arena').hidden=!running;
  el('close-arena').disabled=pending || phase==='stopping';
  el('play').hidden=!lobby;
  el('play').disabled=pending || !player;
  el('cancel-round').hidden=!c.round || phase==='stopping';
  el('cancel-round').disabled=pending;
  text('kit',tierInfo[el('tier').value]);
  const address=data.game ? data.game.host+':'+data.game.port : '页面上的地址';
  const tip = {
    closed:data.active?'请先暂停并保存训练，再开启挑战服。':!data.fabric?'请先在 Ubuntu 初始化 Fabric。':'开启后用 Java 1.21.11 进入独立挑战世界，默认旁观。挑战不写入训练经验。',
    lobby:'连接 '+address+'，选自己的游戏名并发起挑战，或选择 MG 观战。开局会重置参赛者的挑战背包。其他人保持旁观。',
    ready:live?.player+' 请在游戏中输入 /trigger mg_ready 确认参赛，90 秒内有效。',
    countdown:live?.player+' 将在 '+live?.countdown+' 秒后开战',
    playing:live && result(live)+' · 本波 '+(live.waveSeconds??0)+' 秒',
  };
  text('instructions',tip[phase]||phases[phase]);
  text('round-result',last?'上一局 · '+result(last)+' · '+last.reason+(last.ranked?'':'（未计入排名）'):'');
  text('round-error',c.message||'');
  const board = new Map();
  for(const r of c.scores||[]) {
    if(r.mob!==el('enemy').value || r.tier!==el('tier').value || !r.ranked) continue;
    const key = r.player+'/'+r.source, row=board.get(key)||{best:r,count:0};
    row.count++;
    if(r.kills>row.best.kills) row.best=r;
    board.set(key,row);
  }
  const rows=Array.from(board.values()).sort((a,b)=>b.best.kills-a.best.kills)
    .map(({best:r,count})=>[who(r),r.kills,r.wave,r.seconds+' 秒',count]);
  table('ranking',rows.length?rows:[['本组暂无成绩']]);
}
function arenaAction(action) {
  const args={action};
  if(action!=='open') args.id=data.challenge.id;
  if(action==='play') {
    args.player=el('contestant').value;
    args.mob=el('enemy').value;
    args.tier=el('tier').value;
    args.source=args.player==='MGTrainer'?el('policy').value:'rule';
  }
  if(action==='cancel') args.round=data.challenge.round;
  return command('challenge',args);
}
for(const [id,action] of Object.entries({'open-arena':'open','close-arena':'close',play:'play','cancel-round':'cancel'}))
  el(id).onclick=()=>arenaAction(action);
for(const id of ['contestant','tier','enemy']) el(id).onchange=showChallenge;

function render() {
  showChallenge();
  const {live:s, active, runs, selected} = data;
  const run = runs.find(r => r.id === selected), job = runs.find(r => r.id === active);
  const game = data.game;
  el('join').hidden = !game;
  if (game) {
    text('address', game.host + ':' + game.port);
    const ready = job?.backend === 'fabric' && ['training','evaluating'].includes(job.phase);
    const scope = game.host === '127.0.0.1' ? '仅训练主机' : '局域网';
    text('availability', data.challenge?.id ? '挑战服 · '+el('round-status').textContent : ready ? scope + ' · ' + game.spectatorSlots + ' 个观战名额' :
      job?.backend === 'fabric' ? names[job.phase] : '未开服 · 可开启挑战服或 Fabric 训练');
  }
  const records = runs.map(r => [r.id, stamp(r) + ' · ' + names[r.backend] + ' · ' + names[r.phase]]);
  options('history', [['','最近一轮'], ...records]);
  const sources = [];
  for (const r of runs) {
    const label = stamp(r) + ' ' + names[r.backend];
    if (r.checkpoint) sources.push([r.id+'/checkpoint', label+' · 最新']);
    if (r.best) sources.push([r.id+'/best', label+' · 最佳']);
  }
  sources.push(['new','从零训练']);
  const generation = active ? 'active-'+active : (runs[0]?.id ?? 'empty');
  const changed = el('resume').dataset.run !== generation;
  options('resume', sources, job?.resume ?? (changed ? sources[0][0] : undefined));
  el('resume').dataset.run = generation;
  if (job || (changed && runs.length)) {
    el('backend').value = runs[0].backend;
    el('profile').value = runs[0].profile;
  }
  const backend = el('backend').value, profile = el('profile').value;
  const unavailable = backend === 'fabric' && !data.fabric;
  const closing = job && ['stopping','saving'].includes(job.phase);
  const busy = pending || !!closing || !!data.challenge?.id;
  for (const id of ['backend','profile','resume']) el(id).disabled = !!job || pending;
  text('phase', names[(job ?? runs[0])?.phase] || '未启动');
  el('toggle').setAttribute('aria-checked', String(!!job && !closing));
  el('start').classList.toggle('danger', !!job);
  el('toggle').disabled = el('start').disabled = busy || (!job && unavailable);
  el('pause').hidden = !job || !!closing;
  el('pause').disabled = busy;
  text('start', closing ? '保存中…' : job ? '停止训练' : el('resume').value === 'new' ? '开始训练' : '继续训练');
  const n = data.limits[backend][profile];
  text('hint', data.challenge?.id ? '请先关闭挑战服，再启动训练。' : unavailable ? 'Fabric 训练服尚未初始化。请在 Ubuntu 上完成训练服准备。' :
    (job ? job.workers : n) + ' 个 MG 共享一个策略 · ' +
    (job ? '关闭页面不影响训练。停止或暂停会保存断点并退出，继续时从断点新开一轮。' : '启动后持续训练，直到你关闭。续训会保留原始断点。') +
    (selected && selected !== runs[0]?.id ? ' 下方为历史数据，开关始终控制当前任务。' : ''));
  const recent = s.recent || {}, elapsed = s.elapsed || 0;
  const hours = Math.floor(elapsed / 3600), mins = Math.floor(elapsed / 60) % 60;
  const label = recent.episodes ? '近 ' + recent.episodes + ' 局' : '等待回合结束';
  const cards = [
    ['策略累计步数',fmt(s.steps), '本轮新增 ' + fmt(s.added)],
    ['任务成功率',recent.win == null ? '—' : recent.win + '%',label],
    ['平均击杀耗时',recent.seconds == null ? '—' : '约 ' + recent.seconds + ' 秒','近百局成功击杀 · 按游戏步估算'],
    ['本轮战斗',fmt(s.total),hours+' 小时 '+mins+' 分钟'],
  ];
  el('cards').replaceChildren(...cards.map(([k,v,note])=>{
    const div = node('div');
    div.append(node('small',k),node('strong',v),node('small',note));
    return div;
  }));
  const skills = Object.entries(s.skills || {});
  table('skills', skills.length ? skills.map(([name, info]) => {
    const wins = info.recent.reduce((a,b)=>a+b,0);
    const bar = node('progress');
    bar.max = 40; bar.value = wins; bar.setAttribute('aria-label',names[name]+' 考核胜场');
    return [names[name], 'Lv.'+(info.level+1), bar, wins+' / '+info.recent.length,fmt(info.count)];
  }) : [['等待课程分配']]);
  const workers = s.workers || [];
  options('watch', workers.length ? workers.map((_,i)=>[String(i),mg(i)]) : [['','暂无 MG']]);
  table('workers',workers.map((w,i)=>[mg(i),names[w.held],names[w.scenario],w.hp == null ? '—' : w.hp+' / 20']));
  text('rate', s.rate == null ? '' : (active === selected ? '' : '本轮平均 ') + s.rate + ' 步/秒');
  const score = s.assessment;
  const best = s.best;
  text('report', (score ? '固定模拟验证 · 最近 '+score.wins+'/'+score.trials+'，本轮最佳 '+best.wins+'/'+best.trials+'。'
    : '等待首次模拟验证。训练成功率包含探索和撤离任务。') +
    (run?.exported ? ' 已导出候选模型。' : '') + (run?.phase === 'failed' ? ' 本轮训练失败，请展开日志。' : ''));
  if (score?.scenarios) {
    const scores = Object.entries(score.scenarios).map(([k,v])=>names[k]+' '+v+'/12');
    el('report').append(node('br'), scores.join(' · '));
  }
  el('events').replaceChildren(...(s.notices || []).slice().reverse().map(msg=>node('li',msg)));
  const params = ['模型 v'+fmt(s.abi), '输入 '+fmt(s.inputs)+' 维', '参数 '+fmt(s.parameters), '计算设备 '+(s.device||'—'), '学习率 '+fmt(s.lr), '探索系数 '+fmt(s.entropy), '平均奖励 '+fmt(recent.reward),
    '近百局死亡 '+fmt(recent.deaths), 'CPU 线程 '+fmt(run?.threads), '断点 '+(run?.checkpoint?'已保存':'待保存'),
    ...Object.entries(s.metrics || {}).map(([k,v])=>k+' '+v)];
  text('params',params.join('   /   '));
  text('log', data.log || '暂无日志');
  if (job && selected === active && s.updated && data.time-s.updated>30)
    text('connection', '数据已延迟 '+Math.floor(data.time-s.updated)+' 秒');
  draw();
}

function canvas(id) {
  const c=el(id), w=c.clientWidth, h=c.clientHeight, d=devicePixelRatio || 1;
  c.width=w*d; c.height=h*d;
  const x=c.getContext('2d');
  x.scale(d,d); x.font='12px system-ui'; x.fillStyle='#9baac0'; x.textAlign='center';
  return {x,w,h};
}
function draw() {
  if (!data || el('login').hidden === false) return;
  const {x,w,h}=canvas('chart'), metric=el('metric').value;
  const pts=(data.live.history || []).filter(p=>p[metric]!=null);
  if (pts.length<2) x.fillText('等待更多回合数据',w/2,h/2);
  else {
    const values=pts.map(p=>p[metric]), low=Math.min(0,...values);
    const high=metric==='win'?100:Math.max(1,...values);
    const y=v=>12+(h-45)*(high-v)/(high-low);
    const min=pts[0].step, max=pts.at(-1).step;
    const pos=p=>43+(p.step-min)*(w-55)/Math.max(1,max-min);
    for(let i=0;i<5;i++){
      const v=low+(high-low)*i/4;
      x.strokeStyle='#2a3544'; x.beginPath(); x.moveTo(43,y(v)); x.lineTo(w-12,y(v)); x.stroke();
      x.textAlign='right'; x.fillText(+v.toFixed(1),36,y(v)+4);
    }
    x.textAlign='left'; x.fillText(fmt(min)+' 步',43,h-6);
    x.textAlign='right'; x.fillText(fmt(max)+' 步',w-12,h-6);
    x.beginPath(); for(const p of pts) x.lineTo(pos(p),y(p[metric]));
    x.strokeStyle='#8ef2c6'; x.lineWidth=2; x.stroke();
    const fill=x.createLinearGradient(0,0,0,h);
    fill.addColorStop(0,'#76edbf40'); fill.addColorStop(1,'#76edbf00'); x.fillStyle=fill;
    x.lineTo(w-12,h-33); x.lineTo(43,h-33); x.closePath(); x.fill();
  }
  const m=canvas('map'), ctx=m.x, worker=data.live.workers?.[+el('watch').value];
  text('watch-note',worker?.scenario ? names[worker.course]+' · '+names[worker.scenario]+' · '+worker.hp+' HP'+(worker.waveSeconds!=null && worker.scenario!=='clutch'?' · 本波 '+worker.waveSeconds.toFixed(1)+' 秒':'') : '等待战场快照');
  ctx.translate(m.w/2,m.h/2);
  drawPerception(worker);
  const enemies=worker?.targets || [];
  const scale=94/Math.max(12,...enemies.map(([,r,f])=>Math.hypot(r,f)));
  ctx.strokeStyle='#334353';
  for(let i=4;i*scale<=96;i+=4){ctx.beginPath();ctx.arc(0,0,i*scale,0,2*Math.PI);ctx.stroke();}
  ctx.fillStyle='#8ef2c6';ctx.fillRect(-5,-5,10,10);
  for(const [name,r,f] of enemies) {
    ctx.fillStyle='#ffb27b';ctx.fillRect(r*scale-4,-f*scale-4,8,8);
    ctx.fillText(names[name] || name,r*scale,-f*scale+(f>0?17:-9));
  }
}

let selectedTile=12;
const materials = {
  unknown:'未知',void:'深坑',air:'空气',stone:'石头',slab:'半砖',ice:'冰',grass:'草地',soul_sand:'灵魂沙',
  barrier:'屏障',lava:'岩浆',water:'水',solid:'实体',wood:'木头',dirt:'泥土',sand:'沙子',gravel:'砂砾',
  snow:'雪',carpet:'地毯',stairs:'楼梯',fence:'围栏',wall:'墙',leaves:'树叶',plant:'植物',climb:'攀爬物',
  blue_ice:'蓝冰',slime:'黏液块',honey:'蜂蜜块',web:'蛛网',powder_snow:'细雪',fire:'火',magma:'岩浆块',
  cactus:'仙人掌',berry:'浆果丛',bed:'床',trapdoor:'活板门',door:'门',glass:'玻璃',spike:'滴水石',mud:'泥',
  farmland:'耕地',hay:'干草',path:'小径',other:'其他'
};
function drawPerception(worker) {
  const grid=worker?.grid;
  el('perception').hidden=!grid;
  if (!grid) return;
  text('sense-title',mg(+el('watch').value)+' · 地形与补给');
  text('inventory','饥饿值 '+worker.food+' / 20 · 可吃物品 '+worker.meals+' 份 · 其中金苹果 '+worker.gold+' 个');
  const cell=i=>{
    const [ground,feet,head,y,space,,,risk]=grid.slice(i*8,i*8+8);
    const label=n=>materials[data.live.blocks[Math.round(n*64)]] || '未知';
    const btn=node('button');
    const h=Number((12*y).toFixed(2));
    const height=ground===0?'?':label(ground)==='深坑'?'≤−12':(h>0?'+':'')+h;
    btn.append(node('small',(i===12?'MG · ':'')+label(ground)),node('b',height));
    btn.dataset.index=i;
    btn.classList.toggle('risk',!!risk);
    btn.classList.toggle('chosen',i===selectedTile);
    btn.title='脚部 '+label(feet)+' · 头部 '+label(head)+' · 净空 '+(space===1?'≥':'')+Number((space*4).toFixed(2))+' 格';
    if (i===selectedTile) text('tile-detail',btn.title);
    btn.onclick=()=>{selectedTile=i;drawPerception(worker);};
    return btn;
  };
  el('extra').replaceChildren(...[28,27,26,25].map(cell));
  el('grid').replaceChildren(...Array.from({length:25},(_,i)=>cell(20-5*Math.floor(i/5)+i%5)));
}

async function api(path, params) {
  const resp = await fetch('/api/'+path, {
    headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
    method:params?'POST':'GET',body:params?JSON.stringify(params):undefined,signal:AbortSignal.timeout(8000),
  });
  const payload=await resp.json();
  if(resp.status===401) logout();
  if(!resp.ok) throw Error(payload.error || '请求被拒绝');
  return payload;
}
function logout(){
  token=''; sessionStorage.removeItem('mg-training'); clearTimeout(timer); version++;
  el('login').hidden=false; document.querySelector('main').hidden=el('logout').hidden=true;
  text('connection','未连接');
}
async function poll(){
  clearTimeout(timer);
  const id=++version;
  try {
    const state=await api('state?id='+el('history').value);
    if(id!==version) return;
    data=state;
    sessionStorage.setItem('mg-training',token);
    el('login').hidden=true; document.querySelector('main').hidden=el('logout').hidden=false;
    text('connection','已连接'); text('auth-error','');
    render();
  } catch(e) {
    text('connection','连接中断');
    if(!el('login').hidden) text('auth-error',e.message);
    for(const key of ['toggle','pause','start','open-arena','play','close-arena','cancel-round']) el(key).disabled=true;
  } finally {
    if(token && id===version) timer=setTimeout(poll,1800);
  }
}
async function command(action,params) {
  if(pending || !data) return;
  const args=params || (action==='start' ? {backend:el('backend').value,profile:el('profile').value,resume:el('resume').value} : {id:data.active});
  text('error',''); pending=true; render();
  try {
    await api(action,args);
    if(!params) el('history').value='';

  } catch(e) { text('error',e.message); }
  finally { pending=false; if(token) await poll(); }
}
el('auth').onsubmit=e=>{e.preventDefault(); token=el('key').value.trim();el('key').value='';poll();};
el('logout').onclick=logout;
el('start').onclick=el('toggle').onclick=()=>command(data.active?'stop':'start');
el('pause').onclick=()=>command('pause');
el('watch').onchange=el('metric').onchange=draw;
el('history').onchange=poll;
for(const id of ['backend','profile','resume']) el(id).onchange=render;
el('workers').onclick=e=>{ const tr=e.target.closest('tr[data-index]');if(tr){el('watch').value=tr.dataset.index;draw();} };
window.addEventListener('resize',draw);
if(token) poll();
