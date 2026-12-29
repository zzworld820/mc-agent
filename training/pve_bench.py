"""Ubuntu alone, fixed benchmark window starts after both warm-up updates."""
import math
import os
import statistics
import subprocess
import sys
import time
from pathlib import Path

import metrics
from pve_common import ROOT, END, ARCH, GIB, read, write, lock, settings

PLANS=[(16,0),(0,16),(12,4),(10,6),(16,4)]


def worker(folder,size,count):
    import torch
    from combat import CombatEnv, parallel_envs, ROOT as PROJECT
    from pve_policy import PPO
    args=settings(size,count)
    torch.set_num_threads(args.threads)
    torch.set_num_interop_threads(1)
    result=folder/(size+".json")
    def stopped():
        return (folder/"stop").exists() or time.time()>=END or os.getppid()==1
    with parallel_envs(args,CombatEnv,PROJECT) as (_,vec):
        model=PPO(vec,size,"cuda",137 if size=="XXL" else 239,args.batch,bench=True)
        def cycle():
            t=time.time()
            data=model.collect(args.length,stopped,lambda:None)
            if data is None: raise InterruptedError("测速停止")
            u=time.time()
            diag=model.update(data)
            if diag["delta"]<=0 or diag["grad"]<=0 or not all(x>0 for x in diag["memoryGrad"]):
                raise ValueError("no update")
            return dict(start=t,end=time.time(),collected=u,steps=count*args.length,**diag)
        warm=cycle()
        stats=dict(architecture=model.net.arch,parameters=model.net.identity()["parameters"],
                   batch=args.batch,device=str(next(model.net.parameters()).device),warm=warm,cycles=[])
        write(result,stats)
        while not (folder/"clock.json").is_file():
            if stopped(): return
            time.sleep(.1)
        clock=read(folder/"clock.json")
        time.sleep(max(0,clock["start"]-time.time()))
        while time.time()<clock["end"] and not stopped():
            stats["cycles"].append(cycle())
            write(result,stats)


def sample(prev):
    now=metrics.cpu_ticks()
    total,used=metrics.memory()
    hz=[int(p.read_text())/1000 for p in Path("/sys/devices/system/cpu").glob("cpu*/cpufreq/scaling_cur_freq")]
    return now,dict(at=time.time(),cpu=metrics.busy(prev,now),cpuTemp=metrics.cpu_temp(),
                    cpuMHz=round(statistics.mean(hz)) if hz else None,ram=round(used/GIB,2),
                    free=round((total-used)/GIB,2),**metrics.gpu_metrics())


def measure(folder,counts):
    folder.mkdir(parents=True,exist_ok=False)
    begin=time.time()
    procs={}
    clock={}
    samples=[]
    errors=[]
    prev=metrics.cpu_ticks()
    try:
        for size,count in counts.items():
            with (folder/(size+".log")).open("w") as log:
                procs[size]=subprocess.Popen([sys.executable,__file__,str(folder),size,str(count)],
                                            stdout=log,stderr=subprocess.STDOUT)
        while any(p.poll() is None for p in procs.values()):
            time.sleep(1)
            prev,m=sample(prev)
            samples.append(m)
            if any(p.poll() not in (0,None) for p in procs.values()):
                errors.append("子进程失败")
                break
            if (m.get("cpuTemp") or 0)>=98 or m.get("gpuTemp",0)>=86 or m["free"]<1.5 or m.get("vramPct",0)>96:
                errors.append("温度或内存保护")
                break
            if time.time()-begin>240:
                errors.append("超时")
                break
            if not clock and all((folder/(s+".json")).exists() for s in counts):
                clock=dict(start=time.time()+1,end=time.time()+111)
                write(folder/"clock.json",clock)
    finally:
        (folder/"stop").touch()
        for p in procs.values():
            try: p.wait(timeout=30)
            except subprocess.TimeoutExpired:
                p.kill()
                p.wait()
        write(folder/"samples.json",samples)
    rates={}
    models={}
    for size in counts:
        data=read(folder/(size+".json"))
        cycles=[c for c in data.get("cycles",[]) if c["end"]<=clock.get("end",0)]
        if len(cycles)<3 or procs[size].returncode or data.get("architecture")!=ARCH[size]:
            errors.append(size+" 有效周期不足或架构不符")
            continue
        sec=cycles[-1]["end"]-cycles[0]["start"]
        rates[size]=sum(c["steps"] for c in cycles)/sec
        models[size]=dict(n=len(cycles),seconds=sec,arch=data["architecture"],
                          parameters=data["parameters"],batch=data["batch"])
    window=[m for m in samples if clock.get("start",0)<=m["at"]<=clock.get("end",time.time())]
    telemetry={}
    for k in ("cpu","cpuTemp","cpuMHz","ram","gpu","vram","gpuTemp","gpuWatts"):
        values=[m[k] for m in window if m.get(k) is not None]
        if not values: continue
        telemetry[k]=dict(mean=round(statistics.mean(values),2),peak=max(values))
        if k=="cpuMHz" and len(values)>20 and statistics.mean(values[-15:])<.72*statistics.mean(values[:15]):
            errors.append("持续降频")
    if any(k not in telemetry for k in ("cpuTemp","gpuTemp","vram")):
        errors.append("温度或显存读数缺失")
    return dict(workers=counts,rates=rates,total=sum(rates.values()),models=models,samples=len(window),
                start=begin,end=time.time(),errors=errors,metrics=telemetry)


def choose(rows):
    a,b=rows[:2]
    if a["errors"] or b["errors"]: raise RuntimeError("先修复单开测速")
    for r in rows[2:]:
        if r["errors"]: continue
        r["ratio"]=r["rates"]["XXL"]/a["total"]
        r["gain"]=r["ratio"]+r["rates"]["XL"]/b["total"]
        r["pass"]=r["ratio"]>=.70 and r["total"]>a["total"] and r["gain"]>1
    valid=[r for r in rows[2:] if r.get("pass")]
    if valid:
        best=max(valid,key=lambda r:(r["ratio"],r["gain"]))
        return dict(mode="dual",workers=best["workers"],
                    reason=f'稳定双开中 XXL 最快，保留单开 {best["ratio"]:.1%}，总步速提高 {best["total"]/a["total"]-1:.1%}，相对速度之和 {best["gain"]:.3f}。')
    return dict(mode="rotate",workers={"XXL":16,"XL":16},reason="双开未同时通过稳定性、XXL 70%、总步速及相对增益门槛，轮跑 70 / 30 分钟。")


def main():
    folder=ROOT/"bench"
    with lock(folder):
        if (ROOT/"plan.json").exists() or time.time()>=END: return
        rows=read(ROOT/"bench.json",[])
        for x,y in PLANS[len(rows):]:
            counts={k:v for k,v in [("XXL",x),("XL",y)] if v}
            row=measure(folder/f"{x}-{y}-{time.time_ns()}",counts)
            print(row,flush=True)
            rows.append(row)
            write(ROOT/"bench.json",rows)
            if len(rows)<=2 and row["errors"]: raise RuntimeError(row["errors"])
            time.sleep(6)
        plan=choose(rows)
        write(ROOT/"bench.json",rows)
        write(ROOT/"plan.json",dict(plan,epoch=time.time()))


if __name__=="__main__":
    if len(sys.argv)==1: main()
    else: worker(Path(sys.argv[1]),sys.argv[2],int(sys.argv[3]))
