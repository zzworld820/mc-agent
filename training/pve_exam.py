"""Stage and final tests use distinct deterministic cases and fresh per-episode state."""
import hashlib
import json
import platform
import time

import torch

from combat import CombatEnv
from pve_common import FIELDS, MOBS, category, write


def cases(final=False):
    base=3_974_000_000 if final else 3_861_000_000
    for m,mob in enumerate(MOBS):
        for t,field in enumerate(FIELDS):
            for j in range(4 if final else 2):
                seed=base+10000*m+100*t+13*j
                yield mob,"trench" if field=="water" and j%2 else field,seed,seed+610001


def summary(rows):
    n=len(rows)
    return dict(n=n,win=100*sum(r["win"] for r in rows)/n,
                survival=100*sum(r["hp"]>0 for r in rows)/n,
                timeout=100*sum(r["timeout"] for r in rows)/n,hp=sum(r["hp"] for r in rows)/n,
                latency=sum(r["ms"] for r in rows)/sum(r["ticks"] for r in rows))


def cpu_name():
    if platform.system()=="Darwin":
        import subprocess
        return subprocess.check_output(["/usr/sbin/sysctl","-n","machdep.cpu.brand_string"],text=True).strip()
    from pathlib import Path
    return next((s.split(":",1)[1].strip() for s in Path("/proc/cpuinfo").read_text().splitlines()
                 if s.startswith("model name")),platform.machine())


@torch.inference_mode()
def exam(net,progress,number,final=False,stop=lambda:False,questions=None):
    start=time.time()
    rows=[]
    tasks=list(cases(final) if questions is None else questions)
    standard=hashlib.sha256(json.dumps(tasks).encode()).hexdigest()[:16]
    with CombatEnv(version=5,course="arsenal",tier=2) as env:
        if env.abi!=net.abi: raise ValueError("exam ABI mismatch")
        for mob,field,seed,map_seed in tasks:
            env.scenario,env.field,env.field_seed=mob,field,map_seed
            obs,_=env.reset(seed=seed)
            if env.frame["terrain"]!=field: raise ValueError("场地不符")
            h=net.initial(1)
            elapsed=0
            ticks=0
            while True:
                if stop(): raise InterruptedError("到达本轮边界")
                t=time.perf_counter()
                logits,_,h=net(torch.from_numpy(obs)[None,None],h,torch.zeros(1,1))
                action=logits[0,0].masked_fill(~torch.from_numpy(env.mask),-torch.inf).argmax().item()
                elapsed+=1000*(time.perf_counter()-t)
                ticks+=1
                obs,_,done,timeout,info=env.step(action)
                if done or timeout:
                    rows.append(dict(mob=mob,field=category(field),terrain=field,seed=seed,mapSeed=map_seed,
                                     win=bool(info["success"]),hp=info["hp"],timeout=timeout,ticks=ticks,ms=elapsed,
                                     **{k:info[k] for k in ("initialArrows","contact","meleeHit") if k in info}))
                    break
    return dict(round=number,standard=standard,kind="final" if final else "stage",rows=rows,
                started=start,at=time.time(),hardware=cpu_name(),size=net.size,arch=net.arch,
                steps=progress["steps"],seconds=progress["seconds"],rate=progress.get("rate"),
                **summary(rows))


def score(item):
    return item["win"],item["survival"],-item["timeout"],item["hp"]
