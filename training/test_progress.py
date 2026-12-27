import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from zipfile import ZipFile

from academy import CORE, activate, advance, budget, capture, configure, initial, score_exam
from center import Handler, plan
from curriculum import Curriculum
from library import snapshot, checked
from schedule import PROFILES, recover
from test_schedule import result


class Learning(unittest.TestCase):
    def test_local_only(self):
        server=SimpleNamespace(local_access=True,server_address=("127.0.0.1",3100))
        h=SimpleNamespace(server=server,client_address=("127.0.0.1",1),headers={"Host":"localhost:3100"})
        self.assertTrue(Handler.local_access(h))
        for header in [{"Origin":"https://other.test"},{"Host":"evil:3100"},{"Sec-Fetch-Site":"cross-site"}]:
            h.headers={"Host":"localhost:3100",**header}
            self.assertFalse(Handler.local_access(h))
        for cpu in range(1,21):
            with patch("center.cpu_count",return_value=cpu):
                for profile in PROFILES:
                    for backend in ("fabric","sim"):
                        n=plan(backend,profile)["workers"]
                        self.assertEqual(512//n*n,512)
                        if backend=="fabric": self.assertLessEqual(n,2)

    def test_frozen_exam(self):
        rows=[dict(course=CORE[i%8],steps=20,hp=20,scenario="zombie",timeout=False,
                   success=i not in (0,8,16,24)) for i in range(56)]
        self.assertFalse(score_exam(rows,1,"sim")["passed"])
        rows[0]["success"]=True
        self.assertTrue(score_exam(rows,1,"sim")["passed"])
        rows[0]["course"]="axe"
        self.assertFalse(score_exam(rows,1,"sim")["passed"])

    def test_persistence(self):
        b=initial()
        activate(b,"fabric",3)
        capture(b,dict(primary=47,primaryRecent=[1,0,1],added=900))
        activate(b,"sim",3)
        self.assertEqual(b["primary"],0)
        c=Curriculum(CORE,"fabric")
        configure(c,3,"adaptive","auto",False,json.loads(json.dumps(b)))
        self.assertEqual((c.primary_count,c.main,c.primary_steps),(47,[1,0,1],900))
        for _ in range(4):
            r=result(3,"fabric")
            r.update(passed=False,wins=40)
            advance(b,r,"auto")
        self.assertEqual(budget(b,"fabric",3),60)
        self.assertTrue(b["stalled"] and b["tutor"])
        advance(b,result(3,"fabric"),"auto")
        self.assertFalse(b["stalled"])
        self.assertEqual(b["entropyEvent"][0],"reset")

    def test_recovery(self):
        with tempfile.TemporaryDirectory() as d:
            d=Path(d)
            p=dict(rev=0)
            for i,(msg,delay) in enumerate([("Arena timeout: reset",30),("Disconnected from training server",120),
                                             ("JVM exited unexpectedly",600),("Arena timeout: step",0)]):
                (d/"console.log").write_text("RuntimeError: "+msg)
                self.assertEqual(recover(p,d,1000*i)["delay"],delay)
            for msg in ["Arena reset not confirmed","Bad observation or action mask","random bug"]:
                (d/"console.log").write_text("RuntimeError: "+msg)
                self.assertEqual(recover(p,d,10000)["category"],"fatal")

    def test_immutable_baseline(self):
        with tempfile.TemporaryDirectory() as d:
            d=Path(d)
            f=d/"1234567890123456-1234abcd"/"checkpoint.zip"
            f.parent.mkdir()
            with ZipFile(f,"w") as z:
                z.writestr("data",json.dumps(dict(mg_abi=dict(version=4),num_timesteps=23)))
            key=snapshot(d,f,"V4")["id"]
            f.write_bytes(b"changed")
            with self.assertRaises(ValueError): snapshot(d,f,"V4")
            self.assertEqual(checked(d,key)[1]["steps"],23)
            with self.assertRaises(ValueError): checked(d,"../"+key)

class RangedPractice(unittest.TestCase):
    def test_ranged_diagnostics_exclude_escapes_and_cover_both_weapons(self):
        from academy import ranged_summary
        import numpy as np
        cur=Curriculum(CORE+["fist"],"fabric")
        configure(cur,3,"adaptive","auto",True)
        env=SimpleNamespace(np_random=np.random.default_rng(20))
        for i in range(16):
            cur.assign(env)
            if i>=14:
                self.assertEqual(env.course,["bow","crossbow"][i-14])
                self.assertEqual(env.lesson,"skeleton")
        sim = Curriculum(CORE + ["fist"], "sim")
        configure(sim, 3, "adaptive", "auto", True)
        sim.sequence = 17
        sim.assign(env)
        self.assertEqual((env.course, env.lesson, env.review), ("arsenal", "skeleton", False))
        sample=dict(course="bow",scenario="skeleton",success=False,timeout=True,
                    ranged=dict(shots=2,cancelled=dict(close=1)))
        summary=ranged_summary([sample,dict(sample,scenario="escape",success=True)])
        self.assertEqual(summary["bow"]["rounds"],1)
        self.assertEqual(summary["bow"]["cancelled"],{"close":1})
        self.assertEqual(summary["bow"]["timeouts"],1)
