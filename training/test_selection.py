"""PvE selection checks with no PPO training, live nodes or real archives."""
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import threading
import time
import unittest
from unittest.mock import Mock, patch

import factory
import lab
import library
import selection
from schedule import read_json, save


def result(stage, wins):
    trials = selection.TRIALS[stage]
    total, extra = divmod(wins, len(selection.SCENARIOS))
    tasks = {name: total + (i < extra) for i, name in enumerate(selection.SCENARIOS)}
    return dict(trials=trials, wins=wins, byTask=tasks, deaths=0, timeouts=trials - wins)


def verified(stage, wins):
    return dict(restored=True, onnx=True, decisions=64, latency=5,
                baseline=result(stage, 10), score=result(stage, wins))


class Exam(unittest.TestCase):
    def test_balanced_reproducible_exams_outside_training(self):
        first, second = (list(selection.cases(stage)) for stage in (1, 2))
        self.assertEqual(len(first), 48)
        self.assertEqual(len(second), 96)
        self.assertEqual(len({seed for _, seed in first + second}), 144)
        self.assertTrue(all(seed >= 1_000_000_000 for _, seed in first + second))
        env = Mock()
        env.reset.return_value = ([], {})
        env.step.return_value = ([], 0, True, False, dict(hp=10, success=True))
        actor = Mock()
        actor.predict.return_value = (0, None)
        self.assertEqual(selection.exam(env, actor, 1, lambda: False), result(1, 48))
        self.assertEqual([a.kwargs["seed"] for a in env.reset.call_args_list], [s for _, s in first])
        actor.learn.assert_not_called()
        with self.assertRaises(InterruptedError):
            selection.exam(env, actor, 2, lambda: True)

    def test_validation_and_ties(self):
        samples = [dict(phase="稳态", rate=100, gpu=40, vram=500, vramPct=10, temp=45)] * 8
        row = dict(stage=1, steps=321, updates=5, device="cuda")
        v = verified(1, 15)
        for data, expected in [(v, "ok"), (dict(v, latency=11), "latency"),
                               (dict(v, score=result(2, 15)), "check"), (verified(1, 4), "quality")]:
            self.assertEqual(lab.judge(row, samples, data)[1], expected)
        a = dict(row, state="passed", config={"size": "L"}, verified=v, metrics=lab.stats(samples))
        b = dict(a, config={"size": "XL"}, verified=dict(v, baseline=result(1, 9)))
        c = dict(a, state="failed", verified=verified(1, 40))
        self.assertEqual(selection.ranking([a, b, c], 1), [b, a])

    def test_size_bounds(self):
        for name, count in [("3XL", 10198236), ("4XL", 19898588)]:
            hidden = factory.validate({"size": name})["hidden"]
            n = sum((a + 1)*b for a, b in zip([881] + hidden, hidden))
            self.assertEqual(2*n + 48*(hidden[-1] + 1) + 172, count)
            with self.assertRaises(ValueError):
                factory.validate(dict(size="custom", hidden=hidden))


class Tournament(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        host = dict(diskFree=30 << 30, ramTotal=16 << 30, ramUsed=4 << 30)
        self.runner = lab.Lab(SimpleNamespace(root=Path(tmp.name), name="ubuntu",
                                             monitor=SimpleNamespace(local=host)))
        self.mode = {"mode": selection.MODE}
        self.uid = "a" * 24

    def test_ubuntu_only(self):
        self.runner.c.name = "mac"
        with self.assertRaises(ValueError):
            self.runner.begin(self.uid, self.mode)
        with self.assertRaises(ValueError):
            self.runner.begin(self.uid, [selection.job("L")])

    def test_complete_and_resume_verified_top_two(self):
        commands = []

        def popen(cmd, **kwargs):
            commands.append(cmd)
            index = len(commands) - 1
            folder = Path(cmd[cmd.index("--out")+1])
            (folder/"checkpoint.zip").write_text(folder.name)
            stage = 1 if index < 5 else 2
            proc = Mock()
            proc.returncode = 0
            start = time.time()
            points = iter([0, 100, 310, 340, 360, 420, 450, 470, 500, 520, 1000])

            def advance():
                progress = next(points)
                elapsed = int(progress * (0.6 if stage == 1 else 1.8))
                save(folder/"status.json", dict(
                    phase="training" if progress < 1000 else "finished",
                    updated=start+elapsed, elapsed=elapsed, added=elapsed*100, updates=elapsed, rate=100))
                return 0 if progress == 1000 else None

            advance()
            # poll() advances the fake clock after the observer reads each status.
            proc.poll.side_effect = lambda: (0 if read_json(folder/"status.json")["phase"] == "finished"
                                             else (advance(), None)[1])
            save(folder/"verified.json", verified(stage, [14, 23, 28, 29, 15, 41, 61][index]))
            return proc

        with patch("lab.gpu", return_value=dict(temp=50, vramPct=10, gpu=30, vram=600)), \
             patch("lab.subprocess.Popen", side_effect=popen), patch.object(self.runner.cancel, "wait"):
            self.runner.begin(self.uid, self.mode)
            self.runner.c.job_thread.join(5)
        state = self.runner.view()
        rows = state["attempts"]
        self.assertEqual(state["state"], "passed", state)
        self.assertEqual(len(commands), 7)
        self.assertEqual([r["config"]["size"] for r in rows], [*selection.SIZES, "3XL", "XXL"])
        self.assertEqual(state["ranking"], [rows[6]["run"], rows[5]["run"]])
        for i, cmd in enumerate(commands):
            self.assertEqual(float(cmd[cmd.index("--hours")+1])*3600, 600 if i < 5 else 1800)
            self.assertIn("--hybrid", cmd)
            self.assertFalse(rows[i]["config"]["adjust"])
            self.assertEqual(rows[i]["steadyChange"], 0)
            if i < 5:
                self.assertNotIn("--resume", cmd)
            else:
                source = Path(cmd[cmd.index("--resume")+1])
                self.assertEqual(source.parent.name, rows[8-i]["run"])
        self.assertEqual(library.catalog(self.runner.c.root), [])
        self.assertEqual(read_json(self.runner.file), state)

    def test_insufficient_eligible(self):
        with patch.object(self.runner, "attempt", return_value=("failed", "vram", "too large")) as attempt:
            self.runner.begin(self.uid, self.mode)
            self.runner.c.job_thread.join(2)
        self.assertEqual(attempt.call_count, 5)
        self.assertEqual(self.runner.state["state"], "review")
        self.assertNotIn("ranking", self.runner.state)

    def test_no_changed_checkpoint(self):
        first = self.runner.root / "first"
        first.mkdir()
        (first/"checkpoint.zip").write_text("changed")
        job = selection.job("L", 2, {"run": "first", "digest": "wrong"})
        row = dict(device="cuda", config=job["config"], started=0)
        folder = first.parent / "next"
        folder.mkdir()
        with patch("lab.gpu", return_value=dict(temp=50, vramPct=10)), patch("lab.subprocess.Popen") as proc:
            with self.assertRaisesRegex(ValueError, "初选断点"):
                self.runner.attempt(job, row, folder)
            proc.assert_not_called()

    def test_stop_ends_whole_selection(self):
        started = threading.Event()

        def attempt(*args):
            started.set()
            self.runner.cancel.wait(2)
            return "cancelled", "user", "cancelled"

        with patch.object(self.runner, "attempt", attempt):
            self.runner.begin(self.uid, self.mode)
            self.assertTrue(started.wait(1))
            self.runner.cancel.set()
            self.runner.c.job_thread.join(2)
        self.assertEqual(self.runner.state["state"], "cancelled")
        self.assertEqual(len(self.runner.state["attempts"]), 1)
