import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from pve_common import MOBS, FIELDS, read
from pve_grade import assess, trend, audit
from pve_power import Performance
from pve_train import training_settings


def sample(i, count=2):
    rows=[dict(mob=m,field=f,seed=1000*i+k,mapSeed=8100+1000*i+k,win=True,hp=12,timeout=False,initialArrows=1 if k%2 else 32)
          for k,(m,f) in enumerate((m,f) for m in MOBS for f in FIELDS for _ in range(count))]
    return dict(kind="stage" if count==2 else "audit",round=i,standard="v1",sha="sha",
                steps=10*i if count==2 else 101,n=len(rows),rows=rows)


class Grading(unittest.TestCase):
    def test_exact_thresholds(self):
        rows=sample(1)["rows"]
        for r in rows[:6]:
            r.update(win=False,timeout=True)
        g=assess(rows)
        self.assertTrue(g["criteria"]["胜率 ≥90%"])
        self.assertFalse(g["criteria"]["超时 ≤4%"])
        self.assertFalse(g["criteria"]["各场景 ≥50%"])
        self.assertFalse(g["passed"])
        self.assertIsNone(assess(rows[:8]))

    def test_stage_is_not_independent(self):
        items=[sample(i) for i in range(1,5)]
        self.assertEqual(trend(items)["streak"],3)
        items[2]["standard"]="other"
        self.assertEqual(trend(items)["streak"],1)
        items[-1]["rows"].pop()
        self.assertIsNone(trend(items))
        self.assertIsNone(trend([]))

    def test_independent_sets(self):
        exams=[sample(i,4) for i in range(3)]
        self.assertEqual(audit(exams,[],"sha")["passed"],3)
        real=[dict(sha="sha",world=w,win=True,stuck=0) for w in ("forest","hill","river","night")]
        self.assertTrue(audit(exams,real,"sha")["readyForReview"])
        self.assertFalse(audit(exams,real[:-1],"sha")["readyForReview"])
        real[0]["win"]=False
        self.assertFalse(audit(exams,real,"sha")["readyForReview"])
        with self.assertRaises(ValueError):
            audit([exams[0]]*3,[],"sha")
        with self.assertRaises(ValueError):
            audit(exams,[dict(sha="other")],"sha")

    def test_v57(self):
        self.assertEqual(training_settings("3XL",16,dict(mode="mac",sampling={"3XL":dict(reward="v57")})).reward,"v57")

    def test_monitor(self):
        with tempfile.TemporaryDirectory() as folder, patch("pve_power.output",side_effect=["2",'"Device Utilization %"=83']):
            stats=Performance(Path(folder))
            stats.record(1,2,2048,30)
            row=read(stats.path)[0]
            self.assertEqual((row["gpu"],row["pressure"],row["protected"],row["update"]),(83,2,3,2000))
