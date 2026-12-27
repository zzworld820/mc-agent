import tempfile
from pathlib import Path
import unittest

import torch
from sb3_contrib import MaskablePPO

from combat import CombatEnv, resume_source, export
from encoder import TerrainEncoder


class Inheritance(unittest.TestCase):
    def test_expand_adam_and_preserve_inputs(self):
        torch.set_num_threads(1)
        with tempfile.TemporaryDirectory() as tmp, CombatEnv() as a, CombatEnv(version=5) as b:
            folder=Path(tmp)
            old=folder/"old.zip"
            model=MaskablePPO("MlpPolicy",a,n_steps=16,batch_size=16,n_epochs=1,device="cpu",
                policy_kwargs=dict(net_arch=[128,128],features_extractor_class=TerrainEncoder,
                features_extractor_kwargs=dict(grid=a.abi["grid"],categories=len(a.abi["blocks"]))))
            model.learn(16)
            model.mg_abi=a.abi
            model.save(old)
            raw=old.read_bytes()
            new=MaskablePPO.load(resume_source(old,b),env=b,device="cpu")
            slot=a.abi["grid"]["offset"]
            for before,after in zip(model.policy.parameters(),new.policy.parameters(),strict=True):
                for x,y in [(before,after)]+[(model.policy.optimizer.state[before][k],
                        new.policy.optimizer.state[after][k]) for k in ("exp_avg","exp_avg_sq")]:
                    if x.shape==y.shape:
                        self.assertTrue(torch.equal(x,y))
                    elif x.shape[0]!=y.shape[0]:
                        self.assertTrue(torch.equal(x,y[:x.shape[0]]))
                        self.assertFalse(torch.any(y[x.shape[0]:]))
                    else:
                        n=y.shape[1]-x.shape[1]
                        self.assertTrue(torch.equal(x,torch.cat([y[:,:slot],y[:,slot+n:]],dim=1)))
                        self.assertFalse(torch.any(y[:,slot:slot+n]))
            new.learn(16)
            export(new,b,folder)
            self.assertEqual(raw,old.read_bytes())
            new.save(folder/"expanded.zip")
            with self.assertRaises(ValueError):
                resume_source(folder/"expanded.zip",a)
            with CombatEnv(scenario="duel",course="arsenal",version=6) as duel:
                path=folder/"expanded.zip"
                before=path.read_bytes()
                pvp=MaskablePPO.load(resume_source(path,duel),env=duel,device="cpu")
                pvp.learn(16)
                export(pvp,duel,folder)
                self.assertEqual(path.read_bytes(),before)
                pvp.save(folder/"pvp.zip")
                with self.assertRaises(ValueError):
                    resume_source(folder/"pvp.zip",b)

    def test_same_version_dig_extension_keeps_legacy_policy_and_rival_inputs(self):
        import gymnasium as gym
        import numpy as np

        torch.set_num_threads(1)
        for version,layout in [(5,"placement"),(6,"duel")]:
            with self.subTest(version=version), tempfile.TemporaryDirectory() as tmp, CombatEnv(
                    scenario="duel" if version==6 else "zombie", course="arsenal", version=version) as env:
                old=env.formats[layout]
                # Construct an authentic pre-extension policy without reading the user's archive.
                class Previous(gym.Env):
                    observation_space=gym.spaces.Box(-1,1,(len(old["features"]),),np.float32)
                    action_space=gym.spaces.Discrete(len(old["actions"]))

                model=MaskablePPO("MlpPolicy",Previous(),n_steps=16,batch_size=16,n_epochs=1,device="cpu",
                    policy_kwargs=dict(net_arch=[128,128],features_extractor_class=TerrainEncoder,
                    features_extractor_kwargs=dict(grid=old["grid"],categories=len(old["blocks"]))))
                model.mg_abi=old
                path=Path(tmp)/"old.zip"
                model.save(path)
                upgraded=MaskablePPO.load(resume_source(path,env),env=env,device="cpu")
                obs,_=env.reset(seed=12)
                idx=[env.abi["features"].index(k) for k in old["features"]]
                mask=env.action_masks()
                mask[len(old["actions"]):]=False
                for policy,x,m in [(model,obs[idx],mask[:len(old["actions"])]),(upgraded,obs,mask)]:
                    value=torch.tensor(x).reshape(1,-1)
                    dist=policy.policy.get_distribution(value,action_masks=m.reshape(1,-1))
                    probs=dist.distribution.probs[0,:len(old["actions"])]
                    if policy is model:
                        reference=probs
                    else:
                        torch.testing.assert_close(reference,probs)
                upgraded.learn(16)

    def test_terrain_practice_is_optional_bounded_and_training_only(self):
        for version in (5,6):
            with CombatEnv(version=version,scenario="duel" if version==6 else "zombie",course="sword") as env:
                def actions():
                    return {k for k,ok in zip(env.abi["actions"],env.action_masks()) if ok}
                env.reset(seed=12)
                self.assertIn("forward",actions())
                env.terrain_training=True
                env.reset(seed=12)
                self.assertEqual(actions(),{"wait","dig_front_down","dig_below"})
                env.step(env.abi["actions"].index("wait"))
                self.assertIn("forward",actions())
                env.reset(seed=12)
                env.step(env.abi["actions"].index("dig_front_down"))
                for _ in range(2):
                    env.step(env.abi["actions"].index("wait"))
                self.assertIn("place_below",actions())
                self.assertNotIn("forward",actions())
                env.step(env.abi["actions"].index("place_below"))
                self.assertIsNone(env.practice)
                env.build=False
                env.reset(seed=12)
                self.assertIsNone(env.practice)

    def test_exercise_softens_saturated_wait_only_for_tool_mask(self):
        from combat import TerrainPracticeDistribution
        actions=["wait","strike","dig_front","place_left"]
        logits=torch.tensor([[20.,19.,0.,0.]]*3,requires_grad=True)
        mask=torch.tensor([[1,1,1,1],[1,0,1,0],[1,0,0,1]],dtype=torch.bool)
        d=TerrainPracticeDistribution(actions).proba_distribution(logits)
        d.apply_masking(mask)
        p=d.distribution.probs
        torch.testing.assert_close(p[0],torch.softmax(logits[0],dim=0))
        self.assertGreater(float(p[1,2].detach()),.2)
        self.assertGreater(float(p[2,3].detach()),.2)
        self.assertEqual(p[~mask].sum().item(),0)
        d.log_prob(torch.tensor([1,2,3])).sum().backward()
        self.assertTrue(torch.isfinite(logits.grad).all())
