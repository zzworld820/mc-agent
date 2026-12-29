"""Final checks use a fresh CPU load of the saved policy and identical unseen scenarios."""

import torch
from sb3_contrib import MaskablePPO
from supervision import write_json


def score(env, model):
    duel = env.abi["version"] == 6
    wins = deaths = timeouts = 0
    for i in range(12):
        env.scenario = "duel" if duel else ("zombie", "skeleton", "pack")[i % 3]
        env.course = "arsenal"
        env.level = 2
        obs, _ = env.reset(seed=3_720_000_000 + i)
        while True:
            action, _ = model.predict(obs, deterministic=True, action_masks=env.action_masks())
            obs, _, done, limit, info = env.step(action)
            if done or limit:
                wins += int(info["success"])
                deaths += int(info["hp"] <= 0)
                timeouts += int(limit)
                break
    return dict(wins=wins, deaths=deaths, timeouts=timeouts, trials=12)


def verify(args, model, folder, env_type, export, resume_source, *, stopping=None):
    restored = MaskablePPO.load(folder / "checkpoint.zip", device="cpu")
    if restored.num_timesteps != model.num_timesteps or not all(
        torch.isfinite(a).all() and torch.equal(a, b.detach().cpu())
        for a, b in zip(restored.policy.parameters(), model.policy.parameters(), strict=True)
    ):
        raise ValueError("断点恢复参数不一致")
    with env_type(version=args.version) as env:
        latency = export(restored, env, folder)
        stage = getattr(args, "selection_round", None)
        if stage:
            import selection
            from schedule import read_json

            baseline = read_json(folder / "baseline.json")
            result = selection.exam(env, restored, stage, stopping)
        else:
            baseline = None
            if args.resume:
                reference = MaskablePPO.load(resume_source(args.resume, env), device="cpu")
                baseline = score(env, reference)
            result = score(env, restored)
    write_json(
        folder / "verified.json",
        dict(
            latency=round(latency, 3),
            decisions=64,
            restored=True,
            onnx=True,
            baseline=baseline,
            score=result,
        ),
    )
