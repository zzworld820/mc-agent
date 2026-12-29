"""Isolated lab contracts. No trainer, external machines, or production data."""

import json
from pathlib import Path
from tempfile import TemporaryDirectory
import time
import unittest
from unittest.mock import Mock, patch
from zipfile import ZipFile

from center import Center
from director import Director
import experiments
import factory
import lab
import library
from schedule import read_json, save
import vault
from worker import Worker


def valid_samples():
    return [
        dict(phase="稳态", ram=3, rate=100, vram=1024, gpu=75, temp=65, vramPct=17) for _ in range(12)
    ]


class Rules(unittest.TestCase):
    def test_recipes(self):
        for size, widths in factory.SIZES.items():
            self.assertEqual(factory.validate(dict(size=size))["hidden"], widths)
        for bad in (
            dict(hidden=[1025], size="custom"),
            dict(hidden=[1024] * 5, size="custom"),
            dict(size="S", minimum="XL"),
            dict(batch=True),
            dict(lr=float("nan")),
            dict(activation="operator"),
            dict(minutes=1),
            dict(adjust=1),
            dict(workers=3),
            dict(compute="magic"),
            dict(rollout=512, batch=1024),
        ):
            with self.assertRaises(ValueError):
                factory.validate(bad)
        with self.assertRaises(ValueError):
            factory.named(dict(label="../x", version="V5.1", config={}))
        self.assertEqual(factory.validate(dict(size="custom", hidden=[100, 200]))["hidden"], [100, 200])
        self.assertEqual(factory.validate(dict(workers=32, rollout=8192, batch=1024, compute="hybrid"))["workers"], 32)
        self.assertEqual(factory.preset("ubuntu")["workers"], 16)
        self.assertEqual(factory.preset("ubuntu")["batch"], 512)
        self.assertEqual(factory.preset("ubuntu")["compute"], "hybrid")
        self.assertEqual(factory.preset("mac")["workers"], 8)
        self.assertEqual(factory.compute(factory.validate(dict(device="cpu", compute="hybrid")), "ubuntu"), "direct")

    def test_load_reduction(self):
        q = factory.validate({})
        self.assertEqual(lab.reduced(q, "memory")["workers"], 2)
        self.assertEqual(lab.reduced(q, "vram")["batch"], 64)
        self.assertEqual(lab.reduced(lab.reduced(q, "vram"), "vram")["size"], "XL")
        self.assertIsNone(lab.reduced(q, "error"))
        self.assertIsNone(lab.reduced(dict(q, minimum="XXL"), "latency"))
        self.assertIsNone(lab.reduced(dict(q, adjust=False), "heat"))
        self.assertEqual(lab.classify("CUDA out of memory"), "vram")
        self.assertEqual(lab.classify("MPS backend out of memory"), "memory")
        self.assertEqual([lab.phase(t * 60, 3000) for t in [0, 3, 15, 45]], list(lab.PHASES))

    def test_verdict(self):
        verified = dict(
            restored=True, onnx=True, latency=1, decisions=64, baseline=dict(wins=9), score=dict(wins=7)
        )

        def decision(seq=None, updates=1, **kwargs):
            return lab.judge(
                dict(device="cuda", updates=updates, steps=10000),
                valid_samples() if seq is None else seq,
                dict(verified, **kwargs),
            )[:2]

        self.assertEqual(decision(), ("passed", "ok"))
        self.assertEqual(decision(updates=0), ("failed", "check"))
        self.assertEqual(decision(onnx=False), ("failed", "check"))
        self.assertEqual(decision(decisions=63), ("failed", "check"))
        self.assertEqual(decision(latency=11), ("failed", "latency"))
        self.assertEqual(decision([]), ("review", "samples"))
        self.assertEqual(decision(score=dict(wins=5)), ("review", "quality"))
        self.assertEqual(decision(baseline=None), ("review", "quality"))
        self.assertEqual(decision([dict(phase="稳态", rate=20)] * 7), ("review", "metrics"))
        for k, v, reason in (("rate", 60, "throughput"), ("ram", 6, "growth"), ("vram", 2010, "growth")):
            samples = valid_samples()
            for row in samples[-3:]:
                row[k] = v
            self.assertEqual(decision(samples)[1], reason)

    def test_sample_gpu(self):
        with patch("lab.subprocess.check_output", return_value="70, 3072, 6144, 68, [N/A]\n"):
            self.assertEqual(lab.gpu(), dict(gpu=70, vram=3072, capacity=6144, temp=68, vramPct=50))

    def test_hybrid_optimize_cpu_and_exclude(self):
        import hybrid
        import torch
        from sb3_contrib import MaskablePPO
        from combat import CombatEnv, ROOT
        from vector import parallel_envs
        from types import SimpleNamespace

        with TemporaryDirectory() as tmp:
            cfg = SimpleNamespace(backend="sim", scenario="zombie", opponent=None, course="classic", tier=0, version=4, workers=1)
            with parallel_envs(cfg, CombatEnv, ROOT) as (monitored, _vec):
                model = MaskablePPO("MlpPolicy", monitored, device="cpu", n_steps=16, batch_size=8, n_epochs=1)
                hybrid.optimize(model, hybrid=True)
                self.assertEqual(model.mg_compute, "direct")
                self.assertIsInstance(model.rollout_buffer, hybrid.PreloadedRolloutBuffer)
                if torch.backends.mps.is_available():
                    m2 = MaskablePPO("MlpPolicy", monitored, device="mps", n_steps=16, batch_size=8, n_epochs=1)
                    hybrid.optimize(m2, hybrid=True)
                    self.assertEqual(m2.mg_compute, "hybrid")
                    self.assertIsInstance(m2, hybrid.HybridMaskablePPO)
                    self.assertIn("_hybrid_policy", m2._excluded_save_params())
                    m2.learn(total_timesteps=16)
                    ckpt = Path(tmp) / "ckpt.zip"
                    m2.save(ckpt)
                    restored = MaskablePPO.load(ckpt, device="cpu")
                    self.assertFalse(hasattr(restored, "_hybrid_policy"))
                    for a, b in zip(restored.policy.parameters(), m2.policy.parameters(), strict=True):
                        self.assertTrue(torch.equal(a, b.detach().cpu()))


class LabFlow(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.workers = {}
        for name in ("ubuntu", "mac"):
            center = Center(self.root / name, name=name, launch=Mock())
            center.launch.return_value.poll.return_value = None
            center.monitor.local = dict(cpu=5, diskFree=50 << 30, ramTotal=16 << 30, ramUsed=4 << 30)
            self.workers[name] = Worker(center, lambda: False)
        self.hub = Director(self.root, "ubuntu", dict.fromkeys(self.workers))
        self.hub.call = self.call
        self.hub.dispatch()

    def call(self, name, op, **kw):
        result = self.workers[name].call(dict(op=op, **kw))
        if op == "info":
            result["backends"] = ["cpu", "cuda" if name == "ubuntu" else "mps"]
        return result

    def run_request(self, **kw):
        return self.hub.action(
            dict(
                dict(
                    action="labStart",
                    hosts=list(self.workers),
                    versions=list(factory.VERSIONS),
                    recipe="",
                    minutes=50,
                    keep=True,
                ),
                **kw,
            )
        )

    def poll(self, fn):
        for _ in range(150):
            self.hub.dispatch()
            if fn():
                return
            time.sleep(0.01)
        self.fail(str(self.hub.data["experiments"]))

    def test_two_hosts_and_persist(self):
        for v in factory.VERSIONS:
            run = self.root / "1711111111111111-deadbeef"
            run.mkdir(exist_ok=True)
            with ZipFile(run / "checkpoint.zip", "w") as z:
                z.writestr(
                    "data", json.dumps(dict(mg_abi=dict(version=library.VERSIONS[v]), num_timesteps=17))
                )
            for w in self.workers.values():
                library.snapshot(w.c.root, run / "checkpoint.zip", v)
        self.hub.dispatch()

        def attempt(self, job, row, folder):
            return "passed", "ok", "ok"

        with patch.object(lab.Lab, "attempt", attempt):
            self.run_request()
            self.poll(lambda: not experiments.active(self.hub))
        result = Director(self.root, "ubuntu", self.hub.peers).view()
        self.assertEqual(result["tasks"], [])
        report = result["experiments"][0]
        for name, first in (("mac", "V6.0-PvP"), ("ubuntu", "V5.5")):
            host = report["hosts"][name]
            self.assertEqual(host["state"], "passed")
            self.assertEqual(len(host["attempts"]), 3)
            self.assertEqual(host["attempts"][0]["version"], first)
            self.assertEqual(host["attempts"][0]["config"]["workers"], 8 if name == "mac" else 16)
            self.assertEqual(host["attempts"][0]["compute"], "hybrid")
            self.assertEqual(len(library.catalog(self.workers[name].c.root)), 3)
            self.workers[name].c.launch.assert_not_called()
        self.assertEqual(vault.group("lab/" + report["id"] + "/report.json"), "logs")
        with self.assertRaises(ValueError):
            vault.group(
                "lab/"
                + report["id"]
                + "/"
                + report["hosts"]["mac"]["attempts"][0]["run"]
                + "/checkpoint.zip"
            )

    def test_selection_isolated_dispatch(self):
        self.hub.data["experiments"] = [dict(id="old", started=time.time(),
                                             hosts={"n100": dict(state="running")})]
        with self.assertRaises(ValueError):
            self.hub.action(dict(action="pveSelect", hosts=["mac"]))
        self.hub.cache["ubuntu"]["busy"] = True
        with self.assertRaises(ValueError):
            self.hub.action(dict(action="pveSelect"))
        self.hub.cache["ubuntu"]["busy"] = False
        runner = self.workers["ubuntu"].lab
        with patch.object(runner, "attempt", return_value=("failed", "device", "stop")):
            result = self.hub.action(dict(action="pveSelect"))
            with self.assertRaises(ValueError):
                self.hub.action(dict(action="pveSelect"))
            self.poll(lambda: not experiments.active(self.hub, "ubuntu"))
        reports = self.hub.view()["experiments"]
        self.assertEqual(reports[0]["id"], result["id"])
        self.assertEqual(list(reports[0]["hosts"]), ["ubuntu"])
        self.assertEqual(reports[0]["hosts"]["ubuntu"]["attempts"][0]["config"]["size"], "L")
        self.assertEqual(reports[1]["hosts"]["n100"]["state"], "running")
        self.assertFalse(self.workers["mac"].lab.state)
        self.assertEqual(self.hub.data["tasks"], [])

    def test_bad_archive_and_device(self):
        with self.assertRaises(ValueError):
            self.run_request()
        self.hub.action(
            dict(action="recipe", label="only GPU", version="V5.1", config=dict(device="cuda"))
        )
        with self.assertRaises(ValueError):
            self.run_request(recipe=self.hub.view()["recipes"][0]["id"], sources={"V5.1": "new"})
        self.assertFalse(experiments.active(self.hub))

    def test_stop_fence(self):
        def wait(self, *args):
            self.cancel.wait(5)
            return "cancelled", "user", "stopped"

        with patch.object(lab.Lab, "attempt", wait):
            self.run_request(hosts=["mac"], versions=["V5.1"], sources={"V5.1": "new"})
            self.poll(lambda: bool(self.workers["mac"].lab.view().get("attempts")))
            with self.assertRaises(ValueError):
                self.hub.action(dict(action="add"))
            with self.assertRaises(ValueError):
                self.run_request()
            with self.assertRaises(ValueError):
                self.workers["mac"].c.control("start", {})
            token = self.hub.view()["experiments"][0]["id"]
            self.hub.action(dict(action="labStop", id=token, name="mac"))
            self.poll(lambda: not experiments.active(self.hub))
        self.assertEqual(self.hub.view()["experiments"][0]["hosts"]["mac"]["state"], "cancelled")
        self.assertFalse(self.hub.data["tasks"])

    def test_retry_and_cleanup(self):
        runner = self.workers["mac"].lab

        def attempt(job, row, folder):
            (folder / "checkpoint.zip").write_text("stub")
            return ("failed", "vram", "high") if row["config"]["batch"] > 128 else ("passed", "ok", "done")

        with patch.object(runner, "attempt", attempt), patch.object(runner.cancel, "wait"):
            self.run_request(hosts=["mac"], versions=["V5.1"], sources={"V5.1": "new"}, keep=False)
            self.poll(lambda: not experiments.active(self.hub))
        report = self.hub.view()["experiments"][0]
        rows = report["hosts"]["mac"]["attempts"]
        self.assertEqual([r["state"] for r in rows], ["failed", "passed"])
        self.assertFalse(list(runner.root.rglob("checkpoint.zip")))
        with self.assertRaises(ValueError):
            self.hub.action(dict(action="labArchive", id=report["id"], name="mac", run=rows[-1]["run"]))

    def test_web_recipe_dispatch(self):
        d = dict(
            action="recipe", label="PvE 一", version="V5.1", config=dict(size="L", threads=4, workers=2)
        )
        self.hub.action(d)
        with self.assertRaises(ValueError):
            self.hub.action(d)
        recipe = self.hub.view()["recipes"][0]
        self.hub.action(
            dict(
                action="add",
                version="V5.1",
                recipe=recipe["id"],
                mode="sim",
                arena="auto",
                strategy="manual",
                prefer="mac",
                origin="",
                key="new",
                value=40,
                store="",
            )
        )
        self.hub.dispatch()
        mac = self.workers["mac"].c
        cmd = mac.launch.call_args.args[0]
        self.assertEqual(read_json(mac.current / "recipe.json"), recipe["config"])
        self.assertEqual(cmd[cmd.index("--device") + 1], "mps")
        self.assertIn("--hybrid", cmd)
        self.assertNotIn("--lab", cmd)

    def test_restart(self):
        runner = self.workers["mac"].lab
        uid = "a" * 24
        (runner.root / uid).mkdir()
        save(runner.file, dict(state="running", id=uid, attempts=[dict(state="running")]))
        restarted = lab.Lab(runner.c)
        self.assertEqual(restarted.state["state"], "interrupted")
        self.assertEqual(restarted.state["attempts"][0]["state"], "interrupted")

    def test_safety_stop(self):
        runner = self.workers["mac"].lab
        runner.state = dict(id="a" * 24)
        (runner.root / runner.state["id"]).mkdir()
        row = dict(device="cuda")
        with patch("lab.gpu", return_value=dict(temp=90)):
            self.assertEqual(runner.observe(Mock(), row, self.root, 3000)[1], "unsafe")
        with patch("lab.gpu", return_value=dict(temp=60, vramPct=90)):
            self.assertEqual(runner.observe(Mock(), row, self.root, 3000)[1], "vram")
