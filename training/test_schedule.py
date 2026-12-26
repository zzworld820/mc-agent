"""Exercise scheduling with a controllable clock and no live servers."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import numpy as np
from academy import CORE, thresholds, advance, configure, initial, score_exam, LESSONS, WEAPONS
from center import Center, save
from curriculum import Curriculum
from schedule import validate

def stage(**kw):
    return dict(dict(mode="auto",profile="auto",start=0,kind="minutes",value=120,
                     weapon="adaptive",drill="auto"),**kw)


def result(grade=1,backend="sim",win=True):
    return score_exam([dict(steps=30,hp=18 if win else 0,success=win,timeout=False,
                            scenario=LESSONS[grade-1][0], course=CORE[i%8]) for i in range(thresholds(grade,backend)["trials"])],grade,backend)


class Progress(unittest.TestCase):
    def test_grade_and_demote(self):
        a=initial()
        advance(a,result(),"auto")
        self.assertEqual((a["grade"],a["preferred"]),(1,"fabric"))
        advance(a,result(1,"fabric"),"auto")
        self.assertEqual(a["grade"],2)
        for i in range(3):
            advance(a,result(2,"fabric",False),"auto")
            self.assertEqual(a["grade"],2 if i<2 else 1)
        self.assertFalse(a["graduated"])
        self.assertGreater(a["failures"],0)

    def test_held_out_checks_not_just_win_rate(self):
        rows=[dict(steps=25,hp=10,success=True,timeout=False,scenario="zombie",course=CORE[i%8]) for i in range(56)]
        self.assertFalse(score_exam(rows,1,"sim")["passed"])
        for row in rows:
            row.update(hp=20,steps=125)
        self.assertFalse(score_exam(rows,1,"sim")["passed"])
        for row in rows:
            row.update(steps=50)
        self.assertTrue(score_exam(rows,1,"sim")["passed"])
        rows.pop()
        self.assertFalse(score_exam(rows,1,"sim")["passed"])

    def test_training_does_not_get_stuck_on_hoes(self):
        cur=Curriculum(WEAPONS,"sim")
        configure(cur,6,"adaptive","auto",False)
        env=SimpleNamespace(np_random=np.random.default_rng(22))
        tools=0
        for i in range(2000):
            cur.assign(env)
            tools+=env.course in ("hoe","fist")
            cur.record(dict(course=env.course,level=env.level,review=env.review,success=env.course not in ("hoe","fist")))
        self.assertEqual(tools,50)
        self.assertEqual(cur.primary_count,1100)
        self.assertEqual(len(cur.main),100)

    def test_no_sim_graduation(self):
        a=initial()
        for g in range(1,13):
            advance(a,result(g),"sim")
        self.assertEqual(a["grade"],1)
        self.assertFalse(a["graduated"])
        for g in range(1,13):
            advance(a,result(g,"fabric"),"fabric")
        self.assertTrue(a["graduated"])

    def test_world_death_does_not_count_as_weapon_failure(self):
        cur=Curriculum(WEAPONS,"fabric")
        configure(cur,12,"adaptive","survival",False)
        before=cur.snapshot()
        env=SimpleNamespace()
        cur.assign(env)
        self.assertEqual((env.lesson,env.course),("survival","arsenal"))
        cur.record(dict(scenario=env.lesson,course=env.course,success=False,level=0,review=env.review))
        self.assertEqual(cur.snapshot(),before)
        self.assertEqual(cur.primary_count,0)


class Plan(unittest.TestCase):
    def setUp(self):
        t=TemporaryDirectory()
        self.addCleanup(t.cleanup)
        self.root=Path(t.name)
        self.launch=Mock(side_effect=lambda *a,**kw:Mock(poll=Mock(return_value=None)))
        self.now=2_000_000_000
        for ctx in [patch("center.fabric_ready",return_value=True),
                    patch("schedule.time.time",side_effect=lambda:self.now)]:
            ctx.start()
            self.addCleanup(ctx.stop)
        self.c=Center(self.root,self.launch)
        self.s=self.c.scheduler
        self.s.host.update(memory=5,disk=40,profile="normal")

    def start(self,*stages):
        self.c.control("start",dict(resume="new",stages=list(stages)))

    def action(self,name,**kw):
        self.c.control(name,dict(plan=self.s.p["id"],rev=self.s.p["rev"],**kw))

    def finish(self,code=0,exam=None):
        d=self.c.current
        if exam:
            save(d/"exam.json",exam)
        elif not code:
            (d/"checkpoint.zip").write_bytes(b"test")
        self.c.proc.poll.return_value=code
        self.c.service()
        return d

    def test_validation(self):
        for args in [dict(value=0),dict(value=1.25),dict(value=True),dict(start=-2),
                     dict(mode="fabric",drill="clutch"),dict(mode="sim",drill="survival"),
                     dict(weapon="bad"),dict(kind="until",value=self.now),dict(profile="max"),
                     dict(mode="fab"),dict(kind="bad"),dict(start=self.now-3600)]:
            with self.assertRaises(ValueError):
                self.start(stage(**args))
        with self.assertRaises(ValueError):
            self.start(stage(kind="forever",value=0),stage())
        with self.assertRaises(ValueError):
            validate([stage(mode="fabric")],False,self.now)
        self.launch.assert_not_called()

    def test_timed_chain_and_override(self):
        self.start(stage(mode="sim",start=self.now+60,kind="until",value=self.now+300),
                   stage(mode="fabric",profile="eco",value=1))
        self.assertIsNone(self.c.proc)
        with self.assertRaises(ValueError):
            self.c.control("challenge",dict(action="open"))
        self.now+=60
        self.c.service()
        self.assertEqual(self.s.p["backend"],"sim")
        self.now+=240
        self.c.service()
        self.assertTrue((self.c.current/"stop").exists())
        old=self.finish()
        self.assertEqual(self.s.p["backend"],"fabric")
        self.assertEqual(self.launch.call_args.args[0][-1],str(old/"checkpoint.zip"))
        self.assertEqual(self.s.p["profile"],"eco")
        self.now+=60
        self.c.service()
        self.finish()
        self.assertEqual(self.s.p["state"],"finished")
        self.assertIsNone(self.c.proc)

    def test_pause_and_reconfigure(self):
        self.start(stage())
        old=self.c.current
        self.now+=90
        self.action("adjust",stages=[stage(value=5)])
        self.assertEqual(self.c.current,old)
        self.action("pause")
        self.finish()
        self.now+=3600
        self.assertEqual(self.s.view()["elapsed"],90)
        self.action("continue")
        self.assertEqual(self.s.view()["elapsed"],90)
        self.action("adjust",stages=[stage(value=5,mode="fabric")])
        self.finish()
        self.assertEqual(self.s.p["backend"],"fabric")
        self.action("stop")
        self.finish()
        self.assertFalse(self.s.running())

    def test_exam_switch_and_checkpoint(self):
        self.start(stage())
        save(self.c.current/"status.json",dict(primary=2000,total=2400,added=300000))
        self.c.service()
        d=self.finish()
        self.assertTrue(self.s.p["exam"])
        self.assertIn("--exam",self.launch.call_args.args[0])
        saved=self.finish(exam=result())
        self.assertEqual((saved/"graduate.zip").read_bytes(),b"test")
        self.assertEqual(self.s.p["backend"],"fabric")
        self.assertEqual(self.s.p["book"]["grade"],1)
        self.assertEqual(self.s.p["source"],saved.name+"/graduate")

    def test_interrupted_and_disk(self):
        self.start(stage())
        (self.c.current/"checkpoint.zip").touch()
        other=Center(self.root,self.launch)
        self.assertEqual(other.scheduler.p["state"],"interrupted")
        self.assertEqual(other.scheduler.p["source"],self.c.current.name+"/checkpoint")
        self.s.host["disk"]=1
        self.c.service()
        self.finish()
        self.assertEqual(self.s.p["state"],"paused")

    def test_last_fabric_exam_hands_off_one_worker_and_same_policy(self):
        self.start(stage(mode="fabric",profile="fast"))
        self.s.p["book"].update(grade=12,preferred="fabric")
        save(self.c.current/"status.json",dict(primary=5000,total=6000,added=500000))
        self.c.service()
        saved=self.finish()
        passed=self.finish(exam=result(12,"fabric"))
        current=json.loads((self.c.current/"run.json").read_text())
        self.assertEqual((current["drill"],current["workers"]),("survival",1))
        self.assertEqual(current["resume"],passed.name+"/graduate")
        self.assertTrue(self.s.p["book"]["graduated"])

    def test_retry_then_stop(self):
        self.start(stage(mode="fabric"))
        (self.c.current/"console.log").write_text("TimeoutError: Arena timeout: reset")
        self.finish(1)
        self.assertIsNone(self.c.proc)
        self.now+=31
        self.c.service()
        (self.c.current/"console.log").write_text("TimeoutError: Arena timeout: reset")
        self.finish(1)
        self.assertEqual(self.s.p["state"],"failed")
        self.assertEqual(self.launch.call_count,2)

    def test_carry_progress_through_profile_and_restart(self):
        self.start(stage(mode="sim"))
        save(self.c.current/"status.json",dict(primary=72,primaryRecent=[1,0],added=123))
        self.action("adjust",stages=[stage(mode="sim",profile="eco")])
        saved=self.finish()
        self.assertEqual(self.s.view()["sample"],72)
        self.assertEqual(json.loads((saved/"academy.json").read_text())["primaryRecent"],[1,0])
        save(self.c.current/"status.json",dict(primary=83,primaryRecent=[0,1],primarySteps=220))
        (self.c.current/"checkpoint.zip").touch()
        new=Center(self.root,self.launch)
        self.assertEqual(new.scheduler.view()["sample"],83)
        self.assertEqual(new.scheduler.p["book"]["primarySteps"],220)
        self.assertEqual(new.scheduler.p["state"],"interrupted")

    def test_old_plan_uses_last_streak(self):
        from academy import import_legacy
        b=dict(grade=3,practice=4,failures=6,exams=[result(4,"sim",False),result(3,"sim")])
        import_legacy(b,dict(grade=3,backend="fabric"),dict(primary=97,primaryRecent=[0,1]))
        self.assertEqual((b["primary"],b["failures"]),(97,0))

    def test_skip_and_stop(self):
        self.start(stage(mode="sim"),stage(weapon="bow",drill="duo",mode="sim"))
        self.action("skip")
        self.finish()
        self.assertIn("bow",self.launch.call_args.args[0])
        save(self.c.current/"status.json",dict(primary=20000))
        self.c.service()
        self.assertIsNone(self.s.p["intent"])
        self.action("stop")
        self.finish()
        self.assertFalse(self.s.running())
