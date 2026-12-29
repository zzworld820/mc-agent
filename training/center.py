"""Standalone training controller. Run on the Ubuntu host, independent of the game bot."""

import argparse
import cluster
import factory
from director import Director
from worker import Worker
import fcntl
import json
import metrics
import pve_common
import pve_api
import os
import re
import secrets
import signal
import subprocess
import sys
import library
from zipfile import BadZipFile
import pvp
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Lock, Thread

from schedule import PROFILES, Scheduler, cpu_count, read_json, save

BASE = Path(__file__).resolve().parent
WEB = BASE / "web"
FABRIC_LOCK = BASE / "runs" / ".fabric.lock"
RUN_ID = re.compile(r"[0-9]{16,20}-[0-9a-f]{8}")
ASSETS = {"/pve.js": ("pve.js", "text/javascript"), "/pve.css": ("pve.css", "text/css"), "/": ("index.html", "text/html"), "/app.js": ("app.js", "text/javascript"),
          "/desk.js": ("desk.js", "text/javascript"), "/style.css": ("style.css", "text/css")}


def fabric_ready():
    folder = BASE / "server"
    return (not folder.is_symlink() and all((folder / name).is_file()
            for name in (".mg-arena", "fabric.jar", "eula.txt"))
            and "eula=true" in (folder / "eula.txt").read_text().splitlines())


def plan(backend, profile):
    if backend not in ("sim", "fabric") or not isinstance(profile, str) or profile not in PROFILES:
        raise ValueError("请选择界面提供的训练环境和强度")
    cpu = cpu_count()
    sim, real, threads = PROFILES[profile]
    limit = min(sim if backend == "sim" else real, max(cpu - 1, 1))
    return dict(workers=2 ** (limit.bit_length()-1),
                threads=min(cpu, threads), backend=backend, profile=profile)


class Center:
    def __init__(self, root, launch=subprocess.Popen, game=None, name="host", arena=None, arena_dir="mcagent"):
        self.name, self.arena, self.arena_dir = name, arena, arena_dir
        self.game = game
        self.root = root
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.launch = launch
        self.lock = Lock()
        self.proc = self.current = None
        self.assignment = {}
        self.guard = None
        self.job = {}
        self.job_thread = None
        self.keep_awake = False
        self.awake = None
        self.challenge_proc = self.challenge_dir = self.challenge_error = None
        self.monitor = metrics.Monitor(arena, arena_dir, live_metrics=self.live_telemetry)

        self.scheduler = Scheduler(self, lambda: bool(self.arena) or fabric_ready())

    def live_telemetry(self):
        """Read-only snapshot of active training throughput and accelerator memory."""
        current_pve = pve_api.telemetry(self)
        if current_pve:
            return current_pve
        if self.job.get("busy") and self.job.get("action") == "lab" and getattr(self, "lab", None):
            view = self.lab.view()
            attempt = next((a for a in reversed(view.get("attempts", [])) if a.get("state") == "running"), None)
            if attempt:
                latest = attempt.get("latest") or {}
                rate = latest.get("rate") if latest.get("rate") is not None else attempt.get("rate")
                return dict(
                    version=attempt.get("version"),
                    phase=attempt.get("phase"),
                    steps=attempt.get("steps"),
                    rate=rate,
                    mps=latest.get("mps"),
                    device=attempt.get("device"),
                    compute=attempt.get("compute") or (attempt.get("config") or {}).get("compute"),
                )
        status = None
        if self.current:
            status = read_json(self.current / "status.json")
        elif self.job.get("busy") and self.job.get("action") == "pvp":
            run = read_json(self.root / "pvp-run.json").get("id", "")
            if RUN_ID.fullmatch(run):
                status = read_json(self.root / "pvp" / run / "status.json")
        if status and status.get("phase") not in ("stopped", "finished", "failed", "interrupted"):
            out = dict(
                rate=status.get("rate"),
                device=status.get("device"),
                compute=status.get("compute"),
            )
            if status.get("mpsBytes"):
                out["mps"] = round(status["mpsBytes"] / (1 << 30), 2)
            return out
        return {}

    def service(self):
        with self.lock:
            try:
                self.refresh()
                self.scheduler.tick()
                if self.keep_awake:
                    running=self.proc or self.challenge_proc or self.job.get("busy")
                    if running and not self.awake:
                        self.awake=subprocess.Popen(["/usr/bin/caffeinate","-i","-w",str(os.getpid())])
                    elif not running and self.awake:
                        self.awake.terminate()
                        self.awake.wait()
                        self.awake=None
            except (OSError, ValueError) as exc:
                if self.scheduler.running():
                    self.scheduler.request("pause",str(exc))
                else:
                    print("调度器错误",exc,flush=True)

    def exclusive(self):
        self.guard = (self.root / ".lock").open("a")
        fcntl.flock(self.guard, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def runs(self):
        return sorted((p for p in self.root.iterdir() if RUN_ID.fullmatch(p.name)
                       and not p.is_symlink() and (p / "run.json").is_file()), reverse=True)

    def refresh(self):
        if self.challenge_proc:
            code = self.challenge_proc.poll()
            if code is not None:
                self.challenge_proc = None
                if code:
                    self.challenge_error = f"挑战服异常退出，请查看 challenges/{self.challenge_dir.name}/console.log"
        if self.proc is None:
            return
        code = self.proc.poll()
        if code is None:
            return
        folder = self.current
        outcome = "failed" if code else "finished"
        if not code and (folder / "stop").exists():
            outcome = (folder / "stop").read_text()
        save(folder / "result.json", dict(phase=outcome, exit=code, ended=time.time()))
        self.proc = self.current = None
        self.scheduler.ended(folder,code)

    def source(self,source):
        if isinstance(source,str) and source.startswith("library/V6."):
            raise ValueError("PvP 分支不能作为 PvE 训练起点")
        if isinstance(source,str) and source.startswith("library/"):
            return library.checked(self.root,source[8:])[0]/"checkpoint.zip"
        if source == "new":
            return None
        if not isinstance(source,str) or not re.fullmatch(r"[0-9]{16,20}-[0-9a-f]{8}/(checkpoint|best|graduate)",source):
            raise ValueError("找不到可信的训练断点")
        path = self.root/(source+".zip")
        if (path.parent.is_symlink() or path.is_symlink() or not path.is_file()
                or read_json(path.parent/"run.json").get("abi") not in (3,4,5)):
            raise ValueError("找不到可信的训练断点")
        return path

    def start(self, params, extra=None):
        if set(params) != {"backend", "profile", "resume"}:
            raise ValueError("启动参数不完整")
        config = plan(params["backend"], params["profile"])
        if config["backend"] == "fabric" and not self.scheduler.ready():
            raise ValueError("训练服未初始化，请先在 Ubuntu 主机运行 training/setup-fabric.sh")
        source = params["resume"]
        resume = self.source(source)
        extra = extra or {}
        recipe=self.assignment.get("recipe")
        if recipe:
            if extra.get("drill")=="survival":
                recipe=dict(recipe,workers=1)
            config.update(workers=recipe["workers"],threads=recipe["threads"],recipe=recipe,label=self.assignment.get("label"))
        version=extra.get("version","V5.1")
        abi=library.VERSIONS[version]
        if resume and library.VERSIONS.get(read_json(resume.parent/"meta.json").get("version"),
                                          read_json(resume.parent/"run.json").get("abi",4))>abi:
            raise ValueError("不能将新模型降维续训")
        folder = self.root / f"{time.time_ns()}-{secrets.token_hex(4)}"
        folder.mkdir(mode=0o700)
        save(folder / "run.json", {**config, **extra, "version":version, "abi":abi, "resume":source, "started":time.time()})
        cmd = [sys.executable, "-u", str(BASE / "combat.py"), "train", "--managed",
               "--version",str(abi),"--course", "adaptive", "--scenario", "auto", "--out", str(folder),
               "--backend", config["backend"], "--threads", str(config["threads"]),
               "--workers", str(config["workers"]), "--steps", str(10**12),
               "--checkpoint", "2048" if config["backend"] == "sim" else "512"]
        if recipe:
            cmd.extend(factory.options(recipe,folder,self.name))
        if extra:
            cmd.extend(["--grade",str(extra["grade"]),"--weapon",extra["weapon"],"--drill",extra["drill"]])
            if extra["exam"]:
                cmd.append("--exam")
            if extra["remedial"]:
                cmd.append("--remedial")
        if resume:
            cmd.extend(["--resume", str(resume)])
        child_env = {k: v for k, v in os.environ.items() if k != "MG_CENTER_TOKEN"}
        for key in ("MG_ARENA_SSH", "MG_ARENA_DIR"):
            child_env.pop(key, None)
        if self.arena and self.assignment.get("arena", self.arena) == self.arena and config["backend"] == "fabric":
            child_env.update(MG_ARENA_SSH=self.arena, MG_ARENA_DIR=self.arena_dir, MG_TRAIN_HOST="127.0.0.1")
        elif self.game and config["backend"] == "fabric":
            child_env["MG_TRAIN_HOST"] = self.game["host"]
        child_env["MG_CENTER_PID"] = str(os.getpid())
        if extra:
            self.scheduler.round_limit(folder)
            save(folder/"academy.json", self.scheduler.p["book"])
        with (folder / "console.log").open("ab") as log:
            self.proc = self.launch(cmd, cwd=BASE.parent, stdout=log, stderr=subprocess.STDOUT,
                                    stdin=subprocess.DEVNULL, start_new_session=True, env=child_env,
                                    pass_fds=(self.guard.fileno(),) if self.guard else ())
        self.current = folder

    def challenge(self, params):
        action = params.get("action")
        if action == "open" and set(params) == {"action"}:
            if self.proc or self.challenge_proc or self.scheduler.running():
                raise ValueError("请先暂停训练或关闭现有挑战场")
            if not fabric_ready():
                raise ValueError("请先在 Ubuntu 初始化 Fabric 训练服")
            folder = self.root / "challenges" / secrets.token_hex(8)
            folder.mkdir(mode=0o700, parents=True)
            env = {k: v for k, v in os.environ.items() if k != "MG_CENTER_TOKEN"}
            env["MG_CENTER_PID"] = str(os.getpid())
            if self.game:
                env["MG_TRAIN_HOST"] = self.game["host"]
            # Inherit the same exclusive lock used by the standalone Fabric CLI.
            FABRIC_LOCK.parent.mkdir(parents=True,exist_ok=True)
            with FABRIC_LOCK.open("a") as lock, (folder / "console.log").open("ab") as log:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    raise ValueError("Fabric 训练服正在被其他任务使用")
                fds = (lock.fileno(),) + ((self.guard.fileno(),) if self.guard else ())
                self.challenge_proc = self.launch(
                    ["node", str(BASE / "challenge.mjs"), str(folder.resolve())], cwd=BASE.parent,
                    stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, start_new_session=True,
                    pass_fds=fds, env=env)
            self.challenge_dir = folder
            self.challenge_error = None
            return
        folder = self.challenge_dir
        if not self.challenge_proc or params.get("id") != folder.name:
            raise ValueError("挑战场已经切换，请刷新")
        if action == "close":
            (folder / "stop").touch()
            return
        status = read_json(folder / "status.json")
        if (folder / "stop").exists():
            raise ValueError("挑战场正在关闭")
        if action == "cancel":
            rid = status.get("round")
            if not rid or params.get("round") != rid or not re.fullmatch("[0-9a-f]{16}", rid):
                raise ValueError("本局已经结束")
            (folder / ("cancel-" + rid)).touch()
            return
        if action != "play" or set(params) != {"action", "id", "player", "tier", "mob", "source"}:
            raise ValueError("无效的挑战请求")
        if status.get("phase") != "lobby" or (folder / "play.json").exists():
            raise ValueError("请等待挑战场空闲")
        player, source = params["player"], params["source"]
        if not isinstance(player, str) or not re.fullmatch("[A-Za-z0-9_]{1,16}", player):
            raise ValueError("请选择在线参赛者")
        if player != "MGTrainer" and (player not in status["players"] or source != "rule"):
            raise ValueError("请先进入挑战服")
        if params["tier"] not in ("easy", "standard", "extreme") or params["mob"] not in (
                "vindicator", "warden", "zombie", "skeleton", "creeper", "ravager", "piglin_brute", "evoker", "iron_golem"):
            raise ValueError("挑战配置有误")
        if source != "rule" and not any(p.name == source and read_json(p / "run.json").get("abi") in (3, 4, 5)
                                       and (p / "candidate.json").is_file()
                                       and not (p / "candidate.json").is_symlink() for p in self.runs()):
            raise ValueError("请选择已导出的 V3 至 V5.5 模型")
        save(folder / "play.json", dict(player=player, tier=params["tier"], mob=params["mob"],
                                        source=source, round=secrets.token_hex(8)))

    def challenge_state(self):
        scores = read_json(self.root / "challenges" / "scores.json")
        data = dict(scores=scores if isinstance(scores, list) else [], phase="closed", message=self.challenge_error)
        if self.challenge_proc:
            folder = self.challenge_dir
            data.update(id=folder.name, phase="starting")
            data.update(read_json(folder / "status.json"))
            if (folder / "stop").exists():
                data["phase"] = "stopping"
            elif (folder / "play.json").exists() and data["phase"] == "lobby":
                data["phase"] = "preparing"
        return data

    def operation(self, action, params):
        keys=params.get("models")
        if self.job.get("busy") or not isinstance(keys,list) or len(keys)!=(2 if action in ("compare","pk") else 1):
            raise ValueError("任务正在执行或模型数量不符")
        for key in keys:
            library.checked(self.root,key)
        if action=="rollback" and params.get("confirm")!=keys[0]:
            raise ValueError("请确认回退目标")
        if action=="pvp" and (not keys[0].startswith(("V5.5/","V6.")) or type(params.get("steps"))!=int
                              or not 512<=params["steps"]<=10_000_000):
            raise ValueError("请选择 V5.5 或 V6 模型，并输入有效步数")
        def run():
            try:
                if action in ("pk","pvp"):
                    result=pvp.operate(self.root,action,keys,params.get("steps"),self.assignment.get("recipe"),self.name)
                else:
                    result=library.operate(self.root,action,keys)
                save(self.root/(action+".json"),result)
                self.job=dict(busy=False,action=action,message="操作完成")
            except Exception as e:
                self.job=dict(busy=False,action=action,error=str(e))
        self.job=dict(busy=True,action=action)
        self.job_thread=Thread(target=run)
        self.job_thread.start()

    def control(self, action, params):
        with self.lock:
            self.refresh()
            if action in ("start","continue","challenge","pk","pvp","compare") and pve_common.reserved(self):
                raise ValueError("本机已为本轮 PvE 预留")
            if not isinstance(params, dict):
                raise ValueError("指令格式有误")
            if self.job.get("busy") and self.job.get("action")=="lab":
                raise ValueError("请先在性能实验室停止测试")
            if self.assignment:
                raise ValueError("该节点由全局队列管理，请在任务调度中操作")
            if action=="continue" and self.scheduler.p.get("managedByQueue"):
                raise ValueError("请在全局队列恢复该任务，禁止重复续训")
            if action=="pause-pvp":
                run=read_json(self.root/"pvp-run.json").get("id")
                if (not self.job.get("busy") or self.job.get("action")!="pvp" or not run or
                        params.get("id")!=run or not RUN_ID.fullmatch(run)):
                    raise ValueError("PvP 轮次已变化")
                (self.root/"pvp"/run/"stop").touch()
                return
            if action in ("compare","rollback","pk","pvp"):
                return self.operation(action,params)
            if action=="archive":
                path=self.source(params.get("source"))
                if not path or path.parent==self.current or path.parent.parent!=self.root:
                    raise ValueError("请选择已停止的训练轮次")
                row=read_json(path.parent/"run.json")
                return library.snapshot(self.root,path,row.get("version","V5.1"))
            if action == "challenge":
                return self.challenge(params)
            if action in ("continue","adjust","skip") or action in ("pause","stop") and self.scheduler.running():
                if "plan" not in params and self.current and params=={"id": self.current.name}:
                    params=dict(plan=self.scheduler.p["id"],rev=self.scheduler.p["rev"])
                return self.scheduler.change(action,params)
            if action == "start":
                if self.challenge_proc:
                    raise ValueError("请先关闭挑战场")
                if self.current or self.scheduler.running():
                    raise ValueError("训练正在进行或正在保存，请稍后再试")
                if "stages" in params:
                    self.source(params.get("resume"))
                    self.scheduler.prepare(params)
                else:
                    self.start(params)
            elif action in ("stop", "pause"):
                if not self.current or params != {"id": self.current.name}:
                    raise ValueError("训练轮次已切换，请刷新")
                marker = self.current / "stop"
                if not marker.exists():
                    marker.write_text("paused" if action == "pause" else "stopped")
            else:
                raise ValueError("未知操作")

    def describe(self, folder):
        row = read_json(folder / "run.json")
        result = read_json(folder / "result.json")
        status = read_json(folder / "status.json")
        phase = result.get("phase", "interrupted")
        if self.current == folder:
            phase = "stopping" if (folder / "stop").exists() else status.get("phase", "starting")
            if phase in ("stopped", "finished"):
                phase = "saving"
        compatible = row.get("abi") in (3, 4, 5)
        return dict(**row, id=folder.name, phase=phase, steps=status.get("steps"),
                    score=status.get("best"), graduate=(folder/"graduate.zip").is_file(), checkpoint=compatible and (folder / "checkpoint.zip").is_file(),
                    best=compatible and (folder / "best.zip").is_file(), exported=(folder / "candidate.json").is_file())

    def state(self, selected=None):
        with self.lock:
            self.refresh()
            folders = self.runs()[:40]
            active = self.current.name if self.current else None
            current = next((p for p in folders if p.name == selected), next(iter(folders), None))
            log = ""
            if current and (current / "console.log").exists():
                with (current / "console.log").open("rb") as f:
                    f.seek(max(0, f.seek(0, 2) - 4096))
                    log = f.read().decode(errors="replace")
            duel=read_json(self.root/"pvp-run.json")
            if RUN_ID.fullmatch(duel.get("id","")):
                duel["live"]=read_json(self.root/"pvp"/duel["id"]/"status.json")
            game = self.game
            if self.arena and not self.challenge_proc:
                game = dict(host="127.0.0.1", port=25576, spectatorSlots=4)
            return dict(node=self.name, arena=self.arena, localFabric=fabric_ready(), job=self.job,league=read_json(self.root/"league.json"),pvp=duel,comparison=read_json(self.root/"compare.json"),
                        deployed=read_json(self.root/"rollback.json"), library=library.catalog(self.root), schedule=self.scheduler.view(),advice=self.scheduler.advice(),
                        sources={d.name: read_json(d/"academy.json").get("preferred","sim") for d in folders},
                        academy=read_json(current/"academy.json") if current else {},
                        report=read_json(current/"report.json") if current else {},
                        active=active, challenge=self.challenge_state(), selected=current.name if current else None,
                        runs=[self.describe(p) for p in folders],
                        live=read_json(current / "status.json") if current else {},
                        log=log, fabric=self.scheduler.ready(), game=game, time=time.time(),
                        limits={b: {p: plan(b, p)["workers"] for p in PROFILES} for b in ("sim", "fabric")})

    def shutdown(self):
        if self.job.get("busy") and self.job.get("action")=="lab":
            self.lab.cancel.set()
            self.job_thread.join()
        self.monitor.close()
        if self.job.get("busy") and self.job["action"]=="pvp":
            run=read_json(self.root/"pvp-run.json").get("id","")
            if RUN_ID.fullmatch(run):
                (self.root/"pvp"/run/"stop").touch()
        with self.lock:
            self.scheduler.closing=True
            if self.awake:
                self.awake.terminate()
                self.awake.wait()
                self.awake=None
            if self.scheduler.running():
                self.scheduler.request("pause","控制台关闭，计划暂停")
                if not self.proc:
                    self.scheduler.finish_step("pause")
            if self.challenge_proc:
                (self.challenge_dir / "stop").touch()
                self.challenge_proc.wait()
                self.refresh()
            if self.current and not (self.current / "stop").exists():
                (self.current / "stop").write_text("stopped")
            if self.proc:
                self.proc.wait()
                self.refresh()


class Handler(BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.connection.settimeout(8)

    def reply(self, code, data, mime="application/json"):
        body = data if isinstance(data, bytes) else json.dumps(data).encode()
        self.send_response(code)
        self.send_header("Content-Type", mime + "; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
        self.end_headers()
        self.wfile.write(body)

    def local_access(self):
        if not getattr(self.server, "local_access", False):
            return False
        address, port = self.server.server_address
        host = self.headers.get("Host")
        return (address == self.client_address[0] == "127.0.0.1"
                and host in (f"127.0.0.1:{port}", f"localhost:{port}")
                and self.headers.get("Origin") in (None, "http://" + host)
                and self.headers.get("Sec-Fetch-Site") in (None, "none", "same-origin"))

    def authorized(self):
        target = self.headers.get("X-MG-Target")
        if target is not None and (target != self.server.center.name or self.headers.get("X-MG-Node")):
            return False
        if target is None and self.local_access():
            return True
        supplied = self.headers.get("Authorization", "").encode()
        return secrets.compare_digest(supplied, ("Bearer " + self.server.token).encode())

    def do_GET(self):
        asset = self.path.partition("?")[0]
        if asset in ASSETS:
            filename, mime = ASSETS[asset]
            body = (WEB / filename).read_bytes()
            if filename == "index.html" and getattr(self.server, "local_access", False):
                body = body.replace(b'<html ', b'<html data-local-access ', 1)
                body = body.replace(b'id="login"', b'id="login" hidden', 1)
            return self.reply(200, body, mime)
        if not self.authorized():
            return self.reply(401, {"error": "请填写正确的训练中心口令"})
        endpoint, _, selected = self.path.partition("?id=")
        peers = getattr(self.server, "peers", {})
        if self.path == "/api/pve":
            return self.reply(200,pve_api.get(self.server))
        if self.path == "/api/desk":
            return self.desk()
        if self.path == "/api/summary":
            return self.reply(200, cluster.summary(self.server.center))
        if self.path == "/api/fleet" and not self.headers.get("X-MG-Target"):
            return self.reply(200, cluster.fleet(self.server.center, peers))
        if endpoint != "/api/state" or (selected and not RUN_ID.fullmatch(selected)):
            return self.reply(404, {})
        node = self.headers.get("X-MG-Node")
        if node is not None:
            return self.reply(*cluster.forward(peers, node, self.path))
        return self.reply(200, self.server.center.state(selected))

    def desk(self, data=None):
        if self.server.director:
            hub = self.server.director
            return self.reply(200, hub.view() if data is None else hub.action(data))
        if self.server.hub and not self.headers.get("X-MG-Target"):
            raw = json.dumps(data).encode() if data is not None else None
            return self.reply(*cluster.forward(self.server.peers, self.server.hub, "/api/desk", raw))
        return self.reply(404, {"error":"本机未配置全局调度"})

    def do_POST(self):
        if not self.authorized():
            return self.reply(401, {"error": "口令无效"})
        if self.headers.get_content_type() != "application/json" or self.path not in (
                "/api/pve", "/api/desk", "/api/worker", "/api/share", "/api/pull", "/api/pvp", "/api/pause-pvp", "/api/pk", "/api/compare", "/api/rollback", "/api/archive", "/api/start", "/api/stop", "/api/pause", "/api/challenge", "/api/continue", "/api/adjust", "/api/skip"):
            return self.reply(400, {})
        try:
            size = int(self.headers.get("Content-Length", "0"))
            rpc = self.path=="/api/worker"
            if rpc and (not self.headers.get("X-MG-Target") or not getattr(self.server,"worker",None)):
                return self.reply(403, {"error":"仅允许已认证调度器"})
            if not 0 < size <= ((34 << 20) if rpc else 16384):
                raise ValueError("请求长度有误")
            raw = self.rfile.read(size)
            data = json.loads(raw)
            if not isinstance(data,dict):
                raise ValueError("请求格式错误")
            if rpc:
                return self.reply(200, self.server.worker.call(data))
            if self.path=="/api/pve":
                if not self.headers.get("X-MG-Target") and not self.local_access():
                    return self.reply(403,{"error":"仅限本机"})
                return self.reply(200,pve_api.post(self.server,data,self.headers.get("X-MG-Target")))
            if self.path=="/api/desk":
                return self.desk(data)
            node = self.headers.get("X-MG-Node")
            target = self.headers.get("X-MG-Target")
            if self.path in ("/api/share", "/api/pull"):
                key = data.get("id") if isinstance(data,dict) else None
                if not isinstance(key,str) or not library.CODE.fullmatch(key):
                    raise ValueError("请选择已归档模型")
                center = self.server.center
                if self.path == "/api/share":
                    if not target or not self.server.share_archives:
                        raise ValueError("来源节点未启用 --share-archives")
                    return self.reply(200, cluster.pack(center.root, key))
                if target or not node:
                    raise ValueError("请选择远程来源")
                code, bundle = cluster.forward(self.server.peers, node, "/api/share", raw)
                if code != 200:
                    return self.reply(code, bundle)
                with center.lock:
                    message = cluster.receive(center.root, key, bundle)
                return self.reply(200, {"message":message})
            if node is not None:
                return self.reply(*cluster.forward(getattr(self.server, "peers", {}), node, self.path, raw))
            self.server.center.control(self.path.split("/")[-1], data)
        except (ValueError, OSError, BadZipFile, KeyError, TypeError, IndexError) as exc:
            return self.reply(409, {"error": str(exc)})
        self.reply(200, {"ok": True})

    def log_message(self, *args):
        pass


class WorkerHandler(Handler):
    """Reverse tunnels must never expose the local-access management listener."""
    def do_GET(self):
        self.reply(404, {})

    def do_POST(self):
        if self.path != "/api/worker":
            return self.reply(404, {})
        super().do_POST()


class TrainingServer(ThreadingHTTPServer):
    # Deadline handling and hand-off continue without any connected browser.
    def service_actions(self):
        self.center.service()


def main():
    cli = argparse.ArgumentParser()
    cli.add_argument("--port", type=int, default=3100)
    cli.add_argument("--local-access", action="store_true", help="仅允许同源回环客户端免口令访问")
    cli.add_argument("--root", type=Path, default=BASE / "runs" / "center")
    cli.add_argument("--keep-awake",action="store_true",help="macOS 训练期间防止空闲睡眠")
    cli.add_argument("--name", default="host", help="训练节点名称")
    cli.add_argument("--share-archives", action="store_true", help="允许已认证的管理机读取归档")
    cli.add_argument("--token-file",type=Path,help="权限为 600 的节点口令文件")
    cli.add_argument("--coordinator", action="store_true", help="运行持久全局调度")
    cli.add_argument("--hub", help="转发调度请求给指定节点")
    cli.add_argument("--worker", action="store_true", help="允许持有节点密钥的调度器分配任务与复制训练数据")
    cli.add_argument("--worker-port",type=int,help="为反向隧道提供独立的仅认证工作端口")
    cli.add_argument("--nodes", type=Path, help="统一调度用的节点配置文件")
    cli.add_argument("--arena-ssh", help="远程训练场的 SSH 主机别名")
    cli.add_argument("--arena-dir", default="mcagent", help="训练场主机上的项目路径")
    args = cli.parse_args()
    if args.arena_ssh is not None and (not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}",args.arena_ssh)
            or not re.fullmatch(r"/?[a-zA-Z0-9_][a-zA-Z0-9_./-]*",args.arena_dir)
            or ".." in args.arena_dir.split("/")):
        cli.error("请指定有效的训练场 SSH 别名和路径")
    try:
        peers = cluster.load(args.nodes, args.name, args.port)
    except (OSError, ValueError) as exc:
        cli.error(str(exc))
    if args.token_file and args.token_file.stat().st_mode & 0o077:
        cli.error("节点口令文件需设为 600")
    fixed = args.token_file.read_text().strip() if args.token_file else os.environ.get("MG_CENTER_TOKEN")
    token = fixed or secrets.token_urlsafe(24)
    if len(token) < 16 or not token.isascii() or not token.isprintable() or token.strip() != token:
        cli.error("MG_CENTER_TOKEN 请使用至少 16 个可打印 ASCII 字符，首尾不含空格")
    if args.hub and (args.hub not in peers or args.coordinator):
        cli.error("请指定已连接的调度节点")
    if (args.worker or args.coordinator or args.worker_port) and not fixed:
        cli.error("全局调度需要固定的 MG_CENTER_TOKEN")
    game = json.loads(subprocess.check_output(["node", str(BASE / "endpoint.mjs")], text=True))
    if args.keep_awake and sys.platform!="darwin":
        cli.error("--keep-awake 仅适用于 macOS")
    center = Center(args.root.resolve(), game=game, name=args.name, arena=args.arena_ssh, arena_dir=args.arena_dir)
    center.keep_awake=args.keep_awake
    center.exclusive()
    center.monitor.start()
    if center.scheduler.p.get("state")=="interrupted":
        center.scheduler.persist()
    with TrainingServer(("127.0.0.1", args.port), Handler) as http:
        http.center, http.token = center, token
        http.local_access = args.local_access
        http.peers = peers
        http.hub = args.hub
        http.director = None
        http.worker = Worker(center,fabric_ready) if args.worker or args.coordinator or args.worker_port else None
        private = None
        if args.worker_port:
            private = ThreadingHTTPServer(("127.0.0.1",args.worker_port), WorkerHandler)
            private.worker,private.center,private.token = http.worker,center,token
            Thread(target=private.serve_forever,daemon=True).start()
        if args.coordinator:
            targets = {args.name:dict(port=args.port,token=token), **peers}
            http.director = Director(center.root,args.name,targets,args.nodes)
            http.director.start()
        http.share_archives = args.share_archives
        http.daemon_threads = False
        print(f"MG Training Center http://127.0.0.1:{http.server_port}", flush=True)
        if args.local_access:
            print("仅本机同源免口令", flush=True)
        elif not fixed:
            print("本次口令", token, flush=True)
        signal.signal(signal.SIGTERM, signal.default_int_handler)
        try:
            http.serve_forever()
        except KeyboardInterrupt:
            pass
        if http.director:
            http.director.stop.set()
            http.director.wake.set()
        if private:
            private.shutdown()
            private.server_close()
    center.shutdown()


if __name__ == "__main__":
    main()
