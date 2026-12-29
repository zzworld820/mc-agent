"""Coordinator-side experiment requests, node-local execution and persisted reports."""

from copy import deepcopy
import secrets
import threading
import time

import factory
import selection
from lab import END

ACTIONS = ("recipe", "labStart", "pveSelect", "labStop", "labArchive")


def compatible(config, name, node):
    return not config or "backends" not in node or factory.device(config, name) in node["backends"]


def active(hub, host=None):
    return any(
        r["state"] not in END
        for group in hub.data.get("experiments", [])
        for name, r in group["hosts"].items() if host is None or name == host
    )


def view(hub, data):
    data["factory"] = dict(defaults=factory.DEFAULTS, sizes=factory.SIZES, versions=factory.VERSIONS)
    data["selection"] = selection.plan()
    data.setdefault("recipes", [])
    data.setdefault("experiments", [])
    for n, node in data["nodes"].items():
        node.pop("lab", None)


def reconcile(hub, info):
    changed = False
    for report in hub.data.get("experiments", []):
        for name, entry in report["hosts"].items():
            if entry["state"] in END:
                continue
            remote = info.get(name, {}).get("lab") or {}
            if remote.get("id") == report["id"] and entry != remote:
                report["hosts"][name] = deepcopy(remote)
                changed = True
            elif (
                remote.get("id") != report["id"]
                and time.time() - report["started"] > 60
                and info.get(name, {}).get("name") == name
            ):
                entry.update(state="interrupted", message="节点未确认本次实验，未自动重试")
                changed = True
    if changed:
        hub.persist()


def send(hub, report, name, jobs):
    try:
        reply = hub.call(name, "labBegin", token=report["id"], jobs=jobs)
    except Exception as exc:
        reply = dict(state="confirming", message=str(exc))
    with hub.lock:
        if report["hosts"][name]["state"] == "sending":
            report["hosts"][name] = reply
            hub.persist()


def action(hub, d):
    op = d["action"]
    with hub.lock:
        recipes = hub.data.setdefault("recipes", [])
        reports = hub.data.setdefault("experiments", [])
        if op == "recipe":
            recipe = factory.named(d)
            if any(r["label"] == recipe["label"] for r in recipes):
                raise ValueError("名称已使用，请另取名称以保留已有配置")
            recipe.update(id=secrets.token_hex(6))
            recipes.append(recipe)
            hub.note("已保存模型配置 · " + recipe["label"])
            hub.persist()
            return {"ok": True}
        if op in ("labStart", "pveSelect"):
            choosing = op == "pveSelect"
            if active(hub, selection.HOST if choosing else None):
                raise ValueError("已有未完成的实验")
            if choosing and set(d) != {"action"}:
                raise ValueError("选拔仅使用固定方案")
            hosts = [selection.HOST] if choosing else d["hosts"]
            if not isinstance(hosts, list) or not 1 <= len(hosts) <= 12 or len(set(hosts)) != len(hosts):
                raise ValueError("请选择可用测试设备")
            if any(
                t["state"] in ("queued", "running", "starting", "saving", "ack")
                for t in hub.data["tasks"]
            ):
                raise ValueError("请先暂停或完成全局任务")
            if choosing:
                node = hub.cache.get(selection.HOST, {})
                policy = hub.data["devices"].get(selection.HOST, {})
                if (node.get("busy", True) or not node.get("host") or not policy.get("compute")
                        or policy.get("drain") or "cuda" not in node.get("backends", [])):
                    raise ValueError("Ubuntu 需要在线、允许接单、空闲且支持 CUDA")
                return submit(hub, reports, {selection.HOST: {"mode": selection.MODE}}, choosing=True)
            recipe = next((r for r in recipes if r["id"] == d["recipe"]), None)
            if not recipe and d["recipe"]:
                raise ValueError("配置不存在")
            selected = [recipe["version"]] if recipe else d["versions"]
            if (
                not isinstance(selected, list)
                or not selected
                or len(set(selected)) != len(selected)
                or not set(selected) <= set(factory.VERSIONS)
            ):
                raise ValueError("请选择测试模板")
            common = None
            jobs = {}
            for name in hosts:
                node = hub.cache.get(name, {})
                p = hub.data["devices"].get(name, {})
                if (
                    node.get("busy", True)
                    or not p.get("compute")
                    or p.get("drain")
                    or not node.get("host")
                ):
                    raise ValueError(name + " 未就绪、已释放或正在执行其他任务")
                available = {(r["id"], r["digest"]) for r in node["library"] if r.get("digest")}
                common = available if common is None else common & available
            for name in hosts:
                jobs[name] = []
                order = ["V6.0-PvP", "V5.5", "V5.1"] if name == "mac" else ["V5.5", "V6.0-PvP", "V5.1"]
                for v in order:
                    if v not in selected:
                        continue
                    want = d.get("sources", {}).get(v, "")
                    if want == "new" and v != "V6.0-PvP":
                        key, digest = "new", ""
                    else:
                        matches = sorted(
                            (k, h) for k, h in common if k.startswith(v + "/") and (not want or want == k)
                        )
                        if not matches:
                            raise ValueError(v + " 缺少所选节点共同持有的可信档案，请先复制模型")
                        key, digest = matches[-1]
                    if recipe:
                        q = recipe["config"]
                    else:
                        q = factory.preset(name)
                    q = factory.validate(dict(q, minutes=d["minutes"], keep=d["keep"]))
                    if not compatible(q, name, hub.cache[name]):
                        raise ValueError(name + " 不支持 " + factory.device(q, name) + "，请调整计算后端")
                    jobs[name].append(
                        dict(
                            version=v,
                            key=key,
                            digest=digest,
                            config=q,
                            label=recipe["label"] if recipe else "XXL 自动摸底",
                        )
                    )
            return submit(hub, reports, jobs)
        report = next((r for r in reports if r["id"] == d["id"]), None)
        if not report or d["name"] not in report["hosts"]:
            raise ValueError("未找到实验记录")
    if op == "labStop":
        return hub.call(d["name"], "labStop", token=d["id"])
    if op == "labArchive":
        result = hub.call(d["name"], "labArchive", token=d["id"], run=d["run"])
        hub.wake.set()
        return result
    raise ValueError("未知实验操作")


def submit(hub, reports, jobs, choosing=False):
    record = dict(id=secrets.token_hex(12), started=time.time(),
                  hosts={n: dict(state="sending", message="正在下发") for n in jobs})
    if choosing:
        record["selection"] = selection.plan()
    reports.insert(0, record)
    # Never evict another machine's unfinished experiment.
    reports[20:] = [r for r in reports[20:] if any(h["state"] not in END for h in r["hosts"].values())]
    hub.note("启动 Ubuntu PvE 选拔" if choosing else "启动隔离测试 · " + ", ".join(jobs))
    hub.persist()
    for n, batch in jobs.items():
        threading.Thread(target=send, args=(hub, record, n, batch), daemon=True).start()
    return dict(ok=True, id=record["id"])
