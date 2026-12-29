#!/usr/bin/env python3
"""Resolve the training host before launching SSH. Never replay a command."""
import json
import os
import socket
import subprocess
import sys
from pathlib import Path

CONFIG = Path.home() / ".config/mcagent/ubuntu.json"
try:
    settings = json.loads(CONFIG.read_text())
    WIRED, NAME, USER = (settings[k] for k in ("wired", "name", "user"))
    if not all(isinstance(x, str) and x.strip() and not x.startswith("-")
               for x in (WIRED, NAME, USER)):
        raise ValueError
except (OSError, ValueError, KeyError, TypeError):
    raise SystemExit("请在 ~/.config/mcagent/ubuntu.json 配置 wired、name 和 user") from None

FORWARDS = {"monitor": ("-L", 3101), "worker": ("-R", 3110)}


def keys(text):
    return {tuple(line.split()[1:3]) for line in text.splitlines()
            if len(line.split()) >= 3 and line.split()[1] == "ssh-ed25519"}


def candidates():
    yield WIRED
    try:
        addresses = socket.getaddrinfo(NAME, 22, socket.AF_INET, socket.SOCK_STREAM)
    except OSError:
        return
    for ip in dict.fromkeys(row[4][0] for row in addresses):
        if ip != WIRED:
            yield ip


def resolve():
    known = keys(subprocess.run(["/usr/bin/ssh-keygen", "-F", WIRED],
                                capture_output=True, text=True).stdout)
    if not known:
        raise SystemExit("缺少 Ubuntu 已信任的 ED25519 主机密钥")
    for ip in candidates():
        try:
            result = subprocess.run(["/usr/bin/ssh-keyscan", "-T", "2", "-t", "ed25519", ip],
                                    timeout=3, capture_output=True, text=True)
        except subprocess.TimeoutExpired:
            continue
        if keys(result.stdout) & known:
            return ip
    raise SystemExit("Ubuntu 有线地址和局域网主机名均未找到已信任的 SSH 主机")


def main(mode, *args):
    ip = resolve()
    options = ["-oStrictHostKeyChecking=yes", "-oHostKeyAlias=" + WIRED,
               "-oHostKeyAlgorithms=ssh-ed25519", "-oConnectTimeout=4",
               "-oServerAliveInterval=5", "-oServerAliveCountMax=3"]
    if mode in FORWARDS:
        direction, port = FORWARDS[mode]
        options += ["-NT", "-i", str(Path.home()/".ssh"/"mcagent_tunnel"),
                    "-oIdentitiesOnly=yes", "-oBatchMode=yes", "-oExitOnForwardFailure=yes",
                    direction, f"127.0.0.1:{port}:127.0.0.1:{port}"]
    elif mode == "remote":
        os.environ["MCAGENT_VERIFIED_IP"] = ip
        options += ["-T", "-oNumberOfPasswordPrompts=1", "-oPreferredAuthentications=publickey,password"]
    else:
        raise SystemExit("expected monitor, worker or remote")
    os.execv("/usr/bin/ssh", ["ssh", "-F", "/dev/null", *options, USER + "@" + ip, *args])


if __name__ == "__main__":
    main(*sys.argv[1:])
