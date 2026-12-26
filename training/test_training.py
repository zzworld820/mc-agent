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

    def test_trainable_terrain(self):
        from encoder import TerrainEncoder
        import torch
        with CombatEnv(scenario="terrain", course="arsenal") as env:
            obs, _ = env.reset(seed=23)
            enc = TerrainEncoder(env.observation_space, env.abi["grid"], len(env.abi["blocks"]))
            out = enc(torch.tensor(obs[None]))
            self.assertEqual(tuple(out.shape), (1,862))
            out.sum().backward()
            self.assertGreater(enc.embedding.weight.grad.abs().sum().item(), 0)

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

    def test_upgrade_v3_checkpoint_to_v4_in_memory(self):
        import numpy as np
        import torch
        from gymnasium import spaces
        from sb3_contrib import MaskablePPO
        from stable_baselines3.common.save_util import load_from_zip_file, save_to_zip_file
        from combat import resume_source
        from encoder import TerrainEncoder

        with CombatEnv() as env, tempfile.TemporaryDirectory() as d:
            slot = env.abi["features"].index("time.wave")
            v3_abi = dict(
                env.abi,
                version=3,
                features=env.abi["features"][:slot] + env.abi["features"][slot + 1 :],
                grid=dict(env.abi["grid"], offset=slot),
            )
            policy_kwargs = dict(
                net_arch=env.abi["hidden"],
                features_extractor_class=TerrainEncoder,
                features_extractor_kwargs=dict(grid=env.abi["grid"], categories=len(env.abi["blocks"])),
            )
            model = MaskablePPO("MlpPolicy", env, n_steps=8, batch_size=8, n_epochs=1,
                                policy_kwargs=policy_kwargs, device="cpu", seed=1)
            model.mg_abi = env.abi
            v4_path = Path(d) / "v4.zip"
            model.save(v4_path)

            # Downgrade the saved zip to V3 layout (drop the time.wave input column) and verify upgrade back to V4.
            data, params, variables = load_from_zip_file(v4_path, device="cpu")
            data["mg_abi"] = v3_abi
            data["observation_space"] = spaces.Box(-10, 10, (len(v3_abi["features"]),), np.float32)
            data["policy_kwargs"]["features_extractor_kwargs"]["grid"] = v3_abi["grid"]
            for branch in ("policy_net", "value_net"):
                key = f"mlp_extractor.{branch}.0.weight"
                w = params["policy"][key]
                params["policy"][key] = torch.cat((w[:, :slot], w[:, slot + 1 :]), dim=1)
            v3_path = Path(d) / "v3.zip"
            save_to_zip_file(v3_path, data, params, variables)
            raw_before = v3_path.read_bytes()

            upgraded = MaskablePPO.load(resume_source(v3_path, env), env=env, device="cpu")
            self.assertEqual(upgraded.mg_abi, env.abi)
            self.assertEqual(v3_path.read_bytes(), raw_before)
            for branch in ("policy_net", "value_net"):
                w = upgraded.policy.state_dict()[f"mlp_extractor.{branch}.0.weight"]
                self.assertEqual(tuple(w.shape), (128, 862))
                self.assertEqual(w[:, slot].abs().sum().item(), 0.0)

            obs, _ = env.reset(seed=5)
            obs_a = obs.copy(); obs_a[slot] = 0.0
            obs_b = obs.copy(); obs_b[slot] = 0.9
            with torch.no_grad():
                la = upgraded.policy.get_distribution(torch.tensor(obs_a[None])).distribution.logits
                lb = upgraded.policy.get_distribution(torch.tensor(obs_b[None])).distribution.logits
            self.assertTrue(torch.allclose(la, lb))

            bad_path = Path(d) / "bad.zip"
            data["mg_abi"] = dict(v3_abi, version=2)
            save_to_zip_file(bad_path, data, params, variables)
            with self.assertRaises(ValueError):
                resume_source(bad_path, env)


if __name__ == "__main__":
    unittest.main()
