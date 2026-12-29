"""Persistent training schedules. All process transitions run under the center lock."""
import json
import os
import platform
import re
import secrets
import shutil
import subprocess
import time
from pathlib import Path

from academy import import_legacy, activate, capture, budget, LESSONS, WEAPONS, SCENARIOS, initial, advance, grade_for, thresholds

PROFILES = {"eco": (1,1,1), "normal": (4,2,2), "high": (8,2,3), "fast": (16,2,3)}
TERMINAL = ("stopped","finished","failed","paused","interrupted")
LIMITS = {"minutes": 525600, "rounds": 10**9, "until": 4102444800, "forever": 0}


def read_json(file):
    try:
        return json.loads(file.read_text())
    except (OSError, ValueError):
        return {}


def save(file, value):
    tmp = file.with_suffix(".pending")
    tmp.write_text(json.dumps(value, ensure_ascii=False, allow_nan=False))
    tmp.replace(file)


def cpu_count():
    return len(os.sched_getaffinity(0)) if hasattr(os,"sched_getaffinity") else os.cpu_count() or 1


def resources(root):
    cpus = cpu_count()
    disk = round(shutil.disk_usage(root).free / 2**30, 2)
    mem = None
    try:
        if platform.system()=="Darwin":
            data = subprocess.check_output(["/usr/bin/vm_stat"], text=True, timeout=2)
            pages = sum(int(re.search(name+r":\s+(\d+)",data)[1])
                        for name in ("Pages free","Pages speculative","Pages inactive"))
            mem = round(pages * os.sysconf("SC_PAGE_SIZE")/2**30, 1)
        else:
            mem = round(int(re.search(r"MemAvailable:\s+(\d+)", Path("/proc/meminfo").read_text())[1])/2**20,1)
    except (OSError,ValueError,TypeError,subprocess.SubprocessError):
        pass
    load = round(os.getloadavg()[0]/cpus,2)
    profile = "normal"
    if cpus<4 or load>1.25 or mem is not None and mem<2:
        profile="eco"
    elif cpus>=10 and load<.65 and mem is not None and mem>=6:
        profile="high"
    return dict(cpus=cpus, memory=mem, load=load, disk=disk, profile=profile)


def validate(stages, ready, now, *, editing=False):
    if not isinstance(stages,list) or not 1<=len(stages)<=16:
        raise ValueError("每份计划需要 1 至 16 个阶段")
    previous_end = now
    for i,s in enumerate(stages):
        if not isinstance(s,dict) or set(s)-{"version"}!={"mode","profile","kind","value","start","weapon","drill"}:
            raise ValueError("阶段设置不完整")
        if "version" in s and s["version"] not in ("V5.1", "V5.5"):
            raise ValueError("阶段仅支持 V5.1 或 V5.5")
        mode,kind,v,start = s["mode"],s["kind"],s["value"],s["start"]
        if mode not in ("auto","sim","fabric") or s["profile"] not in ("auto",*PROFILES):
            raise ValueError("无效的模式或强度")
        if s["weapon"] not in ("adaptive",*WEAPONS) or s["drill"] not in ("auto",*SCENARIOS,"survival"):
            raise ValueError("请选择有效课程")
        if (mode=="fabric" or s["drill"]=="survival") and not ready:
            raise ValueError("请先初始化 Fabric 训练服")
        if mode=="fabric" and s["drill"] in ("clutch","terrain","duel"):
            raise ValueError("该专项仅支持离线训练")
        if s["drill"]=="survival" and (mode=="sim" or s["weapon"]!="adaptive"):
            raise ValueError("随机世界需要实战环境与随机装备")
        if not isinstance(kind,str) or kind not in LIMITS or type(v)!=int or not 0<=v<=LIMITS[kind]:
            raise ValueError("训练限制超出范围")
        if type(start)!=int or not 0<=start<=4102444800:
            raise ValueError("开始时间无效")
        if start and start<previous_end-60 and not (editing and i==0):
            raise ValueError("开始时间已过或与上一阶段重叠")
        if kind=="forever" and i<len(stages)-1:
            raise ValueError("不限时只能放在最后一个阶段")
        if kind!="forever" and v<1:
            raise ValueError("请输入正整数分钟或局数")
        previous_end=max(start,previous_end)
        if kind=="until":
            if v<=previous_end:
                raise ValueError("结束时间必须晚于开始时间和当前时间")
            previous_end=v
        elif kind=="minutes":
            if not (editing and i==0):
                previous_end+=v*60
    return stages


def destination(step, book, ready):
    if step["mode"]!="auto":
        return step["mode"]
    if not ready or step["drill"] in ("duel","terrain","clutch"):
        return "sim"
    if step["drill"]=="survival":
        return "fabric"
    return book["preferred"]


def failure(folder):
    path = folder/"console.log"
    tail = ""
    if path.is_file():
        with path.open("rb") as stream:
            stream.seek(max(0,stream.seek(0,2)-16384))
            tail = stream.read().decode(errors="replace")
    errors = [line for line in tail.splitlines() if re.search(r"(?:Error|Exception):",line)]
    reason = (errors or tail.splitlines() or ["缺少有效断点、考试结果或进程错误信息"])[-1][-500:]
    # Only explicit environmental signatures qualify. Unknown failures are fatal.
    if re.search(r"mismatch|reset not confirmed|equipment|observation|mask|invalid|装备|维度|incompatible|assertion|syntaxerror|typeerror|valueerror|address already in use|outofmemory|eula|推理", "\n".join(errors) or reason, re.I):
        return "fatal",reason
    for kind,pattern in (("timeout",r"timed? ?out|timeout|超时"),
                         ("disconnect",r"disconnected|ECONNRESET|connection reset|断连"),
                         ("jvm",r"(?:isolated fabric server|JVM) exited unexpectedly")):
        if re.search(pattern,reason,re.I):
            return kind,reason
    return "fatal",reason


def recover(p, folder, now):
    kind, reason = failure(folder)
    key = kind + ":" + re.sub(r"\d+", "#", reason)
    attempts = [t for t in p.get("retryTimes",[]) if t>now-3600]
    retry = kind!="fatal" and p.get("lastError")!=key and len(attempts)<3
    delay = (30,120,600)[len(attempts)] if retry else 0
    if retry:
        attempts.append(now)
    event = dict(at=now, category=kind, reason=reason, delay=delay, run=folder.name)
    p.update(retries=len(attempts),retryTimes=attempts,lastError=key,rev=p["rev"]+1,
             faults=(p.get("faults",[])+[event])[-30:], intent=None, retryAt=now+delay,
             state="waiting" if retry else "failed",
             message=(f"{delay} 秒后自动恢复" if retry else "已停止，请检查根因")+" · "+reason)
    return event


class Scheduler:
    def __init__(self, center, ready):
        self.c = center
        self.ready = ready
        self.file = center.root/"plan.json"
        self.host = resources(center.root)
        self.checked = time.monotonic()
        self.p = read_json(self.file)
        self.closing = False
        if self.p and "progress" not in self.p["book"] and not self.running() and self.p.get("source")!="new":
            try:
                folder=self.c.source(self.p["source"]).parent
                import_legacy(self.p["book"],read_json(folder/"run.json"),read_json(folder/"status.json"))
            except (ValueError,OSError):
                self.p.update(message="来源不可用，请检查计划的断点")
        if self.running():
            # Restarting a controller must never restart training without user input.
            self.p.update(state="interrupted",message="控制台已重启，检查断点后可恢复计划")
            self.recover_source()

    def running(self):
        return bool(self.p) and self.p["state"] not in TERMINAL

    def persist(self):
        save(self.file,self.p)
        if self.p["state"] in TERMINAL:
            reports=self.c.root/"reports"
            reports.mkdir(exist_ok=True)
            save(reports/(self.p["id"]+".json"),self.p)

    def recover_source(self):
        p=self.p
        if p.get("run"):
            d=self.c.root/p["run"]
            status=read_json(d/"status.json")
            seconds=max(0,status.get("elapsed",0))
            p["spent"]+=seconds
            p["totals"][p["backend"]]+=seconds
            if not p["exam"]:
                activate(p["book"],p["backend"],read_json(d/"run.json")["grade"])
                capture(p["book"],status)
                p["rounds"]+=status.get("total",0)
                p["totals"]["rounds"]+=status.get("total",0)
                p["totals"]["steps"]+=status.get("added",0)
            if (d/"checkpoint.zip").is_file():
                p["source"]=d.name+"/checkpoint"
        p.update(run=None,since=None,intent=None)

    def usage(self):
        p=self.p
        return p["spent"]+(max(0,time.time()-p["since"]) if p["since"] is not None else 0)

    def step(self):
        return self.p["stages"][self.p["index"]]

    def mode(self):
        m=self.step()["mode"]
        return "sim" if m=="auto" and not self.ready() else m

    def view(self):
        if not self.p:
            return None
        p=self.p
        live=read_json(self.c.current/"status.json") if self.c.current and p.get("run")==self.c.current.name else {}
        grade=grade_for(p["book"],self.mode())
        return dict(p,elapsed=int(self.usage()),completed=p["rounds"]+(live.get("total",0) if not p["exam"] else 0),
                    target=budget(p["book"],p["backend"],grade),grade=grade,
                    sample=live.get("primary",p["book"].get("primary",0)), limits=thresholds(grade,p["backend"]))

    def advice(self):
        return dict(**self.host,lessons=LESSONS,weapons=WEAPONS,scenarios=SCENARIOS,
                    fabric=self.ready(), version=5.1)

    def round_limit(self,folder):
        step=self.step()
        n=max(1,step["value"]-self.p["rounds"]) if step["kind"]=="rounds" else 0
        row=read_json(folder/"run.json")
        cap=0
        if row.get("grade") and row["drill"]=="auto" and row["weapon"]=="adaptive" and not row["exam"]:
            cap=budget(self.p["book"],row["backend"],row["grade"])
        save(folder/"limit.json",dict(rounds=n,primary=cap))

    def branch(self, version, source):
        path=self.c.source(source)
        book=initial()
        if path:
            row=read_json(path.parent/"run.json")
            if version=="V5.1" and (row.get("abi",4)>4 or source.startswith("library/V5.5/")):
                raise ValueError("V5.5 起点需选择 V5.5 训练版本")
            saved=read_json(path.parent/"academy.json")
            if saved and path.name in ("checkpoint.zip","graduate.zip"):
                book=saved
                import_legacy(book,row,read_json(path.parent/"status.json"))
        return dict(version=version,source=source,book=book)

    def prepare(self,params):
        version=params.get("version","V5.1")
        if set(params)-{"version","alternate"}!={"resume","stages"} or version not in ("V5.1","V5.5"):
            raise ValueError("缺少训练起点或计划")
        stages=validate(params["stages"],self.ready(),time.time())
        if stages[0].get("version",version)!=version:
            raise ValueError("首阶段必须使用所选训练版本")
        main=self.branch(version,params["resume"])
        other="V5.5" if version=="V5.1" else "V5.1"
        standby=None
        if any(s.get("version")==other for s in stages):
            if not params.get("alternate"):
                raise ValueError("请明确选择第二个模型的训练起点")
            standby=self.branch(other,params["alternate"])
        self.p=dict(**main,managedByQueue=bool(getattr(self.c,"assignment",None)),standby=standby,id=secrets.token_hex(8),stages=stages,index=0,state="waiting",
                    started=time.time(),since=None,spent=0,rounds=0,run=None,intent=None,
                    history=[],exam=False,backend="sim",message="等待开始",retries=0,rev=0,
                    totals={"sim":0,"fabric":0,"rounds":0,"steps":0,"exams":0})
        self.persist()
        try:
            self.tick()
        except (ValueError,OSError) as exc:
            self.request("pause",str(exc))
            raise

    def change(self,action,params):
        p=self.p
        if not p or params.get("plan")!=p["id"] or params.get("rev")!=p["rev"]:
            raise ValueError("计划已变化，请刷新后再操作")
        if action=="continue":
            if p["state"] not in ("paused","interrupted","failed") or self.c.proc or self.c.challenge_proc:
                raise ValueError("请先暂停训练或关闭挑战服")
            # Expired absolute windows are skipped, never converted to unlimited training.
            self.c.source(p["source"])
            p.update(state="waiting",since=None,intent=None,message="继续剩余计划",retryAt=0)
        elif not self.running() or p["intent"]:
            raise ValueError("请等待当前切换或重新开始")
        elif action=="adjust":
            stages=validate(params.get("stages"),self.ready(),time.time(),editing=True)
            if len(stages)+p["index"]>16:
                raise ValueError("最多 16 个阶段")
            version=p.get("version","V5.1")
            if stages[0].get("version",version)!=version:
                raise ValueError("不能调整当前阶段的模型版本")
            if not p.get("standby") and any(s.get("version",version)!=version for s in stages):
                raise ValueError("增加第二个版本需新建计划并选择两个起点")
            old=self.step()
            new=stages[0]
            if self.c.current and new["start"]!=old["start"]:
                raise ValueError("正在运行的阶段不能修改开始时间")
            p["stages"]=p["stages"][:p["index"]]+stages
            if self.c.current:
                self.round_limit(self.c.current)
            if any(old[k]!=new[k] for k in ("mode","profile","weapon","drill")):
                p["exam"]=False if not self.c.proc else p["exam"]
                self.request("reconfigure","更改设置，正在保存")
            else:
                p["message"]="时间和后续计划已更新"
        elif action in ("pause","stop","skip"):
            self.request(action,{"pause":"暂停并保存","stop":"结束全部计划","skip":"提前结束阶段"}[action])
        else:
            raise ValueError("未知计划操作")
        p["rev"]+=1
        self.persist()
        self.tick()

    def request(self,intent,message):
        p=self.p
        if p["intent"]:
            return
        p.update(intent=intent,message=message)
        if self.c.current:
            marker=self.c.current/"stop"
            if not marker.exists():
                marker.write_text("stopped" if intent=="stop" else "paused")
        self.persist()

    def finish_step(self,intent):
        p=self.p
        p.update(intent=None,rev=p["rev"]+1)
        if intent in ("skip","next"):
            if p["index"]+1==len(p["stages"]):
                p.update(state="finished",message="计划完成",exam=False)
            else:
                version=p.get("version","V5.1")
                if p["stages"][p["index"]+1].get("version",version)!=version:
                    # Transfer ownership of the complete book, including exams and
                    # curriculum counters. Never use the other model's last update.
                    parked=dict(version=version,source=p["source"],book=p["book"])
                    p.update(**p["standby"],standby=parked,backend="sim",lastError=None,retryAt=0)
                p.update(index=p["index"]+1,spent=0,rounds=0,exam=False,state="waiting",message="准备下一阶段")
        elif intent in ("pause","stop"):
            p.update(state="paused" if intent=="pause" else "stopped")
        else:
            p.update(state="waiting",exam=intent=="exam")
        self.persist()

    def ended(self,folder,code):
        p=self.p
        if not self.running() or folder.name!=p["run"]:
            return
        info=read_json(folder/"status.json")
        row=read_json(folder/"run.json")
        duration=max(0,time.time()-p["since"])
        intent=p["intent"]
        p.update(since=None,spent=p["spent"]+duration,run=None)
        p["totals"][p["backend"]]+=round(duration)
        entry=dict(id=folder.name,version=p.get("version","V5.1"),stage=p["index"]+1,backend=p["backend"],seconds=round(duration),
                   grade=row["grade"],exam=p["exam"],rounds=info.get("total",0),added=info.get("added",0),
                   recent=info.get("recent",{}),error=bool(code))
        if not p["exam"]:
            capture(p["book"],info)
            p["book"]["sequence"]=info.get("sequence",p["book"].get("sequence",0))
            if not intent and self.step()["kind"]=="rounds" and p["rounds"]+entry["rounds"]>=self.step()["value"]:
                intent="next"
            if not intent and (folder/"primary-complete").exists():
                intent="tutor" if p["book"].get("tutor") and self.mode()=="auto" and p["backend"]=="sim" else "exam"
            p["rounds"]+=entry["rounds"]
            p["totals"]["rounds"]+=entry["rounds"]
            p["totals"]["steps"]+=entry["added"]
            if (folder/"checkpoint.zip").is_file():
                p["source"]=folder.name+"/checkpoint"
                save(folder/"academy.json",p["book"])
            elif not code and intent not in ("pause","stop","next","skip","reconfigure"):
                code=1
        elif not code and not intent:
            result=read_json(folder/"exam.json")
            if result:
                result.update(run=folder.name,source=p["source"])
                mode=self.step()["mode"]
                if mode=="auto" and not self.ready():
                    mode="sim"
                p["message"]=advance(p["book"],result,mode)
                entry.update(result=result,decision=p["message"])
                p["totals"]["exams"]+=1
                path=self.c.source(p["source"])
                if result["passed"]:
                    shutil.copyfile(path,folder/"graduate.zip")
                # Never mutate the source archive after an exam.
                if not result["passed"]:
                    shutil.copyfile(path,folder/"checkpoint.zip")
                p["source"]=folder.name+("/graduate" if result["passed"] else "/checkpoint")
                save(folder/"academy.json",p["book"])
                p["exam"]=False
            else:
                code=1
        p["history"]=(p["history"]+[entry])[-40:]
        save(folder/"report.json",entry)
        if self.closing:
            intent="pause"
        if code and intent not in ("pause","stop"):
            entry["fault"]=recover(p, folder, time.time())
            save(folder/"report.json",entry)
            self.persist()
            return
        p["lastError"]=None
        if intent=="tutor":
            p["book"].update(tutor=False,preferred="fabric")
            capture(p["book"],dict(primary=0))
            save(folder/"academy.json",p["book"])
        if not p["exam"] and not intent and not entry.get("result") and not code:
            intent="next"
        if intent:
            if intent=="exam" and self.step()["kind"]=="rounds" and p["rounds"]>=self.step()["value"]:
                intent="next"
            self.finish_step(intent)
        else:
            p.update(state="waiting",rev=p["rev"]+1)
            self.persist()

    def tick(self):
        p=self.p
        now=time.time()
        if time.monotonic()-self.checked>=15:
            self.host=resources(self.c.root)
            self.checked=time.monotonic()
        if not self.running() or self.closing:
            return
        s=self.step()
        if p["intent"]:
            if not self.c.proc:
                self.finish_step(p["intent"])
            return
        live=read_json(self.c.current/"status.json") if self.c.current else {}
        limit=s["value"]
        completed=p["rounds"]+(0 if p["exam"] else live.get("total",0))
        if ((s["kind"]=="minutes" and self.usage()>=60*limit) or
            (s["kind"]=="until" and now>=limit) or
            (s["kind"]=="rounds" and completed>=limit)):
            self.request("next","已达训练限制，正在保存")
            return
        if now<max(s["start"],p.get("retryAt",0)):
            return
        if self.host["disk"]<2:
            self.request("pause","磁盘剩余不足 2 GiB，暂停并保存")
            return
        if not self.c.proc:
            if p["exam"] and p["source"]=="new":
                p["exam"]=False
            self.begin()
            return
        if self.host["memory"] is not None and self.host["memory"]<.8 and self.usage()>30:
            if s["profile"]=="auto" and p["profile"]!="eco":
                p["throttled"]=True
                self.request("reconfigure","可用内存不足，降到节能档")
            elif self.host["memory"]<.4:
                self.request("pause","可用内存低于 0.4 GiB，暂停并保存")
            return
        if p["exam"] or s["weapon"]!="adaptive" or s["drill"]!="auto" or p.get("wild"):
            return
        grade=grade_for(p["book"],self.mode())
        recent=live.get("primaryRecent",[])
        cap=budget(p["book"],p["backend"],grade)
        if (live.get("primary",0)>=cap or
            len(recent)>=100 and sum(recent)>=80 and live.get("primarySteps",live.get("added",0))>=2048):
            if p["book"].get("tutor") and self.mode()=="auto" and p["backend"]=="sim":
                self.request("tutor","离线补课完成，回到实战")
            else:
                self.request("exam","达到考核条件，保存后冻结参数考试")

    def begin(self):
        p=self.p
        s=self.step()
        b=p["book"]
        backend=destination(s,b,self.ready())
        grade=grade_for(b,self.mode())
        activate(b,backend,grade)
        profile=s["profile"]
        if profile=="auto":
            profile="eco" if p.get("throttled") else self.host["profile"]
        wild=s["drill"]=="survival" or (b["graduated"] and backend=="fabric" and s["drill"]=="auto" and s["weapon"]=="adaptive")
        if wild:
            profile="eco"
        config=dict(backend=backend,profile=profile,resume=p["source"])
        extra=dict(version=p.get("version","V5.1"),plan=p["id"],stage=p["index"]+1,grade=grade,exam=p["exam"],weapon=s["weapon"],
                   drill="survival" if wild else s["drill"],remedial=b["failures"]>0)
        self.c.start(config,extra)
        if not p["history"] or p["message"] in ("准备下一阶段","等待开始"):
            p["message"]="按计划训练"
        p.update(run=self.c.current.name,since=time.time(),state="active",profile=profile,backend=backend,
                 wild=wild,rev=p["rev"]+1,intent=None)
        self.persist()
