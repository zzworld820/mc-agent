"""Bootstrap a new Linux x86_64 CPU worker from the Ubuntu coordinator."""

import argparse
from pathlib import Path
import platform
import re
import socket
import subprocess
import tempfile
import time

import cluster
from register import register

BASE = Path(__file__).resolve().parent.parent
SSH = ["ssh", "-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oConnectTimeout=8"]
CHECK = """set -eu
test "$(uname -sm)" = "Linux x86_64"
command -v python3 tar systemctl >/dev/null
systemctl --user show-environment >/dev/null
test ! -e "$HOME/code/mcagent" && test ! -L "$HOME/code/mcagent" || exit 20
test ! -e "$HOME/.config/systemd/user/mcagent.service" || exit 21
test ! -e "$HOME/.config/mcagent-worker.key" || exit 22
test "$(df -Pk "$HOME" | awk 'END {print $4}')" -gt 6291456
"""
INSTALL = """set -eu
umask 077
cd "$HOME/code/mcagent"
export PATH="$PWD/.runtime/node/bin:$PATH"
npm ci --ignore-scripts --no-audit --no-fund
.runtime/uv venv --python 3.12 .venv-combat
.runtime/uv pip install --python .venv-combat/bin/python torch==2.8.0 --torch-backend cpu
.runtime/uv pip install --python .venv-combat/bin/python -r training/requirements.txt imageio-ffmpeg
ln -s "$(.venv-combat/bin/python -c "import imageio_ffmpeg as m;print(m.get_ffmpeg_exe())")" .runtime/node/bin/ffmpeg
.venv-combat/bin/python -c "import torch, onnx, sb3_contrib"
mkdir -p ~/.config/systemd/user
python3 -c "import secrets,pathlib;(pathlib.Path.home()/'.config/mcagent-worker.key').open('x').write(secrets.token_urlsafe(36))"
cat > ~/.config/systemd/user/mcagent.service <<'EOF'
[Unit]
Description=MG CPU worker
[Service]
WorkingDirectory=%h/code/mcagent
Environment=PATH=%h/code/mcagent/.runtime/node/bin:/usr/local/bin:/usr/bin:/bin MG_TRAIN_HOST=127.0.0.1
ExecStart=%h/code/mcagent/.venv-combat/bin/python training/center.py --worker --name NAME --port PORT --share-archives --token-file %h/.config/mcagent-worker.key
UMask=0077
Restart=on-failure
RestartSec=8
[Install]
WantedBy=default.target
EOF
loginctl enable-linger "$(whoami)"
systemctl --user daemon-reload
systemctl --user enable --now mcagent
"""


def payload(root):
    names = [
        "package.json",
        "package-lock.json",
        ".runtime/uv",
        ".runtime/node/bin/node",
        ".runtime/node/bin/npm",
        ".runtime/node/lib/node_modules/npm",
    ]
    for pattern in (
        "training/*.py",
        "training/*.mjs",
        "training/*.sh",
        "training/*.properties",
        "training/requirements.txt",
        "training/web/*",
        "src/**/*.js",
        "src/**/*.json",
        "src/**/*.mjs",
        "src/**/*.html",
        "blueprints/**/*.json",
    ):
        for file in root.glob(pattern):
            if file.is_file() and not file.is_symlink() and not file.name.startswith("."):
                names.append(str(file.relative_to(root)))
    return names


def join(alias, name, port, check):
    if not re.fullmatch("[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}", alias):
        raise ValueError("请使用可信 SSH 别名")
    if not cluster.NAME.fullmatch(name) or name in ("local", "ubuntu") or not 1024 <= port <= 65535:
        raise ValueError("设备名或端口不正确")
    config = Path.home() / ".config/mcagent-nodes.json"
    peers = cluster.load(config, "ubuntu", 3101)
    if name in peers or port in [3101, *(peer["port"] for peer in peers.values())]:
        raise ValueError("设备名或端口已登记")
    if platform.system() != "Linux" or platform.machine() != "x86_64":
        raise ValueError("请从 Linux x86_64 调度机执行")
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", port))
    unit = config.parent / "systemd/user" / f"mcagent-peer-{name}.service"
    if unit.exists():
        raise ValueError("同名 SSH 服务已存在")
    remote = SSH + [alias]
    subprocess.run(
        remote + [CHECK + f"python3 -c \"import socket; socket.socket().bind(('127.0.0.1',{port}))\""],
        check=True,
    )
    files = payload(BASE)
    if not all((BASE / k).exists() for k in files):
        raise ValueError("缺少本机部署依赖")
    if check:
        print("预检通过，未安装或注册")
        return
    with tempfile.TemporaryFile() as stream:
        subprocess.run(["tar", "czf", "-", *files], cwd=BASE, stdout=stream, check=True)
        stream.seek(0)
        subprocess.run(
            remote
            + ["umask 077; mkdir -p ~/code && mkdir ~/code/mcagent && cd ~/code/mcagent && tar xzf -"],
            stdin=stream,
            check=True,
        )
    subprocess.run(remote + [INSTALL.replace("PORT", str(port)).replace("NAME", name)], check=True)
    token = subprocess.check_output(remote + ["cat ~/.config/mcagent-worker.key"], text=True).strip()
    with unit.open("x") as f:
        f.write(f"""[Unit]
Description=MG worker tunnel for {name}
[Service]
ExecStart=/usr/bin/ssh -NT -o BatchMode=yes -o StrictHostKeyChecking=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=10 -o ServerAliveCountMax=3 -L 127.0.0.1:{port}:127.0.0.1:{port} {alias}
Restart=always
RestartSec=8
[Install]
WantedBy=default.target
""")
    subprocess.run(["systemctl", "--user", "daemon-reload"], check=True)
    subprocess.run(["systemctl", "--user", "enable", "--now", unit.name], check=True)
    for attempt in range(10):
        try:
            register(config, "ubuntu", 3101, name, port, token)
            print("已登记。请在设备与训练场页面启用角色。")
            return
        except ValueError:
            if attempt == 9:
                raise
            time.sleep(2)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description="从 Ubuntu 调度机初始化全新的 Linux x86_64 CPU 节点")
    cli.add_argument("alias", help="已配置密钥和主机验证的 SSH 别名")
    cli.add_argument("name", help="新节点名称")
    cli.add_argument("port", type=int, help="调度机和新节点均未占用的回环端口")
    cli.add_argument("--check", action="store_true", help="只预检")
    args = cli.parse_args()
    try:
        join(args.alias, args.name, args.port, args.check)
    except (OSError, ValueError, subprocess.CalledProcessError) as e:
        cli.error(str(e))
