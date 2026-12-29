import tempfile
import unittest
from pathlib import Path

import numpy as np
import torch

from combat import CombatEnv, ROOT as PROJECT, parallel_envs
from pve_common import ARCH, settings, terrain
from pve_policy import Policy,PPO,gae


class Contract(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        torch.set_num_threads(2)

    def test_node_memory(self):
        with tempfile.TemporaryDirectory() as tmp, CombatEnv(version=5) as env:
            x,_=env.reset(seed=73)
            y,_=env.reset(seed=799)
            a,b,c=[dict(obs=z.tolist(),mask=[True]*env.action_space.n,reset=r)
                   for z,r in [(x,True),(y,False),(y,True)]]
            for size in ARCH:
                with self.subTest(size=size),torch.no_grad():
                    torch.manual_seed(73)
                    model=Policy(env,size)
                    path=Path(tmp)/"candidate.json"
                    model.export(path)
                    env.call(op="load",file=str(path))
                    seq=[a]+[b]*36+[c,b]
                    obs=torch.tensor([q["obs"] for q in seq])[:,None]
                    logits,_,h=model(obs,model.initial(1),torch.tensor([q["reset"] for q in seq])[:,None])
                    data=env.call(op="predict",cases=seq)
                    self.assertEqual(data["picks"],logits[:,0].argmax(-1).tolist())
                    np.testing.assert_allclose(data["logits"],logits[-1,0],atol=5e-7)
                    continuous=env.call(op="predict",cases=seq[:-2])["logits"]
                    reset=env.call(op="predict",cases=[c])["logits"]
                    np.testing.assert_allclose(continuous,logits[-3,0],atol=5e-7)
                    np.testing.assert_allclose(reset,logits[-2,0],atol=5e-7)
                    diff=np.max(np.abs(np.array(continuous)-reset))
                    print(size,model.identity()["parameters"],"37-step memory effect",diff)
                    if size=="XL": self.assertLess(diff,1e-7)
                    else: self.assertGreater(diff,1e-6)
                    pair=obs.repeat(1,2,1)
                    resets=torch.zeros(39,2)
                    resets[-1,1]=1
                    out=model(pair,model.initial(2),resets)[0]
                    np.testing.assert_allclose(out[-1,1],reset,atol=5e-7)
                    if size!="XL": self.assertGreater(float((out[-1,0]-out[-1,1]).abs().max()),1e-6)

    def test_resume(self):
        size="XXL"
        with parallel_envs(settings(size,2),CombatEnv,PROJECT) as (_,vec):
            model=PPO(vec,size,"cpu",91,64)
            for _ in range(2):
                roll=model.collect(64,lambda:False,lambda:None)
                self.assertTrue(roll[3].gather(2,roll[4].unsqueeze(-1)).all())
                result=model.update(roll)
                self.assertLess(result["replayError"],1e-4)
                self.assertGreater(min(result["memoryGrad"]),0)
                self.assertGreater(result["delta"],0)
            save=model.save()
            restored=PPO(vec,size,"cpu",91,64,save,lr=.00015)
            self.assertEqual(restored.opt.param_groups[0]["lr"],.00015)
            self.assertGreater(len(restored.opt.state),0)
            self.assertEqual(restored.book.steps,256)
            self.assertFalse(restored.state.any())
            self.assertEqual(restored.updates,model.updates)
            self.assertTrue(all(torch.equal(x,y) for x,y in zip(restored.net.parameters(),model.net.parameters())))
            with self.assertRaises(ValueError):
                PPO(vec,"XL","cpu",91,64,save)

    def test_truncation(self):
        rewards=torch.tensor([[1.],[2.+.98*3],[50.]])
        adv=gae(rewards,torch.zeros_like(rewards),torch.tensor([[False],[True],[False]]),torch.tensor([5.]))
        np.testing.assert_allclose(adv[:,0],[1+.98*.95*4.94,4.94,54.9],rtol=1e-5)

    def test_strata(self):
        import random
        from collections import Counter
        rng=random.Random(31)
        self.assertEqual({terrain(rng,99999) for _ in range(100)},{"flat"})
        counts=Counter(terrain(rng,1000000) for _ in range(100000))
        for k,v in zip(("flat","hills","cover","complex"),(.30,.20,.20,.15)):
            self.assertAlmostEqual(counts[k]/100000,v,delta=.005)
        self.assertAlmostEqual((counts["trench"]+counts["water"])/100000,.15,delta=.005)


class Operation(unittest.TestCase):
    def test_high_tier_pacing(self):
        from unittest.mock import patch
        from types import SimpleNamespace
        from pve_power import Pace
        from pve_common import read
        with tempfile.TemporaryDirectory() as folder, \
                patch('pve_power.signals') as signals, patch('pve_power.output') as output, \
                patch('pve_power.os.cpu_count',return_value=10), patch('pve_power.time.sleep') as sleep:
            for idle,ac,alarm,usage,fast in [
                (1900,True,False,"50",True),(1900,True,False,"920",False),
                (1900,True,False,"unknown",False),(1700,True,False,"50",False),
                (100,True,False,"50",False),(1900,False,False,"50",False),
                (1900,True,True,"50",False)]:
                p=Pace(Path(folder),SimpleNamespace(envs=[]))
                signals.return_value=(idle,ac,alarm)
                output.return_value=usage
                p.window-=1
                sleep.reset_mock()
                p()
                self.assertIs(read(p.path)["unpaced"],fast)
                self.assertEqual(sleep.called,not fast)
                if fast:
                    signals.return_value=(0,True,False)
                    p.next=0
                    p.window-=1
                    p()
                    self.assertTrue(sleep.called)
                    self.assertEqual(read(p.path)["target"],50)

    def test_manual_mode(self):
        import pve_api
        from pve_power import Pace, selected
        from pve_common import read
        from types import SimpleNamespace
        from unittest.mock import patch
        server=SimpleNamespace(center=SimpleNamespace(name="mac"))
        with tempfile.TemporaryDirectory() as tmp, patch.object(pve_api,"ROOT",Path(tmp)), patch.object(pve_api,"END",float("inf")), patch("pve_power.signals") as signals, patch("pve_power.output",return_value="2"):
            folder=Path(tmp)/"3XL"
            self.assertEqual(selected(folder),"auto")
            pace=Pace(folder,SimpleNamespace(envs=[]))
            def choose(mode,size="3XL"):
                return pve_api.post(server,dict(action="power",mode=mode,size=size),None)
            with self.assertRaises(ValueError): choose("bad")
            with self.assertRaises(ValueError): choose("office","XXL")
            for mode,idle,ac,pressure,target in [
                ("performance",1,True,False,90),("office",2100,True,False,50),
                ("auto",620,True,False,80),("performance",1,False,False,50),
                ("performance",None,True,False,50),("performance",1,True,True,30)]:
                choose(mode)
                signals.return_value=(idle,ac,pressure)
                pace.next=0
                pace()
                self.assertEqual(read(pace.path)["target"],target)
                self.assertEqual(read(pace.path)["mode"],mode)
                self.assertEqual(pace.unpaced,target==90)

    def test_budget(self):
        from pve_power import Budget
        b=Budget()
        for at,idle,ac,pressure,target in [
            (0,599,True,False,50),(4,600,True,False,80),(8,1800,True,False,90),
            (12,0,True,False,50),(16,5000,False,False,50),(20,None,False,False,50),
            (24,5000,True,True,30),(90,5000,True,False,30),(122,5000,True,False,50),
            (182,5000,True,False,80),(242,5000,True,False,90),(245,1,True,False,50)]:
            self.assertEqual(b.adjust(idle,ac,pressure,at)[0],target)

    def test_clock(self):
        from pve_common import START,END,round_due,slots
        plan={"mode":"rotate","epoch":START,"workers":{"XXL":16,"XL":16}}
        self.assertEqual(slots(plan,START+4199),{"XXL":16})
        self.assertEqual(slots(plan,START+4200),{"XL":16})
        self.assertEqual(slots(plan,START+6000),{"XXL":16})
        self.assertEqual(slots(plan,END),{})
        self.assertEqual(slots(plan,END+86400),{})
        self.assertEqual([round_due(s,START+10800) for s in ARCH],[0,1,0])
        self.assertEqual([round_due(s,START+12000) for s in ARCH],[1,1,1])

    def test_stop_exam(self):
        from pve_train import train,final,load
        from pve_common import read
        import time
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as temp, patch("pve_train.round_due",return_value=0):
            folder=Path(temp)
            for i in range(2):
                n=[0]
                def stopping():
                    n[0]+=1
                    return n[0]>=270
                train(folder,"XL",{},1,stopping,device="cpu")
                data=load(folder/"latest.pt","XL")
                self.assertGreaterEqual(data["progress"]["steps"],256*(i+1))
                self.assertEqual(data["updates"],5*(i+1))
            final(folder,"XL",[("creeper","complex",200001,1001)])
            self.assertTrue(read(folder/"best.exam.json")["reuse"])
            self.assertTrue((folder/"done.json").exists())
            latest=(folder/"latest.pt").stat().st_mtime_ns
            train(folder,"XL",{},1,lambda:False,device="cpu",until=time.time()-2)
            self.assertEqual(latest,(folder/"latest.pt").stat().st_mtime_ns)


class Isolation(unittest.TestCase):
    def test_corrupt_checkpoint_recovery(self):
        from pve_train import recover
        from pve_common import RUN, SEED
        with tempfile.TemporaryDirectory() as tmp:
            folder=Path(tmp)
            data=dict(identity=dict(run=RUN,size="XL",arch="MLP"),seed=SEED["XL"],
                      progress=dict(steps=2048),book=dict(steps=2048))
            torch.save(data,folder/"previous.pt")
            latest=folder/"latest.pt"
            latest.write_bytes(b"corrupt")
            self.assertEqual(recover(folder,"XL"),data)
            self.assertEqual(latest.read_bytes(),(folder/"previous.pt").read_bytes())
            latest.unlink()
            torch.save(dict(data,seed=SEED["XXL"]),latest)
            with self.assertRaises(ValueError): recover(folder,"XL")

    def test_benchmark_gates(self):
        from pve_bench import choose
        rows=[dict(total=100,errors=[]),dict(total=80,errors=[])]
        for a,b,error in [(69,60,[]),(80,15,[]),(90,50,["过热"])]:
            rows.append(dict(total=a+b,workers={"XXL":16,"XL":4},rates={"XXL":a,"XL":b},errors=error))
        self.assertEqual(choose(rows)["mode"],"rotate")
        rows.append(dict(total=120,workers={"XXL":12,"XL":4},rates={"XXL":74,"XL":46},errors=[]))
        self.assertEqual(choose(rows)["workers"],{"XXL":12,"XL":4})

    def test_rotation_recovery(self):
        from pve_train import train,load
        from pve_common import slots,START,lock
        from unittest.mock import patch
        plan=dict(mode="rotate",epoch=START,workers={"XL":1,"XXL":2})
        updates={}
        with tempfile.TemporaryDirectory() as temp,patch("pve_train.round_due",return_value=0):
            torch.set_num_threads(1)
            for elapsed in [100,4300,6050,10205]:
                (size,n),=slots(plan,START+elapsed).items()
                folder=Path(temp)/size
                with lock(folder):
                    with self.assertRaises(BlockingIOError): lock(folder)
                    calls=iter(range(300))
                    train(folder,size,plan,n,lambda:next(calls)>=269,device="cpu")
                data=load(folder/"latest.pt",size)
                self.assertGreater(data["updates"],updates.get(size,0))
                updates[size]=data["updates"]
                with self.assertRaises(ValueError):
                    load(folder/"latest.pt","XL" if size=="XXL" else "XXL")
            self.assertEqual(updates,{"XL":10,"XXL":10})

    def test_exam_separation(self):
        from pve_exam import cases
        from pve_common import MOBS,FIELDS,category
        stage,final=list(cases()),list(cases(True))
        self.assertEqual((len(stage),len(final)),(60,120))
        self.assertEqual(len({v for case in stage+final for v in case[2:]}),360)
        for suite in [stage,final]:
            self.assertEqual({(m,category(f)) for m,f,_,_ in suite},{(m,f) for m in MOBS for f in FIELDS})

    def test_time_and_step_match(self):
        from pve_report import matches
        a=dict(seconds=1000,steps=2000,win=60,n=60,standard="test",round=1)
        b=dict(a,seconds=1050,steps=1500,win=52)
        c=dict(a,seconds=1250,steps=2000,win=50)
        models={"XL":{"stages":[a]},"XXL":{"stages":[b,c]}}
        self.assertIn("+8.00",next(matches(models,"seconds")))
        self.assertIn("+10.00",next(matches(models,"steps")))


class MacMemory(unittest.TestCase):
    def test_lstm_projection_matches_cell_with_episode_resets(self):
        from pve_mps import lstm_sequence
        for device in (["cpu","mps"] if torch.backends.mps.is_available() else ["cpu"]):
            torch.manual_seed(83)
            cell=torch.nn.LSTMCell(29,16).to(device)
            x=torch.randn(32*8,29,device=device,requires_grad=True)
            state=torch.randn(8,32,device=device,requires_grad=True)
            cases=[
                torch.zeros(32,8,dtype=torch.bool),
                torch.ones(32,8,dtype=torch.bool),
            ]
            mixed=torch.zeros(32,8,dtype=torch.bool)
            mixed[0,2]=mixed[1,0]=mixed[7,3]=mixed[8,3]=mixed[19,5]=mixed[31,1]=True
            cases.append(mixed)
            head_only=torch.zeros(32,8,dtype=torch.bool)
            head_only[0,4]=True
            cases.append(head_only)
            inputs=(x,state,*cell.parameters())
            def grads(pair):
                return torch.autograd.grad(sum(y.square().sum() for y in pair),inputs)
            for starts_cpu in cases:
                starts=starts_cpu.to(device)
                h,c=state.chunk(2,1)
                ys=[]
                for row,reset in zip(x.view(32,8,-1),starts):
                    keep=1-reset.float()[:,None]
                    h,c=cell(row,(h*keep,c*keep))
                    ys.append(h)
                ref=(torch.cat(ys),torch.cat((h,c),1))
                ref_g=grads(ref)
                splits=torch.nonzero(starts_cpu[1:].any(dim=1),as_tuple=False).flatten().tolist()
                for pre in (None, splits):
                    out=lstm_sequence(cell,x,state,starts,pre)
                    for a,b in zip((*ref,*ref_g),(*out,*grads(out))):
                        torch.testing.assert_close(a,b,atol=2e-5,rtol=1e-4)

    def test_mps_backward_stays_on_pool_thread(self):
        import threading
        import pve_mps
        from unittest.mock import patch
        seen = []
        device = "mps" if torch.backends.mps.is_available() else "cpu"
        with torch.autograd.set_multithreading_enabled(True), \
                patch.object(pve_mps, "_pool_api", return_value=(lambda: 17, lambda _: None)):
            with pve_mps.batch_pool():
                self.assertFalse(torch.autograd.is_multithreading_enabled())
                x = torch.ones(1, device=device, requires_grad=True)
                x.register_hook(lambda grad: seen.append(threading.get_ident()))
                x.square().sum().backward()
                self.assertEqual(x.grad.item(), 2)
            self.assertTrue(torch.autograd.is_multithreading_enabled())
            self.assertEqual(seen, [threading.get_ident()])

    def test_pool_exception(self):
        import pve_mps
        from unittest.mock import Mock, patch
        pop = Mock()
        before = torch.autograd.is_multithreading_enabled()
        with patch.object(pve_mps, "_pool_api", return_value=(lambda: 17, pop)):
            with self.assertRaises(ValueError):
                with pve_mps.batch_pool():
                    raise ValueError("cancel batch")
        pop.assert_called_once_with(17)
        self.assertEqual(torch.autograd.is_multithreading_enabled(), before)

    def test_bounded_recycle(self):
        from pve_mps import GIB, MemoryWatch
        from pve_common import read
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            m = MemoryWatch(folder)
            m.baseline = GIB // 2
            def check(t, used):
                m.sample = dict(at=t)
                return m.needs_recycle(used, t)
            # An isolated spike, or even several samples below the absolute limit.
            for i, used in enumerate([2*GIB, 2*GIB, GIB, 7*GIB//4, 7*GIB//4, 7*GIB//4]):
                self.assertFalse(check(i*60, used))
            for i in range(2):
                self.assertFalse(check(360+i*60, 2*GIB))
            self.assertTrue(check(480, 2*GIB))
            self.assertFalse(check(540, 2*GIB))
            for i in range(1, 5):
                self.assertEqual(check(480+i*21600, 2*GIB), i<4)
            self.assertEqual(len(read(folder/"memory-restarts.json")), 4)
            m = MemoryWatch(folder)
            m.baseline = 2*GIB
            for i in range(3):
                self.assertFalse(m.needs_recycle(2*GIB, 120000+i*60))
            self.assertEqual(m.high, 0)

    def test_minute_sampling_and_read_failure(self):
        from pve_mps import GIB, MemoryWatch
        from pve_common import read
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            m = MemoryWatch(folder)
            with patch("pve_mps.time.monotonic", side_effect=[1, 2, 62, 125]), \
                    patch("pve_mps.footprint", side_effect=[GIB, 2*GIB, OSError("unavailable")]), \
                    patch("torch.mps.current_allocated_memory", return_value=0), \
                    patch("torch.mps.driver_allocated_memory", return_value=0):
                for i in range(4):
                    self.assertFalse(m.check({"steps": i*2048}, i*40))
            rows = read(folder/"memory.json")
            self.assertEqual([r["updates"] for r in rows], [0, 80])
            self.assertEqual(rows[1]["growthMiB"], 1024)
            self.assertEqual(m.high, 0)

    @unittest.skipUnless(torch.backends.mps.is_available(), "MPS required")
    def test_mps_recycle_and_resume(self):
        from pve_train import train, load
        from pve_common import read
        from unittest.mock import patch
        # Exercise the production memory exit path with an isolated checkpoint.
        with tempfile.TemporaryDirectory() as tmp, patch("pve_train.round_due", return_value=0), \
                patch("pve_train.Pace", return_value=lambda: None), \
                patch("pve_mps.MemoryWatch.needs_recycle", return_value=True):
            folder = Path(tmp)
            torch.set_num_threads(2)
            for i in [1, 2]:
                checks = iter(range(1000))
                train(folder, "3XL", {}, 1, lambda: next(checks) >= 270, device="mps")
                state = read(folder/"status.json")
                self.assertEqual(state["phase"], "waiting")
                self.assertGreater(state["memory"]["footprintMiB"], 0)
                ckpt = load(folder/"latest.pt", "3XL")
                self.assertEqual(ckpt["progress"]["steps"], 256*i)
                self.assertEqual(ckpt["progress"]["discarded"], 0)
                self.assertEqual(ckpt["updates"], 5*i)
                self.assertFalse((folder/"final.pt").exists())
                del ckpt
