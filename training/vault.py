"""Content-addressed replicas of training artifacts. Never extract a remote pathname."""

import base64
import hashlib
import json
import re
import shutil
from threading import Lock

import cluster
import library
from schedule import save

RUN = r"[0-9]{16,20}-[0-9a-f]{8}"
WEIGHTS = {"best.zip", "checkpoint.zip", "graduate.zip", "candidate.onnx", "candidate.json"}
RECORDS = {
    "run.json",
    "status.json",
    "report.json",
    "result.json",
    "console.log",
    "runs.jsonl",
    "episodes.csv",
    "exam.json",
    "exam.jsonl",
    "benchmarks.jsonl",
    "academy.json",
    "league.json",
}
TOP = {"matches.jsonl", "league.json", "compare.json", "pvp.json", "plan.json", "challenges/scores.json"}
CHUNK = 768 * 1024
PAGE = 300


def group(key):
    if key in TOP or re.fullmatch(r"reports/[0-9a-f]{16}\.json", key):
        return "logs"
    folder, _, name = key.rpartition("/")
    if (
        folder.startswith("library/")
        and library.CODE.fullmatch(folder[8:])
        and name in cluster.FILES | {"meta.json"}
    ):
        return "models"
    if re.fullmatch(r"lab/[a-f0-9]{24}/report\.json", key):
        return "logs"
    if re.fullmatch(r"lab/[a-f0-9]{24}/" + RUN, folder) and name in {
        "samples.jsonl",
        "console.log",
        "verified.json",
        "run.json",
    }:
        return "logs"
    if re.fullmatch(f"(?:pvp/)?{RUN}", folder):
        if name in WEIGHTS:
            return "models"
        if name in RECORDS:
            return "logs"
    raise ValueError("不支持该训练文件")


def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as f:
        for data in iter(lambda: f.read(CHUNK), b""):
            h.update(data)
    return h.hexdigest()


def identifier(value):
    if not isinstance(value, str) or not re.fullmatch("[0-9a-f]{64}", value):
        raise ValueError("无效的文件摘要")
    return value


class Vault:
    def __init__(self, root, name):
        self.root, self.name = root, name
        self.base = root / "vault"
        self.base.mkdir(mode=0o700, exist_ok=True)
        self.lock = Lock()
        self.index = self.base / "index.json"
        self.rows = json.loads(self.index.read_text()) if self.index.exists() else {}
        self.cache = {}

    def local(self, key):
        group(key)
        p = self.root / key
        if any(
            part.is_symlink()
            for part in (p, *p.parents)
            if part != self.root and self.root in part.parents
        ):
            raise ValueError("训练数据不能包含链接")
        return p

    def scan(self, archive=None):
        patterns = (
            ("library/" + archive + "/*",)
            if archive
            else (
                "lab/*/report.json",
                "lab/*/*/*",
                "*",
                "reports/*",
                "challenges/scores.json",
                "[0-9]*/*",
                "pvp/*/*",
                "library/*/*/*",
            )
        )
        for pattern in patterns:
            for p in self.root.glob(pattern):
                key = p.relative_to(self.root).as_posix()
                try:
                    group(key)
                except ValueError:
                    continue
                if not self.local(key).is_file():
                    continue
                st = p.stat()
                stamp = (st.st_ino, st.st_size, st.st_mtime_ns)
                old = self.cache.get(key)
                if not old or old[0] != stamp:
                    sha = digest(p)
                    new = p.stat()
                    if stamp != (new.st_ino, new.st_size, new.st_mtime_ns):
                        raise ValueError("数据更新中，下一轮重试")
                    self.cache[key] = stamp, sha
                yield dict(
                    origin=self.name,
                    key=key,
                    sha=self.cache[key][1],
                    size=st.st_size,
                    time=st.st_mtime_ns,
                )

    def path(self, row, replica):
        sha = identifier(row["sha"])
        key = row["key"]
        group(key)
        if replica:
            if self.rows.get(row["origin"] + "/" + key) != row:
                raise ValueError("副本已更新，请重试")
            return self.base / sha
        if row["origin"] != self.name:
            raise ValueError("来源不匹配")
        return self.local(key)

    def call(self, d):
        with self.lock:
            return self._call(d)

    def _call(self, d):
        op = d["op"]
        if op in ("inventory", "replicas"):
            rows = sorted(
                self.scan() if op == "inventory" else self.rows.values(),
                key=lambda r: (r["origin"], r["key"]),
            )
            i = d.get("offset", 0)
            return dict(rows=rows[i : i + PAGE], total=len(rows))
        if op == "read":
            r = d["row"]
            p = self.path(r, d["replica"])
            with p.open("rb") as f:
                f.seek(d["offset"])
                # A log may have grown since the source manifest was produced.
                limit = max(0, min(CHUNK, r["size"] - d["offset"]))
                return dict(data=base64.b64encode(f.read(limit)).decode())
        if op == "tail":
            r = self.rows[d["id"]]
            if group(r["key"]) != "logs":
                raise ValueError("仅可查看日志")
            with self.path(r, True).open("rb") as f:
                f.seek(max(0, r["size"] - 24000))
                return dict(text=f.read(24000).decode(errors="replace"))
        if op == "offset":
            result = {}
            for sha in d["hashes"]:
                blob = self.base / identifier(sha)
                tmp = blob.with_suffix(".part")
                result[sha] = (
                    -1
                    if blob.is_file() and digest(blob) == sha
                    else tmp.stat().st_size
                    if tmp.exists()
                    else 0
                )
            return result
        if op == "write":
            sha = identifier(d["sha"])
            blob = self.base / sha
            tmp = blob.with_suffix(".part")
            data = base64.b64decode(d["data"], validate=True)
            if len(data) > CHUNK or shutil.disk_usage(self.base).free < (2 << 30):
                raise ValueError("分片过大或存储空间低于 2 GiB")
            with tmp.open("ab") as f:
                if f.tell() != d["offset"]:
                    raise ValueError("断点已变化，等待重新同步")
                f.write(data)
            if d["last"]:
                if digest(tmp) != sha:
                    tmp.unlink()
                    raise ValueError("数据更新或校验失败，将重新传输")
                tmp.replace(blob)
            return {}
        if op == "publish":
            updated = dict(self.rows)
            for r in d["rows"]:
                group(r["key"])
                blob = self.base / identifier(r["sha"])
                if not cluster.NAME.fullmatch(r["origin"]) or blob.stat().st_size != r["size"]:
                    raise ValueError("文件未完整接收")
                key = r["origin"] + "/" + r["key"]
                old = updated.get(key)
                if (
                    old
                    and old["sha"] != r["sha"]
                    and (old["time"] >= r["time"] or r["key"].startswith("library/"))
                ):
                    raise ValueError("存储版本冲突，已保留旧文件")
                updated[key] = r
            if updated != self.rows:
                save(self.index, updated)
                self.rows = updated
            return {}
        if op == "restore":
            origin, key = d["origin"], d["id"]
            if not library.CODE.fullmatch(key):
                raise ValueError("无效模型")
            prefix = origin + "/library/" + key + "/"

            def blob(name):
                return self.path(self.rows[prefix + name], True)

            meta = json.loads(blob("meta.json").read_bytes())
            if not set(meta["files"]) <= cluster.FILES:
                raise ValueError("不支持的模型文件")
            content = {f: blob(f) for f in meta["files"]}
            cluster.receive(self.root, key, dict(meta=meta, content=content), local_files=True)
            return {}
        raise ValueError("不支持的存储操作")


def inventory(call, name, replica):
    rows = []
    while True:
        part = call(name, "replicas" if replica else "inventory", offset=len(rows))
        rows.extend(part["rows"])
        if len(rows) >= part["total"] or not part["rows"]:
            return rows


def transfer(call, src, dst, rows, replica, progress):
    """Resume from verified objects and byte offsets; publish only after verification."""
    unique = {r["sha"]: r for r in rows}
    hashes = list(unique)
    total = sum(r["size"] for r in unique.values())
    done = sent = 0
    progress(0, total, 0)
    for i in range(0, len(hashes), PAGE):
        offsets = call(dst, "offset", hashes=hashes[i : i + PAGE])
        for sha, pos in offsets.items():
            r = unique[sha]
            if pos < 0:
                done += r["size"]
                continue
            done += pos
            while True:
                data = (
                    ""
                    if pos >= r["size"]
                    else call(src, "read", row=r, replica=replica, offset=pos)["data"]
                )
                size = len(base64.b64decode(data))
                last = pos + size >= r["size"] or not size
                call(dst, "write", sha=sha, offset=pos, data=data, last=last)
                pos += size
                done += size
                sent += size
                progress(done, total, sent)
                if last:
                    break
    for i in range(0, len(rows), PAGE):
        call(dst, "publish", rows=rows[i : i + PAGE])
    progress(total, total, sent)
