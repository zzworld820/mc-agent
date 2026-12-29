"""Mac-only coordinator. Fixed SSH peer and file allowlist, no browser uploads."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import uuid

from pve_common import ARCH, BASE, END, GIB, ROOT, lock, read, write

HOST = "mac" if sys.platform == "darwin" else "ubuntu"
FILES = ("latest.pt","best.pt","stages.json","speed.json","status.json","checkpoint.json",
         "archer.enabled","archer-baseline.json","power-mode.json","performance.json")
STATE = ROOT/"control.json"
PENDING = ROOT/"handoff.json"
PYTHON = BASE.parent/(".venv-combat" if HOST=="mac" else ".venv-cuda")/"bin/python"


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def wait(check, seconds=100):
    end=time.monotonic()+seconds
    while not check():
        require(time.monotonic()<end,"等待训练进程超时")
        time.sleep(.4)


def resource_check():
    import metrics
    total,used=metrics.memory()
    require(total-used>2*GIB,"目标设备内存不足")
    require(shutil.disk_usage(ROOT).free>5*GIB,"目标设备磁盘不足")
    if HOST=="ubuntu":
        gpu=metrics.gpu_metrics()
        require(gpu and gpu.get("vramPct",100)<85 and gpu.get("gpuTemp",100)<85,"请检查目标显卡")
    else:
        from pve_power import signals
        _,ac,pressure=signals()
        require(ac and not pressure,"请检查 Mac 电源和系统压力")


def plan():
    return read(ROOT/"plan.json")


def info(size):
    svc=read(ROOT/"service.json")
    require(svc.get("controlVersion")==1 and time.time()-svc["updated"]<20,"训练守护进程未就绪")
    p=plan()
    require(p["mode"]==("mac" if HOST=="mac" else "dual"),"当前调度模式不支持迁移")
    folder=ROOT/size
    return dict(owns=size in p["workers"],paused=(folder/"pause").exists(),
                job=svc["models"].get(size,{}),config=p["sampling"].get(size,{}),
                steps=read(folder/"status.json").get("steps",0))


def pause(size):
    folder=ROOT/size
    require(info(size)["owns"],"来源设备已改变")
    (folder/"pause").touch()
    def idle():
        job=info(size)["job"]
        return not job.get("pid") and job.get("phase") in ("waiting","failed","retry")
    wait(idle)
    with lock(folder):
        ck=read(folder/"checkpoint.json")
        require(ck and (folder/"latest.pt").is_file(),"缺少断点")
        require(ck["steps"]==info(size)["steps"],"断点与训练进度不一致")
    return ck["steps"]


def start(size):
    folder=ROOT/size
    before=info(size)
    require(before["owns"] and before["paused"] and not (folder/"stop").exists(),"当前不可启动")
    require((folder/"latest.pt").is_file() and before["steps"]>0,"缺少续训断点")
    resource_check()
    (folder/"pause").unlink()
    def live():
        job=info(size)["job"]
        require(not job.get("blocked") and job.get("phase") not in ("failed","retry"),"目标启动异常")
        m=read(folder/"status.json")
        return (job.get("pid")==m.get("pid") and m.get("host")==HOST and m.get("phase")=="training"
                and m["steps"]>before["steps"] and m.get("diagnostics",{}).get("delta",0)>0)
    try:
        wait(live)
    except Exception:
        (folder/"pause").touch()
        raise


def profile(size, source):
    gpu=HOST=="ubuntu"
    workers=32 if gpu and size=="XXL" else 16
    cfg=dict(source,pipe="pve-f32-v1",shared=gpu,sampler="cuda-graph" if gpu else "cpu",
             threads=4 if gpu else 3,length={"XL":1024,"XXL":4096,"3XL":2048}[size]//workers)
    return workers,cfg


def ownership(size, add):
    folder=ROOT/size
    with lock(ROOT,".assignment"):
        p=plan()
        require((size in p["workers"])!=add,"归属已变更")
        require((folder/"pause").exists() and not info(size)["job"].get("pid"),"尚未安全停止")
        with lock(folder):
            if add:
                source=read(folder/"handoff-config.json")
                require(source and (folder/"latest.pt").is_file(),"缺少迁移配置")
                p["workers"][size],p["sampling"][size]=profile(size,source)
            else:
                write(folder/"handoff-config.json",p["sampling"][size])
                del p["workers"][size]
                del p["sampling"][size]
            write(ROOT/"plan.json",p)
    wait(lambda:bool(info(size)["job"])==add,20)


def send(size,stream):
    folder=ROOT/size
    require(info(size)["paused"] and not info(size)["job"].get("pid"),"源模型仍在运行")
    for name in FILES:
        path=folder/name
        if not path.exists(): continue
        require(path.is_file() and not path.is_symlink(),"源文件异常")
        with path.open("rb") as f:
            stream.write(f"{name} {path.stat().st_size}\n".encode())
            digest=hashlib.sha256()
            while chunk:=f.read(1<<20):
                digest.update(chunk)
                stream.write(chunk)
            stream.write(digest.digest())
    stream.write(b"end\n")
    stream.flush()


def unpack(stream,folder):
    seen=set()
    while True:
        header=stream.readline(100)
        if header==b"end\n": break
        name,count=header.decode().split()
        left=int(count)
        require(name in FILES and name not in seen and 0<=left<=256<<20,"迁移文件清单异常")
        seen.add(name)
        digest=hashlib.sha256()
        with (folder/name).open("xb") as f:
            while left:
                chunk=stream.read(min(left,1<<20))
                require(chunk,"传输中断")
                digest.update(chunk)
                f.write(chunk)
                left-=len(chunk)
            f.flush()
            os.fsync(f.fileno())
        require(stream.read(32)==digest.digest(),"迁移数据校验失败")
    require({"latest.pt","checkpoint.json","status.json"}<=seen,"迁移缺少断点文件")


def receive(size,stream):
    require(not info(size)["owns"],"目标已有活动模型")
    resource_check()
    with tempfile.TemporaryDirectory(dir=ROOT) as tmp:
        folder=Path(tmp)/size
        folder.mkdir()
        unpack(stream,folder)
        from pve_train import load
        import torch
        torch.set_num_threads(1)
        require(torch.cuda.is_available() if HOST=="ubuntu" else torch.backends.mps.is_available(),"目标加速器不可用")
        ck=load(folder/"latest.pt",size)
        status=read(folder/"status.json")
        meta=read(folder/"checkpoint.json")
        require(ck["progress"]["steps"]==meta["steps"]==status["steps"] and ck["updates"]==meta["updates"],"断点进度不一致")
        if (folder/"best.pt").exists(): load(folder/"best.pt",size)
        elif read(folder/"stages.json",[]): raise ValueError("缺少最佳权重")
        dest=ROOT/size
        write(folder/"checkpoint.json",dict(meta,path=str(dest/"latest.pt")))
        cfg=dict(reward=None if status["rewardMode"]=="v55" else status["rewardMode"],
                 lr=ck["optimizer"]["param_groups"][0]["lr"],batch=status["batch"])
        write(folder/"handoff-config.json",cfg)
        (folder/"pause").touch()
        write(folder/"status.json",dict(status,phase="waiting",host=HOST,pid=None))
        with lock(ROOT,".assignment"):
            require(not info(size)["owns"],"目标归属冲突")
            if dest.exists():
                require(not dest.is_symlink() and (dest/"pause").exists(),"目标已有未归档目录")
                with lock(dest):
                    dest.rename(ROOT/("archive-"+size+"-"+uuid.uuid4().hex))
            folder.rename(dest)


def remote(op,size):
    require(size in ARCH and op in (*OPS,"send","receive"),"不支持的指令")
    return [str(ROOT/"ops/remote"),"cd ~/code/mcagent && export PATH=$PWD/.runtime/node/bin:$PATH && "
            f"exec .venv-cuda/bin/python -B training/pve_move.py {op} {size}"]


def call(host,op,size):
    if host==HOST: return OPS[op](size)
    result=subprocess.run(remote(op,size),capture_output=True,timeout=140)
    if result.returncode:
        raise ValueError(result.stderr.decode(errors="replace").strip().split("\n")[-1][:200] or "Ubuntu 连接中断")
    return json.loads(result.stdout)


OPS=dict(info=info,pause=pause,start=start,check=lambda s:resource_check(),
         attach=lambda s:ownership(s,True),detach=lambda s:ownership(s,False))


def transfer(src,size):
    push=src=="mac"
    with subprocess.Popen(remote("receive" if push else "send",size),
                          stdin=subprocess.PIPE if push else subprocess.DEVNULL,
                          stdout=subprocess.DEVNULL if push else subprocess.PIPE) as proc:
        try:
            if push:
                send(size,proc.stdin)
                proc.stdin.close()
            else:
                receive(size,proc.stdout)
            require(proc.wait(timeout=90)==0,"对端校验失败")
        finally:
            if proc.poll() is None: proc.kill()


def note(message,busy=True,failed=False):
    row=dict(message=message,busy=busy,failed=failed,at=time.time())
    write(STATE,row)
    if not busy:
        write(ROOT/"control-history.json",(read(ROOT/"control-history.json",[])+[row])[-50:])


def recover():
    tx=read(PENDING)
    if not tx:return
    s,src,dst=tx["size"],tx["src"],tx["dst"]
    note(s+" · 正在核对归属并回退")
    # Never resume the source on an ambiguous SSH failure.
    if call(dst,"info",s)["owns"]:
        call(dst,"pause",s)
        call(dst,"detach",s)
    if not call(src,"info",s)["owns"]:
        call(src,"attach",s)
    if not tx["paused"] and call(src,"info",s)["paused"]:
        call(src,"start",s)
    PENDING.unlink()


def move(size,src):
    dst="ubuntu" if src=="mac" else "mac"
    note(size+" · 检查 "+dst+" 资源")
    before=call(src,"info",size)
    require(before["owns"] and not call(dst,"info",size)["owns"],"模型归属冲突")
    call(dst,"check",size)
    write(PENDING,dict(size=size,src=src,dst=dst,paused=before["paused"]))
    try:
        note(size+" · 等待完整训练周期并保存")
        steps=call(src,"pause",size)
        note(size+" · 传输断点并校验 SHA-256")
        transfer(src,size)
        require(call(dst,"info",size)["steps"]==steps,"目标步数不符")
        note(size+" · 切换设备归属")
        call(src,"detach",size)
        call(dst,"attach",size)
        note(size+" · 验证 "+dst+" 参数更新")
        call(dst,"start",size)
    except Exception:
        recover()
        raise
    PENDING.unlink()


def progress():
    row=read(STATE)
    try:
        with lock(ROOT,".control"):
            row["busy"]=False
            row["recover"]=PENDING.exists()
    except BlockingIOError:
        row["busy"]=True
    return row


def submit(data):
    op,size,src=data.get("op"),data.get("size"),data.get("host")
    require(op in ("pause","start","move","release","recover") and size in ARCH and src in ("mac","ubuntu"),"无效训练操作")
    require(time.time()<END-(900 if op in ("move","release") else 0),"临近或已到总考时间")
    with lock(ROOT,".control") as handle:
        require(PENDING.exists()==(op=="recover"),"请先核对上次迁移状态")
        note("正在准备训练操作")
        with (ROOT/"control.log").open("ab") as log:
            subprocess.Popen([str(PYTHON),"-B",str(Path(__file__).resolve()),"run",op,size,src,str(handle.fileno())],
                pass_fds=(handle.fileno(),),start_new_session=True,stdout=log,stderr=log,stdin=subprocess.DEVNULL)
    return dict(ok=True)


def run(op,size,src):
    try:
        if op=="recover":
            recover()
            message="已恢复原设备"
        elif op=="release":
            require(src=="mac","仅支持释放 Mac")
            for s in list(plan()["workers"]): move(s,"mac")
            message="Mac 上的长训模型已移至 Ubuntu"
        elif op=="move":
            move(size,src)
            message=size+" 已迁移并验证续训"
        else:
            note(size+" · "+("等待保存完整断点" if op=="pause" else "启动并验证参数更新"))
            call(src,op,size)
            message=size+(" 已暂停并保存" if op=="pause" else " 已恢复训练")
        note(message,False)
    except Exception as exc:
        note(str(exc)[:220]+(" · 请恢复网络后核对归属" if PENDING.exists() else ""),False,True)
        raise


if __name__=="__main__":
    os.umask(0o077)
    op,size=sys.argv[1:3]
    if op=="run":
        run(*sys.argv[2:5])
    else:
        require(size in ARCH,"未知型号")
        if op=="send":send(size,sys.stdout.buffer)
        elif op=="receive":receive(size,sys.stdin.buffer)
        else:print(json.dumps(OPS[op](size)))
