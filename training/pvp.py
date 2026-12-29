"""Bounded, isolated PvP runs and paired version matches, shared by CLI and Web."""
import argparse
import fcntl
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import time

import library
import factory
from schedule import read_json,save

BASE=Path(__file__).resolve().parent
STYLES="rush shield ranged kite builder attrition".split()
PVP="V6.0-PvP"


def rate(table, left, right, games):
    """One Elo update per paired series. Timeouts and simultaneous deaths are draws."""
    results=[g["winner"] for g in games]
    w,l,d=(results.count(i) for i in (1,-1,0))
    elo=table.setdefault("elo",{})
    a,b=elo.get(left,1500),elo.get(right,1500)
    change=round(32*((w+.5*d)/len(results)-1/(1+10**((b-a)/400))),2)
    elo.update({left:round(a+change,2),right:round(b-change,2)})
    matrix=table.setdefault("matrix",{})
    for x,y,row in [(left,right,(w,l,d)),(right,left,(l,w,d))]:
        old=matrix.setdefault(x,{}).get(y,[0,0,0])
        matrix[x][y]=[m+n for m,n in zip(old,row)]
    return [w,l,d]


def contest(root, key, others, styles, seed, pairs):
    opponents=[dict(id=k,file=str(library.actor(root,k))) for k in others]
    opponents.extend(dict(id="script/"+s,style=s) for s in styles)
    payload=dict(left=str(library.actor(root,key)),opponents=opponents,seed=seed,pairs=pairs)
    return json.loads(subprocess.check_output(["node",str(BASE/"league.mjs")],text=True,
                                               input=json.dumps(payload),timeout=600))


def pool(root, table):
    snapshots=library.catalog(root)
    keys=[]
    for version in library.VERSIONS:
        eligible=[m["id"] for m in snapshots if m["version"]==version and
                  (version!=PVP or m["id"] in table.get("frozen",[]))]
        keys+=eligible[:4]
    return keys


def train(root, table, parent, steps, recipe=None,node=None):
    path,meta=library.checked(root,parent)
    if meta["version"] not in ("V5.5",PVP) or type(steps)!=int or not 512<=steps<=10_000_000:
        raise ValueError("PvP 需要 V5.5 或 V6 档案和 512 至 1000 万步")
    run=root/"pvp"/f"{time.time_ns()}-{secrets.token_hex(4)}"
    run.mkdir(mode=0o700,parents=True)
    opponents=pool(root,table)
    files=[str(library.actor(root,k)) for k in opponents]
    save(run/"league.json",files)
    save(run/"run.json",dict(version=PVP,abi=6,steps=steps,resume=parent,recipe=recipe,opponents=opponents,started=time.time()))
    save(root/"pvp-run.json",dict(id=run.name,source=parent,steps=steps))
    cmd=[sys.executable,"-u",str(BASE/"combat.py"),"train","--version","6","--scenario","duel",
         "--course","arsenal","--tier","2","--steps",str(steps),"--out",str(run),
         "--resume",str(path/"checkpoint.zip"),"--league",str(run/"league.json"),
         "--managed","--seed",str(secrets.randbelow(900000000))]
    if recipe: cmd.extend(factory.options(recipe,run,node))
    env={k:v for k,v in os.environ.items() if k not in ("MG_CENTER_TOKEN","MG_CENTER_PID")}
    with (run/"console.log").open("ab") as log:
        proc=subprocess.run(cmd,stdout=log,stderr=subprocess.STDOUT,env=env)
    if proc.returncode==0 and not (run/"checkpoint.zip").is_file() and (run/"stop").exists():
        return parent,True
    if proc.returncode:
        raise ValueError("PvP 训练失败，请查看 "+str(run/"console.log"))
    return library.snapshot(root,run/"checkpoint.zip",PVP)["id"],(run/"stop").exists()


def operate(root,action,keys,steps=4096,recipe=None,node=None):
    with (root/".league.lock").open("a") as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        table=read_json(root/"league.json")
        left=keys[0]
        if action=="pk":
            if left==keys[1]:
                raise ValueError("请选择两个不同的版本或快照")
            opponents=keys[1:]
            seed=3000000000+secrets.randbelow(500000000)
            reports=contest(root,left,opponents,[],seed,10)
        elif action=="pvp":
            left,paused=train(root,table,left,steps,recipe,node)
            if paused:
                return dict(model=left,paused=True)
            opponents=pool(root,table)
            reports=contest(root,left,opponents,STYLES,3800000000,4)
        else:
            raise ValueError("未知的竞技场操作")
        rounds=[]
        for r in reports:
            score=rate(table,left,r["id"],r["games"])
            rounds.append(dict(left=left,right=r["id"],score=score,games=r["games"],at=time.time()))
        result=dict(model=left,series=len(rounds))
        if action=="pvp":
            wins=sum(r["score"][0] for r in rounds)
            total=sum(sum(r["score"]) for r in rounds)
            passed=wins/total>=.55 and all(r["score"][0]>=2 for r in rounds)
            result.update(wins=wins,total=total,passed=passed)
            if passed:
                table.setdefault("frozen",[]).append(left)
            table["lastGate"]=result
        table["reports"]=(table.get("reports",[])+rounds)[-60:]
        with (root/"matches.jsonl").open("a") as out:
            for r in rounds:
                out.write(json.dumps(r)+"\n")
        save(root/"league.json",table)
        return result


def main():
    cli=argparse.ArgumentParser()
    cli.add_argument("action",choices=["pk","pvp","list"])
    cli.add_argument("models",nargs="*")
    cli.add_argument("--root",type=Path,default=BASE/"runs"/"center")
    cli.add_argument("--steps",type=int,default=4096)
    args=cli.parse_args()
    root=args.root.resolve()
    if args.action=="list":
        print(*[m["id"] for m in library.catalog(root)],sep="\n")
        return
    if len(args.models)!=(2 if args.action=="pk" else 1):
        cli.error("pk 需要两个模型编号，pvp 需要一个")
    print(operate(root,args.action,args.models,args.steps))


if __name__=="__main__":
    main()
