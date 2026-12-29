import unittest
from unittest.mock import patch

import numpy as np

from combat import CombatEnv, ROOT, parallel_envs
from pve_pipe import PipeArena, SharedArena, PROTOCOL
from pve_common import ROOT as RUN_ROOT
from pve_train import training_settings


class PipeTests(unittest.TestCase):
    def test_mac_rollout_and_transport(self):
        config = dict(pipe=PROTOCOL, shared=True, threads=2, length=128, sampler="cuda-graph")
        plan = dict(mode="mac", sampling={"3XL": config})
        args = training_settings("3XL", 16, plan)
        self.assertTrue(args.shared and args.dispatch_first)
        self.assertFalse(args.cuda_graph)
        self.assertEqual((args.length * args.workers, args.threads, args.batch), (2048, 2, 256))
        args512 = training_settings("3XL", 16, dict(mode="mac", sampling={"3XL": dict(config, batch=512)}))
        self.assertEqual(args512.batch, 512)
        self.assertIsNone(args512.reward)
        args_v56 = training_settings("XXL", 32, {"sampling": {"XXL": dict(length=128, reward="v56")}})
        self.assertEqual(args_v56.reward, "v56")
        with self.assertRaises(ValueError):
            training_settings("XXL", 32, {"sampling": {"XXL": dict(length=128, reward="bad")}})
        for bad in (0, -256, 300, 4096, True, "512"):
            with self.assertRaises(ValueError):
                training_settings("3XL", 16, dict(mode="mac", sampling={"3XL": dict(config, batch=bad)}))
        with self.assertRaises(ValueError):
            training_settings("3XL", 8, plan)

    def test_tuning(self):
        from pve_policy import Lessons
        opts = dict(lr=.00015, reward="v57")
        plan = {"sampling": {"XXL": opts}}
        self.assertEqual(training_settings("XL", 16, plan).lr, .0003)
        self.assertEqual(training_settings("XXL", 32, plan).lr, .00015)
        for bad in (True, -1, 0, float("nan"), "0.001", .1):
            opts["lr"]=bad
            with self.assertRaises(ValueError):
                training_settings("XXL", 32, plan)
        with PipeArena(version=5) as env:
            book = Lessons(env, 73, reward_mode="v57")
            book.stats["archer"] = dict(level=5, levels={}, recent=[])
            seen=set()
            for _ in range(500):
                book.assign(env)
                if env.archer>=3:
                    self.assertEqual(env.course, "arsenal")
                    seen.add(env.archer)
            self.assertIn(5,seen)
            env.archer, env.course, env.lesson = 5, "arsenal", "skeleton"
            env.reset(seed=11)
            for _ in range(150):
                _,_,done,t,info=env.step(env.abi["actions"].index("wait"))
                if done or t: break
            info["TimeLimit.truncated"]=t and not done  # Normally set by ParallelArena.
            book.record(info)
            self.assertEqual(book.stats["archer"]["arsenalV57"]["5"]["n"],1)

    def test_v56_archer_demotion(self):
        from pve_policy import Lessons
        with PipeArena(version=5) as env:
            book = Lessons(env, 73, reward_mode="v56")
            book.stats["archer"] = dict(level=6, levels={}, recent=[0]*39)
            book.record_archer(dict(archer=6, success=False, contact=None, meleeHit=None, **{"TimeLimit.truncated": True}))
            self.assertEqual(book.stats["archer"]["level"], 5)
            self.assertEqual(book.stats["archer"]["recent"], [])

    def test_pipe_if_shared_memory_unavailable(self):
        with patch("pve_pipe._frame_fd", side_effect=OSError("unavailable")):
            with SharedArena(version=5) as env:
                self.assertIsNone(env.mapping)
                obs,_ = env.reset(seed=77)
                self.assertEqual(env.step(0)[0].shape, obs.shape)

    def test_opt_in(self):
        plan = {"sampling": {k: {"pipe": PROTOCOL, "threads": 4} for k in ("XL","XXL","3XL")}}
        self.assertFalse(training_settings("XXL", 2, {}).dispatch_first)
        self.assertFalse(training_settings("3XL", 2, plan).dispatch_first)
        for size in ("XL","XXL"):
            args = training_settings(size, 2, plan)
            self.assertTrue(args.dispatch_first)
            self.assertEqual(args.threads, 4)

    def test_parallel_matches_json(self):
        self.check_parallel(PipeArena)

    def test_shared_or_fallback(self):
        self.check_parallel(SharedArena)

    def check_parallel(self, arena):
        base = training_settings("XXL", 3, {})
        fast = training_settings("XXL", 3, {"sampling":{"XXL":{"pipe":PROTOCOL}}})
        with parallel_envs(base, CombatEnv, ROOT) as (_, ref), parallel_envs(fast, arena, ROOT) as (_, vec):
            if arena is SharedArena and (RUN_ROOT/"pve_map.node").is_file():
                self.assertTrue(all(e.mapping is not None for e in vec.envs))
            for v in (ref, vec):
                v.seed(531217)
                for i, env in enumerate(v.envs):
                    env.course = "arsenal"
                    env.scenario = ("zombie", "skeleton", "creeper")[i]
                    env.field = ("flat", "cover", "hills")[i]
                    env.field_seed = 2401 + i
            np.testing.assert_array_equal(ref.reset(), vec.reset())
            ended = 0
            for _ in range(150):
                actions = []
                for a,b in zip(ref.envs, vec.envs):
                    np.testing.assert_array_equal(a.mask,b.mask)
                    # Include masked requests to test identical safety handling.
                    actions.append(0)
                x, y = ref.step(actions), vec.step(actions)
                for i in range(3):
                    np.testing.assert_array_equal(x[i], y[i])
                for a,b in zip(x[3], y[3]):
                    if "terminal_observation" in a:
                        ended += 1
                        np.testing.assert_array_equal(a.pop("terminal_observation"),b.pop("terminal_observation"))
                    self.assertEqual(a,b)
            self.assertGreater(ended,0)

    def test_frame_errors(self):
        with PipeArena(version=5) as env:
            with self.assertRaisesRegex(RuntimeError, "invalid reset"):
                env.call(op="reset", scenario="bad", seed=1)
            env.reset(seed=81)
            with patch.object(env.selector,"select",return_value=[True]):
                with patch("pve_pipe.os.read",side_effect=[b'\xff',b'\xff\xff\xff']):
                    with self.assertRaisesRegex(ValueError, "length"):
                        env.receive("step")
                with patch("pve_pipe.os.read",side_effect=[b'\x10\0\0\0', b'']):
                    with self.assertRaisesRegex(RuntimeError, "exited"):
                        env.receive("step")
