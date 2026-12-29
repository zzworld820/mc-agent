"""Transfer only a validated data-only actor. Never accept remote Python checkpoints."""
import base64
import hashlib
import json
import os
import sys
import time
from pathlib import Path
from tempfile import NamedTemporaryFile

import cluster
from pve_common import ARCH, BASE, HOST, ROOT, read, lock


def copy_actor(size,kind,output):
    from pve_api import snapshot
    local=size in read(ROOT/"plan.json")["workers"]
    if not local:
        peers=cluster.load(Path.home()/".config/mcagent-nodes.json","mac",3100)
    def rpc(op,**kw):
        data=dict(size=size,kind=kind,op=op,**kw)
        if local: return snapshot("mac",data)
        code,response=cluster.forward(peers,"ubuntu","/api/pve",json.dumps(data).encode(),timeout=12)
        if code!=200: raise RuntimeError(response.get("error","快照传输失败"))
        return response
    if kind=="snapshot":
        requested=rpc("request")["requested"]
        for _ in range(50):
            meta=rpc("meta")
            if meta.get("at",0)>=requested: break
            time.sleep(.4)
        if not meta: raise RuntimeError("尚无可读取的完整快照，请稍后再试")
        meta["existing"]=meta["at"]<requested or meta.get("existing",False)
    else:
        meta=rpc("meta")
    if not meta or meta["size"]!=size or meta["arch"]!=ARCH[size] or not 0<meta["bytes"]<=54_000_000:
        raise ValueError("模型身份不匹配或快照尚未生成")
    digest=hashlib.sha256()
    with NamedTemporaryFile(dir=output.parent,delete=False) as f:
        try:
            while f.tell()<meta["bytes"]:
                chunk=base64.b64decode(rpc("read",sha=meta["sha"],offset=f.tell())["data"],validate=True)
                if not chunk or f.tell()+len(chunk)>meta["bytes"]: raise ValueError("快照长度错误")
                digest.update(chunk)
                f.write(chunk)
            if digest.hexdigest()!=meta["sha"]: raise ValueError("快照校验未通过")
            f.flush()
            os.replace(f.name,output)
        finally:
            Path(f.name).unlink(missing_ok=True)
    return meta


def fallback(size):
    import torch
    from combat import CombatEnv
    from pve_train import load,export
    from pve_policy import Policy
    from pve_common import write
    torch.set_num_threads(1)
    folder=ROOT/size
    with lock(folder,".export.lock"):
        ck=load(folder/"latest.pt",size)
        with CombatEnv(version=5) as env:
            net=Policy(env,size)
        if net.identity()!=ck["identity"]: raise ValueError("快照身份不符")
        net.load_state_dict(ck["weights"])
        meta=export(folder,net,ck["progress"],"snapshot")
        write(folder/"snapshot.meta.json",dict(meta,at=ck["saved"],existing=True))


if __name__=="__main__":
    fallback(sys.argv[1])
