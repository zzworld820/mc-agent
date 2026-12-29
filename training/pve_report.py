"""Pure reporting functions. Keep stage, held-out, and vanilla data in separate sections."""
from datetime import datetime,timezone,timedelta
from itertools import combinations

from pve_grade import assess
from pve_common import ARCH, END, START, FIELDS, MOBS, atomic

TZ=timezone(timedelta(hours=8))
ZH=dict(zip(FIELDS,("平地","高低差","掩体","水域或沟壑","复杂地形")))
ZH.update(zip(MOBS,("僵尸","双僵尸","骷髅","苦力怕","僵尸群","混合敌人")))
ZH.update(forest="森林",hill="山坡",river="河岸",night="夜间生存",final="最终版",best="历史最佳")


def at(t):
    return datetime.fromtimestamp(t,TZ).strftime("%m-%d %H:%M:%S") if t else "待确认"


def summarize(rows):
    n=len(rows)
    if not n: return "缺考"
    return (f'{n} 局，胜率 {100*sum(x["win"] for x in rows)/n:.1f}%，'
            f'生存 {100*sum(x["hp"]>0 for x in rows)/n:.1f}%，'
            f'超时 {100*sum(x["timeout"] for x in rows)/n:.1f}%，'
            f'余血 {sum(x["hp"] for x in rows)/n:.2f} HP，'
            f'推理 {sum(x["ms"] for x in rows)/sum(x["ticks"] for x in rows):.3f} ms/步')


def matches(models,key):
    # One comparison per pair at their latest mutually reached milestone. Never extrapolate.
    for a,b in combinations(ARCH,2):
        one,two=[models.get(k,{}).get("stages",[]) for k in (a,b)]
        candidates=[(p,q) for p in one for q in two
                    if p["standard"]==q["standard"] and p["n"]==q["n"]
                    and abs(p[key]-q[key])<=.1*max(p[key],q[key])]
        if not candidates:
            yield f"- {a} / {b} 暂无进度相差不超过 10% 的同标准考点"
            continue
        p,q=max(candidates,key=lambda z:(min(x[key] for x in z),-abs(z[0][key]-z[1][key])))
        gap=p["win"]-q["win"]
        def item(k,r):
            return f'{k} 第 {r["round"]} 轮 {r["win"]:.1f}%（{r["steps"]:,} 步，{r["seconds"]/3600:.2f} 小时）'
        yield (f'- {item(a,p)}，{item(b,q)}。前者胜率差 {gap:+.2f} 个百分点，'
               f'步数差 {p["steps"]-q["steps"]:+,}，净时差 {(p["seconds"]-q["seconds"])/60:+.1f} 分钟，每组 {p["n"]} 局。')


def report(models,worlds,latency,plan,now):
    out=["# V5.5 PvE 三模型总考",f"北京时间 {at(now)} 生成，训练截止 {at(END)}。",
         "比较对象为三套整体方案。硬件、训练量、模型容量及编码均不同，不能把差异单独归因于 CNN、GRU 或 LSTM。所有候选保留，未替换上线权重。",
         plan.get("reason","Ubuntu 配置未同步"),"","## 训练与模拟阶段考"]
    for k in ARCH:
        m=models.get(k,{})
        stages=m.get("stages",[])
        net=m.get("seconds",0)
        start=m.get("started",START)
        out.extend([f'### {k} · {ARCH[k]} · {m.get("host","未连接")}',
            f'参数 {m.get("parameters",0):,}，开训 {at(start)}，准备 {(start-START)/60:.1f} 分钟。'
            f'累计 {m.get("steps",0):,} 步，净训练 {net/3600:.2f} 小时，'
            f'未满批收尾 {m.get("discarded",0):,} 步，阶段考用时 {sum(r["at"]-r["started"] for r in stages)/60:.1f} 分钟。',
            "阶段考胜率依时间排列，"+" → ".join(f'第 {x["round"]} 轮 {x["win"]:.1f}%' for x in stages)
            if stages else "无完成的阶段考，历史最佳暂以最终版留档。"])
    out.extend(["","### 相近净训练时间",*matches(models,"seconds"),"","### 相近累计步数",*matches(models,"steps"),
                "","## 独立模拟总考","每组按同一组未见题目计分。推理耗时为各机 CPU 单步，按实际决策次数加权。"])
    for k in ARCH:
        m=models.get(k,{})
        for tag in ("final","best"):
            r=m.get("exams",{}).get(tag)
            out.append(f'### {k} · {ZH[tag]}')
            if not r:
                faults=m.get("job",{}).get("faults",[])
                out.append("缺考或尚未同步。"+(faults[-1]["reason"] if faults else ""))
                continue
            out.extend([f'{r["steps"]:,} 步，净训练 {r["seconds"]/3600:.2f} 小时，{r["hardware"]}，'
                        f'考试 {at(r["started"])}，'+("同权重复用。" if r.get("reuse") else f'用时 {r["at"]-r["started"]:.1f} 秒。'),
                        "全体 "+summarize(r["rows"])])
            grade=assess(r["rows"])
            if grade:
                misses=[k for k,v in grade["criteria"].items() if not v]
                out.append(f'模拟胜率档位为{grade["tier"]}，单箭骷髅胜 {grade["lowWins"]}/{grade["lowN"]}。'
                           + ("未达标项为" + "、".join(misses) if misses else "模拟五项均达标。")
                           + "单次总考不代表正式毕业。")
            for column,labels in (("mob",MOBS),("field",FIELDS)):
                for name in labels:
                    out.append("- "+ZH[name]+" "+summarize([x for x in r["rows"] if x[column]==name]))
            def rate(field):
                rows=[x for x in r["rows"] if x["field"]==field]
                return 100*sum(x["win"] for x in rows)/len(rows) if rows else None
            flat,mixed=rate("flat"),rate("complex")
            if None not in (flat,mixed): out.append(f"复杂地形相对平地胜率差 {mixed-flat:+.2f} 个百分点。")
    out.extend(["","## 同机推理耗时","同一台 Mac 的 Node CPU 推理，固定输入序列，预热后计时。"])
    for key,v in latency.items():
        out.append(f'- {key} · {v["hardware"]}，{v["n"]} 步，平均 {v["mean"]:.3f} ms，P95 {v["p95"]:.3f} ms')
    if not latency: out.append("尚无同机实测。")
    out.extend(["","## 原版随机世界实战","独立世界，同一场景逐次恢复地形和初始条件。卡住按连续至少 10 次移动指令位移均不足 0.1 格计后续步数。日常观摩不计分。"])
    for world in worlds:
        out.append("### "+ZH[world["scene"]]+f' · 种子 {world["seed"]}')
        if world.get("error"): out.append("缺考说明："+world["error"])
        if world.get("rows"):
            first=world["rows"][0]
            out.append(f'{first["terrain"]}，出生点 {first["origin"]}，{first["time"]} / {first["weather"]}。'
                       f'装备 {", ".join(first["kit"])}。怪物 {", ".join(first["monsters"])}，出生点 {first["spawn"]}。')
        for row in world.get("rows",[]):
            out.append(f'- {row["size"]} {ZH.get(row.get("version"),"验证")} · {row["result"]}，'
                       f'击杀 {row["kills"]}，生存 {row["seconds"]:.1f} 秒，'
                       f'余血 {row["hp"]:.1f}，累计受伤 {row["damage"]:.1f}，卡住 {row["stuck"]} 步。'
                       +("同权重复用。" if row.get("reuse") else ""))
    if not worlds: out.append("原版实战待执行或场地暂不可用。")
    return "\n".join(out)+"\n"


def save_report(path,*args):
    data=report(*args).encode()
    atomic(path,lambda f:f.write(data))
