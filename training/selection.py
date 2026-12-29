"""Fixed Ubuntu PvE tournament. No production queue or promotion side effects."""

import math

import factory

MODE = "pve-v1"
HOST = "ubuntu"
VERSION = "V5.5"
SIZES = ("L", "XL", "XXL", "3XL", "4XL")
MINUTES = {1: 10, 2: 30}
SCENARIOS = ("zombie", "duo", "skeleton", "creeper", "pack", "mixed")
TRIALS = {1: 48, 2: 96}


def plan():
    return dict(mode=MODE, host=HOST, version=VERSION, sizes=list(SIZES),
                minutes=list(MINUTES.values()), trials=list(TRIALS.values()))


def job(size, stage=1, parent=None):
    config = factory.validate(dict(factory.preset(HOST), size=size, device="cuda",
                                   minutes=MINUTES[stage], adjust=False, keep=True))
    return dict(version=VERSION, key="new" if not parent else parent["run"], config=config,
                stage=stage, label="初选" if stage == 1 else "复赛",
                digest=parent["digest"] if parent else "")


def cases(stage):
    # Separate from all training seeds (< 1e9) and from each other. The two
    # candidates in round two see the same fresh exam before and after training.
    base = 3_810_000_000 if stage == 1 else 3_820_000_000
    for i, name in enumerate(SCENARIOS):
        for j in range(TRIALS[stage] // len(SCENARIOS)):
            yield name, base + i * 1000 + j * 37


def exam(env, policy, stage, stopping):
    wins = deaths = timeouts = 0
    by_task = dict.fromkeys(SCENARIOS, 0)
    for name, seed in cases(stage):
        env.scenario, env.course, env.level = name, "arsenal", 2
        obs, _ = env.reset(seed=seed)
        while True:
            if stopping():
                raise InterruptedError("已停止选拔")
            action, _ = policy.predict(obs, deterministic=True, action_masks=env.action_masks())
            obs, _, done, limit, info = env.step(action)
            if done or limit:
                win = int(info["success"])
                by_task[name] += win
                wins += win
                deaths += int(info["hp"] <= 0)
                timeouts += int(limit)
                break
    return dict(wins=wins, deaths=deaths, timeouts=timeouts, trials=TRIALS[stage], byTask=by_task)


def valid_exam(result, stage):
    if not isinstance(result, dict) or result.get("trials") != TRIALS[stage]:
        return False
    tasks = result.get("byTask")
    return (isinstance(tasks, dict) and set(tasks) == set(SCENARIOS)
            and all(type(n) is int and 0 <= n <= TRIALS[stage] // len(tasks) for n in tasks.values())
            and all(type(result.get(k)) is int and 0 <= result[k] <= TRIALS[stage]
                    for k in ("wins", "deaths", "timeouts"))
            and sum(tasks.values()) == result["wins"])


def ranking(rows, stage):
    """Only compare completed peers from the same exam. No opaque composite score."""
    def order(r):
        v = r["verified"]
        end = v["score"]
        return (-end["wins"], -(end["wins"] - v["baseline"]["wins"]),
                end["deaths"], end["timeouts"], v["latency"],
                r["metrics"]["vram"]["peak"], SIZES.index(r["config"]["size"]))

    eligible = [r for r in rows if r["stage"] == stage and r["state"] == "passed"]
    return sorted(eligible, key=order)


def comparable(v, stage):
    return (valid_exam(v.get("baseline"), stage) and valid_exam(v.get("score"), stage)
            and isinstance(v.get("latency"), (float, int))
            and math.isfinite(v["latency"]) and v["latency"] >= 0)
