"""Register an authenticated worker behind an existing loopback tunnel."""

import argparse
from getpass import getpass
import json
import os
from pathlib import Path
import tempfile
import cluster


def register(file, local, port, name, forwarded, token):
    peers = cluster.load(file, local, port) if file.exists() else {}
    if name in peers:
        raise ValueError("节点名已存在")
    peers[name] = dict(port=forwarded, token=token)
    file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=file.parent) as directory:
        draft = Path(directory) / "nodes.json"
        draft.touch(mode=0o600)
        draft.write_text(json.dumps(peers, indent=2))
        cluster.load(draft, local, port)
        code, res = cluster.forward(peers, name, "/api/worker", b'{"op":"info"}')
        if code != 200 or res.get("name") != name or not res.get("host"):
            raise ValueError("节点身份、认证或环境检查失败。请检查隧道和 --worker 后重试。")
        os.replace(draft, file)
        return res["host"]


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description="添加已运行 --worker 且已建立 SSH 回环隧道的可信训练节点")
    cli.add_argument("name", help="唯一节点名，须与 --name 相同")
    cli.add_argument("port", type=int, help="调度机上的回环转发端口")
    cli.add_argument("--nodes", type=Path, default=Path.home() / ".config/mcagent-nodes.json")
    cli.add_argument("--local", default="ubuntu")
    cli.add_argument("--local-port", type=int, default=3101)
    args = cli.parse_args()
    try:
        info = register(
            args.nodes,
            args.local,
            args.local_port,
            args.name,
            args.port,
            getpass("新节点 MG_CENTER_TOKEN："),
        )
        print("已登记", args.name, info["platform"], info["cores"], "核。请在 Web 设备管理确认角色。")
    except (ValueError, OSError) as exc:
        cli.error(str(exc))
