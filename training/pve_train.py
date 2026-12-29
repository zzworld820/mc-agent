"""One training process per model. Checkpoints and all RNG streams belong to this run."""
import hashlib
import os
import pickle
import shutil
import signal
import sys
import time
from contextlib import nullcontext
from pathlib import Path

import torch

from combat import CombatEnv, ROOT as PROJECT, parallel_envs
from pve_common import (ARCH, END, GIB, HOST, ROOT, RUN, SEED, SEQ, START, atomic, lock, read,
                        round_due, settings, slots, write)
from pve_exam import exam, score
from pve_policy import PPO, Policy
from pve_pipe import PipeArena, SharedArena, PROTOCOL
from pve_power import Pace, Performance


def link(src,dst):
    tmp=dst.with_suffix(".link")
    tmp.unlink(missing_ok=True)
    os.link(src,tmp)
    os.replace(tmp,dst)


def load(file,size):
    data=torch.load(file,map_location="cpu",weights_only=True)
    ident=data["identity"]
    if (ident["run"],ident["size"],ident["arch"],data["seed"])!=(RUN,size,ARCH[size],SEED[size]):
        raise ValueError("断点模型身份不符")
    if data["book"]["steps"]!=data["progress"]["steps"]:
        raise ValueError("断点步数不符")
    return data


def recover(folder,size):
    path=folder/"latest.pt"
    previous=folder/"previous.pt"
    if not path.exists() and not previous.exists():
        if (folder/"status.json").exists(): raise RuntimeError("正式档丢失，拒绝从零覆盖")
        return None
    try:
        return load(path,size)
    except (OSError,EOFError,RuntimeError,pickle.UnpicklingError):
        data=load(previous,size)
        link(previous,path)
        return data


def persist(folder,model,progress,aliases=()):
    current=folder/"latest.pt"
    if current.exists(): link(current,folder/"previous.pt")
    data=dict(model.save(),progress=progress,saved=time.time())
    atomic(current,lambda f: torch.save(data,f))
    for name in aliases: link(current,folder/(name+".pt"))
    write(folder/"checkpoint.json",dict(at=data["saved"],steps=progress["steps"],seconds=progress["seconds"],
                                         path=str(current),size=model.net.size,updates=model.updates))
    # Preserve all three-hour exam weights and a bounded time/step comparison grid.
    for old in sorted(folder.glob("hour-*.pt"))[:-6]: old.unlink()
    for old in sorted(folder.glob("step-*.pt"))[:-60]:
        if int(old.stem.split("-")[1])%5: old.unlink()


def export(folder,net,progress,kind):
    file=folder/(kind+".json")
    sha=net.export(file)
    meta=dict(at=time.time(),steps=progress["steps"],seconds=progress["seconds"],
              size=net.size,arch=net.arch,sha=sha,bytes=file.stat().st_size)
    write(folder/(kind+".meta.json"),meta)
    return meta


def final(folder,size,questions=None):
    # No optimizer or training environments on this code path, even on a cold restart.
    if not (folder/"final.pt").exists():
        data=recover(folder,size)
        if not data: raise RuntimeError("缺少本轮断点")
        link(folder/"latest.pt",folder/"final.pt")
    if not (folder/"best.pt").exists(): link(folder/"final.pt",folder/"best.pt")
    results={}
    with CombatEnv(version=5) as env:
        net=Policy(env,size).eval()
    for key in ("final","best"):
        data=load(folder/(key+".pt"),size)
        if data["identity"]!=net.identity(): raise ValueError("总考模型身份不符")
        net.load_state_dict(data["weights"])
        progress=data["progress"]
        meta=export(folder,net,progress,key)
        path=folder/(key+".exam.json")
        result=read(path)
        if result.get("sha")!=meta["sha"]:
            if meta["sha"] in results:
                result=dict(results[meta["sha"]],steps=meta["steps"],seconds=meta["seconds"],reuse=True)
            else:
                result=dict(exam(net,progress,0,final=True,questions=questions),sha=meta["sha"])
            write(path,result)
        results[meta["sha"]]=result
    write(folder/"done.json",dict(at=time.time(),bestFromStage=bool(read(folder/"stages.json",[]))))
    write(folder/"status.json",dict(read(folder/"status.json"),phase="finished",updated=time.time()))


def checkpoint_tags(old,new):
    marks=[]
    for key,n,tag in (("seconds",3600,"hour"),("steps",5000000,"step")):
        if int(new[key]//n)>int(old[key]//n): marks.append(f"{tag}-{int(new[key]//n):05d}")
    return marks


def training_settings(size, workers, plan):
    args=settings(size,workers)
    args.host = "mac" if plan.get("mode")=="mac" else "ubuntu" if plan.get("mode")=="dual" else HOST[size]
    enabled = args.host == "ubuntu" or plan.get("mode") == "mac"
    config = plan.get("sampling", {}).get(size, {}) if enabled else {}
    args.dispatch_first = config.get("pipe") == PROTOCOL
    args.shared = args.dispatch_first and config.get("shared", False)
    args.cuda_graph = args.host == "ubuntu" and config.get("sampler") == "cuda-graph"
    args.length = config.get("length", args.length)
    if (type(args.length) is not int or args.length <= 0 or args.length % SEQ
            or ("length" in config and workers * args.length != {"XL":1024, "XXL":4096, "3XL":2048}[size])):
        raise ValueError("Invalid PvE rollout length or experience budget")
    args.threads = config.get("threads", args.threads)
    if type(args.threads) is not int or not 1 <= args.threads <= 16:
        raise ValueError("Invalid sampling thread count")
    if "batch" in config:
        args.batch = config["batch"]
        if (type(args.batch) is not int or args.batch <= 0
                or args.batch % SEQ or (workers * args.length) % args.batch):
            raise ValueError("Invalid PvE minibatch size")
    args.reward = config.get("reward")
    if args.reward not in (None, "v56", "v57"):
        raise ValueError("Invalid PvE reward mode")
    args.lr = config.get("lr", 3e-4)
    if type(args.lr) not in (int, float) or not 0 < args.lr <= .001:
        raise ValueError("Invalid PvE learning rate")
    return args


def train(folder,size,plan,workers,stop,device=None,until=END):
    args=training_settings(size,workers,plan)
    device=device or ("mps" if args.host=="mac" else "cuda")
    pool=nullcontext
    memory=None
    if device=="mps" and sys.platform=="darwin":
        from pve_mps import batch_pool, MemoryWatch
        pool=batch_pool
        memory=MemoryWatch(folder)
    data=recover(folder,size)
    progress=data["progress"] if data else dict(seconds=0.,steps=0,started=time.time(),rate=None,discarded=0)
    if stop() or time.time()>=until: return
    arena = SharedArena if args.shared else PipeArena if args.dispatch_first else CombatEnv
    with parallel_envs(args,arena,PROJECT) as (_,vec):
        with pool():
            net=PPO(vec,size,device,SEED[size],args.batch,data,reward_mode=args.reward,lr=args.lr)
        if args.cuda_graph:
            from pve_cuda import GraphSampler
            net.sampler = GraphSampler(net.net, net.obs[None], net.state, net.starts[None])
        power=Pace(folder,vec) if device=="mps" else lambda:None
        perf=Performance(folder) if memory else None
        identity=net.net.identity()
        identity.pop("abi")
        identity.update(host=args.host,workers=workers,device=device,batch=args.batch,seed=SEED[size],
                        pipe=PROTOCOL if args.dispatch_first else "json",threads=torch.get_num_threads(),
                        sharedWorkers=sum(getattr(env,"mapping",None) is not None for env in vec.envs),
                        sampler="cuda-graph" if args.cuda_graph else "cpu",updater=str(next(net.net.parameters()).device),
                        rolloutLength=args.length,rewardMode=args.reward or "v55",switchPenalty=0,
                        learningRate=net.opt.param_groups[0]["lr"],
                        repeatSwitchPenalty=.12 if args.reward=="v57" else 0,
                        version="V5.5",decision_ms=200,rollout=workers*args.length,pid=os.getpid())
        if not data:
            progress["started"]=time.time()
            persist(folder,net,progress)
        del data
        series=read(folder/"stages.json",[])
        speed=[s for s in read(folder/"speed.json",[]) if s["steps"]<=progress["steps"]]
        diag={}
        def publish(phase):
            if memory: identity["memory"]=memory.sample
            write(folder/"status.json",dict(**identity,**progress,phase=phase,updated=time.time(),
                stats=net.book.stats,changes=net.book.changes,diagnostics=diag))
        def closing():
            return stop() or time.time()>=until
        if (folder/"archer.enabled").is_file() and "archer" not in net.book.stats:
            # Score the exact switch checkpoint before the first new PPO update.
            # This comparison never enters the official stage/best selection.
            publish("exam")
            try:
                baseline=exam(net.cpu,progress,0,stop=closing)
            except InterruptedError:
                return
            baseline["kind"]="baseline"
            write(folder/"archer-baseline.json",baseline)
            net.book.stats["archer"]=dict(level=1,levels={},recent=[],start=progress["steps"],
                                          baseline=baseline)
            persist(folder,net,progress,["archer-start"])
        saved=time.monotonic()
        publish("training")
        while not closing() and not (folder/"pause").exists():
            if shutil.disk_usage(folder).free<3*GIB:
                persist(folder,net,progress)
                raise OSError("可用磁盘不足 3 GiB")
            due=round_due(size,time.time())
            if due>0 and not any(s["round"]==due for s in series):
                name=f"stage-{due:03d}"
                persist(folder,net,progress,[name])
                publish("exam")
                try:
                    result=exam(net.cpu,progress,due,stop=closing)
                except InterruptedError:
                    break
                if not series or score(result)>max(map(score,series)):
                    link(folder/(name+".pt"),folder/"best.pt")
                series.append(result)
                write(folder/"stages.json",series)
                publish("training")
            request=folder/"snapshot.request"
            if request.is_file():
                request.unlink(missing_ok=True)
                export(folder,net.cpu,progress,"snapshot")
            if closing(): break
            t=time.monotonic()
            with pool():
                batch=net.collect(args.length,closing,power)
                collected=time.monotonic()
                if batch is not None: diag=net.update(batch)
                complete=batch is not None
                del batch

            elapsed=time.monotonic()-t
            if complete and perf:
                perf.record(collected-t,elapsed-(collected-t),net.book.steps,getattr(power,"target",None))
            delta=net.book.steps-progress["steps"]
            prev=progress.copy()
            progress.update(steps=net.book.steps,seconds=progress["seconds"]+elapsed,rate=delta/elapsed)
            if not complete:
                progress["discarded"]+=delta
                break
            if not speed or progress["seconds"]-speed[-1]["seconds"]>=300:
                speed.append(dict(at=time.time(),steps=progress["steps"],seconds=progress["seconds"],rate=progress["rate"]))
                write(folder/"speed.json",speed)
            marks=checkpoint_tags(prev,progress)
            if marks or not prev["steps"] or time.monotonic()-saved>300:
                with pool():
                    persist(folder,net,progress,marks)
                saved=time.monotonic()
            if memory and memory.check(progress,net.updates):
                break
            publish("training")
        persist(folder,net,progress,["final"] if time.time()>=until else [])
        restored=load(folder/"latest.pt",size)
        if restored["updates"]!=net.updates or restored["identity"]!=net.net.identity():
            raise RuntimeError("切换前断点验证失败")
        net.net.load_state_dict(restored["weights"])
        net.opt.load_state_dict(restored["optimizer"])
        publish("stopped" if time.time()>=until else "waiting")


def main(size):
    folder=ROOT/size
    plan=read(ROOT/"plan.json")
    args=training_settings(size,plan["workers"][size],plan)
    torch.set_num_threads(args.threads)
    torch.set_num_interop_threads(1)
    parent=os.getppid()
    quitting=False
    def quit_signal(*_):
        nonlocal quitting
        quitting=True
    signal.signal(signal.SIGTERM,quit_signal)
    def stop():
        return quitting or parent!=os.getppid() or size not in slots(plan,time.time()) or (folder/"stop").exists()
    with lock(folder):
        if time.time()>=END or (folder/"final.pt").exists():
            if not (folder/"done.json").exists(): final(folder,size)
        elif not stop():
            if size=="3XL": os.nice(5)
            train(folder,size,plan,args.workers,stop)


if __name__=="__main__":
    main(sys.argv[1])
