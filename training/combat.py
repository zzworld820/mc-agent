"""Gymnasium / MaskablePPO training and held-out evaluation for McAgent.

The Node child owns all feature engineering, masks and execution. No Python model
or pickle is loaded by the production bot.
"""

import argparse
import csv
import json
import os
import selectors
import subprocess
import time
from collections import deque
from pathlib import Path

import gymnasium as gym
import numpy as np
import torch
from sb3_contrib import MaskablePPO
from stable_baselines3.common.callbacks import BaseCallback

ROOT = Path(__file__).resolve().parents[1]
RUNS = ROOT / "training" / "runs"
TEST_SEED = 1_000_000_000


class CombatEnv(gym.Env):
    def __init__(self, backend="sim", scenario="zombie", opponent=None):
        super().__init__()
        args = ["node", "training/bridge.mjs", backend]
        if opponent:
            if backend != "sim":
                raise ValueError("Opponent snapshots are for simulated duels only")
            args.append(str(opponent.resolve()))
        self.proc = subprocess.Popen(
            args,
            cwd=ROOT,
            text=True,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            bufsize=1,
            start_new_session=True,
        )
        self.selector = selectors.DefaultSelector()
        self.selector.register(self.proc.stdout, selectors.EVENT_READ)
        self.scenario = scenario
        self.level = 0
        self.recent = deque(maxlen=40)
        try:
            spec = self.call(op="spec")
            self.abi = spec["abi"]
            self.scenarios = spec["scenarios"]
            if backend == "fabric":
                self.scenarios.remove("duel")
            if scenario not in self.scenarios + ["auto", "random"]:
                raise ValueError(f"Scenario not available on {backend}: {scenario}")
            self.action_space = gym.spaces.Discrete(len(self.abi["actions"]))
            self.observation_space = gym.spaces.Box(-1, 1, (len(self.abi["features"]),), np.float32)
        except BaseException:
            self.close()
            raise

    def call(self, **msg):
        self.proc.stdin.write(json.dumps(msg, allow_nan=False) + "\n")
        self.proc.stdin.flush()
        if not self.selector.select(300 if msg["op"] == "reset" else 30):
            raise TimeoutError(f"Arena timeout: {msg['op']}")
        line = self.proc.stdout.readline()
        if not line:
            raise RuntimeError("Node arena exited. See stderr above.")
        data = json.loads(line)
        if "error" in data:
            raise RuntimeError(data["error"])
        return data

    def close(self):
        import signal

        self.selector.close()
        if self.proc.poll() is None:
            try:
                self.proc.stdin.write('{"op":"close"}\n')
                self.proc.stdin.close()
                self.proc.wait(timeout=20)
            except (BrokenPipeError, subprocess.TimeoutExpired):
                if self.proc.poll() is None:
                    os.killpg(self.proc.pid, signal.SIGTERM)
                    self.proc.wait(timeout=10)
        self.proc.stdout.close()

    def observation(self, msg):
        self.mask = np.asarray(msg["mask"], dtype=bool)
        obs = np.asarray(msg["obs"], dtype=np.float32)
        if (
            not self.observation_space.contains(obs)
            or self.mask.shape != (self.action_space.n,)
            or not self.mask.any()
        ):
            raise ValueError("Bad observation or action mask")
        return obs

    def reset(self, *, seed=None, options=None):
        super().reset(seed=seed)
        name = self.scenario
        if name == "random":
            name = str(self.np_random.choice(self.scenarios))
        if name == "auto":
            # Rehearse earlier tasks to avoid catastrophic forgetting.
            index = self.level
            if index and self.np_random.random() < 0.2:
                index = int(self.np_random.integers(index))
            name = self.scenarios[index]
        self.current = name
        trial = int(self.np_random.integers(TEST_SEED)) if seed is None else int(seed)
        return self.observation(self.call(op="reset", scenario=name, seed=trial)), {}

    def action_masks(self):
        return self.mask.copy()

    def step(self, action):
        i = int(action)
        # Gym's env checker may sample an invalid action. Never send it to Minecraft.
        if not self.action_space.contains(i):
            raise ValueError("Action outside action space")
        if not self.mask[i]:
            i = int(np.flatnonzero(self.mask)[0])
        return self.transition(action=i)

    def transition(self, **kwargs):
        msg = self.call(op="step", **kwargs)
        info = msg["info"]
        info["scenario"] = self.current
        if self.scenario == "auto" and (msg["terminated"] or msg["truncated"]):
            if self.current == self.scenarios[self.level]:
                self.recent.append(info["success"])
            if len(self.recent) == 40 and sum(self.recent) >= 32 and self.level + 1 < len(self.scenarios):
                self.level += 1
                self.recent.clear()
                print("Curriculum ->", self.scenarios[self.level], flush=True)
        return self.observation(msg), msg["reward"], msg["terminated"], msg["truncated"], info


def save_checkpoint(model, env, folder):
    model.mg_abi = env.abi
    model.mg_level = env.level
    model.save(folder / "pending.zip")
    os.replace(folder / "pending.zip", folder / "checkpoint.zip")


class Recorder(BaseCallback):
    def __init__(self, env, folder, interval, hours):
        super().__init__()
        self.env, self.folder, self.interval = env, folder, interval
        self.end = time.monotonic() + hours * 3600 if hours else None

    def _on_step(self):
        if self.locals["dones"][0]:
            row = self.locals["infos"][0]
            path = self.folder / "episodes.csv"
            new = not path.exists()
            with path.open("a", newline="") as stream:
                writer = csv.writer(stream)
                if new:
                    writer.writerow(["steps", "scenario", "success", "hp", "ticks4", "reward"])
                writer.writerow(
                    [
                        self.num_timesteps,
                        row["scenario"],
                        int(row["success"]),
                        row["hp"],
                        row["steps"],
                        row["episode"]["r"],
                    ]
                )
        if self.n_calls % self.interval == 0:
            save_checkpoint(self.model, self.env, self.folder)
        return self.end is None or time.monotonic() < self.end


def export(model, env, folder):
    import onnx

    actor = torch.nn.Sequential(model.policy.mlp_extractor.policy_net, model.policy.action_net).cpu().eval()
    layers = [
        {"weight": m.weight.detach().flatten().tolist(), "bias": m.bias.detach().tolist()}
        for m in actor.modules()
        if isinstance(m, torch.nn.Linear)
    ]
    tmp = folder / "candidate.tmp"
    tmp.write_text(json.dumps({"abi": env.abi, "layers": layers}, allow_nan=False, separators=(",", ":")))
    env.call(op="load", file=str(tmp))
    rng = np.random.default_rng(71)
    obs = rng.uniform(-1, 1, (64, env.observation_space.shape[0])).astype(np.float32)
    masks = rng.random((64, env.action_space.n)) > 0.35
    masks[:, -1] = True
    picks, _ = model.predict(obs, deterministic=True, action_masks=masks)
    cases = [{"obs": x.tolist(), "mask": m.tolist()} for x, m in zip(obs, masks)]
    actual = env.call(op="predict", cases=cases)["picks"]
    if not np.array_equal(picks, actual):
        raise RuntimeError("PyTorch and Node decisions disagree. Candidate NOT published.")
    # ONNX contains logits only. Apply the same mask before argmax.
    path = folder / "pending.onnx"
    torch.onnx.export(
        actor,
        torch.from_numpy(obs[:1]),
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


def train(args, env):
    folder = args.out.resolve()
    if (folder / "checkpoint.zip").exists() and not args.resume:
        raise ValueError("Run already exists. Use --resume or a new --out.")
    folder.mkdir(parents=True, exist_ok=True)
    if (
        (folder / "checkpoint.zip").exists()
        and args.resume
        and (folder / "checkpoint.zip").resolve() != args.resume.resolve()
    ):
        raise ValueError("Refusing to overwrite a different run. Pick a new --out.")
    if args.resume:
        # Only load your own trusted SB3 checkpoints. Never load downloaded pickle files.
        model = MaskablePPO.load(args.resume, device="cpu")
        if getattr(model, "mg_abi", None) != env.abi:
            raise ValueError("Incompatible checkpoint")
        model.set_env(env)
        env.level = min(model.mg_level, len(env.scenarios) - 1)
    else:
        model = MaskablePPO(
            "MlpPolicy",
            env,
            device="cpu",
            n_steps=256,
            batch_size=64,
            n_epochs=5,
            gamma=0.98,
            ent_coef=0.01,
            seed=args.seed,
            policy_kwargs={"net_arch": {"pi": [64, 64], "vf": [64, 64]}},
            verbose=1,
        )
    metadata = {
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
    recorder = Recorder(env, folder, args.checkpoint, args.hours)
    try:
        model.learn(total_timesteps=args.steps, reset_num_timesteps=False, callback=recorder, log_interval=10)
    except KeyboardInterrupt:
        print("Interrupted; saving latest completed updates.")
    save_checkpoint(model, env, folder)
    # A Ctrl-C can leave the last response pending. Verify with a clean pipe.
    env.close()
    with CombatEnv() as verifier:
        export(model, verifier, folder)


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
        "model": str(args.model),
        "opponent": str(args.opponent),
        "results": summary,
    }
    (folder / f"eval-{args.backend}.json").write_text(json.dumps(report, indent=2) + "\n")


def main():
    cli = argparse.ArgumentParser()
    cli.add_argument("command", choices=["train", "eval", "smoke"])
    cli.add_argument("--backend", choices=["sim", "fabric"], default="sim")
    cli.add_argument(
        "--scenario",
        default="zombie",
        help="zombie/skeleton/pack/mixed/escape/duel (sim only), auto curriculum or random mix",
    )
    cli.add_argument("--out", type=Path, default=RUNS / "first")
    cli.add_argument("--resume", type=Path)
    cli.add_argument("--model", type=Path)
    cli.add_argument("--opponent", type=Path)
    cli.add_argument(
        "--steps", type=int, default=100_000, help="Additional steps; PPO rounds up to full rollouts"
    )
    cli.add_argument("--hours", type=float, default=0, help="Optional additional time limit")
    cli.add_argument("--checkpoint", type=int, default=2048)
    cli.add_argument("--seed", type=int, default=17)
    cli.add_argument("--episodes", type=int, default=30)
    cli.add_argument("--threads", type=int, default=2)
    args = cli.parse_args()
    if (
        min(args.threads, args.checkpoint, args.episodes, args.steps) < 1
        or args.hours < 0
        or not 0 <= args.seed < TEST_SEED
    ):
        cli.error("Invalid training limits")
    torch.set_num_threads(args.threads)
    with CombatEnv(args.backend, args.scenario, args.opponent) as env:
        if args.command == "train":
            train(args, env)
        elif args.command == "eval":
            evaluate(args, env)
        else:
            obs, _ = env.reset(seed=args.seed)
            for _ in range(150):
                obs, _, done, limit, info = env.transition(policy="rule")
                if done or limit:
                    print("Arena OK", obs.shape, info)
                    break
            else:
                raise RuntimeError("Arena did not terminate")


if __name__ == "__main__":
    main()
