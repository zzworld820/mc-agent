"""Mac, once only. Reconcile the two local finals, then host vanilla exams serially."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import traceback

import cluster
from pve_api import local
from pve_common import ARCH, BASE, END, ROOT, lock, read, write
from pve_report import save_report
from pve_snapshot import copy_actor
from pve_watch import prepare, terminate

# These are held out from the simulator, warmups, daily watching and integration tests.
WORLDS=[("forest","zombie",4100122307),("hill","creeper",4100391811),
        ("river","skeleton",4100507159),("night","mixed",4100796103)]


def status(message,**extras):
    write(ROOT/"report-status.json",dict(at=time.time(),message=message,**extras))


def comparison_latency(folder,actors):
    from combat import CombatEnv
    # Inputs independent of the blind exam. All receive exactly the same recorded frames.
    frames=[]
    with CombatEnv(version=5,course="arsenal",tier=2) as env:
        for i,mob in enumerate(("zombie","skeleton","creeper","mixed")):
            env.scenario=mob
            obs,_=env.reset(seed=1_500_011_234+i)
            for j in range(32):
                frames.append(dict(obs=obs.tolist(),mask=env.mask.tolist(),reset=not j))
                obs,_,done,timeout,_=env.step(env.abi["actions"].index("wait"))
                if done or timeout: break
    path=folder/"latency-input.json"
    write(path,frames)
    files=[folder/a["file"] for a in actors]
    raw=subprocess.check_output(["node",str(BASE/"pve_latency.mjs"),str(path),*map(str,files)],timeout=240)
    return json.loads(raw)


def real(folder,actors,scene,mob,seed,limit=None):
    """A single isolated world and a single verified spawn snapshot per stratum."""
    dest=folder/(scene+".json")
    by_sha={a["sha"]:a for a in actors}
    signature=[a["sha"] for a in actors]
    stored=read(dest)
    if stored.get("signature")==signature and not stored.get("error"):
        return stored
    record=dict(scene=scene,mob=mob,seed=seed,signature=signature,rows=[],started=time.time())
    try:
        with tempfile.TemporaryDirectory(prefix="mg-pve28-exam-") as tmp:
            stage=Path(tmp)
            prepare(stage)
            for a in by_sha.values(): shutil.copyfile(folder/a["file"],stage/a["file"])
            config=dict(exam=True,world=scene,id=scene,mob=mob,seed=seed,actors=list(by_sha.values()))
            if limit is not None: config["limit"]=limit
            write(stage/"scene.json",config)
            env={k:v for k,v in os.environ.items() if not k.startswith("MG_")}
            with (folder/(scene+".log")).open("a") as log:
                proc=subprocess.Popen(["node",str(BASE/"pve_live.mjs"),str(stage)],env=env,
                        stdin=subprocess.DEVNULL,stdout=log,stderr=subprocess.STDOUT,start_new_session=True)
                try:
                    proc.wait(timeout=720)
                finally:
                    terminate(proc)
            rows=read(stage/"results.json",[])
            if proc.returncode or len(rows)!=len(by_sha):
                raise RuntimeError(read(stage/"state.json").get("error","场地未完成全部候选，详见场景日志"))
            for key in ("origin","spawn","seed","kit","monsters","time","weather","terrain"):
                if not all(r[key]==rows[0][key] for r in rows): raise ValueError("初始条件不一致")
            for a in actors:
                row=next(r for r in rows if r["sha"]==a["sha"])
                record["rows"].append(dict(row,version=a["kind"],steps=a["steps"],reuse=row["version"]!=a["kind"]))
    except Exception as exc:
        record["error"]=str(exc)
        traceback.print_exc()
    record["ended"]=time.time()
    write(dest,record)
    return record


def gather(folder,models):
    actors=[]
    for size in ARCH:
        for kind in ("final","best"):
            result=models.get(size,{}).get("exams",{}).get(kind)
            if not result: continue
            path=folder/(size+"-"+kind+".json")
            meta=read(path.with_suffix(".meta"))
            if not path.exists() or meta.get("sha")!=result["sha"] or hashlib.sha256(path.read_bytes()).hexdigest()!=result["sha"]:
                meta=copy_actor(size,kind,path)
                if meta["sha"]!=result["sha"]: raise ValueError("权重与考试记录不一致")
                write(path.with_suffix(".meta"),meta)
            actors.append(dict(meta,kind=kind,file=path.name))
    return actors


def finish(folder):
    peers=cluster.load(Path.home()/".config/mcagent-nodes.json","mac",3100)
    path=ROOT/"report.md"
    while True:
        mac=local("mac")
        code,ubuntu=cluster.forward(peers,"ubuntu","/api/pve",timeout=10)
        if code==200: write(folder/"ubuntu.json",ubuntu)
        else: ubuntu=read(folder/"ubuntu.json")
        models={**mac["models"],**ubuntu.get("models",{})}
        plan=ubuntu.get("plan",{})
        if mac["complete"] and ubuntu.get("complete"): break
        status("各机独立停训及模拟总考中，等待本轮成绩同步。")
        save_report(path,models,[],{},plan,time.time())
        if time.time()>=END+86400: raise TimeoutError("尚缺节点成绩，模拟结果已保留")
        time.sleep(30)
    write(folder/"sim.json",models)
    save_report(path,models,[],{},plan,time.time())
    status("模拟总考已存档，正在校验两机候选权重。")
    actors=gather(folder,models)
    if not actors: raise ValueError("无可用候选")
    latency=read(folder/"latency.json")
    if not latency:
        try:
            latency=comparison_latency(folder,actors)
            write(folder/"latency.json",latency)
        except Exception:
            traceback.print_exc()
    worlds=[]
    for scene,mob,seed in WORLDS:
        status(f"模拟成绩已保留，正在进行第 {len(worlds)+1} / 4 组原版实战。")
        row=real(folder,actors,scene,mob,seed)
        if row.get("error"):
            time.sleep(10)
            row=real(folder,actors,scene,mob,seed)
        worlds.append(row)
        save_report(path,models,worlds,latency,plan,time.time())
    missing=sum(bool(r.get("error")) for r in worlds)
    status(f"总考报告已保存，模拟候选 {len(actors)} / 6，原版缺考 {missing} 组。候选全部保留。",complete=True)


def main():
    if time.time()<END or read(ROOT/"report-status.json").get("complete"): return
    os.umask(0o077)
    folder=ROOT/"exam"
    with lock(folder):
        awake=subprocess.Popen(["/usr/bin/caffeinate","-i","-w",str(os.getpid())])
        try:
            for delay in (0,30,120,300):
                time.sleep(delay)
                try:
                    finish(folder)
                    return
                except Exception as exc:
                    status("总考汇总异常，已保留已有结果 · "+str(exc))
                    traceback.print_exc()
        finally:
            awake.terminate()
            awake.wait()


if __name__=="__main__": main()
