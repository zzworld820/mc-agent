"""Host-wide resource samples, usable on the Fabric-only machine without pip."""
from collections import deque
import ctypes
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import threading
import time

PROJECT = Path(__file__).resolve().parents[1]
GIB = 1 << 30
HAS_NVIDIA = bool(shutil.which("nvidia-smi"))


def gpu_metrics():
    if not HAS_NVIDIA:
        return {}
    try:
        raw = subprocess.check_output(
            [
                "nvidia-smi",
                "--query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw",
                "--format=csv,noheader,nounits",
            ],
            timeout=3,
            stderr=subprocess.DEVNULL,
            text=True,
        ).splitlines()[0]
        values = {}
        for k, v in zip(("gpu", "vram", "vramTotal", "gpuTemp", "gpuWatts"), raw.split(",")):
            try:
                values[k] = round(float(v), 1)
            except ValueError:
                pass
        if values.get("vramTotal") and "vram" in values:
            values["vramPct"] = round(100 * values["vram"] / values["vramTotal"], 1)
        return values
    except (OSError, IndexError, subprocess.SubprocessError):
        return {}


def cpu_temp():
    if sys.platform != "linux":
        return None
    preferred = ("coretemp", "k10temp", "zenpower", "x86_pkg_temp", "acpitz")
    found = []
    hwmon = Path("/sys/class/hwmon")
    if hwmon.is_dir():
        for entry in sorted(hwmon.iterdir()):
            try:
                name = (entry / "name").read_text().strip().lower()
            except OSError:
                name = ""
            rank = preferred.index(name) if name in preferred else len(preferred)
            for probe in sorted(entry.glob("temp*_input")):
                try:
                    c = int(probe.read_text().strip()) / 1000.0
                    if 0.0 < c < 125.0:
                        found.append((rank, round(c, 1)))
                        break
                except (OSError, ValueError):
                    pass
    if found:
        return min(found, key=lambda x: x[0])[1]
    thermal = Path("/sys/class/thermal")
    if thermal.is_dir():
        for probe in sorted(thermal.glob("thermal_zone*/temp")):
            try:
                c = int(probe.read_text().strip()) / 1000.0
                if 0.0 < c < 125.0:
                    return round(c, 1)
            except (OSError, ValueError):
                pass
    return None


def cpu_ticks():
    if sys.platform == "darwin":
        # HOST_CPU_LOAD_INFO contains cumulative user/system/idle/nice ticks.
        libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
        libc.mach_host_self.restype = ctypes.c_uint
        libc.mach_port_deallocate.argtypes = [ctypes.c_uint, ctypes.c_uint]
        ticks = (ctypes.c_uint * 4)()
        count = ctypes.c_uint(4)
        host = libc.mach_host_self()
        try:
            if libc.host_statistics(host, 3, ticks, ctypes.byref(count)) != 0:
                raise OSError("host_statistics")
            return sum(ticks), ticks[2]
        finally:
            task = ctypes.c_uint.in_dll(libc, "mach_task_self_").value
            libc.mach_port_deallocate(task, host)
    with open("/proc/stat") as f:
        ticks = list(map(int, f.readline().split()[1:9]))
    return sum(ticks), ticks[3] + ticks[4]


def busy(previous, current):
    total = current[0] - previous[0]
    if total <= 0:
        return None
    return round(max(0.0, min(100.0, 100 * (1 - (current[1] - previous[1]) / total))), 1)


def memory():
    if sys.platform == "darwin":
        total = int(subprocess.check_output(["/usr/sbin/sysctl", "-n", "hw.memsize"], timeout=3))
        data = subprocess.check_output(["/usr/bin/vm_stat"], text=True, timeout=3)
        pages = dict(re.findall(r"^Pages (free|inactive|speculative):\s+(\d+)", data, re.M))
        if len(pages) != 3:
            raise ValueError("vm_stat")
        available = sum(map(int, pages.values())) * os.sysconf("SC_PAGE_SIZE")
    else:
        info = dict(re.findall(r"^(MemTotal|MemAvailable):\s+(\d+)", Path("/proc/meminfo").read_text(), re.M))
        total, available = (int(info[k]) * 1024 for k in ("MemTotal", "MemAvailable"))
    return total, max(0, total - available)


def mac_disk_available(path):
    """Foundation estimate including reclaimable space, for display only."""
    script = """
    function run(argv) {
        ObjC.import('Foundation');
        const url = $.NSURL.fileURLWithPath(argv[0]), value = Ref();
        if (url.getResourceValueForKeyError(value, $.NSURLVolumeAvailableCapacityForImportantUsageKey, null))
            return ObjC.unwrap(value[0]);
    }
    """
    try:
        raw = subprocess.check_output(
            ["/usr/bin/osascript", "-l", "JavaScript", "-e", script, str(path.absolute())],
            stderr=subprocess.DEVNULL, timeout=2)
        available = int(raw)
        return available if available >= 0 else None
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def project_bytes(path=PROJECT):
    # Allocated blocks including hidden files, without following symlinks.
    data = subprocess.check_output(["du", "-sk", str(path)], stderr=subprocess.DEVNULL, timeout=45)
    return int(data.split()[0]) * 1024


class Monitor:
    def __init__(self, arena=None, directory=None, project=PROJECT, live_metrics=None):
        self.local = {}
        self.remote = None
        self.stop = threading.Event()
        self.arena, self.directory, self.project = arena, directory, Path(project)
        self.live_metrics = live_metrics
        self.history = deque(maxlen=60)
        self._last_hist = 0.0
        self.proc = None

    def trend(self):
        return list(self.history)

    def start(self):
        for fn in ([self.sample, self.watch] if self.arena else [self.sample]):
            threading.Thread(target=fn, daemon=True).start()

    def close(self):
        self.stop.set()
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()

    def sample(self):
        prev = None
        next_scan = next_capacity = 0
        available = None
        size = scanned = None
        ident = hashlib.sha256((platform.node() + "/" + str(self.project)).encode()).hexdigest()[:20]
        while not self.stop.is_set():
            if time.monotonic() >= next_scan:
                try:
                    size = project_bytes(self.project)
                    scanned = time.time()
                except (OSError, ValueError, subprocess.SubprocessError):
                    size = scanned = None
                next_scan = time.monotonic() + 60
            row = dict(projectId=ident, projectBytes=size, scanned=scanned, at=time.time(),
                       cores=os.cpu_count(), platform=platform.system())
            try:
                ticks = cpu_ticks()
                if prev is None:
                    prev = ticks
                    # On macOS successive host_statistics calls can return a cached
                    # counter. Wait for a real delta before publishing the first point.
                    for _ in range(5 if sys.platform == "darwin" else 1):
                        if self.stop.wait(.4):
                            return
                        ticks = cpu_ticks()
                        if ticks[0] != prev[0]:
                            break
                row["cpu"] = busy(prev, ticks)
                prev = ticks
            except (OSError, ValueError, AttributeError, IndexError):
                pass
            try:
                row["ramTotal"], row["ramUsed"] = memory()
            except (OSError, ValueError, KeyError, subprocess.SubprocessError):
                pass
            try:
                row["diskFree"] = shutil.disk_usage(self.project).free
            except OSError:
                pass
            if sys.platform == "darwin" and time.monotonic() >= next_capacity:
                available = mac_disk_available(self.project)
                next_capacity = time.monotonic() + 30
            if available is not None:
                row["diskAvailable"] = available
            row.update(gpu_metrics())
            temp = cpu_temp()
            if temp is not None:
                row["cpuTemp"] = temp
            if self.live_metrics:
                try:
                    live = self.live_metrics() or {}
                    if live.get("rate") is not None:
                        row["rate"] = live["rate"]
                    if live.get("mps") is not None:
                        row["mps"] = live["mps"]
                except Exception:
                    pass
            self.local = row
            now_mono = time.monotonic()
            if not self.history or now_mono - self._last_hist >= 30:
                point = dict(t=int(row["at"]))
                if row.get("cpu") is not None:
                    point["cpu"] = row["cpu"]
                if row.get("ramTotal"):
                    point["ram"] = round(100 * row.get("ramUsed", 0) / row["ramTotal"], 1)
                for key in ("gpu", "vramPct", "gpuTemp", "cpuTemp", "rate", "mps"):
                    if row.get(key) is not None:
                        point[key] = row[key]
                self.history.append(point)
                self._last_hist = now_mono
            self.stop.wait(5)

    def watch(self):
        # One read-only session, independent of the active game and of the hub.
        cmd = ["ssh", "-nT", "-S", "none", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes",
               "-oConnectTimeout=6", "-oServerAliveInterval=10", "-oServerAliveCountMax=3",
               self.arena, "cd " + self.directory + " && exec python3 -u training/metrics.py"]
        while not self.stop.is_set():
            try:
                with subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as p:
                    self.proc = p
                    try:
                        if self.stop.is_set():
                            return
                        for line in p.stdout:
                            obj = json.loads(line)
                            if not isinstance(obj, dict) or "projectId" not in obj:
                                break
                            self.remote = (time.monotonic(), obj)
                    finally:
                        if p.poll() is None:
                            p.terminate()
            except (OSError, ValueError):
                pass
            self.remote = None
            self.stop.wait(15)

    def arena_sample(self):
        last = self.remote
        return last[1] if last and time.monotonic() - last[0] < 25 else None


if __name__ == "__main__":
    monitor = Monitor()
    monitor.start()
    try:
        while not monitor.local:
            time.sleep(.2)
        while True:
            print(json.dumps(monitor.local), flush=True)
            time.sleep(5)
    except BrokenPipeError:
        pass
