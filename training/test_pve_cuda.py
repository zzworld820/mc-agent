import unittest

import torch

from pve_cuda import GraphSampler
from pve_train import training_settings


class SamplingTests(unittest.TestCase):
    def test_budget(self):
        for size,n,t,total in (("XL",16,64,1024), ("XXL",32,128,4096), ("XXL",64,64,4096)):
            opts = dict(length=t, sampler="cuda-graph")
            args = training_settings(size,n,{"sampling": {size: opts}})
            self.assertTrue(args.cuda_graph)
            self.assertEqual(args.length * args.workers, total)
            self.assertFalse(training_settings(size,n,{}).cuda_graph)
            for length in (t-1, t*2, 0):
                with self.assertRaises(ValueError):
                    training_settings(size,n,{"sampling": {size: dict(length=length)}})
        args = training_settings("3XL",8,{"sampling":{"3XL": opts}})
        self.assertFalse(args.cuda_graph)
        self.assertEqual(args.length,256)

    @unittest.skipUnless(torch.cuda.is_available(), "CUDA only")
    def test_graph_replays_updated_weights_and_preserves_rollout(self):
        from combat import ROOT, parallel_envs
        from pve_common import SEED
        from pve_pipe import PipeArena, PROTOCOL
        from pve_policy import PPO
        for size in ("XL", "XXL"):
            args=training_settings(size,4,{"sampling":{size:dict(pipe=PROTOCOL)}})
            with parallel_envs(args,PipeArena,ROOT) as (_,vec):
                p=PPO(vec,size,"cuda",SEED[size],args.batch)
                x=(p.obs[None],p.state,p.starts[None])
                p.sampler=GraphSampler(p.net,*x)
                initial=p.sampler(*x)
                stored=[y.clone() for y in initial]
                r=p.collect(128,lambda:False,lambda:None)
                diag=p.update(r)
                self.assertLess(diag["replayError"],1e-3)
                current=p.sampler(*x)
                self.assertFalse(torch.equal(initial[0],current[0]))
                for old,ref,a,b in zip(initial,stored,current,p.cpu(*x)):
                    self.assertTrue(torch.equal(old,ref))
                    torch.testing.assert_close(a,b,atol=2e-4,rtol=1e-4)
