"""Isolated, time-bounded hardware trials. No scheduler plans, promotions or production writes."""

from copy import deepcopy
import json
import os
from pathlib import Path
import secrets
import statistics
import subprocess
import sys
import threading
import time

import factory
import library
import selection
import vault
from schedule import read_json, save

BASE = Path(__file__).resolve().parent
GIB = 1024**3
END = {"passed", "review", "failed", "cancelled", "interrupted"}
PHASES = ("预检", "满载", "稳态", "恢复验证")


def gpu():
    try:
        raw = subprocess.check_output(
            [
                "nvidia-smi",
                "--query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw",
                "--format=csv,noheader,nounits",
            ],
            timeout=3,
            stderr=subprocess.DEVNULL,
            text=True,
        ).splitlines()[0]
        values = {}
        for k, v in zip(("gpu", "vram", "capacity", "temp", "watts"), raw.split(",")):
            try:
                values[k] = float(v)
            except ValueError:
                pass
        if values.get("capacity") and "vram" in values:
            values["vramPct"] = round(100 * values["vram"] / values["capacity"], 1)
        return values
    except (OSError, IndexError, subprocess.SubprocessError):
        return {}


def phase(elapsed, duration):
    return PHASES[sum(elapsed >= fraction * duration for fraction in (0.06, 0.30, 0.90))]


def reduced(recipe, reason):
    q = dict(recipe)
    if not q["adjust"]:
        return
    if reason in ("memory", "heat", "throughput") and q["workers"] > 1:
        q["workers"] //= 2
    elif reason == "vram" and q["batch"] > 64:
        q["batch"] //= 2
    elif reason in ("memory", "throughput", "vram", "latency", "heat"):
        names = list(factory.SIZES)
        if q["size"] not in names or names.index(q["size"]) <= names.index(q["minimum"]):
            return
        q.update(size=names[names.index(q["size"]) - 1])
    else:
        return
    return factory.validate(q)


def stats(samples):
    result = {}
    for k in ("cpu", "gpu", "temp", "watts", "vram", "vramPct", "mps", "ram", "free", "rate"):
        values = [s[k] for s in samples if s.get(k) is not None]
        if values:
            result[k] = dict(avg=round(statistics.mean(values), 2), peak=max(values), min=min(values))
    return result


def judge(row, samples, verified):
    if not verified.get("restored") or not verified.get("onnx") or verified.get("decisions") != 64:
        return "failed", "check", "恢复或导出验证不完整"
    if row.get("updates", 0) < 1 or row.get("steps", 0) < 1:
        return "failed", "check", "未完成有效 PPO 更新"
    if row.get("stage") and not selection.comparable(verified, row["stage"]):
        return "failed", "check", "选拔前后考试结果不完整"
    if verified["latency"] > 10:
        return "failed", "latency", "Node P95 推理超过 10 ms"
    stable = [x for x in samples if x["phase"] == "稳态" and "rate" in x]
    if len(stable) < 6:
        return "review", "samples", "稳态样本不足"
    k = max(2, len(stable) // 4)
    start, end = stable[:k], stable[-k:]

    def median(seq, key):
        return statistics.median(r[key] for r in seq)

    early_rate, late_rate = median(start, "rate"), median(end, "rate")
    if row.get("stage") and early_rate > 0:
        row["steadyChange"] = round(100 * (late_rate / early_rate - 1), 1)
    if late_rate < 0.65 * early_rate:
        return "failed", "throughput", "稳态后段吞吐下降超过 35%"
    for key, limit in (("ram", 1.5), ("mps", 1.25), ("vram", 768)):
        if all(key in r for r in stable) and median(end, key) - median(start, key) > limit:
            return "review", "growth", "稳态内存持续增长，需要复核"
    if row["device"] == "cuda" and any(
        sum(k in s for s in stable) < 0.8 * len(stable) for k in ("temp", "vramPct", "vram", "gpu")
    ):
        return "review", "metrics", "缺少足够的显卡读数"
    base = verified.get("baseline")
    if row.get("stage") and base:
        if base["wins"] - verified["score"]["wins"] >= base["trials"] / 8:
            return "review", "quality", "胜率下降至少 12.5 个百分点，需复核"
        return "passed", "ok", "完成同题对照，允许参与本轮排名"
    if base and base["wins"] - verified["score"]["wins"] >= 3:
        return "review", "quality", "独立对照少胜至少 3 局，需复核质量"
    if not base:
        return "review", "quality", "从零开始，缺少起点对照"
    return "passed", "ok", "硬件与恢复检查通过，长期质量仍需独立考核"


def classify(text):
    low = text.lower()
    if "out of memory" in low or "cuda error: memory allocation" in low:
        return "vram" if "cuda" in low else "memory"
    if "memoryerror" in low:
        return "memory"
    return "error"


class Lab:
    def __init__(self, center):
        self.c = center
        self.root = center.root / "lab"
        self.root.mkdir(mode=0o700, exist_ok=True)
        self.file = self.root / "latest.json"
        self.state = read_json(self.file)
        self.cancel = threading.Event()
        self.lock = threading.RLock()
        if self.state and self.state["state"] not in END:
            for row in self.state.get("attempts", []):
                if row["state"] == "running":
                    row.update(state="interrupted", ended=time.time())
            self.update(state="interrupted", message="节点服务已重启，未自动重跑")

    def update(self, **kwargs):
        with self.lock:
            self.state.update(**kwargs, updated=time.time())
            save(self.file, self.state)
            save(self.root / self.state["id"] / "report.json", self.state)

    def view(self):
        with self.lock:
            return deepcopy(self.state)

    def begin(self, uid, jobs):
        if self.state.get("id") == uid:
            return self.view()
        choosing = jobs == {"mode": selection.MODE}
        if choosing:
            if self.c.name != selection.HOST:
                raise ValueError("选拔仅可在 Ubuntu 上执行")
            jobs = [selection.job(size) for size in selection.SIZES]
        elif not isinstance(jobs, list) or not 1 <= len(jobs) <= 3:
            raise ValueError("请选择 1–3 个实验")
        for job in jobs:
            if not choosing and "stage" in job:
                raise ValueError("普通实验不能指定选拔轮次")
            v, key = job["version"], job["key"]
            if v not in factory.VERSIONS or (key == "new" and v == factory.VERSIONS[-1]):
                raise ValueError("无效模板或起点")
            if key != "new":
                _, meta = library.checked(self.c.root, key)
                if meta["version"] != v or meta["files"]["checkpoint.zip"] != job["digest"]:
                    raise ValueError("起点版本或校验不符")
            job["config"] = factory.validate(job["config"])
        (self.root / uid).mkdir(mode=0o700)
        self.cancel.clear()
        self.state = dict(id=uid, started=time.time(), attempts=[], count=len(jobs))
        if choosing:
            self.state.update(selection=selection.plan(), count=len(jobs) + 2)
        self.update(state="running", message="准备测试")
        self.c.job = dict(action="lab", busy=True)
        self.c.job_thread = threading.Thread(target=self.run, args=(uid, jobs))
        self.c.job_thread.start()
        return self.view()

    def run(self, uid, jobs):
        try:
            choosing = "selection" in self.state
            if not self.batch(uid, jobs):
                return
            if choosing:
                rows = self.state["attempts"]
                first = selection.ranking(rows, 1)
                self.update(shortlist=[r["run"] for r in first])
                if len(first) < 2:
                    self.update(state="review", message="初选达标不足两个，选拔结束，请核对报告")
                    return
                finals = [selection.job(r["config"]["size"], 2, r) for r in first[:2]]
                if not self.batch(uid, finals):
                    return
                ranking = selection.ranking(rows, 2)
                complete = len(ranking) == 2
                self.update(state="passed" if complete else "review",
                            ranking=[r["run"] for r in ranking] if complete else [],
                            message="复赛完成，请人工选定主力。未启动长期训练" if complete
                            else "复赛有效成绩不足两份，暂不推荐主力")
                return
            states = {r["state"] for r in self.state["attempts"] if not r.get("retried")}
            final = "failed" if "failed" in states else "review" if "review" in states else "passed"
            self.update(state=final, message="本机测试结束，未启动正式训练")
        except Exception as e:
            self.update(state="failed", message=str(e)[-400:])
        finally:
            self.c.job = dict(action="lab", busy=False, message=self.state["message"])

    def batch(self, uid, jobs):
        offset = len(self.state["attempts"])
        for index, job in enumerate(jobs, offset + 1):
            reason, msg = self.run_job(uid, index, job)
            if self.cancel.is_set():
                self.update(state="cancelled", message="用户已停止")
                return False
            if reason in ("unsafe", "heat", "disk", "device"):
                self.update(state="failed", message=msg)
                return False
        return True

    def run_job(self, uid, index, job):
        q = job["config"]
        while not self.cancel.is_set():
            row = dict(
                index=index,
                version=job["version"],
                key=job["key"],
                label=job["label"],
                config=q,
                started=time.time(),
                device=factory.device(q, self.c.name),
                compute=factory.compute(q, self.c.name),
                state="running",
                phase=PHASES[0],
            )
            if "stage" in job:
                row["stage"] = job["stage"]
            row["run"] = f"{time.time_ns()}-{secrets.token_hex(4)}"
            with self.lock:
                self.state["attempts"].append(row)
                self.update(message="测试中")
            directory = self.root / uid / row["run"]
            directory.mkdir()
            try:
                state, reason, msg = self.attempt(job, row, directory)
                if state == "passed" and job.get("stage"):
                    row["digest"] = vault.digest(directory / "checkpoint.zip")
            except Exception as exc:
                state, reason, msg = "failed", "error", str(exc)[-400:]
            with self.lock:
                row.update(state=state, reason=reason, message=msg, ended=time.time())
                self.update(message=msg)
            if not q["keep"]:
                for filename in (
                    "checkpoint.zip",
                    "pending.zip",
                    "candidate.json",
                    "candidate.onnx",
                    "candidate.tmp",
                    "pending.onnx",
                    "sparring.tmp",
                ):
                    (directory / filename).unlink(missing_ok=True)
            retry = reduced(q, reason) if state == "failed" else None
            if not retry:
                return reason, msg
            with self.lock:
                row["retried"] = True
                self.update(message="等待资源恢复，再用较低负载重试")
            q = retry
            self.cancel.wait(90 if reason == "heat" else 10)
        return "user", "已停止"

    def attempt(self, job, row, folder):
        q = row["config"]
        duration = q["minutes"] * 60
        stage = job.get("stage")
        if self.c.monitor.local.get("diskFree", 0) < 5 * GIB:
            return "failed", "disk", "剩余空间低于 5 GiB"
        if row["device"] == "cuda":
            reading = gpu()
            if "temp" not in reading or "vramPct" not in reading:
                return "failed", "device", "无法读取 NVIDIA 温度或显存"
            if reading["temp"] >= 80:
                return "failed", "heat", "启动前 GPU 已达到 80°C"
        version = library.VERSIONS[job["version"]]
        save(
            folder / "run.json",
            dict(
                version=job["version"],
                abi=version,
                started=row["started"],
                backend="sim",
                recipe=q,
                label=job["label"],
                source=job["key"],
            ),
        )
        cmd = [
            sys.executable,
            "-u",
            str(BASE / "combat.py"),
            "train",
            "--lab",
            "--managed",
            "--version",
            str(version),
            "--steps",
            str(10**12),
            "--hours",
            str((duration if stage else duration * 0.9) / 3600),
            "--out",
            str(folder),
            "--seed",
            "72" if stage == 2 else "71",
        ]
        cmd += factory.options(q, folder, self.c.name)
        if stage:
            cmd.extend(["--selection-round", str(stage)])
        if stage == 2:
            # Key is generated by this Lab, never a user-provided file path.
            source = folder.parent / job["key"] / "checkpoint.zip"
            if source.is_symlink() or source.parent.is_symlink() or vault.digest(source) != job["digest"]:
                raise ValueError("初选断点发生变化，拒绝续训")
            cmd += ["--resume", str(source)]
        elif job["key"] != "new":
            path, meta = library.checked(self.c.root, job["key"])
            if meta["files"]["checkpoint.zip"] != job["digest"]:
                raise ValueError("档案已变化")
            cmd += ["--resume", str(path / "checkpoint.zip")]
            if "academy.json" in meta["files"] and version != 6:
                (folder / "academy.json").write_bytes((path / "academy.json").read_bytes())
        if version == 6:
            cmd += ["--scenario", "duel", "--course", "arsenal", "--tier", "2"]
        else:
            cmd += ["--scenario", "auto", "--course", "adaptive"]
        env = {k: v for k, v in os.environ.items() if not k.startswith("MG_")}
        env["MG_CENTER_PID"] = str(os.getpid())
        console = folder / "console.log"
        with console.open("wb") as log:
            proc = subprocess.Popen(
                cmd,
                cwd=BASE.parent,
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=log,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
            try:
                outcome = self.observe(proc, row, folder, duration)
            finally:
                if proc.poll() is None:
                    (folder / "stop").touch()
                    try:
                        proc.wait(timeout=12)
                    except subprocess.TimeoutExpired:
                        proc.terminate()
                        try:
                            proc.wait(timeout=6)
                        except subprocess.TimeoutExpired:
                            proc.kill()
                            proc.wait()
        if outcome:
            return outcome
        if proc.returncode:
            with console.open("rb") as f:
                f.seek(max(0, console.stat().st_size - 4000))
                text = f.read().decode(errors="replace").strip()
            return "failed", classify(text), text[-360:] or f"进程退出 {proc.returncode}"
        return "failed", "error", "进程未返回验证结果"

    def observe(self, proc, row, folder, duration):
        start = time.monotonic()
        last = hot = low = None
        samples = []
        last_update = 0
        stage = row.get("stage")
        training_start = None
        while True:
            elapsed = time.monotonic() - start
            if self.cancel.is_set():
                return "cancelled", "user", "用户已停止"
            # Fetch the last status after observing exit, so a slow GPU probe cannot
            # make a completed post-test look like a premature termination.
            exited = proc.poll() is not None
            status = read_json(folder / "status.json")
            host = self.c.monitor.local
            ram = host.get("ramUsed", 0) / GIB
            free = host.get("ramTotal", 0) / GIB - ram
            training_time = status.get("elapsed", 0) if stage else elapsed
            phase_name = phase(training_time, duration)
            if stage:
                if status.get("phase") == "training":
                    if training_time >= duration * 0.90:
                        phase_name = "训练收尾"
                    if training_start is None:
                        training_start = elapsed
                elif status.get("phase") in ("saving", "finished"):
                    phase_name = "导出与后测"
                else:
                    phase_name = "训练前考试"

            sample = dict(
                seconds=round(elapsed, 1), phase=phase_name, ram=round(ram, 2), free=round(free, 2)
            )
            if host.get("cpu") is not None:
                sample["cpu"] = host["cpu"]
            if row["device"] == "cuda":
                sample.update(gpu())
            if status.get("mpsBytes"):
                sample["mps"] = round(status["mpsBytes"] / GIB, 2)
            if status.get("updated", 0) > last_update:
                last_update = status["updated"]
                added = status["added"]
                if last:
                    sample["rate"] = round((added - last[1]) / max(0.01, last_update - last[0]), 1)
                last = (last_update, added)
            samples.append(sample)
            with (folder / "samples.jsonl").open("a") as f:
                f.write(json.dumps(sample) + "\n")
            with self.lock:
                row.update(
                    phase=phase_name,
                    elapsed=int(training_time),
                    wallSeconds=int(elapsed),
                    steps=status.get("added", 0),
                    updates=status.get("updates", 0),
                    parameters=status.get("parameters"),
                    rate=status.get("rate"),
                    init=status.get("init"),
                    latest=sample,
                    metrics=stats(samples),
                )
                self.update()
            if host.get("diskFree", 0) < 2 * GIB:
                return "failed", "disk", "剩余空间低于 2 GiB"
            if free < 1 or sample.get("temp", 0) >= 87:
                return "failed", "unsafe", "触发安全停止，内存过低或 GPU 过热"
            if sample.get("vramPct", 0) > 85:
                return "failed", "vram", "显存占用超过 85%"
            low = (low if low is not None else elapsed) if free < 2 else None
            hot = (hot if hot is not None else elapsed) if sample.get("temp", 0) >= 80 else None
            if low is not None and elapsed - low >= 12:
                return "failed", "memory", "可用内存持续低于 2 GiB"
            if hot is not None and elapsed - hot >= 45:
                return "failed", "heat", "GPU 温度持续达到 80°C"
            if exited:
                if proc.returncode:
                    return
                if stage and (training_time < duration or status.get("phase") != "finished"):
                    return "failed", "early", "未完成足额训练和考试"
                if not stage and elapsed < duration * 0.89:
                    return "failed", "early", "未达到稳态时长，提前退出"
                verified = read_json(folder / "verified.json")
                with self.lock:
                    row.update(verified=verified)
                return judge(row, samples, verified)
            if stage:
                if training_start is None and elapsed > 300:
                    return "failed", "timeout", "初始化或训练前考试超时"
                if training_start is not None and elapsed - training_start > duration + 300:
                    return "failed", "timeout", "训练、保存或后测超时"
                if status.get("phase") == "training" and (
                    (training_time >= 90 and not row["updates"]) or
                    (last_update and time.time() - last_update > 120)
                ):
                    return "failed", "throughput", "未完成 PPO 更新或训练进度停滞"
                self.cancel.wait(4)
                continue
            if elapsed >= duration:
                return "failed", "timeout", "保存或恢复验证超过时限"
            if elapsed >= duration * 0.9:
                (folder / "stop").touch()
            elif elapsed >= max(90, duration * 0.06) and not row["updates"]:
                return "failed", "throughput", "预检期没有完成 PPO 更新"
            elif last_update and time.time() - last_update > 120:
                return "failed", "throughput", "训练进度超过两分钟未更新"
            self.cancel.wait(4)
