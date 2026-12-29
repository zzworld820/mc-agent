"""V5.5 masked PPO. Actor and critic share the block table and spatial memory."""
import base64
import copy
import hashlib
import json
import math
import random
import time

import numpy as np
import torch
from torch import nn
from torch.distributions import Categorical

from curriculum import Curriculum
from encoder import TerrainEncoder
from factory import SIZES
from pve_common import ARCH, RUN, SEQ, atomic, category, terrain

GAMMA, LAMBDA, CLIP, ENTROPY, EPOCHS = .98,.95,.20,.01,5


def layers(dims,output,gain):
    result=[]
    for i,(a,b) in enumerate(zip(dims,dims[1:]+[output])):
        linear=nn.Linear(a,b)
        last=i==len(dims)-1
        nn.init.orthogonal_(linear.weight,gain if last else math.sqrt(2))
        nn.init.zeros_(linear.bias)
        result.append(linear)
        if not last: result.append(nn.Tanh())
    return nn.Sequential(*result)


class Policy(nn.Module):
    def __init__(self,env,size):
        super().__init__()
        abi=env.abi
        grid=abi["grid"]
        if abi["version"]!=5 or grid["cells"]!=29 or grid["stride"]!=8:
            raise ValueError("V5.5 grid mismatch")
        self.abi,self.size,self.arch=abi,size,ARCH[size]
        self.encoder=TerrainEncoder(env.observation_space,grid,len(abi["blocks"]))
        self.offset=grid["offset"]
        self.state_width={"XL":0,"XXL":256,"3XL":512}[size]
        width=self.encoder.features_dim
        if self.state_width:
            self.cnn=nn.Sequential(nn.Conv2d(17,24,3,padding=1),nn.ReLU(),
                                   nn.Conv2d(24,24,3,padding=1),nn.ReLU())
            self.front=nn.Linear(68,64)
            width=self.offset+600+64
            self.cell=(nn.GRUCell if size=="XXL" else nn.LSTMCell)(width,256)
            width+=256
        dims=[width,*SIZES[size]]
        self.pi=layers(dims,len(abi["actions"]),.01)
        self.vf=layers(dims,1,1.)

    def initial(self,n):
        return next(self.parameters()).new_zeros(n,self.state_width)

    def forward(self,obs,state,starts,splits=None):
        # T x N. Only whole sequences are shuffled. Store state before the first observation.
        t,n,_=obs.shape
        x=self.encoder(obs.flatten(0,1))
        if self.state_width:
            tiles=x[:,self.offset:].reshape(t*n,29,17)
            image=tiles[:,:25].transpose(1,2).reshape(t*n,17,5,5).contiguous()
            ahead=self.front(tiles[:,25:].flatten(1)).tanh()
            x=torch.cat((x[:,:self.offset],self.cnn(image).flatten(1),ahead),1)
            if self.size=="3XL" and x.device.type=="mps" and t>1:
                from pve_mps import lstm_sequence
                memory,state=lstm_sequence(self.cell,x,state,starts,splits)
            else:
                hs=[]
                for inp,reset in zip(x.view(t,n,-1).unbind(),starts.unbind()):
                    state=state*(1-reset.float().unsqueeze(1))
                    if self.size=="3XL":
                        h,c=self.cell(inp,state.chunk(2,1))
                        state=torch.cat((h,c),1)
                    else:
                        h=state=self.cell(inp,state)
                    hs.append(h)
                memory=torch.cat(hs,0)
            x=torch.cat((x,memory),1)
        return self.pi(x).view(t,n,-1), self.vf(x).view(t,n), state

    def identity(self):
        return dict(run=RUN,size=self.size,arch=self.arch,abi=self.abi,hidden=SIZES[self.size],
                    sequence=SEQ if self.state_width else 1,
                    parameters=sum(p.numel() for p in self.parameters()))

    def payload(self):
        def pack(t):
            return base64.b64encode(t.detach().cpu().numpy().astype("<f4",copy=False).tobytes()).decode()
        def linear(m):
            return dict(weight=pack(m.weight),bias=pack(m.bias))
        data=dict(abi=self.abi,embedding=pack(self.encoder.embedding.weight),
                  network=dict(activation="tanh",encoding="f32le",hidden=SIZES[self.size],arch=self.arch,size=self.size),
                  layers=[linear(m) for m in self.pi if isinstance(m,nn.Linear)])
        if self.state_width:
            data["memory"]=dict(conv=[linear(self.cnn[i]) for i in (0,2)],front=linear(self.front),
                               cell={k:pack(v) for k,v in self.cell.state_dict().items()})
        return data

    def export(self,path):
        data=json.dumps(self.payload(),separators=(",",":"),allow_nan=False).encode()
        atomic(path,lambda f:f.write(data))
        return hashlib.sha256(data).hexdigest()


class Lessons(Curriculum):
    def __init__(self,env,seed,save=None,bench=False,reward_mode=None):
        save=save or {}
        super().__init__(env.courses,"sim",save.get("skills"))
        self.rng=random.Random(seed+171)
        if "rng" in save: self.rng.setstate(save["rng"])
        self.steps=save.get("steps",0)
        self.stats=save.get("stats",{})
        self.bench=bench
        self.reward_mode=reward_mode
        self.block=save.get("block")
        self.focus=save.get("focus")
        self.changes=save.get("changes",[])

    def save(self):
        return dict(skills=self.snapshot(),stats=self.stats,steps=self.steps,rng=self.rng.getstate(),
                    changes=self.changes,block=self.block,focus=self.focus)

    def assign(self,env):
        from pve_common import MOBS
        env.archer=0
        env.reward_mode=self.reward_mode
        env.scenarios=[*MOBS,"crossfire","flank","elite","nether","raid","siege","escape"]
        if self.bench:
            env.course,env.lesson,env.level="arsenal",str(env.np_random.choice(MOBS)),2
        else:
            super().assign(env)
            # Replace the old special maps with PvE rehearsals. Landscape is always explicit.
            if env.lesson in ("terrain","clutch"):
                env.lesson=str(env.np_random.choice(MOBS))
        env.field=terrain(self.rng,1_000_000 if self.bench else self.steps)
        env.field_seed=self.rng.randrange(1_000_000_000)
        if not self.bench and "archer" in self.stats:
            self.assign_archer(env)

    def assign_archer(self,env):
        # Redirect mostly the single-weapon lessons that used to time out.
        weak=env.lesson=="skeleton" and env.course not in ("bow","crossbow","arsenal")
        if self.rng.random()>=(.8 if weak else .08):
            return
        self.skills[env.course]["assigned"]-=1
        level=self.stats["archer"]["level"]
        pick=self.rng.random()
        if pick<.15 and level>1:
            stage=self.rng.randrange(1,level)
        elif pick<.30 and level<7:
            stage=level+1
        elif level==7 and pick<.55:
            stage=6
        else:
            stage=level
        env.archer=stage
        env.review=True
        env.level=2
        # A win with no choice of weapon cannot demonstrate a successful switch.
        sword_only = stage<=2 or (stage<=5 and self.reward_mode!="v57" and self.rng.random()<.5)
        env.course="sword" if sword_only else "arsenal"
        env.lesson="mixed" if stage==7 else "skeleton"
        if stage<=2:
            env.field="flat"

    def record_archer(self,row):
        lesson=self.stats["archer"]
        stage=row["archer"]
        record=lesson["levels"].setdefault(str(stage),dict(n=0,wins=0,contacts=0,hits=0,timeouts=0))
        record["n"]+=1
        record["wins"]+=int(row["success"])
        record["contacts"]+=int(row["contact"] is not None)
        record["hits"]+=int(row["meleeHit"] is not None)
        record["timeouts"]+=int(row["TimeLimit.truncated"])
        if self.reward_mode=="v57" and row.get("course")=="arsenal":
            gear=lesson.setdefault("arsenalV57",{}).setdefault(str(stage),
                dict(n=0, wins=0, hits=0, switches=0, timeouts=0))
            gear["n"]+=1
            gear["wins"]+=int(row["success"])
            gear["hits"]+=int(row["meleeHit"] is not None)
            gear["switches"]+=row["switches"]
            gear["timeouts"]+=int(row["TimeLimit.truncated"])
        if stage==lesson["level"]:
            recent=lesson["recent"]
            recent.append(int(row["success"] and row["meleeHit"] is not None))
            del recent[:-40]
            if stage<7 and len(recent)==40 and sum(recent)>=24:
                lesson["level"]+=1
                recent.clear()
            elif self.reward_mode in ("v56","v57") and stage>=4 and len(recent)==40 and sum(recent)<=4:
                lesson["level"]-=1
                recent.clear()

    def record(self,row):
        mob=row["scenario"]
        if row.get("archer"):
            self.record_archer(row)
            mob+="_drill"
        elif not self.bench:
            super().record(row)
        for name,key in (("fields",category(row["terrain"])),("mobs",mob)):
            stats=self.stats.setdefault(name,{}).setdefault(key,dict(n=0,wins=0,timeouts=0))
            stats["n"]+=1
            stats["wins"]+=int(row["success"])
            stats["timeouts"]+=int(row["TimeLimit.truncated"])


def distribution(logits,mask):
    return Categorical(logits=logits.masked_fill(~mask,-1e8),validate_args=False)


def gae(rewards,values,done,bootstrap):
    # Truncations have their own terminal value added to the reward before this scan.
    out=torch.zeros_like(rewards)
    next_value,adv=bootstrap,0
    for i in reversed(range(len(out))):
        live=(~done[i]).float()
        delta=rewards[i]+GAMMA*next_value*live-values[i]
        adv=out[i]=delta+GAMMA*LAMBDA*adv*live
        next_value=values[i]
    return out


class PPO:
    def __init__(self,vec,size,device,seed,batch,save=None,bench=False,reward_mode=None,lr=None):
        torch.manual_seed(seed)
        self.vec,self.device,self.batch=vec,device,batch
        self.seed=seed
        self.reward_mode=reward_mode
        env=vec.envs[0]
        self.net=Policy(env,size)
        if save:
            if save["identity"]!=self.net.identity() or save["seed"]!=seed:
                raise ValueError("Wrong round, ABI, seed or architecture")
            self.net.load_state_dict(save["weights"])
        self.cpu=copy.deepcopy(self.net).eval()
        self.sampler=self.cpu
        self.net.to(device)
        self.opt=torch.optim.Adam(self.net.parameters(),lr=3e-4,eps=1e-5)
        self.book=vec.curriculum=Lessons(env,seed,save and save["book"],bench,reward_mode=reward_mode)
        self.updates=0
        self.pending=None
        if save:
            self.opt.load_state_dict(save["optimizer"])
            self.updates=save["updates"]
            torch.set_rng_state(save["torch_rng"])
        # Checkpoint loading also restores Adam's old LR. Keep its moments.
        if lr is not None:
            for group in self.opt.param_groups:
                group["lr"]=lr
        vec.seed((seed+self.book.steps)%1_000_000_000)
        self.obs=torch.from_numpy(vec.reset())
        self.starts=torch.ones(vec.num_envs,dtype=torch.bool)
        self.state=self.cpu.initial(vec.num_envs)

    def save(self):
        return dict(identity=self.net.identity(),seed=self.seed,weights=self.cpu.state_dict(),
                    optimizer=self.opt.state_dict(),book=self.book.save(),updates=self.updates,
                    torch_rng=torch.get_rng_state())

    @torch.no_grad()
    def collect(self,length,stop,pace):
        rows=[]
        for _ in range(length):
            pace()
            if stop(): break
            mask=torch.from_numpy(np.stack([e.mask for e in self.vec.envs]))
            logits,value,state=self.sampler(self.obs[None],self.state,self.starts[None])
            dist=distribution(logits[0],mask)
            actions=dist.sample()
            self.book.steps+=self.vec.num_envs
            for threshold in (100_000,1_000_000):
                if self.book.steps-self.vec.num_envs<threshold<=self.book.steps:
                    self.book.changes.append(self.book.steps)
            obs,reward,dones,info=self.vec.step(actions.numpy())
            done=torch.from_numpy(dones)
            for i in np.flatnonzero(dones):
                if info[i]["TimeLimit.truncated"] and self.reward_mode not in ("v56","v57"):
                    end=torch.from_numpy(info[i]["terminal_observation"])[None,None]
                    _,v,_=self.cpu(end,state[i:i+1],torch.zeros(1,1))
                    reward[i]+=GAMMA*v.item()
            rows.append((self.obs,self.state,self.starts,mask,actions,dist.log_prob(actions),
                         value[0],torch.from_numpy(reward),done))
            self.obs,self.starts=torch.from_numpy(obs),done
            self.state=state.masked_fill(done[:,None],0)
        if len(rows)<length:
            return None
        _,last,_=self.sampler(self.obs[None],self.state,self.starts[None])
        obs,h,starts,masks,act,old,value,rew,done=map(torch.stack,zip(*rows))
        adv=gae(rew,value,done,last[0])
        return obs,h,starts,masks,act,old,adv,adv+value

    def update(self,rollout):
        t,n=rollout[0].shape[:2]
        seq=SEQ if self.net.state_width else 1
        assert t%seq==0 and t*n%self.batch==0 and self.batch%seq==0
        def chunks(x):
            return x.transpose(0,1).reshape(n*t//seq,seq,*x.shape[2:]).transpose(0,1).contiguous().to(self.device)
        starts_cpu=(rollout[2].transpose(0,1).reshape(n*t//seq,seq).transpose(0,1).contiguous()
                    if self.net.size=="3XL" and self.device=="mps" and seq>1 else None)
        data=[chunks(x) if i!=1 or self.net.state_width else None for i,x in enumerate(rollout)]
        before=self.cpu.pi[-1].weight.clone()
        diagnostics=[]
        for _ in range(EPOCHS):
            for ix in torch.randperm(n*t//seq).split(self.batch//seq):
                splits=(torch.nonzero(starts_cpu[1:,ix].any(dim=1),as_tuple=False).flatten().tolist()
                        if starts_cpu is not None else None)
                ix=ix.to(self.device)
                obs,h,starts,mask,act,old,adv,ret=[x.index_select(1,ix) if x is not None else None for x in data]
                logits,values,_=self.net(obs,h[0] if h is not None else self.net.initial(len(ix)),starts,splits)
                dist=distribution(logits,mask)
                change=dist.log_prob(act)-old
                ratio=change.exp()
                norm=(adv-adv.mean())/(adv.std()+1e-8)
                loss=-torch.minimum(norm*ratio,norm*ratio.clamp(1-CLIP,1+CLIP)).mean()
                loss=loss+.5*(values-ret).square().mean()-ENTROPY*dist.entropy().mean()
                self.opt.zero_grad(set_to_none=True)
                loss.backward()
                grad=nn.utils.clip_grad_norm_(self.net.parameters(),.5,error_if_nonfinite=True)
                if not diagnostics:
                    diagnostics=[float(grad),float(loss.detach()),float(change.detach().abs().max())]
                    if self.net.state_width:
                        diagnostics.extend(float(m.grad.norm()) for m in
                            (self.net.cnn[0].weight,self.net.cell.weight_hh))
                self.opt.step()
                self.updates+=1
        self.cpu.load_state_dict(self.net.state_dict())
        delta=(before-self.cpu.pi[-1].weight).abs().max().item()
        if not math.isfinite(delta) or not all(torch.isfinite(w).all() for w in self.cpu.parameters()):
            raise FloatingPointError("nonfinite weights")
        return dict(grad=diagnostics[0],loss=diagnostics[1],replayError=diagnostics[2],
                    memoryGrad=diagnostics[3:],delta=delta,updates=self.updates)
