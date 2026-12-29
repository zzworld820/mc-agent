"""Diagnostic PvE thresholds. No promotion, deployment or weight selection."""
from pve_common import MOBS, FIELDS

# Numerator comparisons avoid rounding borderline failures up to a pass.
def assess(rows):
    n = len(rows)
    if not n or any("mob" not in row for row in rows):
        return None
    def wins(group):
        return sum(r["win"] for r in group)
    groups = {m: [r for r in rows if r["mob"] == m] for m in MOBS}
    if not all(groups.values()):
        return None
    low = [r for r in groups["skeleton"] if r.get("initialArrows") == 1]
    w = wins(rows)
    rate = w * 100 / n
    dead = sum(r["hp"] <= 0 for r in rows)
    timeout = sum(r["timeout"] for r in rows)
    rates = {m: 100 * wins(g) / len(g) for m, g in groups.items()}
    criteria = {
        "胜率 ≥90%": w * 100 >= 90 * n,
        "阵亡 ≤6%": dead * 100 <= 6 * n,
        "超时 ≤4%": timeout * 100 <= 4 * n,
        "各场景 ≥50%": min(rates.values()) >= 50,
        "单箭骷髅 ≥50%": bool(low) and wins(low)*2 >= len(low),
    }
    tier = next((title for score,title in ((95,"精英"),(90,"正式"),(85,"可用"),(75,"体验"))
                 if rate >= score), "训练中")
    return dict(n=n, wins=w, win=rate, tier=tier, deaths=dead, timeouts=timeout,
                lowWins=wins(low), lowN=len(low), rates=rates, criteria=criteria,
                passed=all(criteria.values()))


def trend(stages):
    """Fixed stage questions measure stability only, even after repeated passes."""
    series = [s for s in stages if s.get("kind") == "stage"]
    if not series:
        return None
    last = series[-1]
    def complete(s):
        rows = s.get("rows", [])
        return (len(rows) == 60 and s.get("n") == 60 and
                all(sum(r["mob"] == m and r["field"] == f for r in rows) == 2
                    for m in MOBS for f in FIELDS))
    if not complete(last):
        return None
    grade = assess(last["rows"])
    streak = 0
    for s in reversed(series[-3:]):
        if (s.get("standard") != last.get("standard") or
                s["round"] != last["round"] - streak or not complete(s) or
                not assess(s["rows"])["passed"]):
            break
        streak += 1
    return dict(grade, streak=streak, round=last["round"], steps=last["steps"])


def audit(rounds, real, sha):
    """Three non-overlapping sets for one frozen actor. Keep real results separate."""
    seen, maps = set(), set()
    scores = []
    for exam in rounds:
        rows = exam["rows"]
        cases = {r["seed"] for r in rows}
        terrain = {r["mapSeed"] for r in rows}
        if (not sha or exam.get("sha") != sha or exam.get("kind") != "audit" or
                len(terrain) != len(rows) or maps & terrain or exam["steps"] != rounds[0]["steps"] or
                len(cases) != len(rows) or seen & cases or len(rows) != 120 or
                not all(sum(r["mob"] == m and r["field"] == f for r in rows) == 4
                        for m in MOBS for f in FIELDS)):
            raise ValueError("需要同一权重、互不重叠的完整分层题组")
        seen.update(cases)
        maps.update(terrain)
        scores.append(assess(rows))
    if len(scores) != 3 or any(r.get("sha") != sha for r in real):
        raise ValueError("缺少独立考试或实战权重不匹配")
    passed = sum(s["passed"] for s in scores)
    wins = sum(r["win"] for r in real)
    stuck = sum(r["stuck"] for r in real)
    complete = {"forest", "hill", "river", "night"} <= {r["world"] for r in real}
    ready = passed == 3 and complete and 100*wins >= 85*len(real) and not stuck
    return dict(sha=sha, steps=rounds[0]["steps"], scores=scores, passed=passed,
                realWins=wins, realN=len(real), stuck=stuck, readyForReview=ready)
