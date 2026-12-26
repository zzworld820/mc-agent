"""Immutable local snapshots. Only the controller's trusted runs may supply SB3 files."""
import hashlib
import json
from pathlib import Path
import re
import shutil
import tempfile
import time
from zipfile import ZipFile

VERSIONS = {"V4":4, "V5.1":4, "V5.5":5, "V6.0-PvP":6}
CODE = re.compile(r"(?:V4|V5\.1|V5\.5|V6\.0-PvP)/[0-9]{16,20}-[0-9a-f]{8}-(?:best|checkpoint|graduate)")


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def checked(root, key, verify=True):
    if not isinstance(key,str) or not CODE.fullmatch(key):
        raise ValueError("无效的模型编号")
    path = root/"library"/key
    if any(p.is_symlink() for p in (path,path.parent,path.parent.parent)):
        raise ValueError("档案不允许符号链接")
    meta = json.loads((path/"meta.json").read_text())
    if meta["id"] != key or meta["version"] != key.split("/")[0]:
        raise ValueError("档案标识不一致")
    if verify:
        for file, checksum in meta["files"].items():
            if Path(file).name!=file or (path/file).is_symlink() or digest(path/file)!=checksum:
                raise ValueError("档案校验失败")
    return path,meta


def catalog(root):
    items=[]
    for file in (root/"library").glob("*/*/meta.json"):
        try:
            items.append(checked(root,file.parent.relative_to(root/"library").as_posix(),False)[1])
        except (ValueError,KeyError,OSError):
            continue
    return sorted(items,key=lambda m:m["created"],reverse=True)


def snapshot(root, source, version):
    if version not in VERSIONS or source.name not in ("checkpoint.zip","graduate.zip","best.zip"):
        raise ValueError("不支持该模型版本")
    key=f"{version}/{source.parent.name}-{source.stem}"
    dest=root/"library"/key
    if not CODE.fullmatch(key) or source.is_symlink() or source.parent.is_symlink():
        raise ValueError("不支持该模型来源")
    if dest.exists():
        _,meta=checked(root,key)
        if meta["files"]["checkpoint.zip"]!=digest(source):
            raise ValueError("禁止覆盖历史版本")
        return meta
    if version=="V4" and any(m["version"]=="V4" for m in catalog(root)):
        raise ValueError("V4 基线已永久保留")
    if dest.parent.is_symlink() or dest.parent.parent.is_symlink():
        raise ValueError("拒绝链接目录")
    dest.parent.mkdir(parents=True,exist_ok=True)
    with tempfile.TemporaryDirectory(dir=dest.parent) as tmp:
        path=Path(tmp)/"snapshot"
        path.mkdir()
        shutil.copyfile(source,path/"checkpoint.zip")
        with ZipFile(path/"checkpoint.zip") as z:
            data=json.loads(z.read("data"))
            if z.testzip() or data["mg_abi"]["version"]!=VERSIONS[version]:
                raise ValueError("断点损坏或版本不符")
        for name in ("academy.json","run.json","status.json","exam.json","benchmarks.jsonl"):
            file=source.parent/name
            if file.is_file() and not file.is_symlink():
                shutil.copyfile(file,path/name)
        # Best and graduate weights may differ from the final actor. Re-export the exact zip.
        if (source.name=="checkpoint.zip" and (source.parent/"candidate.json").is_file()
                and not (source.parent/"candidate.json").is_symlink()):
            for name in ("candidate.json","candidate.onnx"):
                file=source.parent/name
                if file.is_file() and not file.is_symlink():
                    shutil.copyfile(file,path/name)
        if version=="V4" and (source.parent/"best.zip").is_file():
            shutil.copyfile(source.parent/"best.zip",path/"best.zip")
        meta=dict(id=key,version=version,steps=data["num_timesteps"],created=time.time(),
                  source=source.parent.name+"/"+source.stem,files={f.name:digest(f) for f in path.iterdir()})
        (path/"meta.json").write_text(json.dumps(meta))
        for f in path.iterdir():
            f.chmod(0o400)
        path.rename(dest)
    return meta


def actor(root,key):
    path,meta=checked(root,key)
    if "candidate.json" in meta["files"]:
        return path/"candidate.json"
    import subprocess,sys
    cache=root/"exports"/key
    if not (cache/"candidate.json").exists():
        subprocess.run([sys.executable,str(Path(__file__).with_name("combat.py")),"export","--version",str(VERSIONS[meta["version"]]),
                        "--resume",str(path/"checkpoint.zip"),"--out",str(cache)],check=True)
    return cache/"candidate.json"


def operate(root, action, keys):
    import subprocess
    base=Path(__file__).resolve().parent
    files=[str(actor(root,k)) for k in keys]
    if action=="compare":
        output=subprocess.check_output(["node",str(base/"compare.mjs"),*files],text=True)
        return dict(models=keys,results=json.loads(output),at=time.time())
    if action=="rollback":
        command="install-pvp" if keys[0].startswith("V6.") else "install"
        subprocess.run(["node",str(base/"model.mjs"),command,files[0]],check=True)
        return dict(id=keys[0],at=time.time())
    raise ValueError("不支持的操作")
