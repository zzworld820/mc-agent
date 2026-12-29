"""Authenticated worker protocol for a single exclusive, durable queue slot."""

import json
import sys
from pathlib import Path
import re
import time

import cluster
import lab
import factory
import library
import vault
import pve_common
from schedule import read_json, save

PVP = "V6.0-PvP"
VERSIONS = ("V5.1", "V5.5", PVP)


class Worker:
    def __init__(self, center, fabric):
        self.c = center
        self.lab = lab.Lab(center)
        center.lab = self.lab
        self.fabric = fabric
        self.disk = vault.Vault(center.root, center.name)
        self.file = center.root / "assignment.json"
        self.slot = json.loads(self.file.read_text()) if self.file.exists() else {}
        center.assignment = self.slot

    def store(self, slot):
        save(self.file, slot)
        self.slot = self.c.assignment = slot

    def call(self, d):
        op = d["op"]
        c = self.c
        if op in ("inventory", "replicas", "read", "offset", "write", "publish", "tail", "restore"):
            return self.disk.call(d)
        if op == "archiveRows":
            library.checked(c.root, d["id"])
            with self.disk.lock:
                return dict(rows=list(self.disk.scan(d["id"])))
        if op == "pack":
            return cluster.pack(c.root, d["id"])
        if op == "import":
            return dict(message=cluster.receive(c.root, d["id"], d["bundle"]))
        with c.lock:
            c.refresh()
            if op == "info":
                h = c.monitor.local or {}
                arena = c.monitor.arena_sample() if c.arena else None
                return dict(
                    name=c.name,
                    host=h,
                    lab=self.lab.view(),
                    backends=["cpu"]
                    + (["mps"] if sys.platform == "darwin" else [])
                    + (["cuda"] if Path("/dev/nvidia0").exists() else []),
                    busy=self.busy(),
                    slot=self.slot.get("token"),
                    arena=c.arena if arena else None,
                    local=self.fabric(),
                    library=[
                        dict(id=m["id"], steps=m["steps"], digest=m["files"].get("checkpoint.zip"))
                        for m in library.catalog(c.root)
                    ],
                )
            token = d["token"]
            if not re.fullmatch("[a-f0-9]{24}", token):
                raise ValueError("任务编号无效")
            if op == "labBegin":
                if self.lab.state.get("id") == token:
                    return self.lab.view()
                if self.busy():
                    raise ValueError("节点忙碌")
                return self.lab.begin(token, d["jobs"])
            if op == "labStop":
                if self.lab.state.get("id") != token:
                    raise ValueError("实验已变化")
                self.lab.cancel.set()
                return dict(ok=True)
            if op == "labArchive":
                report = read_json(self.lab.root / token / "report.json")
                row = next((r for r in report.get("attempts", []) if r.get("run") == d["run"]), None)
                if (
                    not row
                    or row["state"] != "passed"
                    or not row["config"]["keep"]
                    or not re.fullmatch(vault.RUN, d["run"])
                ):
                    raise ValueError("仅可归档已通过并保留权重的实验")
                result = library.snapshot(
                    c.root, self.lab.root / token / d["run"] / "checkpoint.zip", row["version"]
                )
                return dict(id=result["id"])
            if op == "launch":
                if not self.slot:
                    self.launch(token, d)
                elif self.slot["token"] != token:
                    raise ValueError("节点已被占用")
            if self.slot.get("token") != token:
                if op == "ack" and not self.slot:
                    return {}
                raise ValueError("任务归属已变化")
            if op == "halt":
                if self.slot["version"] == PVP and c.job.get("busy"):
                    run = self.duel()
                    if run:
                        (run / "stop").touch()
                elif c.scheduler.running():
                    c.scheduler.request("pause", "正在为全局队列保存断点")
            if op == "ack":
                if not self.slot.get("result"):
                    raise ValueError("尚未停止")
                self.store({})
                return {}
            if op not in ("launch", "status", "halt"):
                raise ValueError("不支持的节点操作")
            return self.status()

    def busy(self):
        c = self.c
        return bool(
            pve_common.reserved(c) or self.slot or c.current or c.scheduler.running() or c.job.get("busy") or c.challenge_proc
        )

    def launch(self, token, d):
        c = self.c
        if self.busy():
            raise ValueError("请先释放节点")
        version, source, value = d["version"], d["source"], d["value"]
        if version not in VERSIONS or type(value) != int or value < 1:
            raise ValueError("训练配置有误")
        if source != "new":
            library.checked(c.root, source)
        if d["arena"] not in (None, c.name, c.arena):
            raise ValueError("未配置该训练场")
        if d["mode"] == "fabric" and not (d["arena"] and (d["arena"] == c.arena or self.fabric())):
            raise ValueError("本机训练场尚未就绪")
        slot = dict(
            token=token,
            recipe=factory.validate(d["recipe"]) if d.get("recipe") else None,
            label=d.get("label", ""),
            version=version,
            source=source,
            arena=d["arena"],
            start=time.time(),
            previous=read_json(c.root / "pvp-run.json").get("id")
            if version == PVP
            else c.scheduler.p.get("id"),
        )
        self.store(slot)
        try:
            if version == PVP:
                c.operation("pvp", dict(models=[source], steps=max(512, value)))
            else:
                stage = dict(
                    mode=d["mode"],
                    profile=d["profile"],
                    kind="rounds",
                    value=value,
                    start=0,
                    weapon="adaptive",
                    drill="auto",
                )
                c.scheduler.prepare(
                    dict(
                        resume="new" if source == "new" else "library/" + source,
                        version=version,
                        stages=[stage],
                    )
                )
        except Exception:
            if not c.scheduler.running() and not c.job.get("busy") and not c.current:
                self.store({})
            raise

    def duel(self):
        run = read_json(self.c.root / "pvp-run.json").get("id")
        if run and run != self.slot["previous"] and re.fullmatch(vault.RUN, run):
            return self.c.root / "pvp" / run

    def status(self):
        c, slot = self.c, self.slot
        if slot.get("result"):
            return slot["result"]
        key = slot["source"]
        version = slot["version"]
        error = ""
        if version == PVP:
            path = self.duel()
            live = read_json(path / "status.json") if path else {}
            done = live.get("added", 0)
            if c.job.get("busy"):
                return dict(state="running", done=done, run=path.name if path else None)
            result = read_json(c.root / "pvp.json")
            error = c.job.get("error", "")
            state = "failed"
            if path and (path / "checkpoint.zip").is_file():
                key = library.snapshot(c.root, path / "checkpoint.zip", version)["id"]
                if result.get("model") == key and not error:
                    state = "paused" if result.get("paused") else "finished"
            elif path and (path / "stop").exists() and not done:
                state = "paused"
            runs = [f"pvp/{path.name}"] if path else []
        else:
            p = c.scheduler.p
            if not p or p["id"] == slot["previous"]:
                result = dict(state="failed", done=0, error="节点未能建立计划", key=key, runs=[])
                self.store(dict(slot, result=result))
                return result
            view = c.scheduler.view()
            done = view["completed"]
            if c.scheduler.running() or c.current:
                return dict(state="running", done=done, run=p["run"])
            state = p["state"]
            if state not in ("finished", "paused", "stopped"):
                error = p.get("message", "计划中断")
                state = "failed"
            source = p["source"]
            if source != "new" and not source.startswith("library/"):
                key = library.snapshot(c.root, c.source(source), version)["id"]
            runs = [r.name for r in c.runs() if read_json(r / "run.json").get("plan") == p["id"]]
        if done and key == slot["source"] and state != "finished":
            state, error = "failed", "未生成新断点，源记录已保留"
        result = dict(state=state, done=done, key=key, runs=runs, error=error)
        self.store(dict(slot, result=result))
        return result
