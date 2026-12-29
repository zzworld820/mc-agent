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
const bytes = n => {
  if (n == null) return '—';
  if (n >= 1099511627776) return (n / 1099511627776).toFixed(2) + ' TiB';
  if (n >= 1073741824) return (n / 1073741824).toFixed(n >= 10737418240 ? 1 : 2) + ' GiB';
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MiB';
  return Math.round(n / 1024) + ' KiB';
};
const cpuText = h => h?.cpu == null ? '—' : h.cpu.toFixed(1) + '%' + (h.cores ? ' · ' + h.cores + ' 核' : '') + (h.cpuTemp != null ? ' · ' + Math.round(h.cpuTemp) + '°C' : '');
const ramText = (h, fallback) => {
  if (h?.ramUsed != null && h?.ramTotal != null) {
    const gib = 1073741824;
    const pct = h.ramTotal > 0 ? Math.round(h.ramUsed * 100 / h.ramTotal) : 0;
    return (h.ramUsed / gib).toFixed(1) + ' / ' + (h.ramTotal / gib).toFixed(1) + ' GiB (' + pct + '%)';
  }
  return fallback?.memory != null ? '可用 ' + fallback.memory + ' GiB' : '—';
};
function sparkline(history, hasGpu) {
  if (!Array.isArray(history) || !history.length) return null;
  const ns = 'http://www.w3.org/2000/svg';
  const wrap = node('div');
  wrap.className = 'host-trend';
  const head = node('div');
  head.className = 'trend-head';
  const legend = node('small');
  const keys = hasGpu
    ? [['gpu', 'GPU', '#8ef2c6'], ['cpu', 'CPU', '#6ec1ff'], ['vramPct', '显存', '#ffb27b']]
    : [['cpu', 'CPU', '#6ec1ff'], ['ram', '内存', '#ffb27b']];
  for (const [, title, color] of keys) {
    const chip = node('i');
    chip.style.background = color;
    const item = node('span');
    item.append(chip, title);
    legend.append(item);
  }
  const rates = history.map(p => p.rate).filter(v => typeof v === 'number' && v > 0);
  const meta = node('small', '近 30 分钟' + (rates.length ? ' · 峰值 ' + fmt(Math.round(Math.max(...rates))) + ' 步/秒' : ''));
  head.append(legend, meta);
  wrap.append(head);

  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 240 44');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('aria-hidden', 'true');
  for (const y of [11, 22, 33]) {
    const line = document.createElementNS(ns, 'line');
    line.setAttribute('x1', '0'); line.setAttribute('x2', '240');
    line.setAttribute('y1', String(y)); line.setAttribute('y2', String(y));
    line.setAttribute('stroke', '#233040'); line.setAttribute('stroke-width', '0.7');
    svg.append(line);
  }
  const n = history.length;
  for (const [key, , color] of keys) {
    const pts = [];
    for (let i = 0; i < n; i++) {
      const v = history[i][key];
      if (typeof v !== 'number') continue;
      const x = n === 1 ? 240 : (i / (n - 1)) * 240;
      const y = 41 - Math.max(0, Math.min(100, v)) * 0.38;
      pts.push(x.toFixed(1) + ',' + y.toFixed(1));
    }
    if (!pts.length) continue;
    if (pts.length === 1) pts.unshift('0,' + pts[0].split(',')[1]);
    const poly = document.createElementNS(ns, 'polyline');
    poly.setAttribute('fill', 'none');
    poly.setAttribute('stroke', color);
    poly.setAttribute('stroke-width', '1.6');
    poly.setAttribute('stroke-linejoin', 'round');
    poly.setAttribute('points', pts.join(' '));
    svg.append(poly);
  }
  wrap.append(svg);
  return wrap;
}
function hostMetrics(h, fallback, extra = {}) {
  const box = node('span');
  box.className = 'host-metrics';
  const ramRatio = h?.ramUsed != null && h?.ramTotal > 0 ? h.ramUsed / h.ramTotal : 0;
  const hasGpu = h?.gpu != null || h?.vramTotal != null;
  const items = [];
  if (hasGpu) {
    const gpuParts = [];
    if (h.gpu != null) gpuParts.push(Math.round(h.gpu) + '%');
    if (h.gpuTemp != null) gpuParts.push(Math.round(h.gpuTemp) + '°C');
    if (h.gpuWatts != null) gpuParts.push(h.gpuWatts.toFixed(0) + 'W');
    const vramText = h.vram != null && h.vramTotal
      ? Math.round(h.vram) + ' / ' + Math.round(h.vramTotal) + ' MiB (' + (h.vramPct ?? Math.round(h.vram * 100 / h.vramTotal)) + '%)'
      : '—';
    items.push(
      ['GPU', gpuParts.join(' · ') || '—', h.gpuTemp >= 80 ? 'warn' : h.gpu >= 40 ? 'good' : ''],
      ['显存', vramText, (h.vramPct ?? 0) >= 85 ? 'warn' : '']
    );
  }
  items.push(
    ['CPU', cpuText(h), (h?.cpu >= 85 || h?.cpuTemp >= 85) ? 'warn' : ''],
    ['内存', ramText(h, fallback), ramRatio >= 0.85 ? 'warn' : '']
  );
  const mps = extra.mps ?? h?.mps;
  if (!hasGpu && (mps != null || h?.platform === 'Darwin')) {
    items.push(['MPS 显存', mps != null ? mps.toFixed(2) + ' GiB' : '未上报', '']);
  }
  const rate = extra.rate ?? h?.rate;
  const compLabel = extra.compute === 'hybrid' ? ' · 混合' : '';
  if (rate != null || extra.active || extra.job) {
    items.push(['实时步速', rate != null && rate > 0 ? fmt(Math.round(rate)) + ' 步/秒' + compLabel : '采样中…', rate > 0 ? 'good' : '']);
  } else if (!extra.arena) {
    items.push(['实时步速', '待命', '']);
  }
  items.push(['项目存储', h?.projectBytes != null ? bytes(h.projectBytes) : '统计中…', '']);
  const mac = h?.platform === 'Darwin';
  const gb = n => (n / 1e9).toFixed(2) + ' GB';
  if (mac && h.diskAvailable != null) {
    items.push(['系统可用（含可清理）', gb(h.diskAvailable), '']);
  }
  const free = h?.diskFree != null ? (mac ? gb(h.diskFree) : bytes(h.diskFree))
    : fallback?.disk != null ? fallback.disk + ' GiB' : '—';
  items.push([mac ? '磁盘即时空闲' : '磁盘剩余', free,
    h?.diskFree != null && h.diskFree < 5 * 1073741824 ? 'warn' : '']);
  for (const [label, value, tone] of items) {
    const cell = node('span');
    cell.append(node('small', label));
    const val = node('b', value);
    if (tone) val.className = tone;
    cell.append(val);
    box.append(cell);
  }
  const trend = sparkline(extra.history, hasGpu);
  if (trend) box.append(trend);
  return box;
}
const mg = i => 'MG ' + String(i + 1).padStart(2,'0');
const stamp = r => new Date(r.started * 1000).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
const localAccess = document.documentElement.hasAttribute('data-local-access');
let token = localAccess ? '' : sessionStorage.getItem('mg-training') || '';
let data, timer, pending = false, version = 0;
const targetNode = new URLSearchParams(location.search).get('node');
let fleetTimer, fleetActive=false;
async function updateFleet() {
  if (fleetActive) return;
  fleetActive=true;
  clearTimeout(fleetTimer);
  try {
    const {nodes, arenas: allArenas=[], storage={}}=await api('fleet');
    // A training node can also host another node's Fabric server.
    const shared = new Map();
    const arenas = allArenas.filter(a=>{
      const host = nodes.find(n=>n.online && a.host?.projectId && n.host?.projectId===a.host.projectId);
      if (!host) return true;
      shared.set(host.name, a.via);
      return false;
    });
    if(!token && !localAccess) return;
    el('fleet').hidden=false;
    document.dispatchEvent(new CustomEvent('desk-fleet',{detail:{nodes}}));
    const total = storage.projectBytes != null
      ? ' · 项目' + (storage.complete ? '总占用 ' : '已统计 ') + bytes(storage.projectBytes) +
        (storage.machines > 1 ? '（' + storage.machines + ' 台主机）' : '')
      : '';
    const hostCount = nodes.length + arenas.length;
    const onlineCount = nodes.filter(n=>n.online).length + arenas.filter(a=>a.online).length;
    text('fleet-status','当前控制 '+(targetNode||nodes[0].name)+' · '+onlineCount+'/'+hostCount+' 在线'+total);
    const cards = nodes.map(n=>{
      const button=node('button');
      button.className='host-card';
      const selected=targetNode ? n.name===targetNode && !n.local : n.local;
      button.setAttribute('aria-pressed',String(!!selected));
      button.disabled=!n.online;
      const label=n.name+(n.local?' · 本机':'');
      const pvPhase={training:'训练',waiting:'轮候',final:'总考',exam:'阶段考',failed:'异常',retry:'恢复中',finished:'已完成',stopped:'停训',starting:'准备中'};
      const state=n.job==='pve'?(n.phase==='offline'?'PvE 状态过期':'PvE · '+n.pve.map(x=>x.size+' '+(pvPhase[x.phase]||x.phase)).join(' / ')):n.job==='pvp'?'V6.0 自我对弈':n.job==='lab'?('性能测试'+(n.version?' · '+n.version:'')+(n.phase&&n.phase!=='idle'?' · '+n.phase:'')):n.active?(n.version+' · '+names[n.backend]+' · '+(names[n.phase]||n.phase)):
        ({waiting:'等待开始',paused:'已暂停',failed:'异常',interrupted:'已中断'}[n.phase]||'空闲');
      button.append(node('strong',label), node('span',n.online?state:'离线'));
      button.append(node('small',n.online?('训练场 '+(n.arena||'本机')+
        (shared.has(n.name)?' · 供 '+shared.get(n.name).join('、')+' 使用':'')+
        (n.steps!=null?' · '+fmt(n.steps)+' 步':'')):n.error));
      if(n.online) button.append(hostMetrics(n.host, n.resources, {rate:n.rate, mps:n.mps, compute:n.compute, active:n.active, job:n.job, history:n.history}));
      button.onclick=()=>{
        if(pending) return;
        if(n.job==='pve'&&localAccess){
          if(targetNode) location.assign('/?page=pve');
          else el('desk').querySelector('[data-group="pve"]').click();
          return;
        }
        if(selected){
          document.dispatchEvent(new CustomEvent('desk-view',{detail:'overview'}));
          return;
        }
        location.assign(n.local?'/?page=single':'/?node='+encodeURIComponent(n.name));
      };
      return button;
    });
    for (const a of arenas) {
      const card = node('div');
      card.className = 'host-card arena-card' + (a.online ? '' : ' offline');
      card.append(node('strong', a.name + ' · 专用训练场'), node('span', a.online ? '在线' : '离线'));
      card.append(node('small', a.online
        ? '服务节点 ' + (a.via || []).join('、')
        : '服务节点 ' + (a.via || []).join('、') + ' · 尚未收到资源上报'));
      if (a.online) card.append(hostMetrics(a.host, null, {arena: true}));
      cards.push(card);
    }
    el('nodes').replaceChildren(...cards);
  } catch(e) { text('fleet-status',e.message);document.dispatchEvent(new CustomEvent('desk-fleet',{detail:{error:e.message}})); }
  finally {
    fleetActive=false;
    if(token||localAccess)fleetTimer=setTimeout(updateFleet,document.hidden?30000:5000);
  }
}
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
  const actors = data.runs.filter(r=>r.exported && [3,4,5].includes(r.abi));
  const policy = id=>id==='rule' ? '规则' : actors.some(a=>a.id===id) ? stamp(actors.find(a=>a.id===id)) : id.slice(-8);
  const who = r=>r.player===mg ? 'MG · '+policy(r.source) : r.player;
  const enemy = mob=>Array.from(el('enemy').options).find(o=>o.value===mob)?.textContent;
  const result = r=>who(r)+' · '+enemy(r.mob)+' · 第 '+r.wave+' 波 · '+r.kills+' 击杀 · '+r.seconds+' 秒';
  const phases = {closed:'',starting:'正在开服',lobby:'等待上场',preparing:'准备中',ready:'等待本人确认',countdown:'倒计时',playing:'挑战中',stopping:'正在关服'};
  text('round-status',phases[phase]);
  if (running && !el('challenge').open && el('challenge').dataset.session!==c.id) el('challenge').open=true;
  el('challenge').dataset.session=c.id||'';
  options('contestant',[['','选择在线玩家'],...(c.players||[]).map(p=>[p,p]),[mg,'MG']], live?.player);
  options('policy',[['rule','规则策略'],...actors.map(r=>[r.id,stamp(r)+' · '+modelVersion(r)+' · '+names[r.backend]])],live?.source);
  if (live) {el('enemy').value=live.mob; el('tier').value=live.tier;}
  const player=el('contestant').value;
  el('policy-label').hidden=player!==mg;
  for(const id of ['enemy','tier','contestant','policy']) el(id).disabled=pending || (running && !lobby);
  el('open-arena').hidden=running;
  el('open-arena').disabled=pending || !!data.active || !(data.localFabric??data.fabric);
  el('close-arena').hidden=!running;
  el('close-arena').disabled=pending || phase==='stopping';
  el('play').hidden=!lobby;
  el('play').disabled=pending || !player;
  el('cancel-round').hidden=!c.round || phase==='stopping';
  el('cancel-round').disabled=pending;
  text('kit',tierInfo[el('tier').value]);
  const address=data.game ? data.game.host+':'+data.game.port : '页面上的地址';
  const tip = {
    closed:data.active?'请先暂停并保存训练，再开启挑战服。':!(data.localFabric??data.fabric)?'挑战服需在训练节点本地初始化 Fabric。':'开启后用 Java 1.21.11 进入独立挑战世界，默认旁观。挑战不写入训练经验。',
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

Object.assign(names,{
  auto:'智能调度', adaptive:'自动成长', eco:'节能', normal:'标准', high:'高性能', fast:'全速',
  examining:'冻结考试中',waiting:'等待开始',active:'执行中',duo:'双僵尸',crossfire:'双骷髅',flank:'近远协同',
  elite:'精英对抗',nether:'下界敌人',raid:'劫掠小队',siege:'连续三波',survival:'随机世界生存',
});
let editRevision=null, stageKey='';
const running=p=>p && ['waiting','active'].includes(p.state);
const clientDate=t=>new Date(t*1000).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});
const duration=t=>[Math.floor(t/3600),Math.floor(t/60)%60,Math.floor(t)%60].map(x=>String(x).padStart(2,'0')).join(':');
function localTime(t) {
  const d=new Date(t*1000);
  return new Date(d.getTime()-d.getTimezoneOffset()*60000).toISOString().slice(0,16);
}
const rows=()=>Array.from(el('stages').children);
const field=(row,name)=>row.querySelector('[name="'+name+'"]');
function readStage(row,check=false) {
  const s={};
  if(field(row,'version').value)s.version=field(row,'version').value;
  for (const k of ['mode','profile','weapon','drill','kind']) s[k]=field(row,k).value;
  const v=k=>field(row,k).value;
  const date=k=>{
    const original=Number(field(row,k).dataset.epoch);
    return original && v(k)===localTime(original) ? original : Math.floor(new Date(v(k)).getTime()/1000);
  };
  s.start=v('start')?date('start'):0;
  s.value=s.kind==='minutes'?Number(v('hours'))*60+Number(v('minutes')):
    s.kind==='until'?date('until'):s.kind==='rounds'?Number(v('rounds')):0;
  if(check) for (const x of row.querySelectorAll('input')) {
    if (!x.parentElement.hidden && !x.reportValidity()) throw Error('请检查训练时间');
  }
  return s;
}
function addStage(s={kind:'minutes',value:120,mode:'auto',profile:'auto',weapon:'adaptive',drill:'auto',start:0}) {
  const row=el('stage-template').content.firstElementChild.cloneNode(true);
  for (const [k,keys] of [['weapon',['adaptive',...data.advice.weapons]],
      ['drill',['auto',...data.advice.scenarios,'survival']]]) {
    const list=field(row,k);
    for(const key of keys) list.add(new Option(key==='auto'?'按等级训练':names[key]||key,key));
  }
  for (const k of ['kind','mode','profile','weapon','drill']) field(row,k).value=s[k];
  field(row,'version').value=s.version||'';
  if (s.start) field(row,'start').value=localTime(s.start);
  if (s.start) field(row,'start').dataset.epoch=s.start;
  if (s.kind==='until') field(row,'until').dataset.epoch=s.value;
  field(row,'until').value=localTime(s.kind==='until'?s.value:Date.now()/1000+7200);
  if(s.kind==='minutes') {
    field(row,'hours').value=Math.floor(s.value/60);
    field(row,'minutes').value=s.value%60;
  }
  if(s.kind==='rounds') field(row,'rounds').value=s.value;
  row.querySelector('.extras').open=!!s.start || s.weapon!=='adaptive' || s.drill!=='auto';
  row.querySelector('.remove').onclick=()=>{row.remove();preview();};
  row.oninput=()=>{preview();};
  el('stages').append(row);
}
function preview(){
  if(!data?.advice || !rows().length)return;
  const p=data.schedule, a=data.advice;
  const recommended=running(p)?p.book.preferred:data.sources?.[el('resume').value.split('/')[0]] || 'sim';
  let at=data.time, head=running(p)?p.index:0;
  const all=rows();
  const first=running(p)?p.version:el('train-version').value;
  let model=first, multi=false;
  all.forEach((row,i)=>{
    const sel=field(row,'version');
    sel.parentElement.hidden=i===0;
    if(i===0 && !running(p))sel.value='';
    sel.disabled=!!running(p)&&!p.standby;
    const s=readStage(row);
    model=s.version||model;
    multi ||= model!==first;
    row.querySelector('legend').textContent='阶段 '+(head+i+1)+' · '+model;
    row.querySelector('.remove').hidden=all.length===1 || (!!head || running(p)) && i===0;
    field(row,'start').disabled=!!(running(p)&&i===0&&p.run);
    for(const [k,v] of [['until','until'],['rounds','rounds'],['hours','minutes'],['minutes','minutes']])
      field(row,k).parentElement.hidden=s.kind!==v;
    const autoMode=!data.fabric || ['clutch','duel','terrain'].includes(s.drill)?'sim':
      s.drill==='survival'?'fabric':recommended;
    const mode=s.mode==='auto'?autoMode:s.mode;
    const profile=s.drill==='survival'?'eco':s.profile==='auto'?a.profile:s.profile;
    const begin=Math.max(at||0,s.start||0);
    at=s.kind==='until'?s.value:s.kind==='minutes' && begin ?
      begin+Math.max(0,s.value*60-(i===0&&running(p)?p.elapsed:0)):null;
    const label=s.mode==='auto'?'预计从'+names[mode]+'开始':names[mode]+'锁定';
    row.querySelector('.forecast').textContent=label+' · '+names[profile]+' · '+data.limits[mode][profile]+
      ' 个 MG'+(at?' · 预计 '+clientDate(at)+' 结束':s.kind==='rounds'?' · 按训练局数结束':'')+
      (s.drill==='survival'?' · 每次阵亡会重启独立世界':'');
  });
  el('alternate-box').hidden=!multi || !!running(p);
  if(multi && !running(p)){
    const other=first==='V5.1'?'V5.5':'V5.1';
    text('alternate-title',other+' 训练起点');
    const sources=Array.from(el('resume').options).filter(o=>other==='V5.5' ||
      !(o.value.startsWith('library/V5.5/') || data.runs.some(r=>o.value.startsWith(r.id+'/') && r.abi===5)));
    options('alternate',[['','请选择独立起点'],...sources.map(o=>[o.value,o.text])]);
  }
  el('append').disabled=head+all.length>=16;
  text('estimate',all.length+' 个阶段 · '+(at?'预计 '+clientDate(at)+' 完成':'结束时间依实际进度而定')+
    ' · 使用浏览器时区，阶段间自动保存并续训。');
}
function controls(job,changed) {
  const p=data.schedule, a=data.advice, on=running(p), busy=pending||!!p?.intent||!!data.challenge?.id;
  el('planner').hidden=false;
  for(const id of ['profile','backend']) el(id).parentElement.hidden=true;
  el('resume').parentElement.hidden=!!on;
  el('resume').disabled=!!on||pending;
  if(on) el('open-arena').disabled=true;
  const key=p?.id+'-'+p?.rev;
  if(stageKey!==key){
    stageKey=key;editRevision=null;
    if(!on){
      el('stages').replaceChildren();
      addStage();
    }
  }
  const edit=editRevision===key;
  el('composer').hidden=!!on&&!edit;
  for(const id of ['apply','discard'])el(id).hidden=!edit;
  for(const id of ['edit','skip'])el(id).hidden=!on||edit;
  el('continue').hidden=!p||!['paused','interrupted','failed'].includes(p.state);
  el('timeline').hidden=!on;
  el('summary').hidden=!p;
  text('plan-title',on?'阶段 '+(p.index+1)+' / '+p.stages.length+' · '+(p.exam?'独立考试':names[p.stages[p.index].mode]):
    p?'上次计划'+names[p.state]+' · 新建计划':'设置训练时间');
  text('plan-message',p?.intent?p.message:p?.state==='failed'||p?.state==='paused'||p?.state==='interrupted'?p.message:'');
  if(on) {
    const s=p.stages[p.index], sec=p.elapsed, waiting=!p.run&&s.start>data.time;
    const remain=s.kind==='until'?s.value-data.time:s.kind==='minutes'?s.value*60-sec:null;
    const fields=[['阶段已用',duration(sec)],['训练局数',fmt(p.completed)+(s.kind==='rounds'?' / '+fmt(s.value):'')]];
    if(waiting)fields.push(['预约开始',clientDate(s.start)]);
    if(remain!=null)fields.push(['剩余时间',duration(Math.max(0,remain))],['预计结束',clientDate(Math.max(data.time,s.start)+remain-(waiting&&s.kind==='until'?s.start-data.time:0))]);
    if(s.kind==='forever') fields.push(['结束条件','手动停止']);
    el('clock').replaceChildren(...fields.map(([k,v])=>{const d=node('div'); d.append(node('small',k),node('b',v));return d;}));
    el('countdown').hidden=s.kind==='forever';
    el('countdown').value=s.kind==='rounds'?100*p.completed/s.value:100*sec/Math.max(1,sec+remain);
    text('stage-info',(job?names[job.backend]+' · '+names[job.profile]+' · '+job.workers+' 个 MG':'等待启动')+
      ' · '+names[s.weapon]+(s.drill==='auto'?'':' · '+names[s.drill])+' · '+p.message);
    el('queue').replaceChildren(...p.stages.map((q,i)=>{
      const span=node('span',(q.version?q.version+' · ':'')+(i<p.index?'✓ ':i+1+' · ')+names[q.mode]+' / '+
        (q.kind==='minutes'?q.value+' 分钟':q.kind==='rounds'?q.value+' 局':q.kind==='until'?clientDate(q.value):'不限时'));
      if(i===p.index)span.className='now';return span;
    }));
  }
  if(!el('composer').hidden)preview();
  const suggestion=on?p.book.preferred:data.sources?.[el('resume').value.split('/')[0]]||'sim';
  const preferred=data.fabric?suggestion:'sim';
  text('suggest','建议从'+names[preferred]+'开始 · '+names[a.profile]+'档 · '+data.limits[preferred][a.profile]+' 个 MG');
  text('reason',a.cpus+' 个逻辑核心 · 负载比 '+a.load+(a.memory!=null?' · 估算可用内存 '+a.memory+' GiB':'')+
    ' · 磁盘即时空闲 '+a.disk+' GiB。'+(!data.fabric?'当前未配置 Fabric，智能模式仅使用模拟。':
    preferred==='fabric'?'模拟已达标或需要实战补课。':'先练基础，通过模拟考试后再转实战。')+'手动设置优先。');
  if(p){
    const t=p.totals;
    text('totals','已结算 · 模拟 '+duration(t.sim)+' · 实战 '+duration(t.fabric)+' · '+fmt(t.rounds)+' 局 · 新增 '+fmt(t.steps)+' 步 · 考试 '+t.exams+' 次');
    table('records',p.history.slice().reverse().map(r=>[r.stage,(r.version?r.version+' · ':'')+names[r.backend]+(r.exam?'考试':'训练'),duration(r.seconds),fmt(r.rounds),
      r.error?'异常':r.decision|| (r.recent?.win!=null?'近局 '+r.recent.win+'%':'已保存')]));
    el('exam-list').replaceChildren(...p.book.exams.slice().reverse().map(x=>node('li',
      names[x.backend]+' Lv.'+x.grade+' · '+x.wins+'/'+x.trials+' 成功 · 阵亡 '+x.deaths+' · 超时 '+x.timeouts+
      ' · '+x.hp+' HP · '+x.seconds+' 秒 · '+(x.passed?'通过':'补课'))));
  }
  const phase=p?.intent?'正在保存':names[job?.phase]||names[p?.state]||names[data.runs[0]?.phase]||'未启动';
  text('phase',phase);
  text('start',on?'停止全部':el('resume').value==='new'?'开始训练':'从断点开始');
  el('start').classList.toggle('danger',!!on);
  el('toggle').setAttribute('aria-checked',String(!!on));
  el('pause').hidden=!on;
  for (const id of ['start','toggle','pause','skip','apply','edit','continue'])el(id).disabled=busy;
  text('hint',data.challenge?.id?'请先关闭挑战服。':data.selected && data.selected!==data.runs[0]?.id?
    '下方显示历史记录，计划控制仍作用于当前训练。':'关闭网页后仍会运行。暂停保留剩余时间，停止全部会结束计划并保留断点。');
}
function academy(s,run) {
  const p=data.schedule,book=data.academy?.grade?data.academy:p?.book;
  const grade=run?.grade||p?.grade||1;
  const live=s.exam, result=data.report?.result||book?.exams?.at(-1);
  el('academy').hidden=false;
  text('grade',s.survival?'随机世界生存':'Lv.'+grade+' · '+data.advice.lessons[grade-1][1]);
  text('exam-tag',s.survival?'累计击杀 '+s.survival.kills+' · 最久 '+s.survival.best+' 秒':
    (book?.graduated?'已实战毕业':'已通过实战 '+((book?.grade||1)-1)+' / 12'));
  el('ladder').replaceChildren(...data.advice.lessons.map(([,label],i)=>{
    const tile=node('span',(i+1)+'  '+label);
    tile.className=i+1===grade?'now':i+1<(book?.grade||1)||book?.graduated?'passed':'';return tile;
  }));
  const l=live?.limits || (run?.id===p?.run && p?.limits) ||
    (result?.grade===grade && result?.backend===run?.backend && result?.limits);
  const status=live?'冻结考试 '+live.trials+'/'+l.trials+' 局 · 当前成功 '+live.wins+' 局。':
    s.primary!=null?'累计主课 '+fmt(s.primary)+' 局。':'';
  text('requirements',s.survival?'阵亡后记录最后 50 步，关闭并清理本轮临时世界，再随机开局。':
    status+(l?'通过要求为 '+l.wins+'/'+l.trials+' 胜，阵亡 ≤ '+l.deaths+'，超时 ≤ '+l.timeouts+'，平均剩余 ≥ '+l.hp+' HP，成功局平均 ≤ '+l.seconds+' 秒。':'')+
    (l?'主课胜率至少 80%，各场景和每种核心武器至少 50%。':'')+'模拟成绩仅用于练习，正式晋级看实战。');
  text('exam-result',result?'最近考试 · '+names[result.backend]+' Lv.'+result.grade+' · '+result.wins+'/'+result.trials+' · '+
    (result.passed?'通过':'需补课')+' · '+Object.entries(result.tasks).map(([k,v])=>names[k]+' '+v.join('/')).join('  '):'');
}
function sendPlan(action){
  const p=data.schedule;
  try {
    if(action==='skip' && !confirm('提前结束当前阶段并保存断点？')) return;
    if(action==='start' && p && ['paused','interrupted','failed'].includes(p.state) &&
       !confirm('新建计划会替换当前计划。若要接续原定时间，请选择“继续剩余计划”。确认新建？')) return;
    const params=action==='start'?{resume:el('resume').value}:{plan:p.id,rev:p.rev};
    if(action==='start' && data.library) params.version=el('train-version').value;
    if(['start','adjust'].includes(action)) params.stages=rows().map(r=>readStage(r,true));
    if(action==='start' && !el('alternate-box').hidden) {
      params.alternate=el('alternate').value;
      if(!params.alternate) throw Error('请选择第二个模型的独立起点');
    }
    command(action,params);
  } catch(e){text('error',e.message);}
}
el('append').onclick=()=>{addStage();preview();};
el('edit').onclick=()=>{
  const p=data.schedule;
  editRevision=stageKey;
  el('stages').replaceChildren();
  p.stages.slice(p.index).forEach(s=>addStage(s));
  render();
};
el('discard').onclick=()=>{editRevision=null;render();};
el('apply').onclick=()=>sendPlan('adjust');
el('skip').onclick=()=>sendPlan('skip');
el('continue').onclick=()=>sendPlan('continue');

function render() {
  showChallenge();
  const {live:s, active, runs, selected} = data;
  const run = runs.find(r => r.id === selected), job = runs.find(r => r.id === active);
  const game = data.game;
  el('join').hidden = !game;
  if (game) {
    text('address', game.host + ':' + game.port);
    const ready = job?.backend === 'fabric' && ['training','evaluating','examining'].includes(job.phase);
    const scope = game.host === '127.0.0.1' ? '仅训练主机' : '局域网';
    text('availability', data.challenge?.id ? '挑战服 · '+el('round-status').textContent : ready ? scope + ' · ' + game.spectatorSlots + ' 个观战名额' :
      job?.backend === 'fabric' ? names[job.phase] : '未开服 · 可开启挑战服或 Fabric 训练');
  }
  const records = runs.map(r => [r.id, stamp(r) + ' · ' + names[r.backend] + ' · ' + names[r.phase]]);
  options('history', [['','最近一轮'], ...records]);
  const sources = [];
  for (const r of runs) {
    const label = modelVersion(r)+' · '+stamp(r) + ' ' + names[r.backend];
    if (r.graduate) sources.push([r.id+'/graduate', label+' · Lv.'+r.grade+' 通过']);
    if (r.checkpoint) sources.push([r.id+'/checkpoint', label+' · 最新']);
    if (r.best) sources.push([r.id+'/best', label+' · 最佳']);
  }
  const available=sources.filter(([id])=>id.split('/')[0]!==active);
  for(const m of data.library??[]) if(m.version!=='V6.0-PvP') sources.push(['library/'+m.id,'档案 · '+short(m.id)]);
  sources.push(['new','从零训练']);
  const generation = active ? 'active-'+active : (runs[0]?.id ?? 'empty');
  const changed = el('resume').dataset.run !== generation;
  options('resume', sources, job?.resume ?? (changed ? sources[0][0] : undefined));
  el('resume').dataset.run = generation;
  if(data.advice && (!job || job.plan)) {
    controls(job,changed);
    academy(s,run);
  } else {
  el('planner').hidden=el('academy').hidden=true;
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
  }
  renderWorkspace(run,job,available,changed);
  if(!el('reserved-note').hidden){
    for(const id of ['start','toggle','continue','open-arena','pk','pvp','compare'])el(id).disabled=true;
  }
  const recent = s.recent || {}, elapsed = s.elapsed || 0;
  const hours = Math.floor(elapsed / 3600), mins = Math.floor(elapsed / 60) % 60;
  const label = recent.episodes ? '近 ' + recent.episodes + ' 局' : '等待回合结束';
  const cards = [
    ['策略累计步数',fmt(s.steps), '本轮新增 ' + fmt(s.added)],
    ['任务成功率',recent.win == null ? '—' : recent.win + '%',label],
    ['平均击杀耗时',recent.seconds == null ? '—' : '约 ' + recent.seconds + ' 秒','近百局成功击杀 · 按游戏步估算'],
    ['本轮战斗',fmt(s.total),hours+' 小时 '+mins+' 分钟'],
  ];
  if(s.exam) {
    cards[1]=['考试成功',fmt(s.exam.wins)+' / '+fmt(s.exam.trials),'目标 '+s.exam.limits.wins+' 胜 · 共 '+s.exam.limits.trials+' 局'];
    cards[2]=['成功局平均耗时',s.exam.seconds+' 秒','平均剩余 '+s.exam.hp+' HP'];
  } else if(s.survival) {
    const w=s.workers?.[0]?.survival;
    cards[1]=['当前生存',duration(w?.seconds||0),'世界种子 '+(w?.seed??'—')];
    cards[2]=['本局击杀',fmt(w?.kills),'第 '+(w?.wave??'—')+' 波'];
  }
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
  const params = ['模型 '+modelVersion(run)+' · ABI '+fmt(s.abi), '输入 '+fmt(s.inputs)+' 维', '参数 '+fmt(s.parameters), '计算设备 '+(s.device||'—'), '学习率 '+fmt(s.lr), '探索系数 '+fmt(s.entropy), '平均奖励 '+fmt(recent.reward),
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
  if(el('overview').hidden || (!el('desk').hidden && !el('global').hidden)) return;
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

async function api(path, params, host=targetNode) {
  const remote=host && !['fleet','desk','pve'].includes(path);
  const resp = await fetch('/api/'+path, {
    headers:{...(remote?{'X-MG-Node':host}:{}),...(localAccess?{}:{Authorization:'Bearer '+token}),'Content-Type':'application/json'},
    method:params?'POST':'GET',body:params?JSON.stringify(params):undefined,signal:AbortSignal.timeout(8000),
  });
  const payload=await resp.json();
  if(resp.status===401) logout();
  if(!resp.ok) throw Error(payload.error || '请求被拒绝');
  return payload;
}
function logout(){
  const locked=el('login').hidden;
  el('desk').hidden=true;
  clearTimeout(fleetTimer); fleetTimer=null; el('fleet').hidden=true;
  token=''; sessionStorage.removeItem('mg-training'); clearTimeout(timer); version++;
  el('login').hidden=false; document.querySelector('main').hidden=el('logout').hidden=true;
  text('connection','未连接');
  if(locked)document.dispatchEvent(new Event('desk-lock'));
}
let initialRun=new URLSearchParams(location.search).get('run');
if(!/^[0-9]+-[a-f0-9]+$/.test(initialRun))initialRun=null;
async function poll(){
  clearTimeout(timer);
  const id=++version;
  try {
    if(!fleetTimer && !fleetActive) updateFleet();
    const state=await api('state?id='+encodeURIComponent(initialRun||el('history').value));
    if(targetNode && state.node!==targetNode)throw Error('节点身份不匹配，请升级控制台');
    if(id!==version) return;
    data=state;
    if(!localAccess) sessionStorage.setItem('mg-training',token);
    const entering=!el('login').hidden||el('desk').hidden;
    el('login').hidden=true; document.querySelector('main').hidden=false; el('logout').hidden=localAccess;
    if(entering)document.dispatchEvent(new Event('desk-login'));
    text('connection',targetNode|| (localAccess?'本机免密':'已连接')); text('auth-error','');
    render();
    if(initialRun){el('history').value=initialRun;initialRun=null;}
  } catch(e) {
    text('connection','连接中断');
    if(!el('login').hidden) text('auth-error',e.message);
    else text('error',e.message);
    for(const key of ['toggle','pause','start','apply','continue','skip','edit','open-arena','play','close-arena','cancel-round']) el(key).disabled=true;
  } finally {
    if((localAccess || token) && id===version) timer=setTimeout(poll,document.hidden||!el('global').hidden?30000:1800);
  }
}
async function command(action,params) {
  if(pending || !data) return;
  if(['pause','pause-pvp'].includes(action)&&!confirm('暂停 '+data.node+' 的当前训练并保存进度？'))return;
  if(action==='stop' && !confirm('确认停止全部训练阶段？断点保留，剩余计划将结束。')) return;
  if(targetNode && !confirm('确认在 '+targetNode+' 执行此操作？'))return;
  const args=params || (action==='start' ? {backend:el('backend').value,profile:el('profile').value,resume:el('resume').value} : {id:data.active});
  text('error',''); pending=true; render();
  try {
    await api(action,args);
    if(['start','continue','stop','skip'].includes(action)) el('history').value='';

  } catch(e) { text('error',e.message); }
  finally { pending=false; if(localAccess || token) await poll(); }
}
el('auth').onsubmit=e=>{e.preventDefault(); token=el('key').value.trim();el('key').value='';poll();};
el('logout').onclick=logout;
el('start').onclick=el('toggle').onclick=()=>data.advice&&(!data.active||running(data.schedule))?sendPlan(running(data.schedule)?'stop':'start'):command(data.active?'stop':'start');
el('pause').onclick=()=>running(data.schedule)?sendPlan('pause'):command('pause');
el('train-version').onchange=preview;
el('watch').onchange=el('metric').onchange=draw;
el('history').onchange=()=>{
  const url=new URL(location.href);
  if(el('history').value)url.searchParams.set('run',el('history').value);
  else url.searchParams.delete('run');
  history.replaceState(history.state,'',url);
  poll();
};
for(const id of ['backend','profile','resume']) el(id).onchange=render;
el('workers').onclick=e=>{ const tr=e.target.closest('tr[data-index]');if(tr){el('watch').value=tr.dataset.index;draw();} };
window.addEventListener('resize',draw);
if(localAccess || token) poll();

const views={overview:'训练总览',diagnostics:'训练诊断',archives:'模型库',league:'PvP 竞技场'};
const modelVersion=r=>r?.version??(r?.plan?'V5':r?.abi?'V'+r.abi:'—');
const groundLabels={flat:'平地',hills:'丘陵',cover:'掩体柱',water:'水域',trench:'沟壑',classic:'经典地形'};
const styles={rush:'激进',shield:'举盾',ranged:'远程',kite:'游击',builder:'建筑',attrition:'消耗'};
const percent=n=>n==null?'—':(n*100).toFixed(1)+'%';
function short(key) {
  if(!key)return '—';
  const [branch,id]=key.split('/');
  if(branch==='script')return styles[id]??id;
  const [,hash,kind]=id.split('-');
  return branch+' · '+hash.slice(0,6)+' '+({checkpoint:'最新',best:'最佳',graduate:'通过'}[kind]??kind);
}
function figures(id,values) {
  el(id).replaceChildren(...values.map(([label,value])=>{
    const box=node('div');
    box.append(node('small',label),node('strong',value));
    return box;
  }));
}
function diagnostics(run) {
  const {schedule:p,live:s}=data,book=run && run.id===p?.run?p.book:data.academy;
  const primary=s.primary??book?.primary, target=run && run.id===p?.run?p.target:null;
  const recent=s.primaryRecent??book?.primaryRecent??[];
  const exams=(book?.exams??[]).filter(e=>e.grade===(run?.grade??p?.grade));
  const rate=k=>{const row=exams.findLast(e=>e.backend===k); return row?row.wins/row.trials:null;};
  const sim=rate('sim'),real=rate('fabric');
  const failed=book?.failures??0;
  text('sample-note',run?'Lv.'+(run.grade??'—')+' · '+names[run.backend]:'暂无记录');
  figures('progress-data',[[failed?'补考主课':'主课进度',fmt(primary)+(target?' / '+fmt(target):'')],
    ['主课近 '+recent.length+' 局',percent(recent.length?recent.reduce((n,v)=>n+v,0)/recent.length:null)],
    ['探索系数',s.entropy??'—'],['连续未通过',failed+' 次']]);
  el('primary-bar').hidden=!target;
  el('primary-bar').value=target?(primary??0)*100/target:0;
  text('sim-gap','同级最近考试　模拟 '+percent(sim)+'　实战 '+percent(real)+'　'+
    (sim!=null&&real!=null?'模拟减实战 '+((sim-real)*100).toFixed(1)+' 个百分点':'等待两种环境的同级成绩'));
  const controls=s.exam?.controls??exams.at(-1)?.controls;
  if(controls?.classic && controls.building) el('sim-gap').append('　禁用建筑 '+controls.classic.join('/')+'　允许建筑 '+controls.building.join('/'));
  const weapons=s.exam?.weapons??exams.at(-1)?.weapons??{};
  el('weapons').replaceChildren(...Object.entries(weapons).map(([k,[w,n]])=>{
    const cell=node('span',names[k]+' '+w+'/'+n);
    if(n && w*2<n)cell.className='low';
    return cell;
  }));
  const rangeStats=s.exam?.ranged??s.recent?.ranged??{};
  const reasons={target:'目标变化', hand:'换手', retreat:'撤退', close:'贴身', blocked:'复核未通过',
    threat:'受威胁', interrupted:'中断'};
  el('ranged').replaceChildren(...Object.entries(rangeStats).map(([k,t])=>{
    const cancelled=Object.entries(t.cancelled??{}).map(([key,n])=>(reasons[key]??key)+' '+n);
    return node('p',names[k]+'击杀课 '+t.wins+'/'+t.rounds+' · 超时 '+t.timeouts+' · 蓄力 '+t.draws+
      (k==='crossbow'?' · 装填 '+t.loads:'')+' · 发射 '+t.shots+' · 射后目标扣血 '+t.damageEvents+
      ' · 举盾 '+t.guardSteps+' 步 · 贴身 '+t.closeSteps+' 步'+
      (cancelled.length?' · 取消原因（'+cancelled.join('、')+'）':''));
  }));
  const workers=s.workers??[],w=workers[Number(el('watch').value)]??workers[0]??{},c=s.cleanup??w.cleanup??{};
  const sum=k=>workers.reduce((n,v)=>n+(v.rescue?.[k]??0),0);
  const tries=sum('attempts'),saved=sum('success');
  text('world',(groundLabels[w.terrain]??w.terrain??'等待地形')+' · 种子 '+(w.seed??'—'));
  figures('cleanup',[['放置',fmt(c.placed)],['已清理',fmt(c.cleaned)],['待处理',fmt(c.pending)],['清理率',percent(c.rate)],
    ['挖掘地形',fmt(c.dug)],['已回填',fmt(c.restored)],['战中拆除自建',fmt(c.reclaimed)],
    ['落地水触发',tries],['成功率',percent(tries?saved/tries:null)],['未收水源',workers.reduce((n,v)=>n+(v.rescue?.pending?.length??0),0)],['误拆',fmt(c.mistakes)]]);
  const faults=p?.faults??[];
  text('retry',p?.retryAt>data.time?'约 '+Math.ceil(p.retryAt-data.time)+' 秒后重试':'本计划 '+faults.length+' 条');
  el('faults').replaceChildren(...(faults.length?[...faults].reverse().map(f=>node('li',
    stamp({started:f.at})+' · '+({fatal:'程序或状态错误',disconnect:'断连',jvm:'JVM 退出',timeout:'超时'}[f.category])+
    (f.delay?' · 退避 '+f.delay+' 秒':' · 停机')+'　'+f.reason)):[node('li','暂无故障记录')]));
}
function renderLeague(busy) {
  const l=data.league??{},gate=l.lastGate,v=data.pvp??{};
  text('pool','已达标冻结 '+(l.frozen?.length??0)+' 个');
  const training=data.job?.busy && data.job.action==='pvp';
  el('pause-pvp').hidden=!training||!v.id;
  text('gate',training?'独立训练或准入赛进行中 · 已增加 '+fmt(v.live?.added)+' / '+fmt(v.steps)+' 步':
    gate?'上次准入 · '+short(gate.model)+' · '+gate.wins+'/'+gate.total+' 胜 · '+(gate.passed?'已冻结入池':'未达标，保留候选档案'):
    '训练后自动评估。总胜率至少 55%，且对每名对手至少赢 2 局，才会冻结入池。');
  el('pk').disabled=busy || !el('left').value || el('left').value===el('right').value;
  el('pvp').disabled=busy || !el('parent').value;
  const rank=Object.keys(l.elo??{}).sort((a,b)=>l.elo[b]-l.elo[a]);
  table('elo',rank.length?rank.map((k,i)=>[i+1,short(k),l.elo[k].toFixed(1)]):[['暂无战报']]);
  const head=node('tr');
  for(const key of ['对手',...rank.map(short)])head.append(node('th',key));
  el('opponents').replaceChildren(head);
  table('matrix',rank.map(a=>[short(a),...rank.map(b=>l.matrix[a]?.[b]?.join(' / ')??'—')]));
  const recent=(l.reports??[]).slice(-12).reverse();
  const cache=recent.map(r=>r.at).join();
  if(el('matches').dataset.cache===cache) return;
  el('matches').dataset.cache=cache;
  el('matches').replaceChildren(...recent.map(r=>{
    const block=node('details');
    block.append(node('summary',short(r.left)+'  对  '+short(r.right)+'　'+r.score.join(' / ')+'　'+stamp({started:r.at})));
    for(const g of r.games) {
      const hp=g.hp?' · 剩余生命 A / B　'+g.hp.map(n=>Number(n.toFixed(2))).join(' / '):'';
      const hit=g.firstHit===undefined?'':g.firstHit===null?' · 全程未见扣血':' · 第 '+g.firstHit+' 步首次扣血';
      block.append(node('p',(groundLabels[g.terrain]??g.terrain)+' · '+g.seed+
        (g.swap?'　换边':'　首局')+' · '+(g.winner===0?'平局':g.winner>0?'A 胜':'B 胜')+' · '+g.steps+' 步'+hp+hit));
    }
    return block;
  }));
  if(!recent.length)el('matches').append(node('p','完成对决后，可展开查看地图种子和换边结果。'));
}
function renderWorkspace(run,job,sources,changed) {
  const list=data.library,p=data.schedule;
  el('tabs').hidden=!list;
  if(!list)return;
  const on=running(p)||!!job;
  el('version-choice').hidden=on;
  if(changed && !on){
    el('train-version').value=run?.version==='V5.5'?'V5.5':'V5.1';
    preview();
  }
  text('branch','单机任务　'+(job?modelVersion(job)+' · '+names[job.backend]:'空闲')+
    (run&&run!==job?'　查看记录　'+modelVersion(run):''));
  el('warning').hidden=!running(p)||!p?.book?.stalled;
  text('warning','同级考试连续未通过，请检查弱项、装备和实战差距。已调整探索系数'+(p?.book?.tutor?'，本轮安排离线补课。':'。'));
  const status=data.job??{},busy=pending||status.busy;
  el('job-note').hidden=!status.action;
  el('job-note').classList.toggle('error',!!status.error);
  text('job-note',({pk:'对决',pvp:'自我对弈',compare:'对照评估',rollback:'回退'}[status.action]??'')+
    ' · '+(status.busy?'执行中':status.error??status.message??''));
  diagnostics(run);
  options('archive-source',sources.length?sources:[['','等待训练结束并保存断点']]);
  el('archive').disabled=busy||!el('archive-source').value;
  const pairs=list.map(m=>[m.id,short(m.id)+' · '+fmt(m.steps)+' 步']);
  for(const id of ['a','b','left','right','parent']) {
    const valid=id==='parent'?pairs.filter(([key])=>/^V(5\.5|6\.)/.test(key)):pairs;
    const newField=!el(id).value;
    options(id,valid.length?valid:[['',id==='parent'?'请先归档 V5.5':'暂无归档']]);
    if(newField && valid.length>1 && ['b','right'].includes(id)) el(id).selectedIndex=1;
  }
  el('pull-box').hidden=!targetNode || !pairs.length;
  options('pull-id',pairs);
  el('pull').disabled=pending || !pairs.length;
  text('model-count',list.length+' 份档案');
  const deployed=data.deployed?.id;
  text('deployed',(deployed?'上次本机部署为 '+short(deployed)+'。':'')+
    '回退会切换本机对应分支的推理文件，下场战斗生效。训练断点保持原样。');
  table('archive-list',list.length?list.map(m=>[m.version,short(m.id).split(' · ')[1],fmt(m.steps),
    stamp({started:m.created}),m.version==='V4'?'永久基线':data.league?.frozen?.includes(m.id)?'冻结入池':'已归档']):[['暂无模型']]);
  const result=data.comparison;
  table('comparison',(result?.results??[]).map((v,i)=>[short(result.models[i]),...['zombie','skeleton','pack','terrain','clutch'].map(k=>v.scores[k]),v.wins+'/'+v.trials]));
  el('compare').disabled=busy||!el('a').value||el('a').value===el('b').value;
  el('rollback').disabled=busy||!el('a').value;
  renderLeague(busy);
}
for(const btn of el('tabs').querySelectorAll('button'))btn.onclick=()=>document.dispatchEvent(new CustomEvent('desk-view',{detail:btn.dataset.view}));
function selectView(view){
  for(const id of Object.keys(views)) el(id).hidden=id!==view;
  for(const item of el('tabs').children)item.setAttribute('aria-pressed',String(item.dataset.view===view));
  text('view-title',views[view]);
  if(view==='overview')draw();
};
for(const id of ['left','right','a','b','parent'])el(id).onchange=render;
el('pull').onclick=async()=>{
  const id=el('pull-id').value;
  if(pending || !id || !confirm('仅复制本人可信的模型，加载外部断点可能执行代码。确认从 '+targetNode+' 复制 '+id+' 到管理机？'))return;
  pending=true;
  text('pull-result','正在复制并校验…');
  render();
  try { text('pull-result',(await api('pull',{id})).message); }
  catch(e){ text('pull-result',e.message); }
  finally { pending=false; await poll(); }
};
el('archive').onclick=()=>command('archive',{source:el('archive-source').value});
el('compare').onclick=()=>command('compare',{models:[el('a').value,el('b').value]});
el('rollback').onclick=()=>{
  const id=el('a').value;
  if(confirm('确认切换本机 '+(id.startsWith('V6.')?'PvP':'PvE')+' 模型到 '+short(id)+'？当前推理文件将备份为上一版。'))
    command('rollback',{models:[id],confirm:id});
};
el('pk').onclick=()=>command('pk',{models:[el('left').value,el('right').value]});
el('pvp').onclick=()=>{
  const steps=el('steps');
  if(steps.reportValidity() && confirm('确认从 '+short(el('parent').value)+' 创建独立 PvP 分支并训练 '+steps.value+' 步？'))
    command('pvp',{models:[el('parent').value],steps:steps.valueAsNumber});
};
el('pause-pvp').onclick=()=>command('pause-pvp',{id:data.pvp.id});
