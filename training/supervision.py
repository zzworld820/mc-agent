"""Metrics and bounded adjustments for the local training center."""

import csv
import json
import math
import os
import time
from collections import deque

import torch
from stable_baselines3.common.callbacks import BaseCallback


def write_json(path, data):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, allow_nan=False))
    os.replace(tmp, path)


def checkpoint(model, vec, folder, name="checkpoint.zip"):
    model.mg_abi = vec.envs[0].abi
    model.mg_level = vec.envs[0].stage
    if vec.curriculum:
        model.mg_skills = vec.curriculum.snapshot()
        model.mg_backend = vec.curriculum.backend
        model.mg_skills_by_backend = {**getattr(model,"mg_skills_by_backend",{}),
                                      model.mg_backend:model.mg_skills}
    model.save(folder / "pending.zip")
    os.replace(folder / "pending.zip", folder / name)


def actor_payload(model, env):
    encoder = model.policy.features_extractor
    actor = torch.nn.Sequential(encoder, model.policy.mlp_extractor.policy_net, model.policy.action_net)
    import base64
    net=model.policy.mlp_extractor.policy_net
    hidden=[m.out_features for m in net if isinstance(m,torch.nn.Linear)]
    compact=hidden!=env.abi.get("hidden") or not isinstance(net[1],torch.nn.Tanh)
    def vector(t):
        x=t.detach().flatten().cpu()
        if compact:
            return base64.b64encode(x.numpy().astype("<f4",copy=False).tobytes()).decode()
        return x.tolist()
    layers=[dict(weight=vector(m.weight),bias=vector(m.bias)) for m in actor.modules() if isinstance(m,torch.nn.Linear)]
    data=dict(abi=env.abi,layers=layers,embedding=vector(encoder.embedding.weight))
    if compact:
        data["network"]=dict(hidden=hidden,encoding="f32le",activation="relu" if isinstance(net[1],torch.nn.ReLU) else "tanh")
    return actor,data


def summarize(rows):
    from academy import ranged_summary
    n = len(rows)
    if not n:
        return {"episodes": 0}
    kills = [r["steps"] for r in rows if r["success"] and r["scenario"] not in ("escape","clutch")]
    return dict(episodes=n, ranged=ranged_summary(rows), win=round(100 * sum(r["success"] for r in rows) / n, 1),
                reward=round(sum(float(r["episode"]["r"]) for r in rows) / n, 2),
                deaths=sum(r["hp"] <= 0 for r in rows),
                seconds=round(sum(kills) * 0.2 / len(kills), 2) if kills else None)


class Recorder(BaseCallback):
    def __init__(self, args, vec, folder, verifier):
        super().__init__()
        self.args, self.vec, self.folder, self.verifier = args, vec, folder, verifier
        self.owner = int(os.environ.get("MG_CENTER_PID", os.getppid()))
        self.started = self.last = time.monotonic()
        self.recent = deque(maxlen=100)
        self.history = deque(maxlen=100)
        self.notices = deque(maxlen=8)
        self.total = self.last_point = 0
        self.next_save = args.checkpoint
        self.period = getattr(args,"recipe",{}).get("assessment",32768 if args.backend == "sim" else 4096)
        self.next_test = self.period
        self.best = None
        self.assessment = None
        self.rollouts = 0
        self.interrupted = False
        self.round_stop = False
        self.cleanup = dict(placed=0,cleaned=0,dug=0,restored=0,reclaimed=0,pending=0,mistakes=0)
        self.survival = {"best":0, "kills":0, "last":None}

    def stopping(self):
        return self.round_stop or self.interrupted or (self.args.managed and (
            os.getppid() != self.owner or (self.folder / "stop").exists()))

    def _on_training_start(self):
        if getattr(self.args, "selection_round", None):
            self.started = time.monotonic()
        self.initial = self.model.num_timesteps
        self.initial_updates = self.model._n_updates
        self.publish("training")

    def publish(self, phase):
        now = time.monotonic()
        self.last = now
        elapsed = getattr(self, "training_elapsed", now - self.started)
        delta = self.model.num_timesteps - self.initial
        rows = summarize(self.recent)
        if self.total != self.last_point:
            self.history.append(dict(step=self.model.num_timesteps, **rows))
            self.last_point = self.total
        skills = self.vec.curriculum.snapshot() if self.vec.curriculum else {}
        metrics = {k.split("/")[-1]: round(float(v), 6) for k, v in self.logger.name_to_value.items()
                   if k in ("train/approx_kl", "train/entropy_loss", "train/value_loss",
                            "train/policy_gradient_loss") and math.isfinite(float(v))}
        status = dict(
            device=str(self.model.device), compute=getattr(self.model, "mg_compute", "direct"), abi=self.vec.envs[0].abi["version"],
            inputs=self.model.policy.features_extractor.features_dim,
            parameters=sum(p.numel() for p in self.model.policy.parameters()),
            phase=phase, updated=time.time(), elapsed=int(elapsed), steps=self.model.num_timesteps,
            added=delta, rate=round(delta / max(elapsed, 0.1), 1), total=self.total, recent=rows,
            history=list(self.history), skills=skills, notices=list(self.notices), metrics=metrics,
            entropy=self.model.ent_coef, lr=self.model.policy.optimizer.param_groups[0]["lr"],
            blocks=self.vec.envs[0].abi["blocks"],
            workers=[dict(course=e.course, level=e.level, scenario=e.current, grid=e.grid, **e.frame)
                     for e in self.vec.envs],
            cleanup=dict(self.cleanup,rate=self.cleanup["cleaned"]/self.cleanup["placed"] if self.cleanup["placed"] else None),
            best=self.best, assessment=self.assessment,
        )
        if hasattr(self.vec.curriculum, "track"):
            if self.args.drill=="survival":
                status["survival"]=self.survival
            status["primary"] = self.vec.curriculum.primary_count
            status["primaryRecent"] = self.vec.curriculum.main
            status["primarySteps"] = self.vec.curriculum.primary_steps + delta
            status["sequence"] = self.vec.curriculum.sequence
        status.update(updates=self.model._n_updates-getattr(self,"initial_updates",0),init=getattr(self.model,"mg_init","resume"))
        if self.model.device.type=="mps":
            status["mpsBytes"]=torch.mps.driver_allocated_memory()
        elif self.model.device.type=="cuda":
            status["cudaPeak"]=torch.cuda.max_memory_allocated()
        write_json(self.folder / "status.json", status)

    def _on_step(self):
        for i, done in enumerate(self.locals["dones"]):
            if not done:
                continue
            row = self.locals["infos"][i]
            if "trace" in row:
                result={k:row[k] for k in ("seed","wave","seconds","kills","steps")}
                with (self.folder/"survival.jsonl").open("a") as out:
                    out.write(json.dumps(dict(**result, trace=row["trace"]))+"\n")
                self.survival.update(best=max(result["seconds"],self.survival["best"]),
                                     kills=self.survival["kills"]+result["kills"],last=result)
            for k in self.cleanup:
                self.cleanup[k]+=(row.get("cleanup") or {}).get(k,0)
            if row.get("ranged") and row["course"] in ("bow","crossbow","arsenal"):
                with (self.folder/"ranged.jsonl").open("a") as out:
                    out.write(json.dumps(dict(step=self.num_timesteps,course=row["course"],scenario=row["scenario"],
                                              success=bool(row["success"]),timeout=bool(row.get("TimeLimit.truncated")),
                                              **row["ranged"]))+"\n")
            self.recent.append(row)
            self.total += 1
            path = self.folder / "episodes.csv"
            new = not path.exists()
            with path.open("a", newline="") as stream:
                writer = csv.writer(stream)
                if new:
                    writer.writerow(["steps", "scenario", "success", "hp", "ticks4", "reward",
                                     "worker", "course", "level", "switches", "wave", "timeout"])
                writer.writerow([self.num_timesteps, row["scenario"], int(row["success"]), row["hp"],
                                 row["steps"], row["episode"]["r"], i + 1, row["course"], row["level"] + 1,
                                 row.get("switches", 0), row.get("wave", 1), int(row["TimeLimit.truncated"])])
        if any(self.locals["dones"]) and getattr(self.args,"grade",None):
            limit_file=self.folder/"limit.json"
            if limit_file.exists():
                limits=json.loads(limit_file.read_text())
                target,cap=limits["rounds"],limits.get("primary",0)
                self.round_stop=bool(target and self.total>=target)
                if cap and self.vec.curriculum.primary_count>=cap:
                    (self.folder/"primary-complete").touch()
                    self.round_stop=True
        elapsed = time.monotonic() - self.started
        if self.stopping() or (self.args.hours and elapsed >= self.args.hours * 3600):
            return False
        if self.num_timesteps - self.initial >= self.next_save:
            checkpoint(self.model, self.vec, self.folder)
            self.next_save = self.num_timesteps - self.initial + self.args.checkpoint
        if time.monotonic() - self.last >= 1:
            self.publish("training")
        return True

    def _on_rollout_start(self):
        if getattr(self.args,"recipe",None):
            for key,value in self.logger.name_to_value.items():
                if key.startswith("train/") and not math.isfinite(float(value)):
                    raise FloatingPointError("non-finite PPO metric "+key)
            if not all(torch.isfinite(w).all().item() for w in self.model.policy.parameters()):
                raise FloatingPointError("non-finite policy")
            if getattr(self.args,"lab",False):
                return
        if not self.args.managed or self.stopping():
            return
        if self.vec.envs[0].abi["version"]==6:
            return
        if self.model.num_timesteps - self.initial >= self.next_test:
            self.benchmark()
            self.next_test += self.period
        if getattr(self.args, "drill", None) == "survival":
            # Every completed world ends in death. A win-rate controller has
            # no useful signal here and would always increase exploration.
            return
        # Only adjust between PPO updates. Clip exploration and preserve the KL early-stop guard.
        self.rollouts += 1
        main = getattr(self.vec.curriculum, "main", None)
        sample = main if main is not None else [int(r["success"]) for r in self.recent]
        if self.stopping() or self.rollouts % 8 or len(sample) < 100:
            return
        old = self.model.ent_coef
        rate = 100 * sum(sample)/len(sample)
        if rate < 30:
            self.model.ent_coef = min(0.025, round(old * 1.1, 5))
        elif rate > 80:
            self.model.ent_coef = max(0.003, round(old * 0.9, 5))
        if self.model.ent_coef != old:
            self.notices.append(f"{self.model.num_timesteps} 步 · 近百局主课成功率 {rate}% ，探索系数 {old} → {self.model.ent_coef}")

    def benchmark(self):
        """Fixed simulation validation set, never used as PPO rollout data or the final test set."""
        self.publish("evaluating")
        with self.verifier(version=self.vec.envs[0].abi["version"]) as arena:
            path = self.folder / "probe.json"
            write_json(path, actor_payload(self.model, arena)[1])
            arena.call(op="load", file=str(path))
            path.unlink()
            results = []
            from academy import LESSONS
            grade = getattr(self.args, "grade", None)
            classic = ("zombie", "skeleton", "pack", "terrain", "clutch")
            tests = classic + ((LESSONS[grade-1][0],) if grade else ())
            for i, course in enumerate(arena.courses):
                for j, scenario in enumerate(tests):
                    if self.stopping():
                        return
                    arena.course, arena.scenario, arena.level = course, scenario, 1
                    arena.build = j==5
                    arena.grade = grade if j==5 else 0
                    arena.reset(seed=3_000_000_000 + i * 10 + j)
                    while True:
                        try:
                            _, _, done, limit, info = arena.transition(policy="ml")
                        except RuntimeError as exc:
                            # Discard an incomplete evaluation, never rank a fallback action.
                            if str(exc) != "推理超过 10ms":
                                raise
                            self.notices.append(f"{self.model.num_timesteps} 步 · 推理超时，跳过本次模拟验证")
                            self.publish("training")
                            return
                        if done or limit:
                            results.append(dict(info, test="primary" if j==5 else scenario))
                            break
        score = dict(step=self.model.num_timesteps, wins=sum(r["success"] for r in results),
                     scenarios={name: sum(r["success"] for r in results if r["test"] == name)
                                for name in classic},
                     trials=len(results), deaths=sum(r["hp"] <= 0 for r in results),
                     steps=sum(r["steps"] for r in results if r["success"]))
        score["classicWins"] = sum(score["scenarios"].values())
        if grade:
            score.update(grade=grade, primaryWins=score["wins"]-score["classicWins"],primaryTrials=len(arena.courses))
        self.assessment = score
        with (self.folder / "benchmarks.jsonl").open("a") as stream:
            stream.write(json.dumps(score) + "\n")
        def rank(record):
            return record["wins"] + 4*record.get("primaryWins",0), -record["deaths"], -record["steps"]

        if not self.best or rank(score) > rank(self.best):
            checkpoint(self.model, self.vec, self.folder, "best.zip")
            self.best = score
            self.notices.append(f'{score["step"]} 步 · 已保留本轮最佳模拟验证断点')
        elif score["wins"] + 5 < self.best["wins"]:
            self.notices.append(f'{score["step"]} 步 · 模拟验证比本轮最佳少赢 {self.best["wins"] - score["wins"]} 局，请留意退化')
        self.publish("training")
