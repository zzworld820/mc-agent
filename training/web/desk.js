'use strict';
(() => {
  const states={queued:'排队',starting:'准备中',running:'执行中',saving:'正在保存',ack:'交接中',paused:'已暂停',
    stopped:'已停止',finished:'完成',failed:'失败',cancelled:'已取消',copying:'传输中',error:'需处理',done:'已校验'};
  const kinds={models:'模型与断点',logs:'日志与评测',backup:'模型备份',archive:'单个档案'};
  const at=t=>new Date(t*1000).toLocaleString('zh-CN',{hour12:false});
  const entry=(tag='div',cls='entry')=>{const x=node(tag);x.className=cls;return x;};
  const row=(...items)=>{const x=entry('div','row');x.append(...items);return x;};
  function button(title,fn,style=''){
    const b=node('button',title);b.type='button';b.className=style;b.onclick=fn;return b;
  }
  function choices(field,pairs){
    const sig=JSON.stringify(pairs);
    if(field.dataset.values===sig)return;
    const old=field.value;
    field.replaceChildren(...pairs.map(([v,title])=>new Option(title??v,v)));
    if(pairs.some(([v])=>v===old))field.value=old;
    field.dataset.values=sig;
  }
  const pairs=names=>names.map(n=>[n,n]);
  const value=id=>el(id).value;
  // Routes retain the original page identifiers. A filter never changes the
  // node receiving commands. Changing that node starts a fresh page session.
  const groups={
    home:{home:'总览'},
    queue:{queue:'任务队列',timeline:'计划时间线',single:'单机计划'},
    pve:{pve:'PvE 长训',lab:'性能测试',duels:'PvP 竞技场',diagnostics:'训练诊断'},
    catalog:{catalog:'模型列表',factory:'模型工厂',models:'节点模型库',storage:'存储与迁移'},
    devices:{devices:'设备与训练场'},
    logs:{logs:'历史与日志'}
  };
  const singleViews={single:'overview',diagnostics:'diagnostics',models:'archives',duels:'league'};
  const pages=Object.keys(Object.assign({},...Object.values(groups)));
  const tabs=[...document.querySelectorAll('[data-group]')];
  const query=()=>new URLSearchParams(location.search);
  const scopePages=['home','catalog','logs','queue','timeline'];
  const filters=['keyword','record-kind','record-state','from-day','to-day'];
  let current,modelList=[],loading=false,sending=false,policyKeys='';
  let page,scope=query().get('scope')||'',fleet=[],longRun,deskError='',fleetError='',pveError='';
  const matches=n=>!scope||scope===n;
  const localName=()=>fleet.find(n=>n.local)?.name||(!targetNode&&data?.node);
  const selectedNode=()=>targetNode||localName();
  const scopeNames=()=>[...new Set([...fleet.map(n=>n.name),...Object.keys(current?.devices||{}),scope,targetNode].filter(Boolean))];
  function nodePage(dest,name,run){
    if(pending||sending)return;
    const url=new URL(location.href);
    url.search='';
    if(name&&name!==localName())url.searchParams.set('node',name);
    url.searchParams.set('page',dest);
    if(run)url.searchParams.set('run',run);
    location.assign(url);
  }
  function syncURL(push=false){
    const url=new URL(location.href);
    url.searchParams.set('page',page);
    if(scope)url.searchParams.set('scope',scope);else url.searchParams.delete('scope');
    for(const k of [...filters,'part']){
      const v=k==='part'?part:value(k);
      if(page==='logs'&&v)url.searchParams.set(k,v);
      else url.searchParams.delete(k);
    }
    history[push?'pushState':'replaceState']({y:push?0:scrollY},'',url);
  }
  function show(dest,push=true){
    if(!pages.includes(dest))dest=targetNode?'single':'home';
    if(push)history.replaceState({y:scrollY},'');
    page=dest;
    document.body.dataset.page=dest;
    const group=Object.keys(groups).find(g=>Object.hasOwn(groups[g],dest));
    const active=tabs.find(t=>t.dataset.group===group);
    for(const t of tabs)t.setAttribute('aria-pressed',String(t===active));
    text('desk-heading',active?.textContent||'历史与日志');
    el('past').setAttribute('aria-pressed',String(group==='logs'));
    el('scope').hidden=!scopePages.includes(page);
    el('quick-add').hidden=page!=='home';
    const sections=Object.entries(groups[group]);
    el('subnav').replaceChildren(...sections.map(([id,label])=>{
      const b=button(label,()=>show(id));
      b.dataset.page=id;
      b.setAttribute('aria-pressed',String(id===page));
      return b;
    }));
    el('subnav').hidden=sections.length===1;
    el('global').hidden=!!singleViews[page];
    for(const x of pages)if(!singleViews[x])el('desk-'+x).hidden=x!==dest;
    if(singleViews[dest]){
      selectView(singleViews[dest]);
      if(push)poll();
    }
    if(push){syncURL(true);window.scrollTo(0,0);}
    loadSources();
    if(current)renderDesk(current);
    updateOverview();
    document.dispatchEvent(new Event('desk-page'));
  }
  function restoreRoute(){
    const q=query();
    scope=q.get('scope')||'';
    part=Math.max(0,parseInt(q.get('part'),10)||0);
    for(const k of filters)el(k).value=q.get(k)||'';
    show(q.get('page'),false);
  }
  tabs.forEach(b=>b.onclick=()=>show(b.dataset.group));
  document.querySelectorAll('[data-to]').forEach(b=>b.onclick=()=>show(b.dataset.to));
  el('node-selector').onchange=e=>nodePage(page,e.target.value);
  el('scope').onchange=e=>{
    scope=e.target.value;part=0;syncURL();
    if(current)renderDesk(current);
    updateOverview();
  };
  el('quick-add').onclick=()=>{
    show('queue');
    if(!el('create-task').disabled){
      el('desk-task').hidden=false;
      if(scope&&current?.devices[scope]?.compute){
        el('q-strategy').value='manual';el('q-prefer').value=scope;modelChoices();
      }
      el('q-version').focus();
    }
  };
  el('open-lab').onclick=()=>show('lab');
  window.addEventListener('popstate',e=>{
    el('record-detail').close();
    restoreRoute();
    requestAnimationFrame(()=>scrollTo(0,e.state?.y||0));
  });
  document.addEventListener('desk-view',e=>show(Object.keys(singleViews).find(k=>singleViews[k]===e.detail)));
  document.addEventListener('desk-fleet',e=>{
    fleetError=e.detail.error||'';
    if(!fleetError)fleet=e.detail.nodes;
    const reserved=fleet.some(n=>n.name===selectedNode()&&n.job==='pve');
    const note=el('reserved-note');
    if(note.hidden===reserved){
      note.hidden=!reserved;
      text('reserved-note',reserved?'该节点已预留给 PvE 长训，暂不可启动其他训练、对战和评估。历史档案仍可查看。':'');
      if(data&&data.node===selectedNode()&&el('login').hidden)render();
    }
    updateOverview();
    loadSources();
  });
  document.addEventListener('desk-pve',e=>{
    pveError=e.detail.error||'';
    if(!pveError)longRun=e.detail;
    updateOverview();
  });
  document.addEventListener('desk-login',()=>{
    el('top-tools').hidden=el('desk').hidden=false;
    refresh();
  });
  document.addEventListener('desk-lock',()=>{
    el('top-tools').hidden=true;
    el('record-detail').close();
    location.reload();
  });
  async function refresh(){
    if(loading || (!localAccess&&!token))return;
    loading=true;
    try{
      const d=await api('desk');
      if(!localAccess&&!token)return;
      current=d;
      deskError='';
      el('top-tools').hidden=false;
      el('desk').hidden=false;
      text('desk-time','更新于 '+new Date().toLocaleTimeString('zh-CN'));
      text('coordinator','调度主机 · '+d.coordinator);
      renderDesk(d);
      updateOverview();
    }catch(e){
      deskError=e.message;
      text('desk-time','调度连接中断 · '+e.message);
      updateOverview();
    }finally{loading=false;}
  }
  async function act(action,params={},question){
    if(sending || (question&&!confirm(question))) return;
    sending=true;
    text('desk-error','');
    try{
      const result=await api('desk',{action,...params});
      if(action==='tail'&&value('log-file')===params.id)text('log-content',result.text||'空文件');
      if(action==='add'){
        el('desk-task').hidden=true;scope='';syncURL();
      }
      if(action==='policy'||action==='release'||action==='enable')policyKeys='';
      if(action==='sync')text('sync-warning','正在请求同步…');
      await refresh();
      return result;
    }catch(e){text('desk-error',e.message);}
    finally{sending=false;}
  }
  // Advisory only. Director.pick makes the final choice under its own lock.
  function availability(t){
    if(!current||deskError)return '调度数据不可用，请等待恢复。';
    const {devices,nodes,tasks}=current;
    const reserved=new Set(tasks.filter(x=>x.owner).map(x=>x.site));
    const candidates=Object.keys(devices).filter(n=>t.strategy!=='manual'||t.prefer===n);
    const reasons=candidates.map(n=>{
      const item=nodes[n],h=item?.host,p=devices[n],automatic=t.strategy==='auto'||(t.strategy==='prefer'&&n!==t.prefer);
      if(!h)return n+' 离线';
      if(p.drain||!p.compute)return n+' 未接单';
      if(automatic&&!p.automatic)return n+' 仅手动';
      if(p.cooldown>Date.now()/1000)return n+' 冷却中';
      const hour=Number(bj(Date.now()/1000).split(':')[0]);
      if(p.mode==='night'&&hour>=7&&hour<22)return n+' 等待夜间';
      if(fleet.some(x=>x.name===n&&x.job==='pve'))return n+' 已占用（PvE 长训）';
      if(item.busy||tasks.some(x=>x.owner===n))return n+' 已占用';
      if(h.cpu>=p.cpu)return n+' CPU 达到接单上限';
      if(h.ramTotal-h.ramUsed<p.reserve*2**30)return n+' 内存不足';
      if(h.diskFree<=2*2**30)return n+' 磁盘不足';
      if(t.recipe){
        const backend=t.recipe.device==='auto'?({mac:'mps',ubuntu:'cuda'}[n]||'cpu'):t.recipe.device;
        if(item.backends&&!item.backends.includes(backend))return n+' 后端不匹配';
      }
      if(t.mode==='fabric'){
        const arenas=[item.arena,item.local?n:null].filter(a=>a&&devices[a]?.arena&&!reserved.has(a)&&(t.arena==='auto'||t.arena===a));
        if(!arenas.length)return n+' 无可用训练场';
        return n+' 可用场地 '+arenas.join(' / ');
      }
      return n+' 可候选';
    });
    return reasons.join('，')+'。'+(t.strategy==='manual'?'仅等指定设备。':'按指定优先级和空闲 CPU 核数分配。');
  }
  const assignment=()=>({strategy:value('q-strategy'),prefer:value('q-prefer'),mode:value('q-mode'),arena:value('q-arena'),
    recipe:current?.recipes.find(r=>r.id===value('q-recipe'))?.config});
  function previewAssignment(){
    const t=assignment();
    const choice=({manual:'指定 '+t.prefer,prefer:'优先 '+t.prefer,auto:'自动分配'})[t.strategy];
    const summary=[value('q-version'),el('q-key').selectedOptions[0]?.textContent,el('q-recipe').selectedOptions[0]?.textContent,choice,t.mode==='sim'?'模拟训练':'训练场 '+(t.arena==='auto'?'自动选择':t.arena),el('q-store').selectedOptions[0]?.textContent].join(' · ');
    text('q-description',summary+'。'+availability(t)+' 有空位时自动开始。');
  }
  function modelChoices(){
    const version=value('q-version'),duel=version==='V6.0-PvP',auto=value('q-strategy')==='auto';
    if(duel)el('q-mode').value='sim';
    el('q-mode').disabled=duel;
    el('q-prefer').disabled=auto;
    el('q-arena').disabled=value('q-mode')==='sim';
    text('q-unit',duel?'训练步数（至少 512）':'目标局数');
    el('q-value').min=duel?'512':'1';
    const keys=modelList.filter(([v])=>[version,...(duel?['V5.5']:[])].includes(v.split(':')[1].split('/')[0]));
    if(!duel)keys.push([':new','从零开始']);
    choices(el('q-key'),keys);
    choices(el('q-recipe'),[['','原档结构 / 默认参数'],...(current?.recipes||[]).filter(r=>r.version===version).map(r=>[r.id,r.label+' · '+r.config.size])]);
    previewAssignment();
  }
  function queue(d,names){
    const all=d.tasks.filter(t=>!terminal(t)&&inScope(t)),live=all.filter(t=>t.owner);
    figures('queue-numbers',[['执行与交接',live.length],['排队中',all.filter(t=>t.state==='queued').length],
      ['已暂停',all.filter(t=>t.state==='paused').length],['已完成',d.tasks.filter(t=>t.state==='finished'&&inScope(t)).length]]);
    const list=el('queue-rows');
    if(!list.querySelector('select:focus')){
      const targets=new Map([...list.querySelectorAll('select')].map(x=>[x.dataset.task,x.value]));
      list.replaceChildren(...[...all].reverse().map(t=>{
        const box=entry(), head=row(node('strong',t.version+'　'+(t.label?t.label+' · ':'')+(t.owner||t.prefer||'自动分配')),node('small',states[t.state]||t.state));
        const count=t.done+(t.live||0);
        box.append(head,node('p',t.id+' · '+fmt(count)+' / '+fmt(t.value)+(t.version==='V6.0-PvP'?' 步':' 局')+
          ' · '+(t.mode==='sim'?'模拟':'实战 / '+(t.site||t.arena))+' · '+(t.message||'')));
        box.append(button('相关历史',()=>searchHistory(t.id),'link'));
        if(t.state==='queued')box.append(node('p',availability(t)));
        else if(t.owner)box.append(node('p',({manual:'指定设备',prefer:'优先指定，有冲突时自动分配',auto:'按空闲 CPU 核数自动分配'})[t.strategy]+' · '+t.owner));
        if(t.state==='saving'&&t.store)box.append(button('仅保存到主存储',()=>act('unpin',{id:t.id},'放弃额外副本并使用主存储？')));
        if(!['finished','cancelled','saving','ack'].includes(t.state)){
          const paused=['failed','paused'].includes(t.state);
          const actions=row(button(paused?'恢复排队':'暂停',()=>act(paused?'resume':'pause',{id:t.id},(paused?'恢复排队 ':'暂停并保存进度 ')+t.id+' · '+(t.owner||t.prefer||'自动分配')+'？')));
          const select=node('select');select.setAttribute('aria-label','迁移计算节点');
          select.dataset.task=t.id;
          choices(select,[['','选择目标设备'],...pairs(names.filter(n=>n!==t.owner&&d.devices[n].compute))]);
          if(targets.get(t.id)&&targets.get(t.id)!==t.owner)select.value=targets.get(t.id);
          actions.append(select,button('迁移',()=>select.value&&act('move',{id:t.id,name:select.value},'保存 '+t.id+' 并在 '+select.value+' 重新排队？')),
            button('取消任务',()=>act('cancel',{id:t.id},'取消 '+t.id+' · '+(t.owner||t.prefer||'自动分配')+'？已有档案会保留。'),'danger'));
          box.append(actions);
        }
        return box;
      }));
      if(!all.length){
        const blank=entry('div','empty');
        blank.append(node('strong','当前范围没有待处理的全局任务'),button('查看历史任务',()=>searchHistory('',scope,'全局任务'),'link'));
        list.append(blank);
      }
    }
    el('queue-compute').replaceChildren(...names.filter(matches).map(n=>{
      const item=d.nodes[n],p=d.devices[n],box=entry();
      const label=!item?.host?'离线':p.drain?'不接单':p.cooldown>Date.now()/1000?'冷却中':!p.compute?'计算已关闭':item.busy?'占用中':'空闲';
      box.append(row(node('strong',n),node('small',label+' · '+cpuText(item?.host)),button(p.drain||p.cooldown>Date.now()/1000?'恢复接单':'释放设备',
        ()=>act(p.drain||p.cooldown>Date.now()/1000?'enable':'release',{name:n},p.drain||p.cooldown>Date.now()/1000?'允许队列重新分配任务到 '+n+'？':'将 '+n+' 的全局任务保存后交给其他可用设备？'))));
      return box;
    }));
  }
  function devices(d,names){
    if(policyKeys===names.join(','))return;
    policyKeys=names.join(',');
    el('policies').replaceChildren(...names.map(name=>{
      const p=d.devices[name],box=entry(),checks=entry('div','checks'),grid=entry('div','desk-grid');
      const inputs={};
      const save=button('保存策略',()=>{
        const policy={};
        for(const [field,x] of Object.entries(inputs))policy[field]=x.type==='checkbox'?x.checked:x.type==='number'?Number(x.value):x.value;
        act('policy',{name,policy});
      });
      box.append(row(node('strong',name),node('small',p.drain?'已释放':'已登记'),save),checks,grid);
      for(const [k,title] of Object.entries({compute:'计算',automatic:'自动接单',arena:'训练场',storage:'存储'})){
        const label=node('label'),x=node('input');x.type='checkbox';x.checked=p[k];inputs[k]=x;
        label.append(x,title);checks.append(label);
      }
      for(const [k,title,values] of [['mode','工作模式',{available:'全天',office:'办公',night:'夜间'}],
        ['profile','训练强度',{eco:'节能',normal:'标准',high:'高性能',fast:'极速'}],['cpu','接单 CPU 上限 %'],['reserve','最少可用内存 GiB']]){
        const label=node('label',title),x=node(values?'select':'input');
        if(values)choices(x,Object.entries(values));else x.type='number';
        x.value=p[k];inputs[k]=x;label.append(x);grid.append(label);
      }
      return box;
    }));
  }
  function storage(d,stores){
    const list=el('destinations');
    const sig=JSON.stringify([d.storage,stores]);
    if(sig!==list.dataset.key){
      list.dataset.key=sig;
      list.replaceChildren(...Object.entries(d.storage).map(([kind,name])=>{
        const box=entry(),select=node('select');select.setAttribute('aria-label',kinds[kind]+'位置');
        choices(select,[...pairs(stores),...(kind==='backup'?[['','不备份']]:[])]);
        select.value=name;
        box.append(row(node('strong',kinds[kind]+' · '+(name||'未启用')),select,
          button('迁移并切换',()=>act('moveData',{kind,name:select.value},'校验后将'+kinds[kind]+'切换为 '+(select.value||'不备份')+'？旧数据会保留。'+(kind==='models'&&d.storage.backup===select.value?'原主存储将改作备份。':'')))));
        return box;
      }));
    }
    const p=d.progress,box=el('copy-progress');box.replaceChildren();
    if(p.dst){
      const bar=node('progress');bar.max=p.total||1;bar.value=p.done;
      box.append(node('p',p.src+' → '+p.dst+' · '+p.files+' 个文件 · 已核对 '+bytes(p.done)+' / '+bytes(p.total)+' · 本轮传输 '+bytes(p.sent)),bar);
    }
    el('sync-result').replaceChildren(...Object.entries(d.last).map(([n,r])=>node('p',n+' · '+at(r.time)+' · '+r.files+' 个文件 · '+bytes(r.size))));
    text('sync-warning',d.error||'');
    el('copy-history').replaceChildren(...d.moves.slice(-12).reverse().map(m=>{
      const box=entry();box.append(node('p',kinds[m.kind]+' · '+(m.src||'主存储')+' → '+(m.dst||'停用')+' · '+states[m.state]+' '+(m.error||'')));
      if(m.state==='error')box.append(button('重试',()=>act('retry')),button('保留原配置',()=>act('abandon')));
      return box;
    }));
  }
  function logs(){
    const filter=value('log-device');
    choices(el('log-file'),current.logs.filter(r=>!filter||r.id.startsWith(filter+'/')).map(r=>[r.id,at(r.time)+' · '+r.id]));
  }
  const labStates={...states,passed:'通过',review:'需复核',interrupted:'中断',sending:'正在下发',confirming:'等待节点确认'};
  const finishedLab=s=>['passed','failed','review','cancelled','interrupted'].includes(s);
  const titleVersion={'V5.1':'V5.1 · 基础战斗','V5.5':'V5.5 · 综合战斗','V6.0-PvP':'V6.0 · PvP'};
  const specs=q=>[q.size==='custom'?'自定义':q.size,q.hidden.join(' × '),q.activation,q.compute==='direct'?'直连':'混合加速',q.workers+' 并行','批量 '+q.batch].join(' · ');
  const recipeSelected=()=>current.recipes.find(r=>r.id===value('lab-recipe'));
  const checked=id=>[...el(id).querySelectorAll('input:checked')].map(x=>x.value);
  const setting=k=>el('f-'+k);
  function readConfig(){
    const q={};
    for(const [k,v] of Object.entries(current.factory.defaults)){
      const x=setting(k);
      q[k]=k==='hidden'?x.value.trim().split(/[,，×x\s]+/).map(Number):
        typeof v==='boolean'?x.checked:typeof v==='number'?Number(x.value):x.value;
    }
    if(q.size!=='custom')q.hidden=current.factory.sizes[q.size];
    return q;
  }
  function preview(){
    const q=readConfig(), custom=q.size==='custom';
    el('custom-layers').hidden=!custom;
    if(!custom)setting('hidden').value=q.hidden.join(', ');
    const [inputs,actions]={'V5.1':[862,32],'V5.5':[881,47],'V6.0-PvP':[895,47]}[value('f-version')];
    let width=inputs,params=172;
    for(const h of q.hidden){params+=2*(width+1)*h;width=h;}
    params+=(width+1)*(actions+1);
    const valid=!custom||q.hidden.length<=5&&q.hidden.every(h=>Number.isInteger(h)&&h>=16&&h<=1024);
    el('factory-summary').replaceChildren(node('strong',valid?q.hidden.join(' × ')+'　约 '+fmt(params)+' 个参数':'请检查隐藏层宽度'),
      node('p','估算包含策略、价值网络和地形编码。结构相同时可续训，改变层宽或激活函数只继承兼容权重，并重建优化器。'));
  }
  function editConfig({version='V5.5',config=current.factory.defaults,label=''}={}){
    setting('version').value=version;setting('label').value=label;
    for(const [k,v] of Object.entries(config)){
      const x=setting(k);
      if(x.type==='checkbox')x.checked=v;
      else x.value=Array.isArray(v)?v.join(', '):v;
    }
    text('factory-notice','保存后可在性能实验室或全局队列选择。');
    preview();
  }
  function check(parent,key,title,selected){
    const label=node('label'),x=node('input'),span=node('span',title);
    x.type='checkbox';x.value=key;x.checked=selected;
    label.append(x,span);el(parent).append(label);
    return x;
  }
  function setupFactory({sizes,versions}){
    choices(setting('version'),versions.map(v=>[v,titleVersion[v]]));
    choices(setting('size'),[...Object.entries(sizes).map(([k,a])=>[k,k+' · '+a.join(' × ')]),['custom','自定义']]);
    choices(setting('workers'),pairs(['1','2','4','8','16','32']));
    for(const [k,label,opts] of [
      ['activation','激活函数',['tanh','relu']],['batch','小批量大小',[32,64,128,256,512,1024]],
      ['rollout','每轮总采样步数',[512,1024,2048,4096,8192,16384]],['epochs','更新轮数'],['lr','学习率'],
      ['gamma','折扣系数'],['entropy','初始熵系数'],['clip','裁剪范围'],['threads','CPU 线程数'],
      ['checkpoint','断点间隔（步）'],['assessment','正式训练考核间隔（步）'],['minimum','测试最低档',Object.keys(sizes)]
    ]){
      const box=node('label',label),x=node(opts?'select':'input');x.id='f-'+k;
      if(opts)choices(x,pairs(opts.map(String)));
      else{x.type='number';x.step='any';x.required=true;}
      box.append(x);el('factory-options').append(box);
    }
    for(const version of versions){
      check('lab-templates',version,titleVersion[version],true);
      const box=node('label',version),select=node('select');select.id='source-'+version;
      box.append(select);el('lab-sources').append(box);
    }
    editConfig();
    el('factory-form').oninput=preview;
    el('factory-form').addEventListener('invalid',()=>{el('factory-expert').open=true;},true);
    el('factory-reset').onclick=()=>editConfig();
    el('factory-form').onsubmit=async e=>{
      e.preventDefault();
      const r={label:value('f-label').trim(),version:value('f-version'),config:readConfig()};
      if(await act('recipe',r))text('factory-notice','已保存「'+r.label+'」，可在下方选择测试。');
    };
  }
  function selectRecipe(id){
    el('lab-other').open=true;
    el('lab-recipe').value=id;
    const q=recipeSelected()?.config||current.factory.defaults;
    el('lab-minutes').value=q.minutes;
    el('lab-keep').checked=q.keep;
    labOptions();
  }
  function listRecipes(d){
    const opts=d.recipes.map(r=>[r.id,r.label+' · '+r.version+' / '+r.config.size]);
    choices(el('lab-recipe'),[['','三模板自动摸底 · 从 XXL 开始'],...opts]);
    const list=el('factory-list'),sig=JSON.stringify(opts);
    if(sig===list.dataset.key)return;
    list.dataset.key=sig;
    list.replaceChildren(...[...d.recipes].reverse().map(r=>{
      const box=entry(),q=r.config;
      box.append(row(node('strong',r.label+'　'+r.version),
        button('复制参数',()=>{editConfig({...r,label:''});setting('label').focus();}),
        button('去测试',()=>{selectRecipe(r.id);show('lab');el('lab-recipe').focus();})),
        node('p',specs(q)+' · '+q.device+' · 学习率 '+q.lr+' · 每轮 '+fmt(q.rollout)+' 步'));
      return box;
    }));
    if(!d.recipes.length)list.append(node('p','还没有保存配置。也可以从已完成的测试报告复制参数。'));
  }
  function labOptions(){
    const d=current,hosts=checked('lab-hosts'),r=recipeSelected(),minutes=Number(value('lab-minutes'));
    el('lab-templates').hidden=!!r;
    const versions=r?[r.version]:checked('lab-templates');
    for(const v of d.factory.versions){
      const field=el('source-'+v);
      field.parentNode.hidden=!versions.includes(v);
      const common=(d.nodes[hosts[0]]?.library||[]).filter(m=>m.id.startsWith(v+'/')&&m.digest&&hosts.every(n=>
        d.nodes[n]?.library?.some(a=>a.id===m.id&&a.digest===m.digest)));
      field.dataset.common=common.length?'1':'';
      choices(field,[['',common.length?'自动 · 最新共有档案':'缺少共有档案'],...common.map(m=>[m.id,short(m.id)+' · '+fmt(m.steps)+' 步']),
        ...(v==='V6.0-PvP'?[]:[['new','从零开始 · 无对照']])]);
    }
    el('lab-phases').replaceChildren(...['预检','满载','稳态','恢复与导出'].map((p,i)=>
      node('div',p+'　'+Number((minutes*[.06,.24,.6,.1][i]).toFixed(1))+' 分钟')));
    const active=d.experiments.some(e=>Object.values(e.hosts).some(h=>!finishedLab(h.state)));
    const ready=hosts.length&&versions.length&&!el('lab-hosts').querySelector('input:checked[data-ready=no]');
    const noSource=versions.filter(v=>{const x=el('source-'+v);return !x.value&&!x.dataset.common;});
    text('lab-badge',active?'实验进行中':ready?noSource.length?'等待档案':'等待启动':'等待设备或模板');
    el('lab-start').disabled=!!active||!ready||!!noSource.length;
    if(ready&&noSource.length){
      text('lab-estimate',noSource.join('、')+' 缺少共有起点。请先复制档案或更改起点。');
      return;
    }
    text('lab-estimate',hosts.length+' 台 × '+versions.length+' 个模板 · 首轮约 '+fmt(versions.length*minutes)+' 分钟。'+
      (r?specs(r.config)+'。':'Ubuntu 用 CUDA 混合 16 并行（批量 512），Mac 用 MPS 混合 8 并行（批量 256）。')+
      ((r?.config.adjust??true)?'资源超限会减载重试，耗时相应增加。':'关闭自动降档。'));
  }
  function selectionStatus(d){
    const active=d.experiments.some(e=>e.hosts.ubuntu&&!finishedLab(e.hosts.ubuntu.state));
    const h=d.nodes.ubuntu,p=d.devices.ubuntu;
    const pending=d.tasks.some(t=>['queued','running','starting','saving','ack'].includes(t.state));
    const reason=d.selection?.mode!=='pve-v1'?'等待 Ubuntu 调度服务更新':
      active?'Ubuntu 正在实验，请等待完成或从报告中停止':pending?'请先暂停或完成全局任务':
      !h?.host?'Ubuntu 离线':!p?.compute||p.drain?'Ubuntu 未接单':h.busy?'Ubuntu 正忙':
      !h.backends?.includes('cuda')?'Ubuntu 暂未检测到 CUDA':'';
    el('pve-start').disabled=!!reason;
    text('pve-status',reason||'合计训练 110 分钟，另计考试和保存时间。关闭网页仍会继续，可在报告中停止。');
  }
  el('pve-start').onclick=async()=>{
    const out=await act('pveSelect',{},'确认只在 Ubuntu 上开始 V5.5 模拟选拔？五个型号各练 10 分钟，达标的前两名各追加 30 分钟，考完后停止。');
    if(out){
      el('lab-history').value=out.id;
      labReport();
      text('lab-notice','已提交选拔。两个型号达标后自动复赛，最终由你选择。');
      el('lab-history').scrollIntoView({block:'center'});
    }
  };
  function selectionReport(report){
    const host=report.hosts.ubuntu, attempts=host.attempts||[], box=entry('div','pve-results');
    const order=host.ranking||[];
    if(order.length===2){
      const [first,second]=order.map(id=>attempts.find(r=>r.run===id));
      const gap=first.verified.score.wins-second.verified.score.wins;
      box.append(node('strong','复赛排名　1. '+first.config.size+'　2. '+second.config.size),
        node('p',(gap?'相差 '+gap+' 胜。':'胜场相同，按下列规则排序。')+'短测只供选型，请对比两轮表现后再决定是否长期培养。'));
    }
    box.append(node('p','同轮同题。先比较训练后胜场，同分再看进步幅度、死亡少、超时少、反应快、显存低，仍相同则优先小模型。'),
      node('p','只排名通过检查的型号。反应时间看 Node 推理 P95，超过 10 毫秒不入围。胜率下降至少 12.5 个百分点需复核。'));
    for(const stage of [2,1]){
      const list=attempts.filter(r=>r.stage===stage), ids=stage===2?order:host.shortlist||[];
      if(!list.length)continue;
      const wrap=entry('div','table'), grid=node('table'), head=node('tr');
      const title=stage===2?'复赛':'初选';
      grid.setAttribute('aria-label',title+'成绩');
      for(const label of ['型号','训练前','训练后','增减','死亡','超时','步/秒','稳态步速变化','反应 ms','显存 MiB','结果'])head.append(node('th',label));
      grid.append(head);
      const rank=r=>ids.includes(r.run)?ids.indexOf(r.run)+1:0;
      for(const r of list.sort((a,b)=>(rank(a)||99)-(rank(b)||99))){
        const tr=node('tr'), v=r.verified, b=v?.baseline, s=v?.score;
        const delta=s&&b?s.wins-b.wins:null;
        const n=rank(r), label=n?(stage===1&&n<3&&ids.length>=2?'晋级 · ':'')+'第 '+n+' 名':
          r.state==='running'?r.phase:labStates[r.state];
        const values=[r.config.size,b?b.wins+'/'+b.trials:'—',s?s.wins+'/'+s.trials:'—',
          delta==null?'—':(delta>0?'+':'')+delta,s?.deaths,s?.timeouts,fmt(r.rate),r.steadyChange==null?null:r.steadyChange+'%',v?.latency,r.metrics?.vram?.peak,label];
        for(const val of values)tr.append(node('td',val??'—'));
        tr.lastChild.className=n&&n<=2?'accent':r.state==='passed'?'':'warn';
        grid.append(tr);
      }
      wrap.append(grid);
      box.append(node('h3',title+' · '+report.selection.trials[stage-1]+' 局'),wrap);
    }
    return box;
  }
  function labCards(report,name,host){
    const box=entry(),list=host.attempts||[],head=row(node('strong',name+'　'+(labStates[host.state]||host.state)),
      node('small',host.updated?'更新于 '+at(host.updated):''));
    if(!finishedLab(host.state)&&!current.nodes[name]?.host)head.append(node('small','节点失联，显示最后上报数据'));
    if(!finishedLab(host.state))head.append(button('停止本机测试',()=>act('labStop',{id:report.id,name},'停止 '+name+' 的本次实验？其他设备继续运行。'),'danger'));
    box.append(head,node('p',host.message||''));
    for(const r of [...list].reverse()){
      const block=entry('div','lab-attempt'),metrics=r.metrics||{},q=r.config,v=r.verified;
      const result=node('b',labStates[r.state]||r.state);
      result.className=r.state==='passed'?'tag':r.state==='running'?'':'warn';
      block.append(row(node('strong',r.index+' / '+host.count+'　'+r.version+' · '+q.size+' · '+r.device.toUpperCase()+(r.compute==='hybrid'?' 混合':'')),result),
        node('p',r.label+' · '+specs(q)+' · '+fmt(r.parameters)+' 参数'),
        node('p','起点 '+(r.key==='new'?'从零开始':r.stage===2?'初选 '+q.size+' 断点':r.key)+' · '+({partial:'部分继承，重建优化器',fresh:'新建权重',resume:'同结构接续'}[r.init]||'等待加载')));
      const seconds=r.elapsed||0;
      block.append(node('p',r.phase+' · '+Math.floor(seconds/60)+' 分 '+seconds%60+' 秒 · 新增 '+fmt(r.steps)+' 步 · PPO 更新 '+fmt(r.updates)+' 轮'));
      if(r.state==='running'){
        const bar=node('progress');bar.max=q.minutes*60;bar.value=seconds;block.append(bar);
      }
      const grid=entry('div','host-metrics');
      const metric=(label,n,unit='')=>{
        const x=node('span');x.append(node('small',label),node('b',n==null?'—':fmt(n)+unit));grid.append(x);
      };
      metric('平均步速',r.rate,' 步/秒');metric('CPU 平均',metrics.cpu?.avg,'%');metric('内存峰值',metrics.ram?.peak,' GiB');metric('最低可用',metrics.free?.min,' GiB');
      if(r.device==='cuda'){
        metric('GPU 平均',metrics.gpu?.avg,'%');metric('显存峰值',metrics.vram?.peak,' MiB');metric('显存占比峰值',metrics.vramPct?.peak,'%');
        metric('最高温度',metrics.temp?.peak,' °C');metric('平均功耗',metrics.watts?.avg,' W');
      }
      if(r.device==='mps'){
        metric('MPS 峰值',metrics.mps?.peak,' GiB');metric('GPU 温度 / 利用率',null);
      }
      if(v){
        metric('Node 推理 P95',v.latency,' ms');metric('决策一致',v.decisions,' / 64');
        metric('断点 / ONNX',v.restored&&v.onnx?'通过':'未通过');
        for(const [label,score] of [['起点胜场',v.baseline],['实验胜场',v.score]])metric(label,score?.wins,' / '+score?.trials);
      }
      block.append(grid);
      if(r.stage&&v?.score?.byTask&&v.baseline?.byTask){
        const scenes={zombie:'僵尸',duo:'双目标',skeleton:'骷髅',creeper:'苦力怕',pack:'群怪',mixed:'混战'};
        block.append(node('p','各项胜场（训练前 → 训练后）　'+Object.entries(scenes).map(([k,label])=>
          label+' '+v.baseline.byTask[k]+' → '+v.score.byTask[k]).join('　')));
      }
      if(!r.stage&&r.rate>0)block.append(node('p','按当前均速连续模拟，预计每天 '+fmt(Math.round(r.rate*86400))+' 步，30 天 '+fmt(Math.round(r.rate*2592000))+' 步。'));
      if(r.message)block.append(node('p',r.message));
      if(finishedLab(r.state)){
        const actions=row(button(r.state==='passed'?'采用参数':'复制参数调整',()=>{
          show('factory');editConfig({version:r.version,config:q});setting('label').focus();
        }));
        if(r.state==='passed'&&q.keep)actions.append(button('归档测试权重',async()=>{
          const out=await act('labArchive',{id:report.id,name,run:r.run},'将此检查点作为独立档案加入 '+name+' 模型库？不会启用模型或启动正式训练。');
          if(out)text('lab-notice','已归档到 '+name+' · '+out.id);
        }));
        block.append(actions);
      }
      box.append(block);
    }
    return box;
  }
  function labSummary(report){
    const panel=entry('div','lab-summary');
    for(const [name,host] of Object.entries(report.hosts)){
      const latest=new Map((host.attempts||[]).map(r=>[r.version,r]));
      for(const r of latest.values()){
        const tile=entry('div','lab-tile');
        const suggested=r.state==='passed',badge=node('b',suggested?'建议 '+(r.config.size==='custom'?r.config.hidden.join(' × '):r.config.size):labStates[r.state]);
        badge.className=suggested?'accent':r.state==='running'?'':'warn';
        tile.append(node('small',name+' / '+r.version),badge,
          node('small',(r.rate?fmt(r.rate)+' 步/秒 · ':'')+r.config.workers+' 并行'));
        panel.append(tile);
      }
    }
    return panel;
  }
  function labReport(){
    const reports=current.experiments;
    choices(el('lab-history'),reports.map(e=>[e.id,at(e.started)+' · '+(e.selection?'PvE 选拔 · Ubuntu':Object.keys(e.hosts).join(' / '))]));
    const item=reports.find(e=>e.id===value('lab-history'));
    el('lab-history').hidden=!item;
    const results=el('lab-results');
    if(!item){
      results.replaceChildren(node('p','尚无记录。启动后可在这里查看各次尝试、资源峰值、对照胜场与建议规格。'));
      return;
    }
    if(item.selection){
      const offsets=new Map([...results.querySelectorAll('.pve-results .table')].map(x=>[x.firstChild.getAttribute('aria-label'),x.scrollLeft]));
      results.replaceChildren(selectionReport(item),labCards(item,'ubuntu',item.hosts.ubuntu));
      for(const x of results.querySelectorAll('.pve-results .table'))x.scrollLeft=offsets.get(x.firstChild.getAttribute('aria-label'))||0;
      return;
    }
    results.replaceChildren(labSummary(item),node('p','通过表示本次硬件与恢复检查达标。12 局对照仅供初筛，缺失指标显示为 —。采用参数后仍需保存配置，并单独确认正式排队。'),
      ...Object.entries(item.hosts).map(([n,h])=>labCards(item,n,h)));
  }
  function renderLab(d,names){
    if(!setting('activation'))setupFactory(d.factory);
    const active=d.experiments.some(e=>Object.values(e.hosts).some(h=>!finishedLab(h.state)));
    selectionStatus(d);
    el('create-task').disabled=active;el('quick-add').disabled=active;
    el('open-lab').textContent=active?'查看测试进度':'自动性能测试';
    const hosts=el('lab-hosts');
    if(hosts.dataset.key!==names.join(',')){
      const previous=hosts.dataset.key?checked('lab-hosts'):['ubuntu'];
      hosts.dataset.key=names.join(',');hosts.replaceChildren();
      for(const n of names)check('lab-hosts',n,n,previous.includes(n));
    }
    for(const x of hosts.querySelectorAll('input')){
      const n=x.value,h=d.nodes[n],p=d.devices[n];
      const reason=!h?.host?'离线':!p.compute?'未启用':p.drain?'已释放':h.busy?'忙碌':'';
      x.disabled=!!reason&&!x.checked;
      x.nextSibling.textContent=n+' · '+(reason||({ubuntu:'CUDA',mac:'MPS'}[n]||'CPU'));
      x.dataset.ready=reason?'no':'yes';
    }
    listRecipes(d);labOptions();if(page==='lab')labReport();
  }
  el('lab-form').onchange=labOptions;
  el('lab-recipe').onchange=()=>selectRecipe(value('lab-recipe'));
  el('lab-history').onchange=labReport;
  el('lab-form').onsubmit=async e=>{
    e.preventDefault();
    const hosts=checked('lab-hosts'),versions=checked('lab-templates'),sources={};
    for(const v of current.factory.versions)sources[v]=value('source-'+v);
    const result=await act('labStart',{hosts,versions,sources,recipe:value('lab-recipe'),minutes:Number(value('lab-minutes')),keep:el('lab-keep').checked},
      '在 '+hosts.join('、')+' 启动隔离模拟训练和自动验证？遇到资源瓶颈时按方案重试。不会启动正式训练。');
    if(result){
      el('lab-history').selectedIndex=0;labReport();
      text('lab-notice','已提交。关闭页面后各节点仍会继续运行。');
    }
  };
  function renderDesk(d){
    const names=Object.keys(d.devices),stores=names.filter(n=>d.devices[n].storage);
    modelList=names.flatMap(n=>(d.nodes[n]?.library||[]).map(m=>[n+':'+m.id,n+' · '+short(m.id)+' · '+fmt(m.steps)+' 步']));
    choices(el('q-prefer'),pairs(names.filter(n=>d.devices[n].compute)));
    choices(el('q-arena'),[['auto','自动选择'],...pairs(names.filter(n=>d.devices[n].arena))]);
    choices(el('q-store'),[['','仅主存储 · '+d.storage.models],...pairs(stores.filter(n=>n!==d.storage.models))]);
    choices(el('copy-id'),modelList);
    const updateCopy=()=>choices(el('copy-to'),pairs(stores.filter(n=>n!==value('copy-id').split(':')[0])));
    el('copy-id').onchange=updateCopy;updateCopy();
    choices(el('log-device'),[['','全部节点'],...pairs(names)]);
    if(d.factory)renderLab(d,names);
    else el('create-task').disabled=el('quick-add').disabled=false;
    modelChoices();
    if(page==='queue')queue(d,names);
    if(page==='devices')devices(d,names);
    if(page==='storage')storage(d,stores);
    if(page!=='logs')return;
    logs();
    el('desk-events').replaceChildren(...d.events.slice(-70).reverse().map(e=>node('p',at(e.time)+'　'+e.message)));
  }
  el('create-task').onclick=()=>{el('desk-task').hidden=!el('desk-task').hidden;};
  el('q-version').onchange=()=>{el('q-value').value=value('q-version')==='V6.0-PvP'?4096:100;modelChoices();};
  el('desk-task').addEventListener('change',previewAssignment);
  el('q-mode').onchange=el('q-strategy').onchange=modelChoices;
  el('desk-task').onsubmit=e=>{
    e.preventDefault();
    const [origin,key]=value('q-key').split(':');
    act('add',{origin,key,recipe:value('q-recipe'),version:value('q-version'),mode:value('q-mode'),value:Number(value('q-value')),strategy:value('q-strategy'),
      prefer:value('q-prefer'),arena:value('q-arena'),store:value('q-store')},el('q-description').textContent+' 确认加入全局队列？');
  };
  el('sync-now').onclick=()=>act('sync');
  el('copy-model').onsubmit=e=>{
    e.preventDefault();const [origin,key]=value('copy-id').split(':');
    act('copy',{origin,key,name:value('copy-to')},'仅复制本人可信档案。确认将 '+key+' 复制到 '+value('copy-to')+'？');
  };
  el('log-device').onchange=()=>{logs();text('log-content','请选择记录并查看末尾');};
  el('log-file').onchange=()=>text('log-content','点击查看末尾读取该记录');
  el('read-log').onsubmit=e=>{e.preventDefault();act('tail',{id:value('log-file')});};
  const phaseText={...names,...states,exam:'阶段考',final:'总考',waiting:'轮候',retry:'恢复中',offline:'离线',active:'执行中'};
  const order=['XL','XXL','3XL'];
  const bj=(t,day=false)=>new Date(t*1000).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false,
    hour:'2-digit',minute:'2-digit',...(day?{month:'2-digit',day:'2-digit'}:{})});
  const terminal=t=>['finished','cancelled'].includes(t.state);
  const modelRows=()=>order.map(k=>longRun?.models[k]).filter(Boolean);
  const selectedModels=()=>modelRows().filter(m=>matches(m.host));
  const latest=(v,suffix='')=>Number.isFinite(v)?fmt(Math.round(v))+suffix:'—';
  const empty=(id,msg)=>el(id).replaceChildren(node('p',msg));
  function taskHosts(t){
    return new Set([t.owner,t.prefer,...(t.history||[]).map(h=>h.split('/')[0])].filter(Boolean));
  }
  function inScope(t){
    return !scope||t.owner===scope||(!t.owner&&(taskHosts(t).has(scope)||t.strategy==='auto'));
  }
  function liveRows(){
    const rows=[],owned=new Set();
    for(const t of current?.tasks||[]){
      if(!t.owner||terminal(t))continue;
      owned.add(t.owner);
      rows.push({name:t.label||t.version,host:t.owner,source:'全局队列',phase:t.state,
        detail:fmt(t.done+(t.live||0))+' / '+fmt(t.value)+(t.version==='V6.0-PvP'?' 步':' 局'),open:()=>show('queue')});
    }
    const liveModels=new Map(modelRows().map(m=>[m.size,m]));
    for(const n of fleet){
      if(!n.online)continue;
      if(n.job==='pve'){
        for(const r of n.pve||[]){
          const m=liveModels.get(r.size);
          liveModels.set(r.size,{...m,...r,host:n.name,offline:n.phase==='offline'||m?.offline});
        }
      }else if(!owned.has(n.name)&&(n.active||n.job||['active','waiting'].includes(n.phase))){
        const dest=n.job==='lab'?'lab':n.job==='pvp'?'duels':'single';
        rows.push({name:({lab:'性能测试',pvp:'自我对弈',pk:'版本对决',compare:'对照评估'})[n.job]||n.version||'单机计划',
          source:'节点任务',host:n.name,phase:n.phase,steps:n.steps,rate:n.rate,
          open:()=>dest==='lab'?show(dest):nodePage(dest,n.name)});
      }
    }
    for(const size of order){
      const m=liveModels.get(size);
      if(!m||['stopped','finished'].includes(m.phase))continue;
      const offline=m.offline||pveError||fleetError||fleet.some(n=>n.name===m.host&&!n.online);
      rows.push({name:m.size,arch:m.arch,host:m.host,source:'PvE 长训',phase:offline?'offline':m.phase,
        steps:m.steps,rate:!offline&&m.phase==='training'?m.rate:null,open:()=>openModel(m.size)});
    }
    return rows.filter(r=>matches(r.host));
  }
  function openModel(size){
    show('pve');
    scrollModel=size;
    revealModel();
  }
  let scrollModel;
  function revealModel(){
    if(!scrollModel||page!=='pve')return;
    requestAnimationFrame(()=>{
      const card=el('pv-models').querySelector('[data-pv="'+scrollModel+'"]');
      if(card){card.scrollIntoView({block:'center'});scrollModel=null;}
    });
  }
  function displayJobs(id,items){
    if(!items.length){
      empty(id,!fleet.length||fleetError||deskError?'任务来源尚未全部连接':'当前范围暂无执行中的任务');
      return;
    }
    const head=entry('div','job-line caption');
    for(const s of ['模型 / 任务','设备','状态','累计进度','步/秒',''])head.append(node('small',s));
    const list=items.map(r=>{
      const b=button('',r.open,'job-line');
      b.title=r.source+' · '+r.host;
      const title=node('span'),badge=node('b',r.name);
      if(order.includes(r.name))badge.dataset.pv=r.name;
      title.append(badge,node('small',r.arch||r.source));
      const status=node('span',phaseText[r.phase]||r.phase||'准备中');
      status.className=['training','running','active'].includes(r.phase)?'on':'other';
      b.append(title,node('span',r.host),status,node('span',r.detail||latest(r.steps,' 步')),node('b',latest(r.rate)),node('span','›'));
      return b;
    });
    el(id).replaceChildren(head,...list);
  }
  function timeline(){
    const items=[];
    // Match round_due and OFFSETS in pve_common.py, using server time.
    if(longRun&&longRun.now<longRun.deadline){
      for(const m of selectedModels()){
        if(['finished','stopped','failed'].includes(m.phase))continue;
        const offset={XXL:0,XL:600,'3XL':1200}[m.size];
        for(let i=1;;i++){
          const t=longRun.start+offset+i*10800;
          if(t>=longRun.deadline)break;
          if(m.stages.some(s=>s.round===i)||t+10800<=longRun.now)continue;
          const note=t>longRun.now?'计划':m.phase==='exam'?'考试中':'待确认';
          items.push([t,m.size+' · 第 '+i+' 轮阶段考',m.host+' · '+(m.offline?'离线缓存':note)]);
        }
      }
      if(selectedModels().length)items.push([longRun.deadline,'停训与总考','按本机时间执行']);
      if(longRun.plan?.mode==='rotate'&&matches('ubuntu')){
        const elapsed=(longRun.now-longRun.plan.epoch)%6000;
        const t=longRun.now+(elapsed<4200?4200:6000)-elapsed;
        if(t<longRun.deadline)items.push([t,'轮换至 '+(elapsed<4200?'XL':'XXL'),'ubuntu · 计划']);
      }
    }
    for(const n of fleet){
      if(n.online&&matches(n.name)&&n.phase==='waiting'&&n.job!=='pve'){
        const plan=(n.name===data?.node?data:sources.get(n.name))?.schedule;
        const t=plan?.stages?.[plan.index]?.start;
        items.push([t||Infinity,'单机计划',n.name+' · 等待开始']);
      }
    }
    for(const t of current?.tasks||[])if(t.state==='queued'&&inScope(t))
      items.push([Infinity,t.version+' · 全局队列',t.message||'等待分配']);
    const list=items.sort((a,b)=>a[0]-b[0]);
    const id=page==='home'?'next-list':'calendar';
    const lines=(page==='home'?list.slice(0,3):list).map(([t,label,hint])=>{
      const line=entry('div','up-line');
      const when=node('time',Number.isFinite(t)?bj(t,page!=='home'||bj(t,true).slice(0,5)!==bj(Date.now()/1000,true).slice(0,5)):'待定');
      const info=node('div');info.append(node('b',label),node('small',hint));
      line.append(when,info);return line;
    });
    if(!lines.length)empty(id,'暂无已知计划');
    else el(id).replaceChildren(...lines);
  }
  function displayHosts(){
    const cards=fleet.filter(n=>matches(n.name)).map(n=>{
      const h=n.host||{},cpu=latest(h.cpu,'%');
      const status=!n.online?'离线':n.job==='pve'?'PvE 长训':n.job||n.active||current?.nodes[n.name]?.busy?'占用中':'在线';
      const b=button('',()=>show('devices'),'machine');
      const title=row(node('strong',n.name),node('small',status));
      if(!n.online)b.classList.add('offline');
      const metrics=row(node('small',n.online?'CPU '+cpu:'等待连接'),node('small',n.online?
        '内存 '+(h.ramTotal?latest(100*h.ramUsed/h.ramTotal,'%'):'—'):''));
      b.append(title,metrics);
      if(n.online&&h.cpu!=null){
        const bar=node('progress');bar.max=100;bar.value=h.cpu;bar.setAttribute('aria-label',n.name+' CPU');
        b.append(bar);
      }
      return b;
    });
    el('host-list').replaceChildren(...cards);
    if(!cards.length)empty('host-list','暂无设备上报');
  }
  function stageSummary(){
    const models=selectedModels();
    const common=(models[0]?.stages||[]).map(a=>models.map(m=>m.stages.find(b=>
      b.kind==='stage'&&b.round===a.round&&b.standard===a.standard&&b.n===a.n))).filter(ss=>ss.every(Boolean));
    if(!common.length){empty('stage-mini',localAccess?'等待同轮、同标准的阶段考成绩':'请在本机查看阶段考成绩');return;}
    const last=common.at(-1)[0],list=el('stage-mini');
    list.replaceChildren(node('p','第 '+last.round+' 轮 · 每组 '+last.n+' 局 · 模拟考'+(models.some(m=>m.offline)?' · 含离线缓存':'')));
    models.forEach((m,i)=>{
      const line=entry('div','exam-row'),s=common.at(-1)[i];
      line.dataset.pv=m.size;
      const track=entry('div','track'),fill=node('div');fill.style.width=s.win+'%';track.append(fill);
      const prev=common.at(-2)?.[i],delta=prev?s.win-prev.win:null;
      line.append(node('b',m.size),track,node('strong',s.win.toFixed(1)+'%'),
        node('small',delta==null?'首轮':(delta>0?'+':'')+delta.toFixed(1)+' pp'));
      list.append(line);
    });
    if(common.length>1)list.append(node('p','较第 '+common.at(-2)[0].round+' 轮变化，单位为百分点（pp）'));
  }
  function alerts(){
    const issues=[];
    if(deskError)issues.push(['全局调度连接中断 · '+deskError,'queue']);
    if(fleetError)issues.push(['设备连接中断 · '+fleetError,'devices']);
    if(pveError)issues.push(['长训连接中断 · '+pveError,'pve']);
    for(const e of longRun?.errors||[])issues.push([e.reason,'pve']);
    for(const name of scopeNames().filter(matches)){
      const affected=modelRows().filter(m=>m.host===name);
      const lost=fleet.some(n=>n.name===name&&!n.online);
      const stale=affected.filter(m=>lost||m.offline);
      if(lost||stale.length){
        const stamp=Math.max(0,...stale.map(m=>m.updated||0));
        issues.push([[name,stale.map(m=>m.size).join(' / '),'离线',stamp?'· 最后更新 '+bj(stamp,true):''].join(' '),'devices']);
      }
      for(const m of affected)if(m.phase==='failed'||m.job?.blocked)issues.push([m.size+' 训练异常','pve']);
    }
    const failed=current?.tasks.filter(t=>inScope(t)&&t.state==='failed')||[];
    if(failed.length)issues.push([failed.length+' 项任务失败','queue']);
    for(const m of selectedModels())if(m.power?.level==='保护'&&!m.offline)
      issues.push([m.host+' 已降至保护档 · '+m.power.reason,'pve']);
    if(current?.error)issues.push([current.error,'storage']);
    el('attention').hidden=!issues.length;
    el('attention').replaceChildren(...issues.map(([msg,dest])=>button(msg+' →',()=>show(dest),'link')));
  }
  function updateOverview(){
    const names=scopeNames();
    choices(el('scope'),[['','全部设备'],...pairs(names)]);
    el('scope').value=scope;
    choices(el('node-selector'),pairs(names));
    el('node-selector').value=selectedNode()||'';
    text('node-scope','仅操作 '+(selectedNode()||'当前节点')+' · 不控制独立长训');
    if(page==='home'||page==='queue'){
      const jobs=liveRows();
      if(page==='home'){
        alerts();
        text('job-count',jobs.length);
        displayJobs('live-list',jobs);
        displayHosts();stageSummary();timeline();
      }else displayJobs('independent',jobs.filter(r=>r.source!=='全局队列'));
    }
    if(page==='timeline')timeline();
    if(page==='catalog')catalog();
    if(page==='logs')records();
    if(page==='pve')revealModel();
  }
  // The index is transient. Files and full log tails are never downloaded in bulk.
  let part=0;
  const sources=new Map(),unavailable=new Set(),fetching=new Set(),readAt=new Map();
  const recordKinds=['全局任务','节点训练','调度','模型','断点','阶段考','总考','战报','性能测试','日志'];
  choices(el('record-kind'),[['','全部类型'],...pairs(recordKinds)]);
  choices(el('record-state'),[['','全部结果'],...pairs([...new Set([...Object.values(phaseText),...Object.values(labStates),'已归档','已记录','已保存'])])]);
  async function loadSources(){
    if(!['home','logs','timeline'].includes(page))return;
    for(const n of fleet){
      if(!n.online||fetching.has(n.name)||Date.now()-(readAt.get(n.name)||0)<60000)continue;
      if(page!=='logs'&&(n.phase!=='waiting'||n.job==='pve'))continue;
      fetching.add(n.name);
      readAt.set(n.name,Date.now());
      api('state',undefined,n.local?null:n.name).then(d=>{
        if(d.node!==n.name)throw Error('节点身份不匹配');
        sources.set(n.name,{runs:d.runs,reports:d.league?.reports,library:d.library,schedule:d.schedule});
        unavailable.delete(n.name);
      }).catch(()=>unavailable.add(n.name)).finally(()=>{
        fetching.delete(n.name);
        if(['home','logs','timeline'].includes(page))updateOverview();
      });
    }
  }
  const archiveTime=id=>{
    const stamp=Number(id.split('/').at(-1).split('-')[0]);
    return Number.isFinite(stamp)&&stamp>1e18?stamp/1e9:null;
  };
  function indexRows(catalogOnly=false){
    const list=[];
    function add(kind,host,time,title,key,details,state='已记录',open,related=''){
      list.push({kind,host,time,title,key,details,state:labStates[state]||phaseText[state]||state,open,related});
    }
    for(const t of current?.tasks||[]){
      const hosts=[...taskHosts(t)].join(' / ');
      add('全局任务',hosts,t.created,t.version+' · '+(t.label||t.id),[t.id,t.key,...(t.history||[])].join(' '),t,t.state,
        terminal(t)?null:()=>show('queue'),t.id);
    }
    for(const e of current?.events||[]){
      const host=scopeNames().filter(n=>e.message.toLowerCase().includes(n.toLowerCase())).join(' / ');
      add('调度',host,e.time,e.message,'',e);
    }
    for(const [host,d] of Object.entries(current?.nodes||{})){
      for(const m of d.library||[]){
        const meta=sources.get(host)?.library?.find(a=>a.id===m.id);
        add('模型',host,meta?.created||archiveTime(m.id),short(m.id)+' · '+fmt(m.steps)+' 步',m.id,meta||m,'已归档',
          ()=>nodePage('models',host),m.id.split('/')[1].split('-').slice(0,2).join('-'));
      }
    }
    for(const [host,d] of sources){
      for(const r of d.runs||[]){
        add('节点训练',host,r.started,[r.version,names[r.backend]||r.backend,fmt(r.steps)+' 步'].join(' · '),r.id,r,r.phase,
          ()=>nodePage('single',host,r.id),r.id);
        if(r.checkpoint||r.best||r.graduate)add('断点',host,r.started,r.version+' · '+['checkpoint','best','graduate'].filter(k=>r[k]).map(k=>({checkpoint:'最新',best:'最佳',graduate:'通过'})[k]).join(' / '),r.id,r,'已保存',()=>nodePage('single',host,r.id),r.id);
      }
      for(const r of d.reports||[])add('战报',host,r.at,short(r.left)+' 对 '+short(r.right)+' · '+r.score.join(' / '),r.left+' '+r.right,r,'已记录',()=>nodePage('duels',host));
    }
    for(const e of current?.experiments||[]){
      for(const [host,h] of Object.entries(e.hosts)){
        const open=()=>{show('lab');el('lab-history').value=e.id;labReport();el('lab-history').scrollIntoView({block:'center'});};
        const title=e.selection?'PvE 选拔':'性能测试';
        for(const a of h.attempts?.length?h.attempts:[h]){
          add('性能测试',host,a.started||e.started,[title,a.version,a.config?.size,a.label].filter(Boolean).join(' · '),
              [e.id,a.run,a.key].filter(Boolean).join(' '),a,a.state,open,e.id);
        }
      }
    }
    for(const m of modelRows()){
      const name=[m.version,m.size,m.arch].filter(Boolean).join(' · ');
      const key=m.size+' '+m.run;
      if(m.checkpoint?.steps)add('断点',m.host,m.checkpoint.at,name+' · '+fmt(m.checkpoint.steps)+' 步',key,m.checkpoint,'已保存',()=>openModel(m.size),m.size);
      for(const s of m.stages)add('阶段考',m.host,s.at,name+' · 第 '+s.round+' 轮 · '+s.win.toFixed(1)+'%',key,s,'完成',()=>show('pve'),m.size);
      for(const [type,s] of Object.entries(m.exams||{}))if(s?.at)add('总考',m.host,s.at,name+(type==='best'?' · 最佳':' · 最终'),key,s,'完成',()=>show('pve'),m.size);
    }
    if(longRun?.report)add('总考','',longRun.finish?.at||longRun.deadline,'PvE 中文总报告','',longRun.report,'完成');
    if(!catalogOnly)for(const f of current?.logs||[])add('日志',f.id.split('/')[0],f.time,f.id,f.id,f,'已记录',async()=>{
      el('log-tools').open=true;el('log-device').value=f.id.split('/')[0];logs();
      el('log-file').value=f.id;text('log-content','正在读取…');
      el('log-tools').scrollIntoView({block:'start'});
      await act('tail',{id:f.id});
    });
    return list.sort((a,b)=>(b.time||0)-(a.time||0));
  }
  function searchHistory(term='',host='',kind=''){
    scope=host;part=0;
    filters.forEach(k=>el(k).value='');
    el('keyword').value=term;
    el('record-kind').value=kind;
    show('logs');
  }
  function detailsOf(item){
    const dialog=el('record-detail');
    text('record-title',item.kind+' · '+item.title);
    const body=el('record-body'),actions=row();
    if(item.open)actions.append(button(item.kind==='日志'?'查看日志末尾':'打开对应页面',()=>{
      dialog.close();item.open();
    },'primary'));
    if(item.related)actions.append(button('相关历史',()=>{
      dialog.close();searchHistory(item.related,item.host.includes('/')?'':item.host);
    }));
    body.replaceChildren(node('p',[item.host,item.time?at(item.time):'',item.state].filter(Boolean).join(' · ')),
      actions,node('pre',typeof item.details==='string'?item.details:JSON.stringify(item.details,null,2)));
    dialog.showModal();
  }
  function resultLine(item){
    const b=button('',()=>detailsOf(item),'result-line');
    const label=node('span');label.append(node('b',item.title),node('small',[item.host,item.time?at(item.time):'时间未知'].filter(Boolean).join(' · ')));
    b.append(node('span',item.kind),label,node('small',item.state),node('span','›'));
    return b;
  }
  const hasTerm=(r,term)=>{
    const s=[r.kind,r.state,r.host,r.title,r.key].join(' ').toLowerCase();
    return term.toLowerCase().trim().split(/\s+/).every(k=>['xl','xxl','3xl'].includes(k)?s.split(/[^a-z0-9]+/).includes(k):s.includes(k));
  };
  function catalog(){
    const list=indexRows(true).filter(r=>['模型','断点'].includes(r.kind)&&matches(r.host)&&hasTerm(r,value('model-find')));
    if(!list.length){empty('library-list','当前范围没有匹配的模型。');return;}
    el('library-list').replaceChildren(...list.map(resultLine));
  }
  function records(){
    const start=value('from-day'),end=value('to-day');
    const list=indexRows().filter(r=>{
      const day=r.time?new Date(r.time*1000).toLocaleDateString('sv-SE'):'';
      return (!scope||r.host.split(' / ').includes(scope))&&(!value('record-kind')||value('record-kind')===r.kind)
        &&(!value('record-state')||value('record-state')===r.state)
        &&(!start||day>=start)&&(!end||day&&day<=end)&&hasTerm(r,value('keyword'));
    });
    const limit=12;
    if(current&&!fetching.size&&fleet.length&&(!localAccess||longRun||pveError))part=Math.min(part,Math.max(0,Math.ceil(list.length/limit)-1));
    const offline=fleet.filter(n=>!n.online||unavailable.has(n.name)).map(n=>n.name);
    text('source-note',[fetching.size?'正在加载节点记录…':'节点训练按各机最近 40 轮检索，更早记录可查集中日志。',
      offline.length?'节点离线或未响应，记录可能不全：'+offline.join('、'):'',
      start&&end&&start>end?'结束日期早于开始日期':''].filter(Boolean).join(' '));
    text('result-count',list.length+' 条 · '+(part+1)+' / '+Math.max(1,Math.ceil(list.length/limit))+' 页');
    el('prev-page').disabled=!part;
    el('next-page').disabled=(part+1)*limit>=list.length;
    el('records-list').replaceChildren(...list.slice(part*limit,(part+1)*limit).map(resultLine));
    if(!list.length)empty('records-list','没有符合条件的记录');
  }
  document.addEventListener('desk-history',e=>searchHistory(e.detail.size,e.detail.host));
  el('close-record').onclick=()=>el('record-detail').close();
  el('model-find').oninput=catalog;
  el('past').onclick=()=>searchHistory();
  el('find').onsubmit=e=>{e.preventDefault();searchHistory(value('quick-search'));el('quick-search').value='';};
  el('filters').onsubmit=e=>e.preventDefault();
  el('filters').oninput=()=>{part=0;records();syncURL();};
  el('clear-filters').onclick=()=>searchHistory();
  for(const [id,step] of [['prev-page',-1],['next-page',1]])el(id).onclick=()=>{
    part+=step;records();syncURL();el('filters').scrollIntoView({block:'start'});
  };

  restoreRoute();
  if(localAccess){
    el('desk').hidden=el('top-tools').hidden=false;
    el('create-task').disabled=el('quick-add').disabled=true;
  }
  refresh();
  setInterval(()=>{if(!document.hidden)refresh();},5000);
})();
