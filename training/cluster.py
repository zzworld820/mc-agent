"""One-hop routing to explicitly configured training centers via loopback SSH forwards."""
import base64
import http.client
import library
import shutil
import tempfile
import json
import re
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,31}")
MAX_RESPONSE = 8 << 20


def load(path, local, port):
    if local == "local" or not NAME.fullmatch(local):
        raise ValueError("节点名需使用英文、数字、下划线或短横线，不能为 local")
    if not path:
        return {}
    path = Path(path)
    if not path.is_file() or path.stat().st_mode & 0o077:
        raise ValueError("节点配置包含口令，请使用 chmod 600 限制文件权限")
    peers = json.loads(path.read_text())
    if not isinstance(peers, dict) or len(peers) > 12:
        raise ValueError("最多配置 12 个训练节点")
    ports = {port}
    for name, peer in peers.items():
        if (not NAME.fullmatch(name) or name in ("local", local) or not isinstance(peer, dict)
                or set(peer) != {"port", "token"} or type(peer["port"]) != int
                or not 1024 <= peer["port"] <= 65535 or peer["port"] in ports
                or not isinstance(peer["token"], str) or not re.fullmatch(r"[!-~]{16,256}", peer["token"])):
            raise ValueError("请检查节点名、隧道端口和口令")
        ports.add(peer["port"])
    return peers


def forward(peers, name, path, body=None, *, timeout=6):
    if name not in peers:
        return 404, {"error": "未配置该训练节点"}
    peer = peers[name]
    conn = http.client.HTTPConnection("127.0.0.1", peer["port"], timeout=timeout)
    try:
        headers = {"Authorization": "Bearer " + peer["token"], "X-MG-Target": name,
                   "Content-Type": "application/json"}
        conn.request("GET" if body is None else "POST", path, body, headers)
        response = conn.getresponse()
        if response.status == 401:
            return 502, {"error": "节点认证失败，请检查节点名和口令"}
        limit = (34 << 20) if path in ("/api/share","/api/worker") else MAX_RESPONSE
        raw = response.read(limit + 1)
        if len(raw) > limit or response.status not in (200, 400, 404, 409):
            raise ValueError()
        payload = json.loads(raw)
        if not isinstance(payload, dict):
            raise ValueError()
        return response.status, payload
    except (OSError, ValueError, http.client.HTTPException):
        # Never repeat a POST whose response may have been lost.
        return 502, {"error": "节点连接异常，请检查 SSH 隧道并核对任务状态"}
    finally:
        conn.close()


def summary(center):
    with center.lock:
        center.refresh()
        p = center.scheduler.p
        row = center.describe(center.current) if center.current else {}
        job = center.job.get("action") if center.job.get("busy") else None
        monitor = getattr(center, "monitor", None)
        host = dict(monitor.local) if monitor and monitor.local else None
        sample = monitor.arena_sample() if monitor and center.arena else None
        arena_host = dict(sample) if sample else None
        telemetry = center.live_telemetry() if hasattr(center, "live_telemetry") else {}
        history = monitor.trend() if monitor and hasattr(monitor, "trend") else []
        version = row.get("version") or (p or {}).get("version") or (telemetry.get("version") if job == "lab" else None)
        phase = row.get("phase") or (telemetry.get("phase") if job == "lab" else None) or (p or {}).get("state", "idle")
        steps = row.get("steps") if row.get("steps") is not None else (telemetry.get("steps") if job == "lab" else None)
        if telemetry.get("pve"):
            job,version,phase,steps="pve","V5.5",telemetry["phase"],telemetry["steps"]
        return dict(name=center.name, online=True, active=row.get("id"), job=job,pve=telemetry.get("pve"),
                    version=version, phase=phase, backend=row.get("backend"), steps=steps,
                    rate=telemetry.get("rate"), mps=telemetry.get("mps"),
                    device=telemetry.get("device"), compute=telemetry.get("compute"),
                    arena=center.arena, resources=center.scheduler.host,
                    host=host, arenaHost=arena_host, history=history)


def _valid_host(sample):
    return (isinstance(sample, dict)
            and isinstance(sample.get("projectId"), str)
            and bool(sample["projectId"]))


def fleet(center, peers):
    def status(name):
        code, result = forward(peers, name, "/api/summary")
        if code == 200 and result.get("name") == name:
            return result
        return dict(name=name, online=False, error=result.get("error", "节点版本不兼容"))

    with ThreadPoolExecutor(max_workers=4) as pool:
        nodes = [dict(summary(center), local=True), *pool.map(status, peers)]

    arenas_map = {}
    for n in nodes:
        if not n.get("online") or not isinstance(n.get("arena"), str) or not n["arena"]:
            continue
        alias = n["arena"]
        entry = arenas_map.setdefault(alias, dict(name=alias, online=False, via=[], host=None))
        if n["name"] not in entry["via"]:
            entry["via"].append(n["name"])
        sample = n.get("arenaHost")
        if _valid_host(sample):
            entry["online"] = True
            prev_at = entry["host"].get("at") if entry["host"] else None
            cur_at = sample.get("at")
            if entry["host"] is None or (isinstance(cur_at, (int, float)) and (not isinstance(prev_at, (int, float)) or cur_at >= prev_at)):
                entry["host"] = sample
    arenas = list(arenas_map.values())

    projects = {}
    missing = 0
    for item in (*nodes, *arenas):
        if not item.get("online"):
            missing += 1
            continue
        host = item.get("host")
        if not _valid_host(host) or type(host.get("projectBytes")) is not int or host["projectBytes"] < 0:
            missing += 1
            continue
        pid = host["projectId"]
        prev = projects.get(pid)
        cur_scanned = host.get("scanned") if isinstance(host.get("scanned"), (int, float)) else 0
        prev_scanned = prev.get("scanned") if prev and isinstance(prev.get("scanned"), (int, float)) else -1
        if prev is None or cur_scanned >= prev_scanned:
            projects[pid] = host

    storage = dict(
        projectBytes=sum(h["projectBytes"] for h in projects.values()) if projects else None,
        machines=len(projects),
        complete=missing == 0 and bool(projects),
    )
    return {"nodes": nodes, "arenas": arenas, "storage": storage}


# Pull-only transfer. No inbound arbitrary file upload or archive extraction.
FILES = {"checkpoint.zip", "best.zip", "candidate.json", "candidate.onnx", "academy.json",
         "run.json", "status.json", "exam.json", "benchmarks.jsonl"}


def pack(root, key):
    path, meta = library.checked(root, key)
    if not set(meta["files"]) <= FILES or sum((path / f).stat().st_size for f in meta["files"]) > 24 << 20:
        raise ValueError("档案文件不受支持或超过 24 MiB，大档案请使用「模型与存储」分片复制")
    return dict(meta=meta, content={k: base64.b64encode((path / k).read_bytes()).decode()
                                   for k in meta["files"]})


def receive(root, key, bundle, *, local_files=False):
    meta, content = bundle.get("meta"), bundle.get("content")
    if (not isinstance(key, str) or not library.CODE.fullmatch(key) or not isinstance(meta, dict)
            or not isinstance(content, dict) or not isinstance(meta.get("files"), dict)
            or not set(content) <= FILES or set(content) != set(meta["files"])
            or "checkpoint.zip" not in content or meta.get("id") != key
            or meta.get("version") != key.split("/")[0] or type(meta.get("steps")) != int
            or type(meta.get("created")) not in (float, int)):
        raise ValueError("节点返回的档案格式有误")
    dest = root / "library" / key
    if any(p.is_symlink() for p in (dest, dest.parent, dest.parent.parent)):
        raise ValueError("档案不允许符号链接")
    if dest.exists():
        if library.checked(root, key)[1]["files"] == meta["files"]:
            return "本机已有相同档案"
        raise ValueError("禁止覆盖本机同名档案")
    if meta["version"] == "V4" and any(m["version"] == "V4" for m in library.catalog(root)):
        raise ValueError("本机已有永久基线")
    dest.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=dest.parent) as tmp:
        draft = Path(tmp) / "archive"
        draft.mkdir()
        for name, data in content.items():
            file = draft / name
            if local_files:
                shutil.copyfile(data, file)
            elif isinstance(data, str):
                file.write_bytes(base64.b64decode(data, validate=True))
            else:
                raise ValueError("档案数据有误")
            if library.digest(file) != meta["files"][name]:
                raise ValueError("档案校验失败")
        (draft / "meta.json").write_text(json.dumps(meta, allow_nan=False))
        for file in draft.iterdir():
            file.chmod(0o400)
        draft.rename(dest)
    return "已复制到管理机模型库"
