'use strict';
(()=>{
  const $=k=>el('pv-'+k),val=k=>$(k).value,put=(k,v)=>{$(k).textContent=v;};
  const models=['XL','XXL','3XL'],colors=['#7dc0ff','#ffb774','#83edbd'],symbols=['●','◆','▲'];
  const fields={flat:'平地',hills:'高低差',cover:'掩体',water:'水域 / 沟壑',complex:'复杂地形'};
  const mobs={zombie:'僵尸',duo:'双僵尸',skeleton:'骷髅',creeper:'苦力怕',pack:'僵尸群',mixed:'混合敌人'};
  const labels={...mobs,skeleton_drill:'骷髅专项',mixed_drill:'混合专项',escape:'撤离',siege:'围攻',raid:'袭击',flank:'包抄',nether:'下界',elite:'精英',crossfire:'交叉火力'};
  const phases={paused:'已暂停',training:'训练中',waiting:'轮候',starting:'准备中',exam:'阶段考',stopped:'已停训',final:'总考',retry:'恢复中',failed:'已停止 · 异常',finished:'已完成',offline:'离线'};
  const disabled=new Set();
  const number=(x,n=1)=>Number.isFinite(x)?x.toFixed(n):'—';
  const date=t=>t?new Date(t*1000).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}):'—';
  const time=t=>t==null?'—':Math.floor(t/3600)+'h '+Math.floor(t%3600/60)+'m '+Math.floor(t%60)+'s';
  const percent=(a,b)=>b?number(100*a/b)+'%':'—';
  const button=(v,fn)=>{const b=node('button',v);b.type='button';b.onclick=fn;return b;};
  const addOptions=(k,values)=>Object.entries(values).forEach(([v,t])=>$(k).add(new Option(t,v)));
  addOptions('field',fields);addOptions('mob',mobs);
  let data,focus=null,loading=false;
  const metric=()=>val('metric'),axis=()=>val('axis');
  const unit=()=>({hp:' HP',latency:' ms',rate:' 步/秒'}[metric()]||'%');
  const low=()=>['timeout','latency'].includes(metric());
  function points(m){
    if(metric()==='rate')return (m.speed||[]).map(s=>({...s,y:s.rate}));
    return (m.stages||[]).filter(s=>s.kind==='stage').flatMap(s=>{
      const rows=s.rows.filter(r=>(!val('mob')||r.mob===val('mob'))&&(!val('field')||r.field===val('field')));
      if(!rows.length)return [];
      const sum=f=>rows.reduce((t,r)=>t+Number(f(r)),0),n=rows.length;
      const y={win:100*sum(r=>r.win)/n,survival:100*sum(r=>r.hp>0)/n,timeout:100*sum(r=>r.timeout)/n,
        hp:sum(r=>r.hp)/n,latency:sum(r=>r.ms)/sum(r=>r.ticks)}[metric()];
      return [{...s,y,n}];
    });
  }
  function compare(series){
    if(metric()==='rate')return '训练性能 · 原始采样及更新步速';
    const same=series[0].slice().reverse().map(a=>series.map(ss=>ss.find(b=>b.round===a.round&&b.standard===a.standard&&b.n===a.n))).find(row=>row.every(Boolean));
    if(!same)return '等待三组同轮、同标准的阶段考数据';
    const sorted=same.map((p,i)=>({...p,name:models[i]})).sort((a,b)=>(low()?1:-1)*(a.y-b.y));
    const tie=sorted.filter(p=>Math.abs(p.y-sorted[0].y)<1e-9);
    const result=tie.length>1?tie.map(x=>x.name).join('、')+' 并列第一':sorted[0].name+' 领先 '+number(Math.abs(sorted[0].y-sorted[1].y),2)+(unit()==='%'?' 个百分点':unit());
    return '第 '+same[0].round+' 轮 · '+result+' · 每组 '+same[0].n+' 局';
  }
  function draw(){
    if(!data)return;
    const speed=metric()==='rate',perf=speed||metric()==='latency';
    for(const k of ['mob','field'])$(k).disabled=speed;
    const series=models.map(k=>points(data.models[k]));
    const title=$('metric').selectedOptions[0].textContent;
    put('title',(perf?'性能':'模拟阶段考')+' · '+title);
    put('leader',compare(series));
    const devices=models.map((k,i)=>k+' '+(series[i].at(-1)?.hardware||data.models[k].host));
    put('notes',unit().trim()+' · 越'+(low()?'低':'高')+'越好 · '+(speed?'每 5 分钟记录一个实测批次': '固定分层题组 · 按原始进度错峰展示，缺考断线')+' · '+devices.join(' / '));
    const svg=$('chart'),w=svg.clientWidth,h=svg.clientHeight;
    if(!w)return;
    svg.setAttribute('viewBox','0 0 '+w+' '+h);
    svg.replaceChildren();
    function shape(tag,attrs,content){
      const e=document.createElementNS('http://www.w3.org/2000/svg',tag);
      for(const [k,v] of Object.entries(attrs))e.setAttribute(k,v);
      if(content!=null)e.textContent=content;
      svg.append(e);
      return e;
    }
    const label=(x,y,s,fill='#a1aec2',anchor='middle')=>shape('text',{x,y,fill,'text-anchor':anchor,'font-size':11},s);
    const all=series.flat(),x0=40,x1=w-(w<490?80:117),y0=22,y1=h-33;
    const maxX=Math.max(1,...all.map(p=>p[axis()]));
    const maxY=metric()==='hp'?20:perf?Math.max(.01,...all.map(p=>p.y))*1.1:100;
    const X=p=>x0+(x1-x0)*p[axis()]/maxX,Y=p=>y1-(y1-y0)*p.y/maxY;
    for(let i=0;i<=4;i++){
      const y=y1-(y1-y0)*i/4;
      shape('line',{x1:x0,x2:x1,y1:y,y2:y,stroke:'#334052'});
      if(all.length||!perf)label(x0-7,y+4,number(maxY*i/4,maxY<10?2:0),'#a1aec2','end');
    }
    if(!all.length)label(w/2,h/2-10,speed?'等待完整更新周期':'尚无阶段考成绩');
    else for(let i=0;i<=4;i++){
      const v=maxX*i/4;
      const elapsed=maxX<240?number(v,maxX<4?2:0)+'s':maxX<3600?number(v/60,1)+'m':number(v/3600,1)+'h';
      const steps=v>=1e6?number(v/1e6,1)+'M':v>=1e3?number(v/1e3,1)+'k':number(v,0);
      label(x0+(x1-x0)*i/4,h-11,axis()==='seconds'?elapsed:steps);
    }
    const tails=[];
    series.forEach((ss,i)=>{
      const size=models[i],color=colors[i];
      if(disabled.has(size)||!ss.length)return;
      let path='';
      for(let j=0;j<ss.length;j++){
        const p=ss[j],x=X(p),y=Y(p);
        path+=(!j||(!speed&&p.round!==ss[j-1].round+1)?'M':'L')+x+' '+y+' ';
      }
      shape('path',{d:path,stroke:color,fill:'none','stroke-width':2,'data-line':size});
      ss.forEach((p,j)=>{
        if(speed && ss.length>100 && j!==ss.length-1 && j%10)return;
        const x=X(p),y=Y(p);
        if(i===0)shape('circle',{cx:x,cy:y,r:3.5,fill:color});
        else shape('path',{d:i===1?'M'+x+' '+(y-5)+'l5 5 -5 5 -5 -5Z':'M'+x+' '+(y-5)+'l5 9 -10 0Z',fill:color});
      });
      const p=ss.at(-1);
      tails.push({color,x:X(p),y:Y(p),s:size+' '+number(p.y,metric()==='latency'?2:1)+(unit()==='%'?'%':'')});
    });
    tails.sort((a,b)=>a.y-b.y);
    let prev=y0-16;
    tails.forEach(({color,x,y,s},i)=>{
      const ty=Math.min(y1-(tails.length-i-1)*17,Math.max(y,prev+17));prev=ty;
      shape('path',{d:'M'+x+' '+y+' L'+(x1+6)+' '+ty,stroke:color,opacity:.45,fill:'none','stroke-dasharray':'2 3'});
      label(x1+9,ty+4,s,color,'start');
    });
    const cursor=shape('line',{y1:y0,y2:y1,stroke:'#c6d9e9','stroke-dasharray':'4 4',visibility:'hidden'});
    function inspect(value){
      if(value!=null&&all.length){
        const x=x0+(x1-x0)*value/maxX;
        cursor.setAttribute('x1',x);cursor.setAttribute('x2',x);cursor.setAttribute('visibility','visible');
      }
      const near=(ss,v)=>ss.reduce((a,b)=>!a||Math.abs(b[axis()]-v)<Math.abs(a[axis()]-v)?b:a,null);
      const ref=value!=null?near(all,value):null;
      $('values').replaceChildren(...series.map((ss,i)=>{
        const size=models[i],m=data.models[size],box=node('div');
        box.dataset.pv=size;
        const p=value==null?ss.at(-1):near(ss,value);
        const miss=!p?'待测':value!=null&&value>ss.at(-1)[axis()]+.0001?'尚未达到该考点':
          value!=null&&value<ss[0][axis()]-.0001?'首个考点之前':'';
        const msg=m.offline?' · 离线缓存':'';
        box.append(node('b',size+'　'+(miss||number(p.y,2)+unit())+msg));
        if(!miss){
          const gaps=!speed&&ref&&!ss.some(q=>q.round===ref.round)?' · 第 '+ref.round+' 轮缺考或待考':'';
          box.append(node('small',fmt(p.steps)+' 步 · '+time(p.seconds)),
            node('small',(speed?'':('第 '+p.round+' 轮 · '+p.n+' 局 · '))+date(p.at)+gaps));
        }
        return box;
      }));
    }
    const pick=e=>{
      if(!all.length)return;
      const v=Math.max(0,Math.min(1,(e.clientX-svg.getBoundingClientRect().left-x0)/(x1-x0)))*maxX;
      focus=nearPoint(v);
      inspect(focus);
    };
    const nearPoint=v=>all.reduce((a,b)=>Math.abs(b[axis()]-v)<Math.abs(a-v)?b[axis()]:a,all[0][axis()]);
    svg.onpointermove=svg.onpointerdown=pick;
    svg.onpointerleave=e=>{if(e.pointerType==='mouse'){focus=null;draw();}};
    inspect(focus);
  }
  models.forEach((size,i)=>{
    const b=button(symbols[i]+' '+size,()=>{
      if(disabled.has(size))disabled.delete(size);else disabled.add(size);
      b.setAttribute('aria-pressed',String(!disabled.has(size)));draw();
    });
    b.dataset.pv=size;b.setAttribute('aria-pressed','true');$('legend').append(b);
  });
  for(const k of ['mob','field','axis','metric'])$(k).onchange=()=>{focus=null;draw();};
  function grid(head,rows){
    const box=node('div'),t=node('table');box.className='table';
    [head,...rows].forEach((row,i)=>{
      const tr=node('tr');tr.append(...row.map(s=>node(i?'td':'th',s)));t.append(tr);
    });
    box.append(t);return box;
  }
  function details(name,head,rows,open){
    const d=node('details');d.append(node('summary',name),grid(head,rows));d.open=open;return d;
  }
  function archerDetails(m,lesson,open){
    const base=lesson.baseline;
    const rounds=[base,...m.stages.filter(x=>x.steps>lesson.start && x.standard===base.standard)];
    const rows=rounds.map(r=>{
      const low=r.rows.filter(x=>x.mob==='skeleton' && x.initialArrows===1);
      const mixed=r.rows.filter(x=>x.mob==='mixed');
      const count=(list,p)=>list.length?list.filter(p).length+'/'+list.length:'—';
      return [r===base?'调整前':'第 '+r.round+' 轮',count(low,x=>x.contact!=null),
        count(low,x=>x.meleeHit!=null),count(low,x=>x.win),count(low,x=>x.timeout),count(mixed,x=>x.win)];
    });
    const names=['','静止接敌','缓慢后退','横移后退','定点慢射','移动慢射','正常射速','混合群战'];
    const d=details('骷髅专项 · S'+lesson.level+' '+names[lesson.level],
      ['同题对比','贴近','命中','击杀','超时','混合胜'],rows,open);
    d.append(node('small','前四项统计仅有一支箭的骷髅单挑。贴近指进入可见的三格内，命中只计近战。混合胜统计全部混合题。'),
      grid(['练习','局数','近战命中率','胜率','超时率'],Object.entries(lesson.levels).map(([k,r])=>
        ['S'+k,r.n,percent(r.hits,r.n),percent(r.wins,r.n),percent(r.timeouts,r.n)])));
    return d;
  }
  let savingMode=false,modeError='';
  const modes={auto:'自动',office:'办公',performance:'性能'};
  function modePicker(s,m,p){
    const group=node('div');
    group.className='pv-modes';
    group.setAttribute('role','group');
    group.setAttribute('aria-label','Mac 训练模式');
    for(const [mode,title] of Object.entries(modes)){
      const b=button(title,async()=>{
        if(savingMode)return;
        savingMode=true;modeError='';
        for(const child of group.children)child.disabled=true;
        try{
          await api('pve',{action:'power',size:'3XL',mode});
        }catch(e){modeError=e.message;}
        finally{savingMode=false;refresh();}
      });
      b.disabled=savingMode||m.offline||data.now>=data.deadline;
      b.setAttribute('aria-pressed',String(mode===m.powerMode));
      group.append(b);
    }
    const pending=p.mode!==m.powerMode;
    const hint=pending?'等待训练进程应用选择':p.target===30?'系统保护优先，压力缓解后逐档恢复':
      m.powerMode==='performance'?'接电时目标 90%，操作电脑也保持性能档':
      m.powerMode==='office'?'办公目标 50%，闲置时不提档':'接电闲置 10 / 30 分钟升至 80% / 90%';
    s.append(group,node('small',modeError||hint));
  }
  function radar(g,color){
    const make=(tag,attrs,content)=>{
      const el=document.createElementNS('http://www.w3.org/2000/svg',tag);
      for(const [k,v] of Object.entries(attrs))el.setAttribute(k,v);
      if(content!=null)el.textContent=content;
      return el;
    };
    const names=Object.keys(mobs);
    const svg=make('svg',{viewBox:'0 0 300 224',role:'img','aria-label':names.map(k=>mobs[k]+number(g.rates[k],0)+'%').join('，')});
    const point=(i,d)=>[150+Math.sin(i*Math.PI/3)*d,112-Math.cos(i*Math.PI/3)*d];
    const polygon=(radius,attrs)=>svg.append(make('polygon',{points:names.map((k,i)=>point(i,radius(k))).join(' '),...attrs}));
    for(const r of [19,38,57,76])polygon(()=>r,{fill:'none',stroke:r===38?'#6a7f97':'#364357','stroke-dasharray':r===38?'4 3':'none'});
    names.forEach((k,i)=>{
      const [x2,y2]=point(i,76);
      svg.append(make('line',{x1:150,y1:112,x2,y2,stroke:'#354257'}));
    });
    polygon(k=>.76*g.rates[k],{stroke:color,'stroke-width':2,fill:color,'fill-opacity':.16});
    names.forEach((k,i)=>{
      const [cx,cy]=point(i,.76*g.rates[k]);
      svg.append(make('circle',{cx,cy,r:3,fill:color}));
      const [x,y]=point(i,i%3?123:96);
      const label={x,'text-anchor':'middle','font-size':12};
      svg.append(make('text',{...label,y:y-2,fill:'#bfcbda'},mobs[k]),
        make('text',{...label,y:y+12,fill:g.rates[k]<50?'#ffab97':color,'font-weight':650},number(g.rates[k],0)+'%'));
    });
    return svg;
  }
  function graduation(){
    const group=$('ratings');
    group.replaceChildren(...models.map((size,i)=>{
      const m=data.models[size],g=m.grade,panel=node('article');
      panel.style.setProperty('--series',colors[i]);
      const heading=node('div');heading.className='row';
      heading.append(node('b',size+(m.offline?' · 缓存':'')),node('small',g?'第 '+g.round+' 轮 · '+g.n+' 局':'等待完整阶段考'));
      panel.append(heading);
      if(!g)return panel;
      const checks=Object.entries(g.criteria),pass=checks.filter(([,ok])=>ok).length;
      const rank=node('div');rank.className='pv-rank';
      rank.append(node('strong',number(g.win)+'%'),node('span',g.tier+' · 胜率档'));
      const stats=node('p','阵亡 '+g.deaths+'　超时 '+g.timeouts+'　单箭胜 '+g.lowWins+'/'+g.lowN);
      const bars=node('div');bars.className='pv-checks';
      const values=[percent(g.wins,g.n),percent(g.deaths,g.n),percent(g.timeouts,g.n),
        number(Math.min(...Object.values(g.rates)),0)+'%',percent(g.lowWins,g.lowN)];
      checks.forEach(([name,ok],j)=>{
        const row=node('div');row.className='row';
        row.append(node('span',name),node('b',(ok?'✓ ':'× ')+values[j]));
        row.classList.toggle('pass',ok);bars.append(row);
      });
      panel.append(rank,radar(g,colors[i]),stats,node('b','模拟达标 '+pass+'/'+checks.length+'　连续 '+g.streak+'/3 轮'),bars);
      return panel;
    }));
    const audits=data.audits||[];
    const box=$('audits');
    box.replaceChildren();
    if(audits.length){
      box.append(node('h3','冻结权重复测'),grid(['权重','训练步数','独立模拟胜率','达标轮次','原版胜场','毕业初筛'],audits.map(a=>[
        a.size+' · '+a.title,fmt(a.steps),a.scores.map(s=>number(s.win)+'%').join(' / '),a.passed+'/3',a.realN?a.realWins+'/'+a.realN:'待考',a.readyForReview?'待人工复核':'未达标'
      ])),node('small','每轮 120 局新题。原版记录来自隔离试跑，未确认击杀不计胜，不参与总考。'));
    }
  }
  function macStats(s,m){
    const samples=(data.macHistory||[]).filter(x=>x.at>=data.now-3600),last=samples.at(-1);
    const speed=(m.speed||[]).filter(x=>x.at>=data.now-3600);
    if(speed.length>=2){
      const mins=Math.round((speed.at(-1).at-speed[0].at)/60);
      s.append(node('p','近 '+mins+' 分钟净增 '+fmt(speed.at(-1).steps-speed[0].steps)+' 步'));
    }
    if(!last)return;
    const trend=node('div');trend.className='pv-pressure';
    const protectedSec=samples.reduce((n,x)=>n+x.protected,0);
    for(const x of samples){
      const mark=node('i');
      mark.dataset.level=x.pressure??0;
      mark.title=date(x.at)+' · 内存压力 '+(x.pressure??'未知')+' · GPU '+number(x.gpu,0)+'%';
      trend.append(mark);
    }
    s.append(node('p','整机 GPU '+number(last.gpu,0)+'% · 每批采集 '+number(last.collect,0)+' / 更新 '+number(last.update,0)+' ms'),
      node('small','内存压力 · 绿正常 / 橙警告 / 红严重 · 每分钟采样'),trend,
      node('small','近一小时记录保护约 '+number(protectedSec/60)+' 分钟 · 最新 '+date(last.at)));
    if(m.memory?.growthMiB>=512)s.append(node('p','注意，训练进程内存增长已超过 512 MiB。'));
  }
  let submitting=false;
  const device=host=>host==='mac'?'Mac':'Ubuntu';
  const locked=()=>submitting||data.control?.busy||data.control?.recover||data.now>=data.deadline;
  async function control(op,size,host){
    if(submitting)return;
    const dst=device(host==='mac'?'ubuntu':'mac');
    const question={
      move:'将 '+size+' 从 '+device(host)+' 迁移到 '+dst+' 并继续训练？目标设备现有模型可能降速。',
      release:'将 Mac 上所有 PvE 长训模型依次迁移到 Ubuntu 并启动？已暂停的模型也会启动，已完成的迁移会保留。',
      recover:'核对上次未完成的迁移并恢复源机断点？目标机迁移后新增的进度将不再使用。'
    }[op];
    if(question&&!confirm(question))return;
    submitting=true;
    try{
      await api('pve',{action:'training',op,size,host});
      data.control={busy:true,message:'正在提交训练操作…'};
    }catch(e){alert(e.message);}
    finally{submitting=false;refresh();}
  }
  $('release').onclick=()=>control('release','3XL','mac');
  $('recover').onclick=()=>control('recover','3XL','mac');
  function card(size){
    const m=data.models[size],s=node('section'),p=m.power||{},fieldsData=m.stats?.fields||{};
    const prior=$('models').querySelector('[data-pv="'+size+'"]');
    s.className='panel';s.dataset.pv=size;
    const title=node('div');title.className='row';
    title.append(node('h2',size+' · '+m.arch),node('small',m.offline?'离线':phases[m.phase]||'准备中'));
    const running=m.phase==='training'&&!m.offline;
    const best=m.stages.slice().sort((a,b)=>b.win-a.win||b.survival-a.survival||a.timeout-b.timeout||b.hp-a.hp)[0];
    const remaining=Math.max(0,data.deadline-data.now);
    const share=data.plan?.mode==='rotate'&&size!=='3XL'?(size==='XXL'?.7:.3):1;
    const forecast=running&&m.rate?fmt(Math.round(m.steps+m.rate*remaining*share)):'—';
    const sampler=m.sampler==='cuda-graph'?'GPU':(m.sampler||'CPU').toUpperCase();
    s.append(title,node('p',m.host+' · '+(m.workers?m.workers+' 并行 · '+sampler+' 推理 · '+m.device.toUpperCase()+' 更新':'待测')),
      node('strong',fmt(m.steps)+' 步'),node('p',(running?number(m.rate):'—')+' 步/秒 · 净训练 '+time(m.seconds)),
      node('p','按当前速度预计 '+forecast+' 步'),node('p','阶段胜率　最近 '+(m.stages.length?number(m.stages.at(-1).win)+'%':'待考')+'　最佳 '+(best?number(best.win)+'%':'待考')));
    if(m.switchPenalty===0)s.append(node('small',(m.rewardMode||'v55').toUpperCase()+(m.learningRate?' · 学习率 '+m.learningRate:'')+(m.repeatSwitchPenalty?' · 低弹药反复切换扣分':'')));
    const paused=m.phase==='paused',bar=node('div');
    bar.className='pv-controls';
    const toggle=button(paused?'启动训练':'暂停训练',()=>control(paused?'start':'pause',size,m.host));
    const migrate=button('迁移到 '+device(m.host==='mac'?'ubuntu':'mac'),()=>control('move',size,m.host));
    toggle.disabled=locked()||m.offline||(!paused&&!running);
    migrate.disabled=toggle.disabled||data.deadline-data.now<=900;
    bar.append(toggle,migrate);
    s.append(bar);
    if(p.target)s.append(node('p',p.level+'档 · CPU 预算 '+p.target+'% · 实际 '+number(p.cpu)+'%'),node('p',p.reason+(p.unpaced?' · 不主动休眠':'')));
    if(size==='3XL'&&m.powerMode&&data.now<data.deadline)modePicker(s,m,p);
    if(size==='3XL'&&m.host==='mac')macStats(s,m);
    const mem=m.memory;
    if(mem?.footprintMiB!=null){
      const growth=mem.growthMiB;
      s.append(node('p','主进程内存 '+number(mem.footprintMiB)+' MiB · 本次启动后 '+(growth>0?'+':'')+number(growth)+' MiB'),
        node('p','MPS 张量 '+number(mem.mpsMiB)+' MiB · 驱动总量 '+number(mem.driverMiB)+' MiB'),
        node('small','内存采样 '+date(mem.at)+' · 各项有重叠'));
    }
    const count=Object.values(fieldsData).reduce((n,x)=>n+x.n,0);
    s.append(details('实际训练地形 · '+fmt(count)+' 局',['地形','局数','占比','胜率','超时'],Object.entries(fields).map(([k,label])=>{
      const q=fieldsData[k]||{};return [label,q.n??0,percent(q.n||0,count),percent(q.wins,q.n),percent(q.timeouts,q.n)];
    }),prior?.querySelectorAll('details')[0]?.open??false));
    s.append(details('各怪训练胜率',['怪物','局数','胜率'],Object.entries(m.stats?.mobs||{}).map(([k,v])=>[labels[k]||k,v.n,percent(v.wins,v.n)]),prior?.querySelectorAll('details')[1]?.open));
    if(m.stats?.archer?.baseline)s.append(archerDetails(m,m.stats.archer,prior?.querySelectorAll('details')[2]?.open));
    s.append(node('p','参数 '+fmt(m.parameters)+' · '+(m.sequence>1?m.sequence+' 步序列':'无循环层')),
      node('p','更新 '+date(m.updated)),node('p','断点 '+fmt(m.checkpoint?.steps)+' 步 · '+date(m.checkpoint?.at)));
    const faults=[...(m.job?.history||[]),...(m.job?.faults||[])];
    if(faults.length)s.append(node('p','异常 '+faults.length+' 次 · '+faults.at(-1).reason+' · '+(m.job.blocked?'停止重试':running?'已恢复':'待恢复')));
    const b=button('实战观摩 · '+size,()=>watch('start',size));
    b.disabled=m.offline||!m.checkpoint?.steps||data.now>=data.deadline;
    const historyButton=button('相关历史',()=>document.dispatchEvent(new CustomEvent('desk-history',{detail:{size,host:m.host}})));
    historyButton.className='link';
    s.append(b,historyButton);return s;
  }
  function render(){
    put('clock','北京时间 12/31 08:30 截止 · '+(data.now<data.deadline?'剩 '+time(data.deadline-data.now):'已到期'));
    put('error',data.errors.map(e=>e.reason).join(' / '));
    draw();
    graduation();
    const ctl=data.control||{};
    put('operation',(ctl.at?date(ctl.at)+' · ':'')+(ctl.message||'可按模型暂停、启动或迁移'));
    $('operation').className=ctl.failed?'error':'';
    $('recover').hidden=!ctl.recover;
    $('release').disabled=locked()||data.deadline-data.now<=900||!Object.values(data.models).some(m=>m.host==='mac'&&!m.offline);
    $('models').replaceChildren(...models.map(card));
    put('reason',data.plan?.reason||'等待五组测速完成');
    $('bench').replaceChildren(grid(['XXL / XL','XXL 步/s','XL 步/s','总步/s','XXL 保留','相对和','周期数','CPU / GPU %','温度 °C','内存 GiB / 显存 MiB','秒','状态'],data.bench.map(r=>{
      const m=r.metrics;
      return [(r.workers.XXL||0)+' / '+(r.workers.XL||0),number(r.rates.XXL),number(r.rates.XL),number(r.total),
        r.ratio?number(r.ratio*100)+'%':'—',number(r.gain,3),[r.models.XXL?.n||'—',r.models.XL?.n||'—'].join(' / '),
        number(m.cpu?.mean)+' / '+number(m.gpu?.mean),number(m.cpuTemp?.peak)+' / '+number(m.gpuTemp?.peak),
        number(m.ram?.peak,2)+' / '+number(m.vram?.peak,0),number(r.end-r.start),r.errors.join('、')||(r.pass==null?'已测':r.pass?'达标':'未达标')];
    })));
    const w=data.watch||{};
    put('session',w.message||'按需启动，未开服。场地和敌人选择在下一次开场生效。');
    put('address',w.active&&w.address?w.address:'');
    $('stop').hidden=!w.active;
    put('live',w.size?[w.size,w.terrain||'',w.mob?mobs[w.mob]||w.mob:'',w.hp!=null?'血量 '+number(w.hp):'',
      w.steps!=null?(w.existing?'已有断点 ':'快照 ')+date(w.snapshot)+' · '+fmt(w.steps)+' 步':'',
      w.result||'',w.until?'剩余 '+time(Math.max(0,w.until-data.now)):''].filter(Boolean).join(' · '):'');
    put('final',data.finish?.message||'各机独立停训，历史最佳与最终版分别参加模拟和原版实战。未产生总考成绩。');
    $('report').hidden=!data.report;put('report',data.report);
  }
  async function watch(action,size){
    put('watch-error','');
    try{
      await api('pve',{action,size,world:val('world'),mob:val('enemy'),camera:val('camera')});
      $('watch').scrollIntoView({block:'center'});refresh();
    }catch(e){put('watch-error',e.message);}
  }
  $('stop').onclick=()=>watch('stop');
  $('camera').onchange=()=>{if(data?.watch?.active)watch('camera');};
  $('compare').onclick=()=>watch('start','all');
  async function refresh(){
    const page=document.body.dataset.page;
    if(!localAccess){
      put('error','详细长训与观摩仅在 Mac 本机控制台开放。');
      return;
    }
    if(loading||document.hidden||!['pve','home','timeline','catalog','queue','logs'].includes(page))return;
    loading=true;
    try{
      data=await api('pve');
      document.dispatchEvent(new CustomEvent('desk-pve',{detail:data}));
      if(!el('desk-pve').hidden)render();
    }
    catch(e){put('error','实验数据连接中断 · '+e.message);document.dispatchEvent(new CustomEvent('desk-pve',{detail:{error:e.message}}));}
    finally{loading=false;}
  }
  document.addEventListener('desk-page',refresh);
  document.addEventListener('visibilitychange',refresh);
  new ResizeObserver(draw).observe($('chart'));
  async function tick(){
    await refresh();
    setTimeout(tick,el('desk-pve').hidden?12000:3000);
  }
  tick();
})();
