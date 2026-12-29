"""Local 3XL only. Query idle *duration*, no input events or user data."""
import os
import re
import subprocess
import time

from pve_common import read, write

MODES=("auto","office","performance")


def selected(folder):
    try:
        mode=read(folder/"power-mode.json").get("mode")
        return mode if mode in MODES else "auto"
    except (AttributeError,ValueError,OSError):
        return "auto"



def output(*args):
    return subprocess.check_output(args,text=True,timeout=1,stderr=subprocess.DEVNULL)


def signals():
    try:
        power="AC Power" in output("/usr/bin/pmset","-g","batt").splitlines()[0]
        text=output("/usr/sbin/ioreg","-c","IOHIDSystem","-d","1","-r")
        idle=int(re.search(r'"HIDIdleTime"\s*=\s*(\d+)',text)[1])/1e9
        memory=int(output("/usr/sbin/sysctl","-n","kern.memorystatus_vm_pressure_level"))
        therm=output("/usr/bin/pmset","-g","therm")
        heat=any(int(n)<100 for n in re.findall(r"CPU_(?:Speed|Scheduler)_Limit\s*=\s*(\d+)",therm))
        heat |= bool(re.search(r"(?:Thermal|Performance)\w*WarningLevel\s*=\s*[1-9]",therm,re.I))
        return idle,power,heat or memory>1
    except (OSError,ValueError,TypeError,IndexError,subprocess.SubprocessError):
        return None,False,False


class Budget:
    def __init__(self):
        self.target=50
        self.cool=None

    def adjust(self,idle,ac,pressure,now,mode='auto'):
        if pressure:
            self.cool=now+90
            self.target=30
            return 30,"系统温度或内存压力"
        if idle is None or not (0<=idle<365*86400):
            goal,why=50,"空闲信号不可用"
        elif not ac: goal,why=50,"电池供电"
        elif mode=="office": goal,why=50,"手动办公"
        elif mode=="performance": goal,why=90,"手动性能，忽略空闲时长"
        elif idle<600: goal,why=50,"正在使用或闲置不足 10 分钟"
        elif idle<1800: goal,why=80,"接电且闲置满 10 分钟"
        else: goal,why=90,"接电且闲置满 30 分钟"
        if self.cool is not None:
            if now<self.cool and goal>self.target:
                return self.target,"等待系统压力持续缓解"
            if now>=self.cool:
                goal=min(goal,{30:50,50:80,80:90,90:90}[self.target])
                self.cool=now+60 if goal<90 else None
                why="压力缓解，逐档恢复" if goal>self.target else why
        self.target=goal
        return goal,why


class Pace:
    def __init__(self,folder,vec):
        self.path=folder/"power.json"
        self.pids=",".join(str(p) for p in [os.getpid(),*(e.proc.pid for e in vec.envs)])
        self.budget=Budget()
        self.unpaced=False
        self.next=0
        self.window=time.monotonic()

    @property
    def target(self):
        return self.budget.target

    def __call__(self):
        now=time.monotonic()
        if now>=self.next:
            mode=selected(self.path.parent)
            target,why=self.budget.adjust(*signals(),now,mode)
            try:
                values=output("/bin/ps","-p",self.pids,"-o","%cpu=")
                cpu=round(sum(map(float,values.split()))/os.cpu_count(),1)
            except (ValueError,OSError,subprocess.SubprocessError): cpu=None
            # At the top tier use measured process CPU, not elapsed Metal wait
            # time, to decide whether to throttle. Fail closed on missing data.
            self.unpaced=target==90 and cpu is not None and 0<=cpu<target
            write(self.path,dict(mode=mode,target=target,cpu=cpu,reason=why,unpaced=self.unpaced,at=time.time(),
                                 level={30:"保护",50:"办公",80:"空闲",90:"性能" if mode=="performance" else "长时空闲"}[target]))
            self.next=now+4
        if self.unpaced:
            self.window=now
            return
        # Other tiers still cap duty cycle, including GPU submission time.
        # No optimizer or environment settings change on a transition.
        busy=now-self.window
        if busy>=.08:
            time.sleep(min(.3,busy*(100/self.budget.target-1)))
            self.window=time.monotonic()


class Performance:
    """Bounded, minute-level summaries for Mac training, independent of power limits."""
    def __init__(self, folder):
        self.path=folder/"performance.json"
        self.next=0
        self.reset()

    def reset(self):
        self.collect=self.update=self.protected=0.
        self.count=0

    def record(self, collect, update, steps, target):
        now=time.monotonic()
        self.collect+=collect
        self.update+=update
        self.count+=1
        if target==30:
            self.protected+=collect+update
        if now<self.next:
            return
        try:
            memory=gpu=None
            try:
                memory=int(output("/usr/sbin/sysctl","-n","kern.memorystatus_vm_pressure_level"))
                info=output("/usr/sbin/ioreg","-r","-c","AGXAccelerator","-d","1","-l")
                match=re.search(r'"Device Utilization %"\s*=\s*(\d+)',info)
                if match: gpu=int(match[1])
            except (OSError,ValueError,subprocess.SubprocessError):
                pass
            sample=dict(at=time.time(),steps=steps,pressure=memory,gpu=gpu,
                        count=self.count,protected=round(self.protected,1),
                        collect=round(self.collect*1000/self.count,1),
                        update=round(self.update*1000/self.count,1))
            write(self.path,read(self.path,[])[-1439:]+[sample])
        except (OSError,TypeError,ValueError) as exc:
            print("Mac performance sample unavailable:",exc)
        self.next=now+60
        self.reset()
