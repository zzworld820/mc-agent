"""Read-only post-launch contract check using temporary links to atomic checkpoints.

No official exam seeds, no training and no writes to the candidate directories.
Run from the project root with the local training Python after the first save.
"""
import json
import os
import sys
import tempfile
from pathlib import Path
from unittest.mock import patch

import numpy as np
import torch

from combat import CombatEnv
import pve_train
from pve_common import ARCH, FIELDS, HOST, MOBS, ROOT, read, write
from pve_exam import exam
from pve_policy import Policy


def verify(size,folder):
    os.link(ROOT/size/"latest.pt",folder/"latest.pt")
    data=pve_train.load(folder/"latest.pt",size)
    steps=data["progress"]["steps"]
    assert data["updates"]>0 and data["optimizer"]["state"] and steps>0
    with CombatEnv(version=5,course="arsenal",tier=2) as env,torch.no_grad():
        net=Policy(env,size).eval()
        assert net.identity()==data["identity"]
        net.load_state_dict(data["weights"])
        if size!="XL":
            assert net.cell.hidden_size==256 and len([m for m in net.cnn if isinstance(m,torch.nn.Conv2d)])==2
        net.export(folder/"actor.json")
        env.call(op="load",file=str(folder/"actor.json"))
        obs,_=env.reset(seed=1551234721)
        sequence=[dict(obs=obs.tolist(),mask=env.mask.tolist(),reset=i==0) for i in range(37)]
        logits,_,_=net(torch.from_numpy(np.stack([obs]*37))[:,None],net.initial(1),torch.zeros(37,1))
        choices=logits[:,0].masked_fill(~torch.from_numpy(env.mask),-torch.inf).argmax(1).tolist()
        result=env.call(op="predict",cases=sequence)
        assert result["picks"]==choices
        np.testing.assert_allclose(logits[-1,0],result["logits"],atol=2e-4,rtol=5e-5)
        after=env.call(op="predict",cases=sequence[:1])
        np.testing.assert_allclose(logits[0,0],after["logits"],atol=2e-4,rtol=5e-5)
        difference=float((logits[-1]-logits[0]).abs().max())
        assert (difference>1e-5)==(size!="XL")
    questions=[(m,f,1569012300+100*i+j,1571001200+100*i+j)
               for i,m in enumerate(MOBS) for j,f in enumerate(FIELDS)]
    stage=exam(net,data["progress"],1,questions=questions)
    assert len(stage["rows"])==30
    tests=[(m,f,s+10000,t+10000) for m,f,s,t in questions]
    real_final=pve_train.final
    def dry_final(path,k):
        return real_final(path,k,questions=tests)
    # Simulate post-cutoff cold boot twice. The second must be a no-op.
    with patch.object(pve_train,"ROOT",folder.parent),patch.object(pve_train,"END",0),\
         patch.object(pve_train,"final",dry_final),patch.object(pve_train,"train",side_effect=AssertionError("重新开训")),\
         patch.object(torch,"set_num_interop_threads"):
        write(folder.parent/"plan.json",dict(workers={size:1}))
        pve_train.main(size)
        mtime=(folder/"final.pt").stat().st_mtime_ns
        pve_train.main(size)
        assert mtime==(folder/"final.pt").stat().st_mtime_ns
    finals={k:read(folder/(k+".exam.json")) for k in ("final","best")}
    assert finals["best"]["reuse"] and len(finals["final"]["rows"])==30
    output=dict(size=size,arch=net.arch,steps=steps,updates=data["updates"],parameters=data["identity"]["parameters"],
                host=HOST[size],difference=difference,stages=[stage],exams=finals,**{k:data["progress"][k] for k in ("started","seconds")})
    write(ROOT/"verification"/(size+".json"),output)
    print({k:v for k,v in output.items() if k not in ("stages","exams")},flush=True)


if __name__=="__main__":
    torch.set_num_threads(1)
    torch.set_num_interop_threads(1)
    os.nice(10)
    for size in sys.argv[1:]:
        assert size in ARCH
        with tempfile.TemporaryDirectory(dir=ROOT,prefix="verify-") as tmp:
            folder=Path(tmp)/size
            folder.mkdir()
            verify(size,folder)
