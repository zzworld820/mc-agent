"""Local one-run supervisor. Wall-clock deadlines also enforced by each worker."""
import os
import shutil
import signal
import subprocess
import sys
import time
import traceback

import metrics
from pve_common import BASE, END, GIB, HOST, ROOT, START, lock, read, slots, write

LIMIT=3


def problem():
    if shutil.disk_usage(ROOT).free<3*GIB: return "磁盘不足"
    total,used=metrics.memory()
    if total-used<1.25*GIB: return "可用内存不足"
    if sys.platform=="linux":
        if (metrics.cpu_temp() or 0)>=98: return "CPU 过热"
        gpu=metrics.gpu_metrics()
        if gpu.get("gpuTemp",0)>=86 or gpu.get("vramPct",0)>96: return "显卡温度或显存超限"


def service(host):
    sizes=[]
    plan=read(ROOT/"plan.json")
    
    procs={}
    shutdown=False
    def quit_signal(*_):
        nonlocal shutdown
        shutdown=True
    signal.signal(signal.SIGTERM,quit_signal)
    signal.signal(signal.SIGINT,quit_signal)
    status=read(ROOT/"service.json",dict(models={}))

    def publish():
        write(ROOT/"service.json",dict(status,controlVersion=1,host=host,updated=time.time(),deadline=END,pid=os.getpid()))
    def fail(size,why,hard=False):
        row=status["models"][size]
        row["faults"].append(dict(at=time.time(),reason=why))
        count=len(row["faults"])
        row["blocked"]=hard or count>LIMIT
        row["retry"]=time.time()+(15,60,240,0)[min(count-1,LIMIT)]
        row["phase"]="failed" if row["blocked"] else "retry"
        publish()
    final_mode=False
    last_check=0
    last_issue=None
    try:
        while not shutdown:
            now=time.time()
            if now<START: return
            plan=read(ROOT/"plan.json")
            sizes=list(plan["workers"])
            if not set(sizes)<=set(HOST): raise ValueError("设备分组错误")
            for s in sizes:
                (ROOT/s).mkdir(exist_ok=True)
                status["models"].setdefault(s,dict(faults=[],retry=0))
            for s in set(status["models"])-set(sizes)-set(procs):
                del status["models"][s]
            finalizing=now>=END
            for s,p in list(procs.items()):
                if p.poll() is None: continue
                del procs[s]
                row=status["models"][s]
                row.pop("pid",None)
                if p.returncode:
                    log=ROOT/s/"console.log"
                    tail=log.read_bytes()[-800:].decode(errors="replace").strip().splitlines()
                    fail(s,tail[-1] if tail else f"进程退出 {p.returncode}")
                elif not row.get("blocked"):
                    row["phase"]="finished" if (ROOT/s/"done.json").exists() else "waiting"
            if finalizing and not final_mode:
                if procs:
                    publish()
                    time.sleep(.5)
                    continue
                final_mode=True
                for s in sizes:
                    row=status["models"][s]
                    if not row.get("inExam"):
                        row.update(inExam=True,blocked=False,retry=0,history=row["faults"],faults=[])
            desired=plan["workers"] if finalizing else slots(plan,now)
            if desired and now-last_check>=12 and not finalizing:
                issue=problem()
                if issue and (issue==last_issue or issue!="可用内存不足"):
                    for s in desired:
                        if not (ROOT/s/"pause").exists() and not status["models"][s].get("blocked"):
                            fail(s,issue,True)
                            if s in procs: procs[s].terminate()
                last_issue,last_check=issue,now
            for s in sizes:
                folder=ROOT/s
                row=status["models"][s]
                if (folder/"done.json").is_file():
                    row["phase"]="finished"
                    continue
                if s in procs:
                    stamp=read(folder/"status.json").get("updated",0)
                    if now-max(stamp,row["launched"])>600:
                        procs[s].kill()
                    continue
                if row.get("blocked") or row["retry"]>now: continue
                if s not in desired or (plan["mode"]=="rotate" and procs) or ((folder/"stop").exists() or (folder/"pause").exists()) and not finalizing:
                    row["phase"]="waiting"
                    continue
                # A stale supervisor cannot create a second rollout process.
                try:
                    with lock(folder): pass
                except BlockingIOError: continue
                with (folder/"console.log").open("ab") as log:
                    p=procs[s]=subprocess.Popen([sys.executable,"-u",str(BASE/"pve_train.py"),s],
                                                 stdout=log,stderr=subprocess.STDOUT)
                row.update(phase="final" if finalizing else "running",pid=p.pid,launched=time.time())
                publish()
            publish()
            if finalizing and not procs and all(r["phase"] in ("finished","failed") for r in status["models"].values()):
                write(ROOT/"reserve.json",dict(until=0))
                write(ROOT/"local-complete.json",dict(at=time.time(),models=status["models"]))
                return
            time.sleep(2)
    finally:
        for p in procs.values():
            if p.poll() is None: p.terminate()
        for p in procs.values():
            try: p.wait(timeout=50)
            except subprocess.TimeoutExpired:
                p.kill()
                p.wait()


def main():
    os.umask(0o077)
    host="mac" if sys.platform=="darwin" else "ubuntu"
    with lock(ROOT):
        if (ROOT/"local-complete.json").exists(): return
        state=read(ROOT/"starts.json",[])
        recent=[t for t in state if t>time.time()-3600 and (t>=END)==(time.time()>=END)]
        if len(recent)>=4:
            write(ROOT/"fatal.json",dict(reason="一小时内服务重试次数达到上限",at=time.time()))
            return
        write(ROOT/"starts.json",state+[time.time()])
        write(ROOT/"reserve.json",dict(until=END+7200))
        awake=None
        try:
            if host=="mac":
                awake=subprocess.Popen(["/usr/bin/caffeinate","-i","-w",str(os.getpid())])
            service(host)
        except Exception as e:
            write(ROOT/"fatal.json",dict(reason=str(e),at=time.time()))
            raise
        finally:
            if awake:
                awake.terminate()
                awake.wait()


if __name__=="__main__": main()
