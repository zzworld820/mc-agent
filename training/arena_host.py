"""Run only the dedicated Fabric JVM over an authenticated SSH stdio session."""
import argparse
import fcntl
import os
from pathlib import Path
import select
import signal
import subprocess
import sys
import tempfile
import time
from contextlib import ExitStack

BASE = Path(__file__).resolve().parent


def properties(count, world="mg_training", seed=None):
    return (BASE / "arena.properties").read_text().format(
        host="127.0.0.1", port=25576, world=world, challenge="", players=count + 4,
        terrain="normal" if seed is not None else "flat", title="Combat Training | Spectator",
        structures=str(seed is not None).lower(), seed=25017 if seed is None else seed)


def supervise(proc, source, lease=45):
    # SSH stdin carries complete console lines and blank keepalives. If the
    # trainer disappears without sending stop, never leave a world running.
    deadline = time.monotonic() + lease
    buf = b""
    try:
        while proc.poll() is None:
            if time.monotonic() > deadline:
                raise TimeoutError("Training arena lease expired")
            if not select.select([source], [], [], 1)[0]:
                continue
            data = os.read(source, 65536)
            if not data:
                return
            deadline = time.monotonic() + lease
            buf += data
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                if line == b"stop":
                    return
                if line:
                    proc.stdin.write(line + b"\n")
            if len(buf) > 65536:
                raise ValueError("Invalid console line")
            proc.stdin.flush()
        raise RuntimeError("JVM exited unexpectedly")
    finally:
        try:
            if proc.poll() is None:
                proc.stdin.write(b"stop\n")
                proc.stdin.flush()
            proc.stdin.close()
        except BrokenPipeError:
            pass
        try:
            proc.wait(timeout=15)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()


def run(count, seed=None, base=BASE):
    server = base / "server"
    if (server.is_symlink() or any((server / k).is_symlink() for k in
            (".mg-arena", "fabric.jar", "eula.txt", "server.properties", "mg_training")) or
            not all((server / k).is_file() for k in (".mg-arena", "fabric.jar", "eula.txt")) or
            "eula=true" not in (server / "eula.txt").read_text().splitlines()):
        raise ValueError("Initialize the dedicated Fabric server on the arena host first")
    if count not in range(1, 5) or seed is not None and (count != 1 or not 0 <= seed < 2**53):
        raise ValueError("Invalid arena configuration")
    runs = base / "runs"
    runs.mkdir(exist_ok=True)
    with ExitStack() as stack:
        lock = stack.enter_context((runs / ".fabric.lock").open("a"))
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError("Remote Fabric arena is busy") from None
        world = "mg_training"
        if seed is not None:
            world = Path(stack.enter_context(tempfile.TemporaryDirectory(dir=server, prefix="mg_wild_"))).name
        (server / "server.properties").write_text(properties(count, world, seed))
        proc = subprocess.Popen(["java", "-Xms512M", "-Xmx3G", "-jar", "fabric.jar", "nogui"],
                                cwd=server, stdin=subprocess.PIPE, pass_fds=(lock.fileno(),))
        supervise(proc, sys.stdin.fileno())


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("count", type=int)
    parser.add_argument("seed", nargs="?", type=int)
    args = parser.parse_args()
    for sig in (signal.SIGHUP, signal.SIGTERM):
        signal.signal(sig, signal.default_int_handler)
    run(args.count, args.seed)
