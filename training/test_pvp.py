import unittest
from unittest.mock import patch
from tempfile import TemporaryDirectory
from pathlib import Path
from pvp import operate,rate,pool,PVP
from schedule import read_json
from center import Center


class League(unittest.TestCase):
    def test_reciprocal(self):
        d={}
        self.assertEqual(rate(d,"old","new",[{"winner":1},{"winner":0}]),[1,0,1])
        self.assertEqual(d["matrix"]["new"]["old"],[0,1,1])
        self.assertEqual(sum(d["elo"].values()),3000)

    @patch("pvp.library.catalog")
    @patch("pvp.contest")
    @patch("pvp.train")
    def test_gate_and_separation(self,train,contest,catalog):
        key=PVP+"/sample"
        train.return_value=(key,False)
        catalog.return_value=[dict(version=PVP,id=key)]
        with TemporaryDirectory() as tmp:
            root=Path(tmp)
            with self.assertRaises(ValueError): Center(root).source("library/"+key)
            for n in (4,5):
                contest.return_value=[dict(id="script",games=[dict(winner=int(i<n)) for i in range(8)])]
                result=operate(root,"pvp",["old"])
                self.assertEqual(result["passed"],n==5)
                self.assertEqual(key in pool(root,read_json(root/"league.json")), n==5)
