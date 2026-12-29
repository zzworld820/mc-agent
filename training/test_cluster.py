"""Unit tests for distributed fleet routing, host resource metrics, remote arena supervisor, and multi-model plans."""
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import arena_host
import cluster
import library
import metrics
from center import Center, save
from schedule import validate


def stage(**kw):
    return dict(dict(mode="auto", profile="auto", start=0, kind="minutes", value=120,
                     weapon="adaptive", drill="auto"), **kw)


class TestMetrics(unittest.TestCase):
    @patch("metrics.subprocess.check_output")
    def test_mac_capacity(self, query):
        query.side_effect = [b"199240000000\n", b"-1", b"", subprocess.TimeoutExpired("osascript", 2)]
        self.assertEqual(metrics.mac_disk_available(Path(".")), 199240000000)
        for _ in range(3):
            self.assertIsNone(metrics.mac_disk_available(Path(".")))

    def test_busy_calculation(self):
        self.assertIsNone(metrics.busy((100, 50), (100, 50)))
        for idle in (50, 150):
            self.assertIsInstance(metrics.busy((100, 50), (200, idle)), float)
        self.assertEqual(metrics.busy((100, 50), (200, 150)), 0.0)
        self.assertEqual(metrics.busy((100, 50), (200, 50)), 100.0)
        self.assertEqual(metrics.busy((100, 50), (200, 125)), 25.0)

    def test_local_sampler_and_arena_ttl(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "blob.bin").write_bytes(b"x" * 16384)
            self.assertGreaterEqual(metrics.project_bytes(root), 16384)
            mon = metrics.Monitor(project=root)
            mon.start()
            try:
                deadline = time.monotonic() + 5
                while not mon.local and time.monotonic() < deadline:
                    time.sleep(0.05)
                row = mon.local
                self.assertIn("projectId", row)
                self.assertIsInstance(row.get("cpu"), float)
                self.assertGreaterEqual(row["cpu"], 0.0)
                self.assertLessEqual(row["cpu"], 100.0)
                self.assertGreater(row.get("ramTotal", 0), 0)
                self.assertGreaterEqual(row.get("ramUsed", -1), 0)
                self.assertLessEqual(row["ramUsed"], row["ramTotal"])
                self.assertGreaterEqual(row.get("projectBytes", 0), 16384)
                self.assertGreater(row.get("diskFree", 0), 0)
                trend = mon.trend()
                self.assertGreaterEqual(len(trend), 1)
                self.assertIn("cpu", trend[0])
                self.assertIn("ram", trend[0])
            finally:
                mon.close()

            with patch.object(metrics, "HAS_NVIDIA", True), patch(
                "metrics.subprocess.check_output", return_value="62, 512, 6144, 58, 95.4\n"
            ):
                g = metrics.gpu_metrics()
                self.assertEqual(g["gpu"], 62.0)
                self.assertEqual(g["vram"], 512.0)
                self.assertEqual(g["vramTotal"], 6144.0)
                self.assertEqual(g["vramPct"], 8.3)
                self.assertEqual(g["gpuTemp"], 58.0)
                self.assertEqual(g["gpuWatts"], 95.4)

            # Fresh vs stale remote arena samples
            mon.remote = (time.monotonic(), {"projectId": "n100id", "cpu": 12.3})
            self.assertEqual(mon.arena_sample()["cpu"], 12.3)
            mon.remote = (time.monotonic() - 30, {"projectId": "n100id", "cpu": 12.3})
            self.assertIsNone(mon.arena_sample())


class TestCluster(unittest.TestCase):
    def test_load_validation(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = Path(tmp) / "nodes.json"
            token = "a" * 24
            cfg.write_text(json.dumps({"ubuntu": {"port": 3101, "token": token}}))
            cfg.chmod(0o644)
            with self.assertRaises(ValueError):
                cluster.load(cfg, "mac", 3100)
            cfg.chmod(0o600)
            peers = cluster.load(cfg, "mac", 3100)
            self.assertEqual(peers["ubuntu"]["port"], 3101)

            for bad_name in ("local", "ubuntu", "bad name", "-bad"):
                with self.assertRaises(ValueError):
                    cluster.load(cfg, bad_name, 3100)

            for bad_cfg in [
                {"ubuntu": {"port": 3100, "token": token}},          # port collides with local
                {"local": {"port": 3101, "token": token}},           # reserved name
                {"mac": {"port": 3101, "token": token}},             # same as local
                {"ubuntu": {"port": 3101, "token": "short"}},        # weak token
                {"ubuntu": {"port": 3101, "token": token, "x": 1}},  # extra key
            ]:
                cfg.write_text(json.dumps(bad_cfg))
                with self.assertRaises(ValueError):
                    cluster.load(cfg, "mac", 3100)

    def test_fleet_aggregates_arenas_and_deduplicates_storage(self):
        with tempfile.TemporaryDirectory() as tmp:
            center = Center(Path(tmp), launch=Mock(), name="mac")
            center.monitor.local = dict(
                projectId="mac-proj", projectBytes=3_000_000_000, scanned=100.0, at=100.0,
                cpu=15.0, ramTotal=16 << 30, ramUsed=8 << 30, diskFree=50 << 30, cores=10,
            )
            ubuntu_summary = dict(
                name="ubuntu", online=True, active=None, job=None, version="V5.1",
                phase="idle", backend=None, steps=None, arena="n100",
                resources={"cpus": 16, "memory": 10.0, "disk": 80.0},
                host=dict(projectId="ubuntu-proj", projectBytes=5_000_000_000, scanned=101.0, at=101.0,
                          cpu=42.5, ramTotal=16 << 30, ramUsed=6 << 30, diskFree=80 << 30, cores=16),
                arenaHost=dict(projectId="n100-proj", projectBytes=1_500_000_000, scanned=102.0, at=102.0,
                               cpu=31.0, ramTotal=16 << 30, ramUsed=4 << 30, diskFree=120 << 30, cores=4),
            )
            # Second peer sharing the same projectId as mac (e.g. second process on same machine)
            twin_summary = dict(
                name="mac2", online=True, active=None, job=None, version=None,
                phase="idle", backend=None, steps=None, arena="n100",
                resources={"cpus": 10, "memory": 8.0, "disk": 50.0},
                host=dict(projectId="mac-proj", projectBytes=3_100_000_000, scanned=105.0, at=105.0,
                          cpu=16.0, ramTotal=16 << 30, ramUsed=8 << 30, diskFree=50 << 30, cores=10),
                arenaHost=dict(projectId="n100-proj", projectBytes=1_500_000_000, scanned=101.0, at=101.0,
                               cpu=29.0, ramTotal=16 << 30, ramUsed=4 << 30, diskFree=120 << 30, cores=4),
            )
            peers = {"ubuntu": {"port": 3101, "token": "t" * 20}, "mac2": {"port": 3102, "token": "t" * 20}}

            def fake_forward(_peers, name, path, body=None):
                return (200, ubuntu_summary if name == "ubuntu" else twin_summary)

            with patch("cluster.forward", side_effect=fake_forward):
                res = cluster.fleet(center, peers)

            self.assertEqual([n["name"] for n in res["nodes"]], ["mac", "ubuntu", "mac2"])
            self.assertEqual(len(res["arenas"]), 1)
            arena = res["arenas"][0]
            self.assertEqual(arena["name"], "n100")
            self.assertTrue(arena["online"])
            self.assertEqual(arena["via"], ["ubuntu", "mac2"])
            # Keeps fresher arena sample (at=102.0 -> cpu=31.0)
            self.assertEqual(arena["host"]["cpu"], 31.0)
            # Storage dedupes mac-proj (takes scanned=105.0 -> 3.1 GB) + ubuntu-proj (5 GB) + n100-proj (1.5 GB)
            self.assertEqual(res["storage"]["machines"], 3)
            self.assertTrue(res["storage"]["complete"])
            self.assertEqual(res["storage"]["projectBytes"], 3_100_000_000 + 5_000_000_000 + 1_500_000_000)

            # Offline peer & offline arena mark storage incomplete
            offline_ubuntu = dict(ubuntu_summary, arenaHost=None)
            with patch("cluster.forward", side_effect=lambda _p, name, _path, _b=None:
                       (200, offline_ubuntu) if name == "ubuntu" else (502, {"error": "down"})):
                res2 = cluster.fleet(center, peers)
            self.assertFalse(res2["arenas"][0]["online"])
            self.assertFalse(res2["storage"]["complete"])
            self.assertEqual(res2["storage"]["machines"], 2)

    def test_archive_pack_and_receive(self):
        with tempfile.TemporaryDirectory() as tmp:
            src_root = Path(tmp) / "src"
            dst_root = Path(tmp) / "dst"
            src_root.mkdir()
            dst_root.mkdir()
            key = "V5.5/1798335120000000-abcdef12-checkpoint"
            folder = src_root / "library" / key
            folder.mkdir(parents=True)
            ckpt = folder / "checkpoint.zip"
            ckpt.write_bytes(b"fake-zip-content")
            meta = dict(
                id=key, version="V5.5", steps=12345, created=1700000000.0,
                files={"checkpoint.zip": library.digest(ckpt)},
            )
            (folder / "meta.json").write_text(json.dumps(meta))

            bundle = cluster.pack(src_root, key)
            self.assertEqual(cluster.receive(dst_root, key, bundle), "已复制到管理机模型库")
            # Idempotent re-pull of identical archive
            self.assertEqual(cluster.receive(dst_root, key, bundle), "本机已有相同档案")
            # Tampered content rejected
            bad = json.loads(json.dumps(bundle))
            bad["content"]["checkpoint.zip"] = "AAAA"
            with self.assertRaises(ValueError):
                cluster.receive(dst_root, "V5.5/1798335120000000-11111111-checkpoint",
                                dict(meta=dict(meta, id="V5.5/1798335120000000-11111111-checkpoint"),
                                     content=bad["content"]))


class TestArenaHost(unittest.TestCase):
    def test_properties_and_supervise(self):
        flat = arena_host.properties(2)
        self.assertIn("level-type=minecraft:flat", flat)
        self.assertIn("max-players=6", flat)
        wild = arena_host.properties(1, world="mg_wild_1", seed=42)
        self.assertIn("level-type=minecraft:normal", wild)
        self.assertIn("level-seed=42", wild)
        self.assertIn("generate-structures=true", wild)

        # Supervise forwards commands and stops cleanly on `stop`
        r_fd, w_fd = os.pipe()
        proc = subprocess.Popen(
            [sys.executable, "-c",
             "import sys\nfor line in sys.stdin:\n if line.strip()=='stop': break\n"],
            stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        try:
            os.write(w_fd, b"say hi\n\nstop\n")
            os.close(w_fd)
            w_fd = -1
            arena_host.supervise(proc, r_fd, lease=5)
            self.assertEqual(proc.returncode, 0)
        finally:
            os.close(r_fd)
            if w_fd >= 0:
                os.close(w_fd)

        # Supervise expires lease if trainer stops heartbeating
        r_fd, w_fd = os.pipe()
        proc = subprocess.Popen(
            [sys.executable, "-c",
             "import sys\nfor line in sys.stdin:\n if line.strip()=='stop': break\n"],
            stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        try:
            with self.assertRaises(TimeoutError):
                arena_host.supervise(proc, r_fd, lease=0.3)
            self.assertEqual(proc.returncode, 0)
        finally:
            os.close(r_fd)
            os.close(w_fd)

    def test_run_validates_setup_and_args(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            with self.assertRaises(ValueError):
                arena_host.run(1, base=base)
            server = base / "server"
            server.mkdir()
            (server / ".mg-arena").write_text("")
            (server / "fabric.jar").write_text("")
            (server / "eula.txt").write_text("eula=true\n")
            with self.assertRaises(ValueError):
                arena_host.run(5, base=base)
            with self.assertRaises(ValueError):
                arena_host.run(2, seed=123, base=base)


class TestMultiModelSchedule(unittest.TestCase):
    def test_stage_model_switching_preserves_independent_books(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            launch = Mock(side_effect=lambda *a, **kw: Mock(poll=Mock(return_value=None)))
            now = 2_000_000_000
            with patch("center.fabric_ready", return_value=True), \
                 patch("schedule.time.time", side_effect=lambda: now):
                c = Center(root, launch)
                s = c.scheduler
                s.host.update(memory=6, disk=50, profile="normal")
                stages = [
                    stage(kind="rounds", value=1),
                    stage(version="V5.5", kind="rounds", value=1),
                    stage(version="V5.1", kind="rounds", value=1),
                ]
                # Missing alternate rejected
                with self.assertRaises(ValueError):
                    c.control("start", dict(version="V5.1", resume="new", stages=stages))
                c.control("start", dict(version="V5.1", resume="new", alternate="new", stages=stages))
                c.service()
                run1 = c.current
                self.assertEqual(s.p["version"], "V5.1")
                (run1 / "checkpoint.zip").write_bytes(b"v51-ckpt")
                save(run1 / "status.json", dict(total=1, added=100))
                c.proc.poll.return_value = 0
                c.service()
                # Advanced to stage 2 (V5.5), V5.1 parked with run1 checkpoint
                self.assertEqual(s.p["index"], 1)
                self.assertEqual(s.p["version"], "V5.5")
                self.assertEqual(s.p["source"], "new")
                self.assertEqual(s.p["standby"]["version"], "V5.1")
                self.assertEqual(s.p["standby"]["source"], run1.name + "/checkpoint")

                c.service()
                run2 = c.current
                (run2 / "checkpoint.zip").write_bytes(b"v55-ckpt")
                save(run2 / "status.json", dict(total=1, added=200))
                c.proc.poll.return_value = 0
                c.service()
                # Switched back to stage 3 (V5.1) -> resumes run1/checkpoint!
                self.assertEqual(s.p["index"], 2)
                self.assertEqual(s.p["version"], "V5.1")
                self.assertEqual(s.p["source"], run1.name + "/checkpoint")
                self.assertEqual(s.p["standby"]["source"], run2.name + "/checkpoint")


if __name__ == "__main__":
    unittest.main()
