"""Only the approved December 28 run. No other queue or production archives."""
import fcntl
import json
import os
import tempfile
import time
from datetime import datetime
from pathlib import Path

BASE = Path(__file__).resolve().parent
ROOT = BASE / "runs" / "pve-20261228"
RUN = "20261228-v55-0059"
START = datetime.fromisoformat("2026-12-28T01:00:00+08:00").timestamp()
END = datetime.fromisoformat("2026-12-31T08:30:00+08:00").timestamp()
ARCH = {"XL":"MLP", "XXL":"CNN+GRU", "3XL":"CNN+LSTM"}
HOST = {"XL":"ubuntu","XXL":"ubuntu","3XL":"mac"}
SEED = {"XL":531217,"XXL":733513,"3XL":947183}
FIELDS = ("flat","hills","cover","water","complex")
MOBS = ("zombie","duo","skeleton","creeper","pack","mixed")
OFFSETS = {"XXL":0,"XL":600,"3XL":1200}
SEQ = 32
GIB = 1 << 30


def read(path, default=None):
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return {} if default is None else default


def atomic(path, writer):
    path.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
    fd,name=tempfile.mkstemp(dir=path.parent,prefix=".write-")
    try:
        with os.fdopen(fd,"wb") as f:
            writer(f)
            f.flush()
            os.fsync(f.fileno())
        os.replace(name,path)
    finally:
        Path(name).unlink(missing_ok=True)


def write(path,data):
    atomic(path, lambda f: f.write(json.dumps(data,ensure_ascii=False,allow_nan=False,separators=(",",":")).encode()))


def lock(folder, name=".lock"):
    folder.mkdir(mode=0o700,parents=True,exist_ok=True)
    handle=(folder/name).open("a")
    try:
        fcntl.flock(handle,fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        handle.close()
        raise
    return handle


def reserved(center):
    return (center.root == BASE/"runs"/"center" and
            time.time()<read(ROOT/"reserve.json").get("until",0))


def terrain(rng,steps):
    # Same progression for all policies. Independent PRNG, no coupling to gear/monster draws.
    p = min(1,max(0,(steps-100_000)/900_000))
    if rng.random() >= p:
        return "flat"
    value = rng.randrange(100)
    if value<30: return "flat"
    if value<50: return "hills"
    if value<70: return "cover"
    if value<85: return rng.choice(("water","trench"))
    return "complex"


def category(field):
    return "water" if field=="trench" else field


def round_due(size,now):
    return max(0,int((now-START-OFFSETS[size])//10800))


def slots(plan,now):
    if now>=END or now<START: return {}
    if plan["mode"]!="rotate": return plan["workers"]
    # Fixed epoch survives supervisor restarts.
    delta=(now-plan["epoch"])%6000
    size="XXL" if delta<4200 else "XL"
    return {size:plan["workers"][size]}


def settings(size,workers):
    from types import SimpleNamespace
    return SimpleNamespace(workers=workers,scenario="auto",course="adaptive",version=5,
                           backend="sim",opponent=None,tier=0,batch=512 if size=="XXL" else 256,
                           length=256,threads=2 if size=="XL" else 3)
