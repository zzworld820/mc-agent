"""Local unit/contract tests. No HTTP listener, Java server, deployments or real run directories."""
import csv
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import torch

from center import Center, Handler
from combat import CombatEnv, ROOT, train
from supervision import Recorder
from curriculum import Curriculum
from vector import parallel_envs, fabric_channels


def args(folder, workers):
    return SimpleNamespace(out=folder, backend="sim", workers=workers, scenario="auto",
                           course="adaptive", opponent=None, tier=0, seed=13, managed=True,
                           resume=None, hours=0, steps=256, checkpoint=128)


class TestCenter(unittest.TestCase):
    def test_control_and_resume(self):
        with tempfile.TemporaryDirectory() as base:
            launch = Mock()
            launch.return_value.poll.return_value = None
            app = Center(Path(base), launch)
            params = dict(backend="sim", profile="eco", resume="new")
            for change in [dict(profile="custom"), dict(resume="../test"), dict(out="/tmp"), dict(backend="prod")]:
                with self.assertRaises(ValueError):
                    app.control("start", dict(params, **change))
            launch.assert_not_called()
            app.control("start", params)
            folder = app.current
            with self.assertRaises(ValueError):
                app.control("start", params)
            with self.assertRaises(ValueError):
                app.control("stop", {"id": "old"})
            app.control("pause", {"id": folder.name})
            self.assertEqual(app.state()["runs"][0]["phase"], "stopping")
            (folder / "checkpoint.zip").touch()
            launch.return_value.poll.return_value = 0
            self.assertEqual(app.state()["runs"][0]["phase"], "paused")
            self.assertIsNone(app.current)
            self.assertEqual(launch.call_count, 1)
            launch.return_value.poll.return_value = None
            app.control("start", dict(params, resume=folder.name + "/checkpoint"))
            self.assertEqual(launch.call_args.args[0][-1], str(folder / "checkpoint.zip"))
            self.assertNotEqual(app.current, folder)
            app.control("stop", {"id": app.current.name})
            launch.return_value.poll.return_value = 0
            self.assertEqual(app.state()["runs"][0]["phase"], "stopped")
            self.assertIsNone(Center(Path(base), launch).state()["active"])

    @patch("center.fabric_ready", return_value=True)
    def test_challenge_lobby(self, _ready):
        with tempfile.TemporaryDirectory() as base, patch("center.FABRIC_LOCK",Path(base)/".fabric.lock"):
            launch = Mock()
            launch.return_value.poll.return_value = None
            app = Center(Path(base) / "center", launch)
            app.control("challenge", dict(action="open"))
            folder = app.challenge_dir
            self.assertEqual(app.state()["challenge"]["phase"], "starting")
            with self.assertRaises(ValueError):
                app.control("start", dict(backend="sim", profile="eco", resume="new"))
            live = folder / "status.json"
            live.write_text(json.dumps(dict(phase="lobby", players=["Alice"])))
            params = dict(action="play", player="Alice", tier="standard", mob="warden", id=folder.name, source="rule")
            for change in [dict(id="stale"), dict(player="@a"), dict(player="Viewer"), dict(source="../"),
                           dict(mob="player"), dict(tier="cmd")]:
                with self.assertRaises(ValueError):
                    app.control("challenge", dict(params, **change))
            app.control("challenge", params)
            with self.assertRaises(ValueError):
                app.control("challenge", params)
            request = folder / "play.json"
            rid = json.loads(request.read_text())["round"]
            request.unlink()
            live.write_text(json.dumps(dict(phase="playing", round=rid)))
            app.control("challenge", dict(action="cancel", id=folder.name, round=rid))
            self.assertTrue((folder / ("cancel-" + rid)).exists())
            app.control("challenge", dict(action="close", id=folder.name))
            self.assertEqual(app.state()["challenge"]["phase"], "stopping")
            launch.return_value.poll.return_value = 0
            self.assertEqual(app.state()["challenge"]["phase"], "closed")
            self.assertEqual(app.runs(), [])

    def test_http_without_listening(self):
        from email.message import Message
        from io import BytesIO

        h = Handler.__new__(Handler)
        h.server = SimpleNamespace(token="token", center=Mock())
        h.headers = Message()
        h.path = "/api/start"
        h.reply = Mock()
        h.do_POST()
        self.assertEqual(h.reply.call_args.args[0], 401)
        h.server.center.control.assert_not_called()
        h.headers["Authorization"] = "Bearer token"
        h.headers["Content-Type"] = "application/json"
        h.headers["Content-Length"] = "2"
        h.rfile = BytesIO(b"{}")
        h.do_POST()
        h.server.center.control.assert_called_once_with("start", {})
        self.assertEqual(h.reply.call_args.args[0], 200)
        h.path = "/../.env"
        h.do_GET()
        self.assertEqual(h.reply.call_args.args[0], 404)

    def test_fabric_channel_contract_without_reset(self):
        # Only ask for the ABI. No reset, no server startup or installation.
        with fabric_channels(2, ROOT) as channels:
            with CombatEnv("fabric", channel=channels[0]) as a, CombatEnv("fabric", channel=channels[1]) as b:
                self.assertEqual(a.abi, b.abi)
                self.assertNotIn("duel", a.scenarios)

    def test_curriculum_keeps_skills_separate(self):
        c = Curriculum(["sword", "axe"], "sim")
        for i in range(40):
            c.skills["sword"]["assigned"] += 1
            c.record(dict(course="sword", review=False, level=0, success=i < 32))
        saved = c.snapshot()
        self.assertEqual(saved["sword"]["level"], 1)
        self.assertEqual(saved["axe"]["level"], 0)
        self.assertEqual(saved["sword"]["recent"], [])
        self.assertEqual(Curriculum(c.courses, "sim", saved).snapshot(), saved)

    def test_shared_rollout_resume_and_stop(self):
        # One tiny synthetic PPO batch in a disposable directory exercises real masks,
        # callbacks and cross-runtime export. No weights are installed or retained.
        torch.set_num_threads(1)
        with tempfile.TemporaryDirectory() as base:
            folder = Path(base)
            config = args(folder, 2)
            with parallel_envs(config, CombatEnv, ROOT) as (monitored, vec):
                train(config, monitored, vec)
            status = json.loads((folder / "status.json").read_text())
            self.assertEqual(status["steps"], 512)
            self.assertEqual(status["abi"], 4)
            self.assertEqual(status["inputs"], 862)
            self.assertEqual(status["parameters"], 258381)
            self.assertEqual(len(status["workers"][0]["grid"]), 232)
            self.assertEqual(status["phase"], "finished")
            self.assertEqual(status["best"]["trials"], 60)
            with (folder / "episodes.csv").open() as stream:
                rows = list(csv.DictReader(stream))
            self.assertEqual(len(rows), status["total"])
            self.assertEqual({r["worker"] for r in rows}, {"1","2"})
            self.assertEqual(sum(s["count"] for s in status["skills"].values()), len(rows))
            self.assertTrue((folder / "candidate.json").exists())
            config.resume = folder / "best.zip"
            config.out = folder / "resume"
            config.out.mkdir()
            def stop_on_start(recorder):
                recorder.initial = recorder.model.num_timesteps
                (recorder.folder / "stop").touch()

            config.workers = 1
            with (parallel_envs(config, CombatEnv, ROOT) as (monitored, vec),
                  patch.object(Recorder, "_on_training_start", stop_on_start)):
                train(config, monitored, vec)
            final = json.loads((config.out / "status.json").read_text())
            self.assertEqual(final["phase"], "stopped")
            self.assertLessEqual(final["steps"], 513)
            self.assertEqual(final["skills"], status["skills"])


if __name__ == "__main__":
    unittest.main()
