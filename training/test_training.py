import json
import tempfile
import unittest
from pathlib import Path

from gymnasium.utils.env_checker import check_env

from combat import CombatEnv


class TrainingTests(unittest.TestCase):
    def test_contract(self):
        with CombatEnv() as env:
            check_env(env, skip_render_check=True)
            obs, _ = env.reset(seed=1)
            self.assertEqual(len(obs), len(env.abi["features"]))
            self.assertEqual(len(env.action_masks()), len(env.abi["actions"]))
            self.assertTrue(env.action_masks().any())

    def test_reject_unknown(self):
        with self.assertRaises(ValueError):
            CombatEnv("fabric", "duel")

    def test_test_seeds_and_scenario_reset(self):
        with CombatEnv(scenario="auto") as env:
            for name in env.scenarios:
                env.scenario = name
                x, _ = env.reset(seed=12)
                env.transition(policy="rule")
                again, _ = env.reset(seed=12)
                self.assertTrue((x == again).all())

    def test_invalid_actor_is_not_used_for_evaluation(self):
        with CombatEnv() as env, tempfile.TemporaryDirectory() as d:
            path = Path(d) / "bad.json"
            path.write_text(json.dumps({"abi": env.abi, "layers": []}))
            with self.assertRaises(RuntimeError):
                env.call(op="load", file=str(path))


if __name__ == "__main__":
    unittest.main()
