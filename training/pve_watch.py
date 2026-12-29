"""Local session controller. No game ports outside loopback, no writable training files."""
import json
import os
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import metrics
from pve_common import ARCH, BASE, END, GIB, ROOT, lock, read, write
from pve_snapshot import copy_actor

WATCH=ROOT/"watch.json"
CONTROL=ROOT/"watch-control.json"
WORLDS=("random","forest","hill","river","night","arena")
MOBS=("auto","zombie","skeleton","creeper","mixed")
CAMERAS=("follow","first","free")


def capacity():
    ram,used=metrics.memory()
    if ram-used<3*GIB or shutil.disk_usage(ROOT).free<5*GIB: raise ValueError("内存或磁盘余量不足，观摩暂不可用")
    if sys.platform=="darwin" and subprocess.check_output(["/usr/sbin/sysctl","-n","kern.memorystatus_vm_pressure_level"]).strip()!=b"1":
        raise ValueError("内存压力较高，观摩暂不可用")
    if not (BASE/"server"/"fabric.jar").exists(): raise ValueError("未安装本机 Fabric")
    with socket.socket() as s:
        # TIME_WAIT after a clean disconnect does not indicate a running server.
        s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1)
        try:
            s.bind(("127.0.0.1",25579))
            s.listen(1)
        except OSError as exc:
            raise ValueError("独立观摩端口正在使用") from exc


def command(d):
    with lock(ROOT,".watch-command"):
        action=d.get("action")
        old=read(CONTROL)
        try:
            with lock(ROOT,".watch-live"): running=False
        except BlockingIOError: running=True
        running=running or (read(WATCH).get("active") and time.time()-old.get("created",0)<5)
        if action=="stop":
            write(CONTROL,dict(old,stop=True))
            return dict(ok=True)
        if time.time()>=END: raise ValueError("观摩窗口已结束")
        if d.get("camera") not in CAMERAS: raise ValueError("视角无效")
        if action=="camera" and running:
            write(CONTROL,dict(old,camera=d["camera"]))
            return dict(ok=True)
        if (action!="start" or d.get("size") not in (*ARCH,"all") or
                d.get("mob") not in MOBS or d.get("world") not in WORLDS):
            raise ValueError("场次配置无效")
        now=time.time()
        req=dict(size=d["size"],world=d["world"],mob=d["mob"],camera=d["camera"],id=secrets.token_hex(8))
        if running:
            if old.get("stop"): raise ValueError("正在关服")
            if d["world"]!=old["world"]: raise ValueError("更换世界请先结束本场，切换模型无需退出")
            write(CONTROL,dict(old,**req))
        else:
            capacity()
            write(CONTROL,dict(req,created=now,seed=19000 if d["world"]=="arena" else 1_200_000_000+secrets.randbelow(100_000_000)))
            write(WATCH,dict(active=True,message="正在请求完整权重，准备独立观摩场"))
            with (ROOT/"watch.log").open("wb") as log:
                subprocess.Popen([sys.executable,str(BASE/"pve_watch.py")],cwd=BASE.parent,stdout=log,stderr=log,
                                 stdin=subprocess.DEVNULL,start_new_session=True)
        return dict(ok=True)


def prepare(folder):
    server=folder/"server"
    server.mkdir()
    for name in (".mg-arena","fabric.jar","eula.txt",".fabric","libraries","versions","mods"):
        src=BASE/"server"/name
        if src.is_symlink(): raise ValueError("拒绝复制符号链接")
        (shutil.copytree if src.is_dir() else shutil.copy2)(src,server/name)
    return server


def terminate(proc):
    try:
        if proc.poll() is None: proc.terminate()
        proc.wait(timeout=15)
    except subprocess.TimeoutExpired: pass
    try:
        os.killpg(proc.pid,signal.SIGTERM)
        time.sleep(.5)
        os.killpg(proc.pid,signal.SIGKILL)
    except ProcessLookupError: pass
    proc.wait(timeout=10)


def launch(folder):
    env={k:v for k,v in os.environ.items() if not k.startswith("MG_")}
    return subprocess.Popen(["node",str(BASE/"pve_live.mjs"),str(folder)],cwd=BASE.parent,
                            env=env,stdin=subprocess.DEVNULL,start_new_session=True)


def run():
    started=time.time()
    proc=None
    request=""
    state={}
    message="观摩已结束，独立场地已释放"
    with tempfile.TemporaryDirectory(prefix="mg-pve28-watch-") as name:
        folder=Path(name)
        try:
            prepare(folder)
            while time.time()<min(END,started+1200):
                d=read(CONTROL)
                if d.get("stop"): break
                if d["id"]!=request:
                    request=d["id"]
                    write(WATCH,dict(state,active=True,message="正在读取最新完整快照"))
                    actors=[]
                    for size in (ARCH if d["size"]=="all" else [d["size"]]):
                        path=folder/(size+".json")
                        meta=copy_actor(size,"snapshot",path)
                        actors.append(dict(meta,file=path.name))
                        if read(CONTROL).get("stop"): return
                    write(folder/"scene.json",dict(d,actors=actors))
                    if not proc:
                        write(WATCH,dict(active=True,message="快照已校验，正在启动独立 Fabric"))
                        proc=launch(folder)
                write(folder/"view.json",dict(camera=d["camera"]))
                state=read(folder/"state.json",state)
                if state: write(WATCH,dict(state,active=True))
                if proc.poll() is not None:
                    message=state.get("message","观摩场已退出") if not proc.returncode else state.get("error","观摩场异常退出，请检查 watch.log")
                    break
                if time.time()-state.get("at",started)>270:
                    raise TimeoutError("场地准备超时")
                time.sleep(.5)
        except Exception as e:
            message="观摩暂不可用 · "+str(e)
            print(message,flush=True)
        finally:
            if proc:
                (folder/"stop").touch()
                try: proc.wait(timeout=12)
                except subprocess.TimeoutExpired: pass
                terminate(proc)
            write(WATCH,dict(active=False,message=message,at=time.time()))


if __name__=="__main__":
    os.umask(0o077)
    os.nice(10)
    with lock(ROOT,".watch-live"): run()
