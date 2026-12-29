"""In-process cluster with fake child processes. Never runs a trainer."""

import base64
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock
from zipfile import ZipFile

from center import Center
from director import Director, pick
from schedule import save
from worker import Worker
import vault


class System(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.workers = {}
        for name in ("ubuntu", "mac", "n100"):
            launcher = Mock()
            launcher.return_value.poll.return_value = None
            c = Center(
                self.root / name, launch=launcher, name=name, arena="n100" if name == "ubuntu" else None
            )
            c.monitor.local = dict(cpu=20, ramTotal=16 << 30, ramUsed=3 << 30, cores=8, diskFree=80 << 30)
            self.workers[name] = Worker(c, lambda: True)
        self.hub = Director(self.root, "ubuntu", dict.fromkeys(self.workers))
        self.hub.call = self.call

    def call(self, name, op, **params):
        return self.workers[name].call(dict(op=op, **params))

    def add(self, **kw):
        d = dict(
            action="add",
            version="V5.1",
            value=40,
            strategy="manual",
            key="new",
            origin="",
            arena="auto",
            mode="sim",
            prefer="mac",
            store="",
        )
        self.hub.action(dict(d, **kw))
        return self.hub.data["tasks"][-1]

    def test_checkpoint_handoff_and_exclusivity(self):
        hub = self.hub
        t = self.add()
        hub.dispatch()
        self.assertEqual(t["state"], "running")
        mac = self.workers["mac"].c
        with self.assertRaises(ValueError):
            mac.control("start", {})
        folder = mac.current
        save(folder / "status.json", dict(total=11, added=12))
        with ZipFile(folder / "checkpoint.zip", "w") as z:
            z.writestr("data", json.dumps(dict(mg_abi=dict(version=4), num_timesteps=12)))
        hub.action(dict(action="move", id=t["id"], name="ubuntu"))
        hub.dispatch()
        self.assertTrue((folder / "stop").exists())
        self.assertFalse(self.workers["ubuntu"].c.current)
        mac.proc.poll.return_value = 0
        for i in range(4):
            hub.dispatch()
        self.assertEqual(t["owner"], "ubuntu")
        self.assertEqual(t["done"], 11)
        self.assertFalse(mac.assignment)
        ub = self.workers["ubuntu"].c
        self.assertEqual(ub.scheduler.step()["value"], 29)
        self.assertEqual(
            ub.source(ub.scheduler.p["source"]).read_bytes(), (folder / "checkpoint.zip").read_bytes()
        )
        with self.assertRaises(ValueError):
            mac.control("continue", dict(plan=mac.scheduler.p["id"], rev=mac.scheduler.p["rev"]))

    def test_offline_fence_and_queue(self):
        t = self.add()
        other = self.add()
        self.hub.dispatch()
        self.assertEqual(other["state"], "queued")
        self.hub.action(dict(action="release", name="mac"))

        def offline(name, op, **kw):
            if name == "mac":
                raise ValueError("offline")
            return self.call(name, op, **kw)

        self.hub.call = offline
        self.hub.dispatch()
        self.assertEqual(t["owner"], "mac")
        self.assertIn("失联", t["message"])
        self.assertNotEqual(other.get("owner"), "mac")

    def test_automatic_and_manual(self):
        t = self.add(strategy="prefer", prefer="ubuntu", mode="fabric")
        info = {n: self.call(n, "info") for n in self.workers}
        info["ubuntu"]["arena"] = "n100"
        devices = self.hub.data["devices"]
        self.assertEqual(pick(t, devices, info, set()), ("ubuntu", "n100"))
        self.assertEqual(pick(t, devices, info, {"n100"}), ("ubuntu", "ubuntu"))
        info["ubuntu"]["host"]["cpu"] = 95
        self.assertNotEqual(pick(t, devices, info, set())[0], "ubuntu")
        t["strategy"] = "manual"
        self.assertIsNone(pick(t, devices, info, set()))

    def test_log_replication_migration_and_resume(self):
        folder = self.root / "mac" / "1798322052677159000-03f1ea11"
        folder.mkdir()
        log = folder / "console.log"
        log.write_bytes(b"x" * vault.CHUNK + b"ok")
        (folder / ".env").write_text("excluded")
        rows = vault.inventory(self.call, "mac", False)
        self.assertEqual(len(rows), 1)
        self.call(
            "ubuntu",
            "write",
            sha=rows[0]["sha"],
            offset=0,
            last=False,
            data=base64.b64encode(b"x" * 40).decode(),
        )
        self.hub.replicate("mac", "ubuntu", rows)
        self.assertEqual(self.hub.progress["sent"], log.stat().st_size - 40)
        self.hub.replicate("mac", "ubuntu", rows)
        self.assertEqual(self.hub.progress["sent"], 0)
        self.hub.action(dict(action="moveData", kind="logs", name="n100"))
        self.hub.sync()
        self.assertEqual(self.hub.data["storage"]["logs"], "n100")
        self.assertTrue(
            self.hub.action(dict(action="tail", id=self.hub.logs[0]["id"]))["text"].endswith("ok")
        )
        self.assertTrue(self.workers["ubuntu"].disk.rows)
        self.assertTrue(log.exists())

    def test_reject_unknown_files_corrupt_chunks_link(self):
        for bad in ("../console.log", "pvp/../../.env", "library/abc/meta.json", "vault/index.json"):
            with self.assertRaises(ValueError):
                vault.group(bad)
        with self.assertRaises(ValueError):
            self.call("ubuntu", "write", sha="0" * 64, offset=0, last=True, data="eA==")
        (self.root / "mac" / "league.json").symlink_to(self.hub.file)
        with self.assertRaises(ValueError):
            self.call("mac", "inventory")

    def test_move_failure_keeps_old_policy(self):
        self.hub.action(dict(action="moveData", kind="logs", name="mac"))
        self.hub.call = Mock(side_effect=ValueError("offline"))
        with self.assertRaises(ValueError):
            self.hub.sync()
        self.assertEqual(self.hub.data["moves"][0]["state"], "error")
        self.assertEqual(self.hub.data["storage"]["logs"], "ubuntu")

    def test_pvp_contract(self):
        with self.assertRaises(ValueError):
            self.add(version="V6.0-PvP", value=512)
        with self.assertRaises(ValueError):
            self.add(
                version="V6.0-PvP",
                mode="fabric",
                value=512,
                key="V5.5/1798322052677159000-03f1ea11-checkpoint",
                origin="mac",
            )
        with self.assertRaises(ValueError):
            self.add(value=-1)

    def test_pressure_releases_only_automatic_tasks(self):
        t = self.add(strategy="prefer", prefer="mac")
        self.hub.dispatch()
        self.assertEqual(t["owner"], "mac")
        self.workers["mac"].c.monitor.local.update(cpu=97)
        self.hub.dispatch()
        self.assertFalse(t.get("intent"))
        self.hub.pressure["mac"] -= 125
        self.hub.dispatch()
        self.assertEqual(t["intent"], "move")
        self.assertTrue(self.hub.data["devices"]["mac"]["cooldown"])
        self.assertTrue((self.workers["mac"].c.current / "stop").exists())

    def test_pvp_checkpoint_migration_without_trainer(self):
        import library

        key = "V5.5/1798322052677159000-03f1ea11-checkpoint"
        folder = self.root / "mac" / key.split("/")[1][:-11]
        folder.mkdir()
        with ZipFile(folder / "checkpoint.zip", "w") as z:
            z.writestr("data", json.dumps(dict(mg_abi=dict(version=5), num_timesteps=800)))
        self.assertEqual(
            library.snapshot(self.root / "mac", folder / "checkpoint.zip", "V5.5")["id"], key
        )
        c = self.workers["mac"].c
        c.operation = Mock(side_effect=lambda *a: c.job.update(busy=True, action="pvp"))
        t = self.add(version="V6.0-PvP", key=key, origin="mac", value=4096)
        self.hub.dispatch()
        c.operation.assert_called_once()
        run = c.root / "pvp" / "1798322052677159001-03f1ea12"
        run.mkdir(parents=True)
        save(c.root / "pvp-run.json", dict(id=run.name))
        save(run / "status.json", dict(added=512))
        self.hub.action(dict(action="move", id=t["id"], name="ubuntu"))
        self.hub.dispatch()
        self.assertTrue((run / "stop").exists())
        with ZipFile(run / "checkpoint.zip", "w") as z:
            z.writestr("data", json.dumps(dict(mg_abi=dict(version=6), num_timesteps=1312)))
        new = library.snapshot(c.root, run / "checkpoint.zip", "V6.0-PvP")["id"]
        save(c.root / "pvp.json", dict(model=new, paused=True))
        c.job.update(busy=False)
        ub = self.workers["ubuntu"].c
        ub.operation = Mock(side_effect=lambda *a: ub.job.update(busy=True, action="pvp"))
        for i in range(4):
            self.hub.dispatch()
        ub.operation.assert_called_once_with("pvp", dict(models=[new], steps=3584))
        self.assertEqual(t["owner"], "ubuntu")

    def test_migrate_archive_and_keep_original(self):
        import library

        folder = self.root / "mac" / "1798322052677159000-03f1ea11"
        folder.mkdir()
        with ZipFile(folder / "checkpoint.zip", "w") as z:
            z.writestr("data", json.dumps(dict(mg_abi=dict(version=5), num_timesteps=800)))
        key = library.snapshot(folder.parent, folder / "checkpoint.zip", "V5.5")["id"]
        self.hub.sync()
        self.assertEqual(self.hub.error, "")
        self.hub.action(dict(action="moveData", kind="models", name="n100"))
        self.hub.sync()
        self.assertEqual(self.hub.data["storage"]["models"], "n100")
        for n in self.workers:
            self.assertEqual(library.checked(self.root / n, key)[1]["steps"], 800)

    def test_restart_reattaches_without_second_launch(self):
        t = self.add()
        self.hub.dispatch()
        self.hub = Director(self.root, "ubuntu", dict.fromkeys(self.workers))
        self.hub.call = self.call
        self.hub.dispatch()
        self.workers["mac"].c.launch.assert_called_once()
        self.assertEqual(t["token"], self.hub.data["tasks"][0]["token"])
        self.assertNotIn("token", self.hub.view()["tasks"][0])

    def test_register_and_discover_without_restart(self):
        from unittest.mock import patch
        import register

        config = self.root / "peers.json"
        self.hub.config = config
        self.hub.peers["ubuntu"] = dict(port=3101, token="x" * 24)
        with patch("cluster.forward", return_value=(200, dict(name="node4", host=dict(cores=4)))):
            register.register(config, "ubuntu", 3101, "node4", 3118, "z" * 24)
        self.assertEqual(config.stat().st_mode & 0o777, 0o600)
        self.hub.info = lambda n: dict(busy=False, host={})
        self.hub.dispatch()
        self.assertFalse(self.hub.data["devices"]["node4"]["compute"])
        self.assertNotIn("z" * 24, json.dumps(self.hub.view()))
        with self.assertRaises(ValueError):
            register.register(config, "ubuntu", 3101, "node4", 3119, "z" * 24)

    def test_bootstrap_preflight_only(self):
        from unittest.mock import patch
        import join

        for name in ("../wrong", "-bad", "bad;name", ""):
            with self.assertRaises(ValueError):
                join.join(name, "gpu4", 3211, True)
        with (
            patch("join.platform.system", return_value="Linux"),
            patch("join.platform.machine", return_value="x86_64"),
            patch("join.cluster.load", return_value={}),
            patch("join.payload", return_value=[]),
            patch("join.subprocess.run") as run,
        ):
            join.join("cpu4", "node4", 3211, True)
            run.assert_called_once()
            self.assertIn("test ! -e", run.call_args.args[0][-1])
            self.assertNotIn("mkdir", run.call_args.args[0][-1])
        files = join.payload(join.BASE)
        self.assertIn("training/worker.py", files)
        self.assertFalse(any("training/runs" in f or ".env" in f or ".ssh" in f for f in files))
