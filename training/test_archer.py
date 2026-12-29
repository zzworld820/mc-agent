import unittest
from types import SimpleNamespace
from combat import CombatEnv
from pve_policy import Lessons


class Archer(unittest.TestCase):
    def test_lesson_isolation(self):
        with CombatEnv(version=5,scenario="skeleton",course="arsenal",tier=2) as env:
            env.field,env.field_seed="flat",99
            for level in range(1,8):
                env.scenario="mixed" if level==7 else "skeleton"
                env.archer=level
                env.reset(seed=23)
                for t in range(150):
                    _,_,done,timeout,info=env.step(env.abi["actions"].index("wait"))
                    if done or timeout: break
                self.assertEqual(info["archer"],level)
                self.assertLessEqual(info["initialArrows"],1)
                self.assertIsNone(info["meleeHit"])
                if level<=3:
                    self.assertEqual((timeout,t),(True,74))
            env.archer=0
            env.scenario="skeleton"
            env.reset(seed=23)
            for t in range(150):
                _,_,done,timeout,info=env.step(env.abi["actions"].index("wait"))
                if done or timeout: break
            self.assertEqual((info["archer"],info["initialArrows"]),(0,32))

    def test_promotion_and_resume(self):
        env=SimpleNamespace(courses=["sword","arsenal"])
        b=Lessons(env,7)
        b.stats["archer"]=dict(level=1,recent=[],levels={})
        row=dict(scenario="skeleton",archer=1,contact=4,meleeHit=None,success=True,terrain="flat")
        row["TimeLimit.truncated"]=False
        for _ in range(40): b.record(row)
        self.assertEqual(b.stats["archer"]["level"],1)
        for _ in range(24): b.record(dict(row,meleeHit=5))
        c=Lessons(env,7,b.save())
        self.assertEqual(c.stats["archer"]["level"],2)
        self.assertEqual(c.stats["mobs"]["skeleton_drill"]["n"],64)
        self.assertEqual(c.skills["sword"]["count"],0)
        self.assertNotIn("skeleton",c.stats["mobs"])
