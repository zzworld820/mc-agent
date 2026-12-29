"""Network recipes. A model name never changes its combat ABI or a source archive."""

import math
import re

SIZES = {
    "S": [128, 128],
    "M": [256, 256, 128],
    "L": [512, 512, 256],
    "XL": [1024, 512, 512, 256],
    "XXL": [1024, 1024, 512, 256],
    "3XL": [1536, 1536, 768, 256],
    "4XL": [2048, 2048, 1536, 512],
}
VERSIONS = ("V5.1", "V5.5", "V6.0-PvP")
DEFAULTS = dict(
    size="XXL",
    hidden=SIZES["XXL"],
    activation="tanh",
    lr=0.0003,
    batch=128,
    rollout=2048,
    epochs=5,
    gamma=0.98,
    entropy=0.01,
    clip=0.2,
    workers=4,
    threads=2,
    device="auto",
    compute="hybrid",
    checkpoint=16384,
    assessment=65536,
    minutes=50,
    minimum="S",
    adjust=True,
    keep=True,
)
INTS = dict(
    epochs=(1, 20), threads=(1, 16), checkpoint=(512, 10**7), assessment=(2048, 10**7), minutes=(5, 180)
)
REALS = dict(lr=(1e-6, 0.01), gamma=(0.8, 0.99999), entropy=(0, 0.1), clip=(0.01, 0.5))


def validate(values):
    if not isinstance(values, dict) or values.keys() - DEFAULTS.keys():
        raise ValueError("未知训练参数")
    q = {**DEFAULTS, **values}
    if q["size"] in SIZES:
        q["hidden"] = SIZES[q["size"]]
    elif q["size"] != "custom":
        raise ValueError("未知模型规格")
    # Only the two fixed layouts may exceed the custom recipe bounds.
    large = q["size"] in ("3XL", "4XL")
    layers = q["hidden"]
    if (
        not isinstance(layers, list)
        or not 1 <= len(layers) <= 5
        or any(type(i) != int or not 16 <= i <= (2048 if large else 1024) for i in layers)
    ):
        raise ValueError("请配置 1–5 个隐藏层，每层 16–1024 个单元")
    dims = [895, *layers, 47]
    if sum((x + 1) * y for x, y in zip(dims, dims[1:])) > (10_000_000 if large else 3_000_000):
        raise ValueError("策略参数超出 300 万上限，请缩小网络")
    for key, (lo, hi) in {**INTS, **REALS}.items():
        v = q[key]
        if (
            (type(v) != int and not (key in REALS and type(v) == float))
            or not math.isfinite(v)
            or not lo <= v <= hi
        ):
            raise ValueError(f"{key} 超出范围 {lo}–{hi}")
    for k, options in dict(
        batch=(32, 64, 128, 256, 512, 1024),
        rollout=(512, 1024, 2048, 4096, 8192, 16384),
        workers=(1, 2, 4, 8, 16, 32),
        activation=("relu", "tanh"),
        device=("auto", "cpu", "cuda", "mps"),
        compute=("hybrid", "direct"),
    ).items():
        if type(q[k]) != type(options[0]) or q[k] not in options:
            raise ValueError(f"{k} 设置无效")
    if q["rollout"] < q["workers"] or q["rollout"] % q["workers"] != 0:
        raise ValueError("每轮总采样步数必须能被并行环境数整除")
    if q["batch"] > q["rollout"]:
        raise ValueError("小批量大小不能大于每轮总采样步数")
    if any(type(q[k]) != bool for k in ("adjust", "keep")) or q["minimum"] not in SIZES:
        raise ValueError("降档策略无效")
    if q["size"] in SIZES and list(SIZES).index(q["minimum"]) > list(SIZES).index(q["size"]):
        raise ValueError("最低规格不能高于起始规格")
    return q


def named(d):
    if not isinstance(d["label"], str):
        raise ValueError("无效的模型名称")
    name = d["label"].strip()
    if not re.fullmatch(r"[\w .+()-]{1,40}", name) or d["version"] not in VERSIONS:
        raise ValueError("模型名需为 1–40 个中文、英文、数字或常用符号")
    return dict(label=name, version=d["version"], config=validate(d["config"]))


def device(q, node):
    if q["device"] != "auto":
        return q["device"]
    return {"mac": "mps", "ubuntu": "cuda"}.get(node, "cpu")


def compute(q, node):
    dev = device(q, node)
    if dev == "cpu":
        return "direct"
    return q.get("compute", "hybrid")


def preset(node):
    if node == "ubuntu":
        return validate(dict(workers=16, threads=4, batch=512, rollout=4096, compute="hybrid"))
    if node == "mac":
        return validate(dict(workers=8, threads=4, batch=256, rollout=4096, compute="hybrid"))
    return validate(dict(workers=4, threads=2, batch=128, rollout=2048, compute="direct"))


def options(config, folder, node):
    from schedule import save

    q = validate(config)
    path = folder / "recipe.json"
    save(path, q)
    dev = device(q, node)
    args = [
        "--tuning",
        str(path.resolve()),
        "--device",
        dev,
        "--threads",
        str(q["threads"]),
        "--workers",
        str(q["workers"]),
        "--checkpoint",
        str(q["checkpoint"]),
    ]
    if compute(q, node) == "hybrid":
        args.append("--hybrid")
    return args


def initialize(env, monitored, args, old, recipe):
    """Keep exact PPO state on same topology; otherwise warm-start common channels only."""
    import torch
    from torch import nn
    from sb3_contrib import MaskablePPO
    from encoder import TerrainEncoder
    from stable_baselines3.common.utils import FloatSchedule

    q = validate(recipe)
    hidden = q["hidden"]
    activation = nn.Tanh if q["activation"] == "tanh" else nn.ReLU
    grid = env.abi["grid"]
    if old:
        net = old.policy.mlp_extractor.policy_net
        widths = [m.out_features for m in net if isinstance(m, nn.Linear)]
        if widths == hidden and isinstance(net[1], activation):
            old.batch_size = q["batch"]
            old.n_epochs = q["epochs"]
            old.gamma = old.rollout_buffer.gamma = q["gamma"]
            old.ent_coef = q["entropy"]
            old.clip_range = FloatSchedule(q["clip"])
            old.learning_rate = q["lr"]
            old._setup_lr_schedule()
            for group in old.policy.optimizer.param_groups:
                group["lr"] = q["lr"]
            old.mg_init = "resume"
            return old
    model = MaskablePPO(
        "MlpPolicy",
        monitored,
        device=args.device,
        n_steps=q["rollout"] // args.workers,
        batch_size=q["batch"],
        n_epochs=q["epochs"],
        gamma=q["gamma"],
        ent_coef=q["entropy"],
        learning_rate=q["lr"],
        clip_range=q["clip"],
        seed=args.seed,
        policy_kwargs=dict(
            net_arch=dict(pi=hidden, vf=hidden),
            activation_fn=activation,
            features_extractor_class=TerrainEncoder,
            features_extractor_kwargs=dict(grid=grid, categories=len(env.abi["blocks"])),
        ),
    )
    model.mg_init = "fresh"
    if old is None:
        return model
    with torch.no_grad():
        model.policy.features_extractor.load_state_dict(old.policy.features_extractor.state_dict())
        for side, head in (("policy_net", "action_net"), ("value_net", "value_net")):

            def blocks(policy):
                return [m for m in getattr(policy.mlp_extractor, side) if isinstance(m, nn.Linear)]

            a, b = blocks(old.policy), blocks(model.policy)
            width = a[0].in_features
            scale = 1.0
            for i, target in enumerate(b):
                if i < len(a):
                    source = a[i]
                    n = min(target.out_features, source.out_features)
                    target.weight[:n].zero_()
                    target.weight[:n, :width].copy_(source.weight[:n, :width])
                    target.bias[:n].copy_(source.bias[:n])
                    width = n
                else:
                    # Additional Tanh layers relay the old channels near the linear region.
                    width = min(width, target.out_features)
                    target.weight[:width].zero_()
                    target.bias[:width].zero_()
                    factor = 0.1 if scale == 1 and activation == nn.Tanh else 1.0
                    target.weight[:width, :width].diagonal().fill_(factor)
                    scale *= factor
            source, target = getattr(old.policy, head), getattr(model.policy, head)
            width = min(width, source.in_features)
            target.weight.zero_()
            target.weight[:, :width].copy_(source.weight[:, :width] / scale)
            target.bias.copy_(source.bias)
        for key, val in vars(old).items():
            if key.startswith("mg_"):
                setattr(model, key, val)
        model.num_timesteps = old.num_timesteps
        model.mg_init = "partial"
    return model
