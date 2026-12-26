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
