"""Persistent coordinator. Only its dispatch thread assigns work; storage runs independently."""

from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
import json
import secrets
import threading
import time

import cluster
import experiments
import library
import vault
from schedule import save
from worker import PVP, VERSIONS


def number(value, low, high):
    if type(value) != int or not low <= value <= high:
        raise ValueError(f"请输入 {low} 至 {high} 的整数")
    return value


def policy():
    return dict(
        compute=True,
        arena=True,
        storage=True,
        automatic=True,
        mode="available",
        cpu=90,
        reserve=2,
        profile="normal",
        drain=False,
    )


def eligible(p, h, automatic):
    if (
        p.get("cooldown", 0) > time.time()
        or p["drain"]
        or not p["compute"]
        or not h
        or (automatic and not p["automatic"])
    ):
        return False
    if p["mode"] == "night" and 7 <= time.localtime().tm_hour < 22:
        return False
    return (
        h.get("cpu", 100) < p["cpu"]
        and h.get("ramTotal", 0) - h.get("ramUsed", 0) >= p["reserve"] * 2**30
        and h.get("diskFree", 0) > 2 * 2**30
    )


def pick(task, policies, info, reserved):
    choices = []
    for name, item in info.items():
        h = item.get("host")
        p = policies[name]
        fixed = task["strategy"] == "manual"
        if not experiments.compatible(task.get("recipe"), name, item):
            continue
        if fixed and name != task["prefer"]:
            continue
        if item.get("busy", True) or not eligible(p, h, not fixed and name != task["prefer"]):
            continue
        arena = None
        if task["mode"] == "fabric":
            arenas = [item.get("arena"), name if item.get("local") else None]
            arena = next(
                (
                    a
                    for a in arenas
                    if a
                    and a not in reserved
                    and policies.get(a, {}).get("arena")
                    and task["arena"] in ("auto", a)
                ),
                None,
            )
            if not arena:
                continue
        score = (100 - h["cpu"]) * h.get("cores", 1)
        choices.append((name == task["prefer"], score, name, arena))
    return max(choices)[2:] if choices else None


class Director:
    def __init__(self, root, name, peers, config=None):
        self.config = config
        self.name = name
        self.peers = peers
        self.file = root / "director.json"
        self.lock = threading.RLock()
        self.stop = threading.Event()
        self.wake = threading.Event()
        self.cache = {}
        self.last = {}
        self.logs = []
        self.pressure = {}
        self.progress = {}
        self.error = ""
        self.data = (
            json.loads(self.file.read_text())
            if self.file.exists()
            else dict(
                devices={}, tasks=[], events=[], storage=dict(models=name, logs=name, backup=""), moves=[]
            )
        )
        known = bool(self.data["devices"])
        for n in peers:
            default = (
                policy()
                if not known
                else dict(policy(), compute=False, arena=False, storage=False, automatic=False)
            )
            self.data["devices"].setdefault(n, default)
        self.persist()

    def persist(self):
        save(self.file, self.data)

    def note(self, msg):
        events = self.data["events"]
        events.append(dict(time=time.time(), message=msg))
        del events[:-250]

    def call(self, name, op, **args):
        if name not in self.peers:
            raise ValueError(f"节点 {name} 未连接")
        code, reply = cluster.forward(
            self.peers,
            name,
            "/api/worker",
            json.dumps(dict(op=op, **args)).encode(),
            timeout=5 if op == "info" else 45,
        )
        if code != 200:
            raise ValueError(name + " · " + reply.get("error", "节点响应异常"))
        return reply

    def view(self):
        with self.lock:
            view = deepcopy(
                dict(
                    **self.data,
                    coordinator=self.name,
                    nodes=self.cache,
                    progress=self.progress,
                    logs=self.logs,
                    error=self.error,
                    last=self.last,
                )
            )
            experiments.view(self, view)
            for item in view["nodes"].values():
                item.pop("slot", None)
            for task in view["tasks"]:
                task.pop("token", None)
                task.pop("result", None)
            return view

    def action(self, d):
        op = d["action"]
        if op in experiments.ACTIONS:
            return experiments.action(self, d)
        if op == "tail":
            if d["id"] not in {r["id"] for r in self.logs}:
                raise ValueError("日志列表已变化")
            return self.call(self.data["storage"]["logs"], "tail", id=d["id"])
        with self.lock:
            devices = self.data["devices"]
            name = d.get("name")
            if op in ("add", "resume", "move") and experiments.active(self):
                raise ValueError("请先完成或停止性能测试，再安排正式任务")
            if op in ("policy", "release", "enable"):
                if name not in devices:
                    raise ValueError("未知设备")
                p = devices[name]
                if op == "policy":
                    q = d["policy"]
                    if q["mode"] not in ("office", "available", "night") or q["profile"] not in (
                        "eco",
                        "normal",
                        "high",
                        "fast",
                    ):
                        raise ValueError("设备模式无效")
                    for f in ("compute", "automatic", "storage", "arena"):
                        if type(q[f]) != bool:
                            raise ValueError("角色无效")
                    if not q["storage"] and (
                        name in self.data["storage"].values()
                        or any(
                            t.get("store") == name and t["state"] not in ("finished", "cancelled")
                            for t in self.data["tasks"]
                        )
                        or any(
                            m["dst"] == name and m["state"] not in ("done", "cancelled")
                            for m in self.data["moves"]
                        )
                    ):
                        raise ValueError("请先迁移该设备的存储职责")
                    p.update(
                        cpu=number(q["cpu"], 10, 100),
                        reserve=number(q["reserve"], 1, 1024),
                        **{
                            k: q[k]
                            for k in ("compute", "automatic", "arena", "storage", "mode", "profile")
                        },
                    )
                else:
                    p["drain"] = op == "release"
                    p.pop("cooldown", None)
                    if p["drain"]:
                        for t in self.data["tasks"]:
                            if (
                                t.get("owner") == name
                                and t["state"] in ("running", "starting")
                                and not t.get("intent")
                            ):
                                t.update(intent="move", strategy="auto", prefer="", arena="auto")
                            elif t["state"] == "queued" and t["prefer"] == name:
                                t.update(strategy="auto", prefer="", arena="auto")
                self.note(
                    name
                    + " · "
                    + {"release": "释放全局任务", "enable": "恢复接单", "policy": "设备策略已更新"}[op]
                )
            elif op == "add":
                v = d["version"]
                src, key = d["origin"], d["key"]
                if v not in VERSIONS or d["strategy"] not in ("auto", "prefer", "manual"):
                    raise ValueError("调度配置有误")
                if key == "new":
                    if v == PVP:
                        raise ValueError("PvP 必须指定起点")
                elif (
                    src not in devices
                    or not library.CODE.fullmatch(key)
                    or key.split("/")[0] not in (("V5.5", PVP) if v == PVP else (v,))
                ):
                    raise ValueError("请选择同版本的可信档案")
                value = number(d["value"], 512 if v == PVP else 1, 10_000_000)
                pref = "" if d["strategy"] == "auto" else d["prefer"]
                if d["strategy"] != "auto" and pref not in devices:
                    raise ValueError("请选择计算设备")
                if d["mode"] not in ("sim", "fabric") or v == PVP and d["mode"] != "sim":
                    raise ValueError("PvP 仅支持模拟")
                if d["arena"] != "auto" and d["arena"] not in devices:
                    raise ValueError("未知训练场")
                if d["store"] and not devices[d["store"]]["storage"]:
                    raise ValueError("存储设备未启用")
                recipe = next(
                    (r for r in self.data.get("recipes", []) if r["id"] == d.get("recipe")), None
                )
                if d.get("recipe") and (not recipe or recipe["version"] != v):
                    raise ValueError("模型配置与模板不符")
                if (
                    recipe
                    and d["strategy"] == "manual"
                    and not experiments.compatible(recipe["config"], pref, self.cache.get(pref, {}))
                ):
                    raise ValueError("所选设备不支持此计算后端")
                if recipe and d["mode"] == "fabric" and recipe["config"]["workers"] > 4:
                    raise ValueError("实战最多使用 4 个并行环境")
                task = dict(
                    label=recipe["label"] if recipe else "",
                    recipe=recipe["config"] if recipe else None,
                    id=secrets.token_hex(6),
                    version=v,
                    origin=src,
                    key=key,
                    value=value,
                    done=0,
                    prefer=pref,
                    strategy=d["strategy"],
                    mode=d["mode"],
                    arena=d["arena"],
                    store=d["store"],
                    state="queued",
                    message="等待分配",
                    created=time.time(),
                )
                self.data["tasks"].append(task)
                self.note(v + " · 加入队列 " + task["id"])
            elif op in ("pause", "resume", "move", "cancel"):
                t = next((t for t in self.data["tasks"] if t["id"] == d["id"]), None)
                if not t or t["state"] in ("finished", "cancelled", "saving", "ack"):
                    raise ValueError("任务状态已变化")
                if op == "resume":
                    if t["state"] not in ("paused", "failed") or t["done"] >= t["value"]:
                        raise ValueError("仅可恢复已暂停或失败的任务")
                    t.update(state="queued", message="重新排队")
                else:
                    if op == "move":
                        if name not in devices or name == t.get("owner") or t["done"] >= t["value"]:
                            raise ValueError("请选择其他节点")
                        t.update(prefer=name, strategy="manual", arena="auto")
                    if t.get("owner"):
                        t.update(intent=op)
                    else:
                        t.update(
                            state={"move": "queued", "pause": "paused", "cancel": "cancelled"}[op],
                            message="",
                        )
                self.note(
                    t["id"]
                    + " · "
                    + {
                        "move": "迁往 " + str(name),
                        "pause": "请求暂停",
                        "resume": "恢复",
                        "cancel": "取消",
                    }[op]
                )
            elif op == "unpin":
                t = next((t for t in self.data["tasks"] if t["id"] == d["id"]), None)
                if not t or t["state"] != "saving":
                    raise ValueError("保存状态已变化")
                t["store"] = ""
                self.note(t["id"] + " · 改用主存储")
            elif op == "sync":
                self.wake.set()
            elif op == "moveData":
                kind = d["kind"]
                if kind not in ("logs", "models", "backup") or (not name and kind != "backup"):
                    raise ValueError("存储类别错误")
                if name and not devices[name]["storage"]:
                    raise ValueError("未启用存储角色")
                if any(m["state"] in ("queued", "copying", "error") for m in self.data["moves"]):
                    raise ValueError("请先处理上一次迁移")
                src = self.data["storage"][kind]
                if kind == "backup" and name == self.data["storage"]["models"]:
                    raise ValueError("备份应与主模型存储分开")
                if src == name:
                    raise ValueError("目标与原位置相同")
                self.data["moves"].append(dict(kind=kind, src=src, dst=name, state="queued"))
                self.wake.set()
            elif op in ("retry", "abandon"):
                m = self.data["moves"][-1]
                if m["state"] != "error":
                    raise ValueError("没有失败的迁移")
                m.update(state="queued" if op == "retry" else "cancelled", error="")
                self.wake.set()
            elif op == "copy":
                if any(m["state"] in ("queued", "copying", "error") for m in self.data["moves"]):
                    raise ValueError("请先处理上一次传输")
                if (
                    d["origin"] not in devices
                    or d["origin"] == name
                    or not devices[name]["storage"]
                    or not library.CODE.fullmatch(d["key"])
                ):
                    raise ValueError("请选择目标和档案")
                self.data["moves"].append(
                    dict(kind="archive", src=d["origin"], dst=name, key=d["key"], state="queued")
                )
                self.wake.set()
            else:
                raise ValueError("未知请求")
            self.persist()
            return dict(ok=True)

    def copy(self, src, dst, key):
        if key != "new" and src != dst:
            rows = self.call(src, "archiveRows", id=key)["rows"]
            vault.transfer(self.call, src, dst, rows, False, lambda *_: None)
            self.call(dst, "restore", origin=src, id=key)

    def info(self, n):
        try:
            result = self.call(n, "info")
            if result["name"] == n:
                return result
            raise ValueError("节点身份不符")
        except (OSError, ValueError) as e:
            return dict(error=str(e))

    def rebalance(self, t, info, reserved):
        """Require sustained pressure, a free alternative and a cooldown before return."""
        owner = t["owner"]
        p = self.data["devices"][owner]
        h = info.get(owner, {}).get("host")
        if t.get("intent") or t["strategy"] == "manual" or not h:
            self.pressure.pop(owner, None)
            return
        now = time.time()
        if eligible(p, h, False):
            self.pressure.pop(owner, None)
            return
        since = self.pressure.setdefault(owner, now)
        if now - since < 120:
            return
        candidates = {n: r for n, r in info.items() if n != owner}
        if not pick(t, self.data["devices"], candidates, reserved - {t.get("site")}):
            return
        p["cooldown"] = now + 600
        t["intent"] = "move"
        self.pressure.pop(owner, None)
        self.note(owner + " · 资源持续不足，保存并转移 " + t["id"])
        self.persist()

    def dispatch(self):
        if self.config:
            # Only additions are hot-loaded. Never change a running job's peer identity.
            try:
                incoming = cluster.load(self.config, self.name, self.peers[self.name]["port"])
            except (OSError, ValueError) as exc:
                self.error = "沿用已验证的节点配置 · " + str(exc)
                incoming = {}
            with self.lock:
                for name, peer in incoming.items():
                    if name not in self.peers:
                        self.peers = {**self.peers, name: peer}
                        self.data["devices"][name] = dict(
                            policy(), compute=False, arena=False, storage=False, automatic=False
                        )
                        self.note(name + " · 已登记，请确认角色")
                        self.persist()
        with ThreadPoolExecutor(max_workers=6) as pool:
            info = dict(zip(self.peers, pool.map(self.info, self.peers)))
        with self.lock:
            self.cache = info
            experiments.reconcile(self, info)
            tasks = list(self.data["tasks"])
            reserved = {t.get("site") for t in tasks if t.get("owner")}
            for task in tasks:
                if task.get("owner"):
                    info.setdefault(task["owner"], {})["busy"] = True
        for t in tasks:
            if self.stop.is_set():
                return
            with self.lock:
                state = t["state"]
                if state not in ("queued", "starting", "running", "saving", "ack"):
                    continue
                before = deepcopy(t)
                if state == "running":
                    self.rebalance(t, info, reserved)
                if state == "queued":
                    choice = pick(t, self.data["devices"], info, reserved)
                    if not choice:
                        t.update(message="等待可用算力或训练场")
                        continue
                    owner, site = choice
                    p = self.data["devices"][owner]
                    t.update(
                        state="starting",
                        owner=owner,
                        site=site,
                        token=secrets.token_hex(12),
                        profile="eco" if p["mode"] == "office" else p["profile"],
                        message="准备档案",
                    )
                    reserved.add(site)
                    self.persist()
                owner = t["owner"]
                info.setdefault(owner, {})["busy"] = True
                snapshot = deepcopy(t)
            try:
                updates = self.advance(snapshot, info[owner])
                with self.lock:
                    t.update(updates)
                    if t["state"] == "released":
                        result = t.pop("result")
                        self.pressure.pop(owner, None)
                        if t.get("store") and result.get("runs"):
                            t.setdefault("history", []).extend([owner + "/" + r for r in result["runs"]])
                        intent = t.pop("intent", "")
                        final = result["state"]
                        if intent == "cancel":
                            final = "cancelled"
                        elif final != "failed" and (t["done"] >= t["value"] or final == "finished"):
                            final = "finished"
                        elif final == "paused" and intent == "move":
                            final = "queued"
                        for field in ("owner", "token", "site", "live", "sent", "run"):
                            t.pop(field, None)
                        t.update(state=final, message=result.get("error") or "")
                        self.wake.set()
                    if before["state"] != t["state"]:
                        self.note(t["version"] + " · " + owner + " · " + t["id"] + " · " + t["state"])
            except (ValueError, OSError, KeyError) as e:
                with self.lock:
                    t["message"] = str(e)
            with self.lock:
                if before != t:
                    self.persist()

    def advance(self, t, info):
        owner, token = t["owner"], t["token"]
        state = t["state"]
        if state == "starting" and not t.get("sent"):
            if t.get("intent"):
                return dict(state="released", result=dict(state="paused"))
            try:
                self.copy(t["origin"], owner, t["key"])
            except ValueError as e:
                return dict(state="released", result=dict(state="failed", error=str(e)))
            with self.lock:
                live = next(x for x in self.data["tasks"] if x["id"] == t["id"])
                if live.get("intent"):
                    return dict(state="released", result=dict(state="paused"))
                live.update(sent=True)
                self.persist()
            result = self.call(
                owner,
                "launch",
                token=token,
                source=t["key"],
                version=t["version"],
                mode=t["mode"],
                value=t["value"] - t["done"],
                arena=t["site"],
                profile=t["profile"],
                recipe=t.get("recipe"),
                label=t.get("label", ""),
            )
        elif state in ("running", "starting"):
            if info.get("error"):
                raise ValueError("失联，保留任务归属等待节点确认")
            if info.get("slot") != token:
                if state == "starting":
                    return dict(
                        state="released", result=dict(state="failed", error="节点没有接单，请核对后重试")
                    )
                raise ValueError("归属不一致，已阻止重复启动")
            result = self.call(owner, "halt" if t.get("intent") else "status", token=token)
        elif state == "saving":
            result = t["result"]
            key = result["key"]
            store = self.data["storage"]["models"]
            self.copy(owner, store, key)
            if t["store"] and t["store"] != store:
                self.copy(owner, t["store"], key)
            return dict(
                state="ack", key=key, origin=store, done=t["done"] + result["done"], message="已校验断点"
            )
        else:
            self.call(owner, "ack", token=token)
            return dict(state="released")
        if result["state"] == "running":
            return dict(
                state="running",
                live=result["done"],
                run=result.get("run"),
                message="等待保存断点" if t.get("intent") else "执行中",
            )
        return dict(state="saving", result=result, live=0, message="正在集中归档")

    def replicate(self, src, dst, rows, replica=False):
        def progress(done, total, sent):
            self.progress = dict(src=src, dst=dst, done=done, total=total, sent=sent, files=len(rows))

        vault.transfer(self.call, src, dst, rows, replica, progress)
        if dst == self.data["storage"]["models"] or replica:
            for row in rows:
                key = row["key"]
                if key.startswith("library/") and key.endswith("/meta.json"):
                    self.call(dst, "restore", origin=row["origin"], id=key[8:-10])

    def migrate(self, m):
        kind, dst = m["kind"], m["dst"]
        if kind == "archive":
            self.copy(m["src"], dst, m["key"])
            return
        store = self.data["storage"]
        rows = []
        if dst:
            kinds = ("models",) if kind == "backup" else (kind,)
            for category in kinds:
                src = store[category]
                if src != dst:
                    rows = vault.inventory(self.call, src, True)
                    self.replicate(src, dst, [r for r in rows if vault.group(r["key"]) == category], True)
        with self.lock:
            if kind == "models":
                if store["backup"] == dst:
                    store["backup"] = store["models"]
                copied = {
                    r["key"][8:-10]
                    for r in rows
                    if r["key"].startswith("library/") and r["key"].endswith("/meta.json")
                }
                for task in self.data["tasks"]:
                    if task["origin"] == store["models"] and task["key"] in copied:
                        task["origin"] = dst
            store[kind] = dst

    def sync(self):
        with self.lock:
            moves = [m for m in self.data["moves"] if m["state"] in ("queued", "copying")]
        for m in moves:
            with self.lock:
                m["state"] = "copying"
                self.persist()
            try:
                self.migrate(m)
                with self.lock:
                    m.update(state="done", error="")
                    self.note("已校验并完成传输 · " + m["kind"] + " → " + (m["dst"] or "停用"))
                    self.persist()
            except Exception as e:
                with self.lock:
                    m.update(state="error", error=str(e))
                    self.note("传输失败 · " + str(e))
                    self.persist()
        with self.lock:
            pinned = {}
            for task in self.data["tasks"]:
                if not task["store"]:
                    continue
                for directory in task.get("history", []):
                    pinned[directory] = task["store"]
                if task.get("run") and task.get("owner"):
                    prefix = "pvp/" if task["version"] == PVP else ""
                    pinned[task["owner"] + "/" + prefix + task["run"]] = task["store"]
            store = self.data["storage"].copy()
        errors = []
        for src in self.peers:
            if not any(self.data["devices"][src][k] for k in ("compute", "arena", "storage")):
                continue
            if self.stop.is_set():
                return
            try:
                rows = vault.inventory(self.call, src, False)
                groups = {}
                for row in rows:
                    kind = vault.group(row["key"])
                    destinations = {store[kind]}
                    if kind == "models" and store["backup"]:
                        destinations.add(store["backup"])
                    extra = pinned.get(src + "/" + row["key"].rpartition("/")[0])
                    if extra and self.data["devices"].get(extra, {}).get("storage"):
                        destinations.add(extra)
                    for dst in sorted(destinations, key=lambda n: n != store[kind]):
                        groups.setdefault(dst, []).append(row)
                for dst, items in groups.items():
                    try:
                        self.replicate(src, dst, items)
                    except Exception as exc:
                        errors.append(src + " → " + dst + " · " + str(exc))
                self.last[src] = dict(
                    time=time.time(), files=len(rows), size=sum(r["size"] for r in rows)
                )
            except Exception as e:
                errors.append(src + " · " + str(e))
        logs = vault.inventory(self.call, store["logs"], True)
        self.logs = [
            dict(id=r["origin"] + "/" + r["key"], size=r["size"], time=r["time"] / 1e9)
            for r in sorted(logs, key=lambda r: -r["time"])
            if vault.group(r["key"]) == "logs"
        ][:1500]
        self.error = "；".join(errors)
        self.progress = {}

    def run(self, storage):
        while not self.stop.is_set():
            try:
                if storage:
                    self.wake.clear()
                    self.sync()
                else:
                    self.dispatch()
            except Exception as exc:
                self.error = str(exc)
            if storage:
                self.wake.wait(180)
            else:
                self.stop.wait(4)

    def start(self):
        for storage in (True, False):
            threading.Thread(target=self.run, args=(storage,), daemon=True).start()
