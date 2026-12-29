"""Gymnasium / MaskablePPO training and held-out evaluation for McAgent.

The Node child owns all feature engineering, masks and execution. No Python model
or pickle is loaded by the production bot.
"""

import argparse
import math
import fcntl
import json
import os
import selectors
import subprocess
import time
from collections import deque
from io import BytesIO
from zipfile import ZipFile
from pathlib import Path

import gymnasium as gym
import numpy as np
import torch
from sb3_contrib import MaskablePPO
from sb3_contrib.common.maskable.distributions import MaskableCategoricalDistribution
from supervision import Recorder, actor_payload, checkpoint

from encoder import TerrainEncoder
from curriculum import Curriculum
from vector import parallel_envs, finish

ROOT = Path(__file__).resolve().parents[1]
RUNS = ROOT / "training" / "runs"
TEST_SEED = 1_000_000_000


class TerrainPracticeDistribution(MaskableCategoricalDistribution):
    """Relax a saturated legacy policy only during isolated tool exercises."""

    def __init__(self, actions):
        super().__init__(len(actions))
        self.wait=actions.index("wait")
        self.regular=[i for i,k in enumerate(actions) if k!="wait" and
                      (not k.startswith(("dig_","place_")) or k=="place_water")]

    def apply_masking(self, masks):
        # PPO must use the same temperature for sampling and replaying the
        # stored masks in each minibatch. No policy weights are rewritten.
        if masks is not None:
            logits=self.distribution.logits
            valid=torch.as_tensor(masks,device=logits.device,dtype=torch.bool).reshape(logits.shape)
            exercise=valid[:,self.wait] & ~valid[:,self.regular].any(dim=1) & (valid.sum(dim=1)>1)
            self.proba_distribution(torch.where(exercise[:,None],logits/20,logits))
        super().apply_masking(masks)


class CombatEnv(gym.Env):
    def spawn_bridge(self, args, **kwargs):
        return subprocess.Popen(args, **kwargs)

    def __init__(self, backend="sim", scenario="zombie", opponent=None, course="classic", tier=0, channel=None, version=4):
        super().__init__()
        args = ["node", "training/bridge.mjs", backend]
        if opponent:
            if backend != "sim":
                raise ValueError("Opponent snapshots are for simulated duels only")
            args.append(str(opponent.resolve()))
        self.proc = None
        self.closed = False
        if channel is not None:
            self.reader, self.writer = channel.makefile("r"), channel.makefile("w")
        else:
            self.proc = self.spawn_bridge(
                args, cwd=ROOT, text=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                bufsize=1, start_new_session=True,
                env={k: v for k, v in os.environ.items() if k != "MG_ARENA_FDS"},
            )
            self.reader, self.writer = self.proc.stdout, self.proc.stdin
        self.selector = selectors.DefaultSelector()
        self.selector.register(self.reader, selectors.EVENT_READ)
        self.scenario = scenario
        self.course, self.level = course, tier
        self.lesson, self.review = None, False
        self.current, self.frame = None, {}
        self.stage = 0
        self.recent = deque(maxlen=40)
        try:
            spec = self.call(op="spec",version=version)
            self.formats=spec["formats"]
            self.abi = spec["abi"]
            self.courses = spec["courses"]
            if self.course not in self.courses + ["adaptive", "classic"]:
                raise ValueError("Unknown course")
            self.scenarios = spec["scenarios"]
            if backend == "fabric":
                for name in ("duel", "terrain", "clutch"):
                    self.scenarios.remove(name)
            if scenario not in self.scenarios + ["auto", "random"]:
                raise ValueError(f"Scenario not available on {backend}: {scenario}")
            self.action_space = gym.spaces.Discrete(len(self.abi["actions"]))
            self.observation_space = gym.spaces.Box(-1, 1, (len(self.abi["features"]),), np.float32)
            self._obs_shape = self.observation_space.shape
            self._n_actions = self.action_space.n
        except BaseException:
            self.close()
            raise

    def call(self, **msg):
        if len(msg) == 2 and msg.get("op") == "step" and "action" in msg:
            payload = f'{{"op":"step","action":{msg["action"]}}}\n'
        else:
            payload = json.dumps(msg, allow_nan=False) + "\n"
        self.writer.write(payload)
        self.writer.flush()
        if not self.selector.select(300 if msg["op"] == "reset" else 30):
            raise TimeoutError(f"Arena timeout: {msg['op']}")
        line = self.reader.readline()
        if not line:
            raise RuntimeError("Node arena exited. See stderr above.")
        data = json.loads(line)
        if "error" in data:
            raise RuntimeError(data["error"])
        return data

    def close(self):
        if self.closed:
            return
        self.closed = True
        self.selector.close()
        try:
            self.writer.write('{"op":"close"}\n')
            self.writer.close()
        except OSError:
            pass
        if self.proc:
            finish(self.proc)
        self.reader.close()

    def observation(self, msg):
        self.frame = dict(cleanup=msg.get('cleanup'),rescue=msg.get("rescue"),terrain=msg.get("terrain"), seed=msg.get("seed"), survival=msg.get("survival"), held=msg.get("held"), targets=msg.get("targets", []), hp=round(msg["obs"][0] * 20, 1),
                          food=msg.get("food"), meals=msg.get("meals"), gold=msg.get("gold"),
                          action=msg.get("action"), waveSeconds=msg.get("waveSeconds"), height=msg.get("height"))
        self.grid = msg["obs"][self.abi["grid"]["offset"]:]
        self.mask = np.asarray(msg["mask"], dtype=bool)
        self.prompted=False
        if self.practice and msg.get("practiceSafe"):
            # Limit only the PPO sampling mask. Preserve safety vetoes and
            # allow skipping. Never pick the direction, height or timing here.
            actions=self.abi["actions"]
            choices=[i for i,k in enumerate(actions) if self.mask[i] and
                     k.startswith(self.practice) and k!="place_water"]
            if choices and self.mask[actions.index("wait")]:
                self.mask[:]=False
                self.mask[choices+[actions.index("wait")]]=True
                self.prompted=True
        obs = np.asarray(msg["obs"], dtype=np.float32)
        if (
            obs.shape != self._obs_shape
            or not bool(np.all((obs >= -1.0) & (obs <= 1.0)))
            or self.mask.shape != (self._n_actions,)
            or not self.mask.any()
        ):
            raise ValueError("Bad observation or action mask")
        return obs

    def reset(self, *, seed=None, options=None):
        super().reset(seed=seed)
        name = self.lesson or self.scenario
        if name == "random":
            name = str(self.np_random.choice(self.scenarios))
        if name == "auto":
            # Rehearse earlier tasks to avoid catastrophic forgetting.
            index = self.stage
            if index and self.np_random.random() < 0.2:
                index = int(self.np_random.integers(index))
            name = self.scenarios[index]
        self.current = name
        trial = int(self.np_random.integers(TEST_SEED)) if seed is None else int(seed)
        # A short exercise on the zero-supply seed group only. Paired duel
        # spawns share this seed group. Evaluation and exams never opt in.
        self.practice=("dig_" if getattr(self,"terrain_training",False) and
                       trial//2%5==1 and getattr(self,"build",True) and
                       name not in ("clutch","escape","survival") else None)
        self.practice_left=10
        if name == "survival":
            self.level = trial % 5  # Same tier as the seed-based Fabric loadout.
        return self.observation(self.call(op="reset", scenario=name, seed=trial, course=self.course, level=self.level,
                                          **({"archer":self.archer} if getattr(self,"archer",0) else {}),
                                          **({"rewardMode":self.reward_mode} if getattr(self,"reward_mode",None) else {}),
                                          field=getattr(self,"field",None), fieldSeed=getattr(self,"field_seed",None),
                                          grade=getattr(self,"grade",0), flat=getattr(self,"flat",False), build=getattr(self,"build",True))), {}

    def action_masks(self):
        return self.mask.copy()

    def step(self, action):
        return self.transition(action=self.checked_action(action))

    def checked_action(self, action):
        i = int(action)
        # Gym's env checker may sample an invalid action. Never send it to Minecraft.
        if not self.action_space.contains(i):
            raise ValueError("Action outside action space")
        if not self.mask[i]:
            i = int(np.flatnonzero(self.mask)[0])
        return i

    def transition(self, **kwargs):
        return self.finish_transition(self.call(op="step", **kwargs))

    def finish_transition(self, msg):
        if self.practice:
            self.practice_left-=1
            if self.prompted:
                self.practice="place_" if msg.get("action","").startswith("dig_") else None
            if not self.practice_left:
                self.practice=None
        info = msg["info"]
        info.update(cleanup=msg.get("cleanup"), terrain=self.frame.get("terrain") or "flat", scenario=self.current, course=self.course, level=self.level, review=self.review)
        if not self.lesson and self.scenario == "auto" and (msg["terminated"] or msg["truncated"]):
            if self.current == self.scenarios[self.stage]:
                self.recent.append(info["success"])
            if len(self.recent) == 40 and sum(self.recent) >= 32 and self.stage + 1 < len(self.scenarios):
                self.stage += 1
                self.recent.clear()
                print("Curriculum ->", self.scenarios[self.stage], flush=True)
        return self.observation(msg), msg["reward"], msg["terminated"], msg["truncated"], info


def export(model, env, folder):
    import onnx

    actor, payload = actor_payload(model, env)
    actor.eval()
    tmp = folder / "candidate.tmp"
    tmp.write_text(json.dumps(payload, allow_nan=False, separators=(",", ":")))
    env.call(op="load", file=str(tmp))
    rng = np.random.default_rng(71)
    obs = rng.uniform(-1, 1, (64, env.observation_space.shape[0])).astype(np.float32)
    grid = env.abi["grid"]
    tiles = obs[:, grid["offset"]:].reshape(64, grid["cells"], grid["stride"])
    tiles[:, :, :3] = rng.integers(len(env.abi["blocks"]), size=(64, grid["cells"], 3)) / grid["scale"]
    masks = rng.random((64, env.action_space.n)) > 0.35
    masks[:, -1] = True
    picks, _ = model.predict(obs, deterministic=True, action_masks=masks)
    cases = [{"obs": x.tolist(), "mask": m.tolist()} for x, m in zip(obs, masks)]
    predictions = env.call(op="predict", cases=cases)
    actual = predictions["picks"]
    if not np.array_equal(picks, actual):
        raise RuntimeError("PyTorch and Node decisions disagree. Candidate NOT published.")
    # ONNX contains logits only. Apply the same mask before argmax.
    path = folder / "pending.onnx"
    torch.onnx.export(
        actor,
        torch.from_numpy(obs[:1]).to(model.device),
        path,
        input_names=["obs"],
        output_names=["logits"],
        dynamic_axes={"obs": {0: "batch"}, "logits": {0: "batch"}},
        opset_version=17,
        dynamo=False,
    )
    onnx.checker.check_model(str(path))
    os.replace(path, folder / "candidate.onnx")
    os.replace(tmp, folder / "candidate.json")
    print("Exported and checked 64 PyTorch/Node decisions:", folder / "candidate.json")
    return float(np.percentile(predictions["ms"][4:],95))


def resume_source(path, env):
    """Accept only exact, known, forward-compatible layouts. Never write the source."""
    with ZipFile(path) as archive:
        old = json.loads(archive.read("data")).get("mg_abi")
    abi = env.abi
    if old == abi:
        return path
    if (not old or old not in env.formats.values() or old["version"]>abi["version"]
            or old["actions"]!=abi["actions"][:len(old["actions"])]):
        raise ValueError("Incompatible checkpoint")

    from stable_baselines3.common.save_util import load_from_zip_file, save_to_zip_file
    data, params, variables = load_from_zip_file(path, device="cpu")
    data["mg_abi"] = abi
    data["observation_space"] = env.observation_space
    data["action_space"] = env.action_space
    data["policy_kwargs"]["features_extractor_kwargs"]["grid"] = abi["grid"]

    # Align features by name up to the grid. Encoded tiles keep the same layout.
    n, m = old["grid"]["offset"],abi["grid"]["offset"]
    # A pre-dig PvP snapshot has rival inputs immediately before the grid.
    # Preserve those columns too when inserting dig times before rival inputs.
    slot = next((i for i in range(n) if old["features"][i]!=abi["features"][i]), n)
    if m<n or old["features"][slot:]!=abi["features"][slot+m-n:]:
        raise ValueError("Unknown feature layout")
    extra=len(abi["actions"])-len(old["actions"])
    def expand(value):
        if value.ndim==2 and value.shape[1]==n+old["grid"]["cells"]*(old["grid"]["stride"]+9):
            return torch.cat((value[:,:slot],value.new_zeros(value.shape[0],m-n),value[:,slot:]),dim=1)
        if extra and value.ndim and value.shape[0]==len(old["actions"]):
            return torch.cat((value,value.new_zeros((extra,*value.shape[1:]))))
        return value

    for name,weight in params["policy"].items():
        if name.startswith(("action_net.","mlp_extractor.policy_net.0.","mlp_extractor.value_net.0.")):
            params["policy"][name]=expand(weight)
    for state in params["policy.optimizer"]["state"].values():
        for key,value in state.items():
            if torch.is_tensor(value):
                state[key]=expand(value)
    result = BytesIO()
    save_to_zip_file(result, data, params, variables)
    result.seek(0)
    print("Upgraded in memory",old["version"],"->",abi["version"])
    return result


def train(args, monitored, vec):
    env = vec.envs[0]
    folder = args.out.resolve()
    if args.resume and folder==args.resume.resolve().parent and env.abi["version"]>=5:
        raise ValueError("扩展模型请指定新的独立输出目录")
    if (folder / "checkpoint.zip").exists() and not args.resume:
        raise ValueError("Run already exists. Use --resume or a new --out.")
    folder.mkdir(parents=True, exist_ok=True)
    if (
        (folder / "checkpoint.zip").exists()
        and args.resume
        and (folder / "checkpoint.zip").resolve() != args.resume.resolve()
    ):
        raise ValueError("Refusing to overwrite a different run. Pick a new --out.")
    device = getattr(args, "device", "cpu")
    # Keep global batch size constant across 1/2/4/8/16 workers in the center.
    rollout = max(1,512 // args.workers) if args.managed else 256
    if getattr(args,"recipe",None):
        import factory
        rollout=args.recipe["rollout"]//args.workers
        old=MaskablePPO.load(resume_source(args.resume,env),env=monitored,device=device,n_steps=rollout) if args.resume else None
        model=factory.initialize(env,monitored,args,old,args.recipe)
        if old is not None:
            for worker in vec.envs:
                worker.stage=min(model.mg_level,len(env.scenarios)-1)
            monitored.seed((args.seed+model.num_timesteps)%TEST_SEED)
        del old
    elif args.resume:
        # Only load your own trusted SB3 checkpoints. Never load downloaded pickle files.
        model = MaskablePPO.load(resume_source(args.resume, env), env=monitored, device=device, n_steps=rollout)
        if getattr(model, "mg_abi", None) != env.abi:
            raise ValueError("Incompatible checkpoint")
        for worker in vec.envs:
            worker.stage = min(model.mg_level, len(env.scenarios) - 1)
        monitored.seed((args.seed + model.num_timesteps) % TEST_SEED)
    else:
        model = MaskablePPO(
            "MlpPolicy",
            monitored,
            device=device,
            n_steps=rollout,
            batch_size=64,
            n_epochs=5,
            gamma=0.98,
            ent_coef=0.01,
            seed=args.seed,
            policy_kwargs={
                "net_arch": {"pi": env.abi["hidden"], "vf": env.abi["hidden"]},
                "features_extractor_class": TerrainEncoder,
                "features_extractor_kwargs": {"grid": env.abi["grid"], "categories": len(env.abi["blocks"])},
            },
            verbose=1,
        )
    if args.managed:
        model.target_kl = 0.025
    if env.abi["version"]==6:
        if not args.resume or args.scenario!="duel" or args.course!="arsenal" or args.backend!="sim":
            raise ValueError("PvP 只支持从 V5.5 或 V6 断点继承的独立模拟对抗训练")
        with ZipFile(args.resume) as source:
            if json.loads(source.read("data"))["mg_abi"]["version"] not in (5,6):
                raise ValueError("请先迁移至 V5.5")
        files=json.loads(args.league.read_text()) if args.league else []
        # A private, fixed opponent for this rollout series. Never enters the rated pool.
        mirror=folder/"sparring.tmp"
        mirror.write_text(json.dumps(actor_payload(model,env)[1],allow_nan=False))
        try:
            for worker in vec.envs:
                worker.call(op="league",files=[*files,str(mirror)])
        finally:
            mirror.unlink(missing_ok=True)
    if args.course == "adaptive":
        if getattr(model,"mg_backend",None) and not hasattr(model,"mg_skills_by_backend"):
            model.mg_skills_by_backend={model.mg_backend:model.mg_skills}
        saved=getattr(model,"mg_skills_by_backend",{}).get(args.backend)
        vec.curriculum = Curriculum(env.courses, args.backend, saved)
    if getattr(args, "grade", None):
        from academy import configure, examine
        if args.exam:
            return examine(args, vec, model, Recorder(args, vec, folder, CombatEnv).stopping)
        book = json.loads((folder/"academy.json").read_text()) if (folder/"academy.json").exists() else {}
        configure(vec.curriculum, args.grade, args.weapon, args.drill, args.remedial, book)
        if (folder/"limit.json").is_file():
            vec.curriculum.cap=json.loads((folder/"limit.json").read_text()).get("primary",0)
        event = book.get("entropyEvent")
        if event and getattr(model,"mg_entropy_event",None) != event:
            model.ent_coef = .01 if event[0]=="reset" else min(.025,max(.012,model.ent_coef*1.2))
            model.mg_entropy_event = event
    if env.abi["version"]>=5 and not args.exam:
        model.policy.action_dist=TerrainPracticeDistribution(env.abi["actions"])
        for worker in vec.envs:
            worker.terrain_training=True
    if not getattr(args, "exam", False):
        import hybrid
        hybrid.optimize(model, hybrid=bool(getattr(args, "hybrid", False)))
    stage = getattr(args, "selection_round", None)
    if stage:
        import selection
        from supervision import write_json

        if model.mg_init != ("fresh" if stage == 1 else "resume") or model.mg_compute != "hybrid":
            raise ValueError("选拔模型起点或计算方式不一致")
        for worker in vec.envs:
            worker.scenarios = [s for s in worker.scenarios if s != "duel"]
        # No training rollout, curriculum change or optimizer update during the pre-test.
        write_json(folder / "status.json", dict(phase="baseline", elapsed=0, added=0))
        guard = Recorder(args, vec, folder, CombatEnv)
        with CombatEnv(version=5) as test:
            baseline = selection.exam(test, model._hybrid_policy, stage, guard.stopping)
        write_json(folder / "baseline.json", baseline)
        monitored.seed(args.seed)
        torch.manual_seed(args.seed)
    metadata = {
        "rollout": rollout, "device": str(model.device), "compute": getattr(model, "mg_compute", "direct"), "workers": args.workers, "course": args.course, "tier": args.tier, "abi": env.abi["version"],
        "backend": args.backend,
        "scenario": args.scenario,
        "seed": args.seed,
        "steps": args.steps,
        "hours": args.hours,
        "resume": str(args.resume),
        "opponent": str(args.opponent),
        "start_step": model.num_timesteps,
    }
    with (folder / "runs.jsonl").open("a") as log:
        log.write(json.dumps(metadata) + "\n")
    recorder = Recorder(args, vec, folder, CombatEnv)
    if recorder.stopping():
        print("Stop requested before the first rollout. No arena started.")
        return
    try:
        model.learn(total_timesteps=args.steps, reset_num_timesteps=False, callback=recorder, log_interval=10)
    except KeyboardInterrupt:
        recorder.interrupted = True
        print("Interrupted; saving latest completed updates.")
    if stage:
        recorder.training_elapsed = time.monotonic() - recorder.started
        if recorder.stopping() or recorder.training_elapsed < args.hours * 3600:
            return
        recorder.publish("saving")
    checkpoint(model, vec, folder)
    if getattr(args,"lab",False):
        recorder.publish("saving")
        from lab_check import verify
        verify(args,model,folder,CombatEnv,export,resume_source, stopping=recorder.stopping)
        recorder.publish("finished")
        return
    if args.managed and env.abi['version']!=6 and not recorder.stopping() and (not recorder.assessment or
            recorder.assessment["step"] != model.num_timesteps):
        recorder.benchmark()
    if hasattr(recorder, "initial"):
        recorder.publish("saving")
    with CombatEnv(version=env.abi["version"]) as verifier:
        export(model, verifier, folder)
    if hasattr(recorder, "initial"):
        recorder.publish("stopped" if recorder.stopping() else "finished")


def evaluate(args, env):
    folder = args.out.resolve()
    folder.mkdir(parents=True, exist_ok=True)
    runs = ["legacy", "rule"]
    if args.model:
        env.call(op="load", file=str(args.model.resolve()))
        runs += ["ml", "hybrid"]
    summary = []
    names = env.scenarios if args.scenario in ("auto", "random") else [args.scenario]
    for name in names:
        env.scenario = name
        for mode in runs:
            results = []
            for n in range(args.episodes):
                env.reset(seed=TEST_SEED + args.seed + n)
                while True:
                    _, _, done, truncated, info = env.transition(policy=mode)
                    if done or truncated:
                        results.append({**info, "timeout": truncated})
                        break
            row = {
                "scenario": name,
                "policy": mode,
                "wins": sum(int(r["success"]) for r in results),
                "episodes": len(results),
                "timeouts": sum(int(r["timeout"]) for r in results),
                "deaths": sum(int(r["hp"] <= 0) for r in results),
                "mean_hp": round(float(np.mean([r["hp"] for r in results])), 2),
                "mean_steps": round(float(np.mean([r["steps"] for r in results])), 2),
            }
            summary.append(row)
            print(row, flush=True)
    report = {
        "backend": args.backend,
        "seed": TEST_SEED + args.seed,
        "course": args.course, "tier": args.tier,
        "model": str(args.model),
        "opponent": str(args.opponent),
        "results": summary,
    }
    (folder / f"eval-{args.backend}.json").write_text(json.dumps(report, indent=2) + "\n")


def main():
    cli = argparse.ArgumentParser()
    cli.add_argument("command", choices=["train", "eval", "smoke", "export"])
    cli.add_argument("--version",type=int,choices=[4,5,6],default=4)
    cli.add_argument("--backend", choices=["sim", "fabric"], default="sim")
    cli.add_argument(
        "--scenario",
        default="zombie",
        help="zombie/skeleton/pack/mixed/escape or duel/terrain/clutch (sim only), auto curriculum or random mix",
    )
    cli.add_argument("--out", type=Path, default=RUNS / "first")
    cli.add_argument("--resume", type=Path)
    cli.add_argument("--model", type=Path)
    cli.add_argument("--opponent", type=Path)
    cli.add_argument("--league", type=Path, help="Frozen opponent JSON path list")
    cli.add_argument(
        "--steps", type=int, default=100_000, help="Additional steps; PPO rounds up to full rollouts"
    )
    cli.add_argument("--hours", type=float, default=0, help="Optional additional time limit")
    cli.add_argument("--checkpoint", type=int, default=2048)
    cli.add_argument("--seed", type=int, default=17)
    cli.add_argument("--episodes", type=int, default=30)
    cli.add_argument("--device", choices=["cpu","cuda","mps","auto"], default=os.getenv("MG_TRAIN_DEVICE", "cpu"))
    cli.add_argument("--hybrid", action="store_true", help="CPU rollout inference + GPU/MPS PPO updates")
    cli.add_argument("--workers", type=int, default=1)
    cli.add_argument("--course", default="classic", help="classic, adaptive, arsenal or weapon family")
    cli.add_argument("--tier", type=int, choices=range(5), default=0)
    cli.add_argument("--managed", action="store_true", help="Enable center supervision and stop file")
    cli.add_argument("--grade", type=int, choices=range(1,13))
    cli.add_argument("--exam", action="store_true")
    cli.add_argument("--remedial", action="store_true")
    cli.add_argument("--weapon", default="adaptive")
    cli.add_argument("--drill", default="auto")
    cli.add_argument("--threads", type=int, default=2)
    cli.add_argument("--tuning", type=Path)
    cli.add_argument("--lab",action="store_true")
    cli.add_argument("--selection-round", type=int, choices=[1,2])
    args = cli.parse_args()
    if args.tuning:
        import factory
        args.recipe=factory.validate(json.loads(args.tuning.read_text()))
        if args.recipe["workers"]!=args.workers:
            cli.error("worker count mismatch")
    if args.lab and not (args.tuning and args.managed and args.backend=="sim" and args.hours and args.command=="train"):
        cli.error("Invalid lab configuration")
    if args.selection_round and not (
        args.lab and args.version == 5 and args.hybrid and args.device == "cuda"
        and args.course == "adaptive" and args.scenario == "auto" and not args.grade
        and bool(args.resume) == (args.selection_round == 2)
    ):
        cli.error("Invalid PvE selection configuration")
    if args.device=="cuda" and not torch.cuda.is_available():
        cli.error("CUDA unavailable")
    if args.device=="mps" and not torch.backends.mps.is_available():
        cli.error("MPS unavailable")
    if (
        min(args.threads, args.checkpoint, args.episodes, args.steps) < 1
        or not 1 <= args.workers <= (4 if args.backend == "fabric" else 32)
        or not math.isfinite(args.hours) or args.hours < 0
        or not 0 <= args.seed < TEST_SEED
    ):
        cli.error("Invalid training limits")
    if args.managed and args.workers not in (1, 2, 4, 8, 16, 32):
        cli.error("Managed worker count must divide the 512-step rollout and batch size 64")
    if args.grade or args.exam:
        from academy import WEAPONS, SCENARIOS
        if (not args.grade or args.course != "adaptive" or not args.managed or
                args.weapon not in ["adaptive",*WEAPONS] or args.drill not in ["auto",*SCENARIOS,"survival"]
                or (args.exam and not args.resume)):
            cli.error("Invalid academy configuration")
    if args.command != "train" and (args.workers != 1 or args.course == "adaptive"):
        cli.error("Parallel workers and adaptive courses require train")
    if args.course == "adaptive" and args.scenario != "auto":
        cli.error("Use --scenario auto with --course adaptive")
    if args.device == "cuda" and not torch.cuda.is_available():
        cli.error("CUDA unavailable. Install a CUDA-enabled PyTorch build or use --device cpu.")
    if args.drill == "survival":
        if not args.grade or args.backend!="fabric" or args.workers!=1 or args.exam:
            cli.error("Random survival needs one Fabric worker and no exam")
        os.environ["MG_RANDOM_WORLD"]="1"
    else:
        os.environ.pop("MG_RANDOM_WORLD",None)
    torch.set_num_threads(args.threads)
    if args.backend == "fabric":
        RUNS.mkdir(parents=True, exist_ok=True)
        lock = (RUNS / ".fabric.lock").open("a")
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    if args.command == "train":
        with parallel_envs(args, CombatEnv, ROOT) as (monitored, vec):
            train(args, monitored, vec)
        return
    with CombatEnv(args.backend, args.scenario, args.opponent, args.course, args.tier,version=args.version) as env:
        if args.command=="export":
            if not args.resume:
                cli.error("export needs --resume")
            args.out.mkdir(parents=True,exist_ok=True)
            export(MaskablePPO.load(resume_source(args.resume,env),device="cpu"),env,args.out.resolve())
        elif args.command == "eval":
            evaluate(args, env)
        else:
            obs, _ = env.reset(seed=args.seed)
            for _ in range(450):
                obs, _, done, limit, info = env.transition(policy="rule")
                if done or limit:
                    print("Arena OK", obs.shape, info)
                    break
            else:
                raise RuntimeError("Arena did not terminate")


if __name__ == "__main__":
    main()
