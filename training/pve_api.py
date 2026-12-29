"""Read-only experiment results, bounded actor transfers, local-only spectator controls."""
import base64
import os
import subprocess
import sys
import time
from pathlib import Path

import cluster
from pve_power import MODES, selected
from pve_grade import trend
from pve_common import ARCH, BASE, END, HOST, ROOT, START, read, write


def local(host):
    models={}
    service=read(ROOT/"service.json")
    plan=read(ROOT/"plan.json")
    for size in plan["workers"]:
        folder=ROOT/size
        status=read(folder/"status.json")
        job=service.get("models",{}).get(size,{})
        phase=job.get("phase")
        if phase in ("running",None): phase=status.get("phase","starting")
        if phase=="waiting" and (folder/"pause").exists(): phase="paused"
        models[size]=dict(status,host=host,size=size,arch=ARCH[size],phase=phase,job=job,
                          checkpoint=read(folder/"checkpoint.json"),speed=read(folder/"speed.json",[]),
                          powerMode=selected(folder) if size=="3XL" and host=="mac" else None,
                          power=read(folder/"power.json") if phase=="training" else {},
                          stages=read(folder/"stages.json",[]),
                          exams={k:read(folder/(k+".exam.json")) for k in ("best","final")})
    return dict(models=models,service=service,plan=plan,bench=read(ROOT/"bench.json",[]),
                fatal=read(ROOT/"fatal.json"),complete=read(ROOT/"local-complete.json"))


def dashboard(peers):
    here=local("mac")
    code,other=cluster.forward(peers,"ubuntu","/api/pve",timeout=3)
    if code==200:
        write(ROOT/"ubuntu-cache.json",other)
    else:
        other=read(ROOT/"ubuntu-cache.json")
    rows={**other.get("models",{}),**here["models"]}
    for size in ARCH:
        m=rows.setdefault(size,dict(size=size,host=HOST[size],arch=ARCH[size],stages=[],speed=[],job={},power={},checkpoint={},exams={}))
        m["grade"]=trend(m["stages"])
        node=here if m["host"]=="mac" else other
        m["offline"]=(m["host"]=="ubuntu" and code!=200) or (not node.get("complete") and
            time.time()-node.get("service",{}).get("updated",0)>60)
        if m["offline"] and not m.get("phase"): m["phase"]="offline"
    report=ROOT/"report.md"
    from pve_move import progress
    return dict(control=progress(),models=rows,start=START,deadline=END,now=time.time(),
                audits=read(ROOT/"audits.json", []),macHistory=read(ROOT/"3XL"/"performance.json", []),
                plan=other.get("plan"),bench=other.get("bench",[]),errors=[x.get("fatal") for x in (here,other) if x.get("fatal")],
                watch=read(ROOT/"watch.json"),report=report.read_text() if report.exists() else "",
                finish=read(ROOT/"report-status.json"))


def snapshot(host,params):
    size,kind=params.get("size"),params.get("kind")
    if size not in read(ROOT/"plan.json")["workers"] or kind not in ("snapshot","best","final"):
        raise ValueError("模型或版本不符")
    folder=ROOT/size
    if params.get("op")=="request" and kind=="snapshot":
        if not (folder/"latest.pt").is_file(): raise ValueError("暂无完整断点")
        request=folder/"snapshot.request"
        requested=time.time()
        request.touch()
        phase=read(folder/"status.json").get("phase")
        if phase!="training":
            subprocess.Popen([sys.executable,str(BASE/"pve_snapshot.py"),size],cwd=BASE.parent)
        return dict(requested=requested)
    meta=read(folder/(kind+".meta.json"))
    if params.get("op")=="meta": return meta
    i=params.get("offset")
    if not meta or meta["sha"]!=params.get("sha") or type(i)!=int or not 0<=i<meta["bytes"]:
        raise ValueError("快照不可用或已更新")
    with (folder/(kind+".json")).open("rb") as f:
        f.seek(i)
        return dict(data=base64.b64encode(f.read(2<<20)).decode())


def get(server):
    if server.center.name=="ubuntu": return local("ubuntu")
    if server.center.name=="mac": return dashboard(server.peers)
    return {}


def post(server,data,target):
    if target=="ubuntu" and server.center.name=="ubuntu":
        return snapshot("ubuntu",data)
    if target or server.center.name!="mac": raise ValueError("仅限本机控制")
    if data.get("action")=="training":
        from pve_move import submit
        return submit(data)
    if data.get("action")=="power":
        mode=data.get("mode")
        if mode not in MODES or data.get("size")!="3XL":
            raise ValueError("请选择 Mac 3XL 的训练模式")
        if time.time()>=END:
            raise ValueError("本轮已结束")
        write(ROOT/"3XL"/"power-mode.json",dict(mode=mode,at=time.time()))
        return dict(ok=True,mode=mode)
    from pve_watch import command
    return command(data)


def telemetry(center):
    """Expose a combined live rate on the existing host cards, never in the legacy queue."""
    from pve_common import reserved
    if center.name not in ("mac","ubuntu") or not reserved(center):
        return {}
    jobs=read(ROOT/"service.json")
    rows=[]
    for size,job in jobs.get("models",{}).items():
        if size not in read(ROOT/"plan.json")["workers"]: continue
        row=read(ROOT/size/"status.json")
        state=job.get("phase")
        if state=="running": state=row.get("phase","starting")
        rows.append(dict(size=size,phase=state,steps=row.get("steps",0),
                         rate=row.get("rate") if state=="training" else None))
    if not rows: return {}
    stale=time.time()-jobs.get("updated",0)>60
    return dict(pve=rows,version="V5.5",phase="offline" if stale else "training",
                steps=sum(r["steps"] for r in rows),
                rate=None if stale else sum(r["rate"] or 0 for r in rows),compute="hybrid")
