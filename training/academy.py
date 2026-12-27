"""Single-host progression. A grade belongs to the policy, never to a particular weapon."""
from concurrent.futures import ThreadPoolExecutor
import json
import math
import time

LESSONS = [
    ("zombie", "基础近战"), ("duo", "双目标走位"), ("skeleton", "远程防御"),
    ("creeper", "爆炸规避"), ("pack", "群体拉扯"), ("crossfire", "交叉火力"),
    ("flank", "近远协同"), ("mixed", "爆炸混战"), ("elite", "精英对抗"),
    ("nether", "下界敌人"), ("raid", "劫掠小队"), ("siege", "连续三波"),
]
CORE = "sword axe bow crossbow trident mace spear arsenal".split()
WEAPONS = "sword axe bow crossbow trident mace spear pickaxe shovel hoe fist arsenal".split()
SCENARIOS = [name for name, _ in LESSONS] + ["escape", "duel", "terrain", "clutch"]
BUDGETS = {"sim": [2000,3000,5000,5000,8000,10000,15000,20000,10000,10000,5000,5000],
           "fabric": [100,150,200,300,400,500,800,1000,1500,2000,3000,5000]}


def initial():
    return dict(grade=1, practice=1, graduated=False, failures=0, low=0, exams=[], preferred="sim", progress={}, primary=0, primaryRecent=[])


def grade_for(book, mode):
    return book["practice"] if mode == "sim" else book["grade"]


def import_legacy(book, row, status):
    """Migrate a paused V5 plan in memory. Old failure counts mixed grades."""
    if "progress" in book:
        return
    grade=row.get("grade",book["grade"])
    activate(book,row.get("backend","sim"),grade)
    if not row.get("exam"):
        capture(book,status)
    failures=0
    for exam in reversed(book.get("exams",[])):
        if exam["grade"]!=grade or exam["passed"]:
            break
        failures+=1
    book.update(failures=failures,failedGrade=grade,stalled=failures>=4)
    if failures>=4:
        book.update(entropyEvent=["boost","import"])


def activate(book, backend, grade):
    key = f"{backend}-{grade}"
    if book.get("track") != key:
        previous = book.setdefault("progress", {}).get(key, {})
        book.update(track=key, primary=previous.get("primary", 0),
                    primaryRecent=previous.get("primaryRecent", []), primarySteps=previous.get("primarySteps", 0))


def capture(book, live):
    if "primary" in live and book.get("track"):
        sample = dict(primary=live["primary"], primaryRecent=live.get("primaryRecent", [])[-100:],
                      primarySteps=live.get("primarySteps", live.get("added", 0)))
        book.update(sample)
        book["progress"][book["track"]] = sample


def budget(book, backend, grade):
    n = BUDGETS[backend][grade-1]
    return math.ceil(n*.3) if book["failures"] and book.get("failedGrade", grade)==grade else n


def configure(curriculum, grade, weapon, scenario, remedial, book=None):
    curriculum.track = (grade, weapon, scenario, remedial)
    book = book or {}
    activate(book, curriculum.backend, grade)
    curriculum.main = book["primaryRecent"].copy()
    curriculum.primary_count = book["primary"]
    curriculum.primary_steps = book.get("primarySteps",0)
    curriculum.sequence = book.get("sequence", 0)


def assign(curriculum, env):
    grade, weapon, scenario, remedial = curriculum.track
    if scenario == "survival":
        # The world supplies a randomized arsenal. Ending a survival run is
        # not a failed proficiency test for any one weapon.
        env.course, env.lesson, env.review = "arsenal", scenario, True
        return
    env.grade = grade
    rng = env.np_random
    n = curriculum.sequence
    curriculum.sequence += 1
    main = LESSONS[grade-1][0]
    slot = n % 20
    env.build = slot%4 != 0
    # Exactly one tool/emergency slot in twenty. Weakness sampling is bounded too.
    core = ["sword", "axe", "bow", "crossbow", "arsenal", "trident", "mace", "spear"]
    ranged_drill = remedial and main == "skeleton" and scenario in ("auto", "skeleton")
    if weapon != "adaptive":
        key = weapon
    elif slot == 19:
        key = ["fist", "hoe", "pickaxe", "shovel"][(n // 20) % 4]
    elif ranged_drill and curriculum.backend == "sim" and slot == 17:
        # Practice switching against strafing targets without consuming the last adaptive slot.
        key = "arsenal"
    elif ranged_drill and slot in (14, 15):
        # Two existing weakness slots cover both weapons, even if their
        # aggregate histories include successful escapes and easier reviews.
        key = "bow" if slot==14 else "crossbow"
    elif slot in (14, 15, 16):
        def strength(k):
            sample = curriculum.skills[k]["recent"]
            return (sum(sample)+1)/(len(sample)+2)
        key = min(core, key=strength)
    else:
        key = str(rng.choice(core, p=[.23,.17,.1,.07,.25,.07,.05,.06]))
    task = main
    if scenario != "auto":
        task = scenario
    elif slot in (10,11,12,13) and grade > 1:
        task = LESSONS[int(rng.integers(grade-1))][0]
    elif slot in (17,18) and grade < len(LESSONS) and not remedial:
        task = LESSONS[grade][0]
    elif slot in (9,19):
        task = "escape"
    elif slot == 8 and curriculum.backend == "sim":
        task = str(rng.choice(["duel","terrain","clutch"]))
    elif remedial and slot in (4,5,6,7):
        task = LESSONS[max(0,grade-2)][0]
    skill = curriculum.skills[key]
    skill["assigned"] += 1
    env.course, env.level, env.lesson = key, skill["level"], task
    env.review = task != main or slot == 19 or weapon != "adaptive" or scenario != "auto"
    if remedial and slot < 4 and weapon == "adaptive":
        env.level = min(4,env.level + 1)
        env.review = True


def thresholds(grade, backend):
    n = 56 if grade <= 4 else 104
    return dict(trials=n, wins=math.ceil(n * (.9 if backend=="sim" else .85)),
                deaths=math.floor(n*.06), timeouts=math.floor(n*.04),
                hp=12 if grade<=4 else 8 if grade<=8 else 5,
                seconds=20 if grade<=4 else 27 if grade<12 else 80)


def ranged_summary(rows):
    result={}
    for row in rows:
        weapon=row["course"]
        if weapon not in ("bow","crossbow") or row["scenario"]=="escape" or not row.get("ranged"):
            continue
        stats=row["ranged"]
        group=result.setdefault(weapon,dict(rounds=0,wins=0,timeouts=0,draws=0,loads=0,shots=0,
                                             damageEvents=0,guardSteps=0,closeSteps=0,blocked=0,cancelled={}))
        group["rounds"]+=1
        group["wins"]+=int(row["success"])
        group["timeouts"]+=int(row.get("timeout",row.get("TimeLimit.truncated",False)))
        for k in ("draws","loads","shots","damageEvents","guardSteps","closeSteps","blocked"):
            group[k]+=stats.get(k,0)
        for reason,count in stats.get("cancelled",{}).items():
            group["cancelled"][reason]=group["cancelled"].get(reason,0)+count
    return result


def score_exam(rows, grade, backend):
    limits = thresholds(grade,backend)
    wins = [r for r in rows if r["success"]]
    n = len(rows)
    by_task = {}
    weapons = {k:[0,0] for k in CORE}
    terrain = {}
    controls = {}
    for r in rows:
        for group in (weapons.setdefault(r["course"],[0,0]), terrain.setdefault(r.get("terrain","flat"),[0,0])):
            group[0] += int(r["success"])
            group[1] += 1
        if "building" in r:
            group=controls.setdefault("building" if r["building"] else "classic",[0,0])
            group[0]+=int(r["success"])
            group[1]+=1
        counts = by_task.setdefault(r["scenario"],[0,0])
        counts[0] += int(r["success"])
        counts[1] += 1
    hp = sum(r["hp"] for r in rows)/max(n,1)
    seconds = sum(r["steps"] for r in wins)*.2/max(len(wins),1)
    deaths = sum(r["hp"]<=0 for r in rows)
    timeouts = sum(r["timeout"] for r in rows)
    # A high score on rehearsals must never hide failure on the actual objective.
    direct, trials = by_task.get(LESSONS[grade-1][0], [0,0])
    passed = (n==limits["trials"] and len(wins)>=limits["wins"] and deaths<=limits["deaths"]
              and timeouts<=limits["timeouts"] and hp>=limits["hp"] and seconds<=limits["seconds"]
              and set(weapons)==set(CORE) and all(b==n//8 and 2*a>=b for a,b in weapons.values())
              and trials>0 and direct/trials>=.8 and all(a/b >= .5 for a,b in by_task.values()))
    return dict(grade=grade,backend=backend,trials=n,wins=len(wins),deaths=deaths,timeouts=timeouts,
                hp=round(hp,2),seconds=round(seconds,2),passed=bool(passed),tasks=by_task,weapons=weapons,ranged=ranged_summary(rows),terrain=terrain,controls=controls,limits=limits)


def advance(book, result, mode):
    g = result["grade"]
    if result["trials"] != thresholds(g,result["backend"])["trials"]:
        raise ValueError("考试未完成")
    activate(book, result["backend"], g)
    capture(book, dict(primary=0))
    book["exams"] = (book["exams"]+[result])[-24:]
    sim = result["backend"]=="sim"
    practice = mode=="sim"
    field = "practice" if practice else "grade"
    if result["passed"]:
        book["low"] = 0
        if sim and not practice:
            book.update(preferred="fabric",failures=0,stalled=False,tutor=False)
            return "模拟通过，转实战验证"
        book.update(failures=0, stalled=False, tutor=False,
                    entropyEvent=["reset", result.get("run",len(book["exams"]))])
        book[field] = min(12,g+1)
        book["preferred"] = "sim" if g<8 else "fabric"
        if not sim and g==12:
            book.update(graduated=True,preferred="fabric")
            return "实战毕业，进入随机世界生存"
        if not sim:
            book["practice"] = max(book["practice"], book["grade"])
        return "模拟进阶，待实战认证" if practice else "实战通过，晋级"
    if book.get("failedGrade",g)!=g:
        book.update(failures=0,stalled=False,tutor=False,low=0)
    book["failures"] += 1
    book["failedGrade"] = g
    if book["failures"] == 4:
        book.update(stalled=True, tutor=not sim and mode=="auto",
                    entropyEvent=["boost", result.get("run",len(book["exams"]))])
        if book["tutor"]:
            book["preferred"]="sim"
            return "同级四次未通过，安排一次离线补课，请人工检查"
        return "同级四次未通过，已增加探索，请人工检查"
    book["low"] = book["low"]+1 if result["wins"] < .4*result["trials"] else 0
    book["preferred"] = result["backend"]
    if book["low"]>=3:
        book[field] = max(1,g-1)
        book["low"] = 0
        book["preferred"] = "sim"
        return "连续三次低于 40%，降一级补课" if g>1 else "基础课强化"
    return "未达标，安排补课"


def examine(args, vec, model, stopping):
    """Use existing arenas without learn(), callbacks or updates to any rollout data."""
    import numpy as np
    from supervision import write_json
    grade = args.grade
    n = thresholds(grade,args.backend)["trials"]
    base = 2_000_000_000 + grade * 10000
    started = time.monotonic()
    rows = []
    task = LESSONS[grade-1][0]
    active = {}
    index = 0
    last = 0
    def report():
        summary = score_exam(rows,grade,args.backend)
        write_json(args.out/"status.json",dict(phase="examining",steps=model.num_timesteps,added=0,
            total=len(rows),blocks=vec.envs[0].abi["blocks"],exam=summary,updated=time.time(),elapsed=int(time.monotonic()-started),
            workers=[dict(course=e.course,scenario=e.current,grid=e.grid,**e.frame) for e in active]))
    with ThreadPoolExecutor(len(vec.envs)) as pool:
        while len(rows)<n and not stopping():
            resets = {}
            for env in vec.envs:
                if env in active or index>=n:
                    continue
                # Fixed blocks of eight. Rotate weapon order to decorrelate weapon and task.
                env.lesson = ("escape" if index%10==9 else
                              LESSONS[(index//10)%max(1,grade-1)][0] if index%10==8 else task)
                env.course = CORE[(index + index//8) % 8]
                env.grade = grade
                env.flat = index//8 % 4 == 0
                env.build = not env.flat
                env.level = min(4,1+grade//3)
                resets[env] = (index,pool.submit(env.reset,seed=base+index))
                index += 1
            for e,(i,work) in resets.items():
                active[e] = i,work.result()[0]
            if stopping():
                return
            actions,_ = model.predict(np.stack([x for _,x in active.values()]), deterministic=True,
                                      action_masks=np.stack([e.action_masks() for e in active]))
            pending = [(e,pool.submit(e.step,a)) for e,a in zip(active,actions)]
            for e,future in pending:
                x,_,done,limit,info = future.result()
                i = active[e][0]
                if done or limit:
                    del active[e]
                    row = dict(info,timeout=limit,seed=base+i)
                    if e.abi["version"]>=5:
                        row["building"]=e.build
                    rows.append(row)
                    with (args.out/"exam.jsonl").open("a") as out:
                        out.write(json.dumps(row)+"\n")
                else:
                    active[e] = i,x
            if time.monotonic()-last >= 1:
                report()
                last = time.monotonic()
    report()
    if len(rows)==n:
        write_json(args.out/"exam.json",score_exam(rows,grade,args.backend))
