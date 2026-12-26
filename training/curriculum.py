"""A single coordinator assigns lessons between vector steps, in MG order."""

from collections import deque

# Level 0 and 1 include guaranteed single-enemy practice. Later levels keep rehearsing.
LESSONS = [
    ["zombie"],
    ["skeleton", "zombie"],
    ["pack", "zombie", "skeleton"],
    ["mixed", "pack", "zombie"],
    ["mixed", "pack", "skeleton", "zombie"],
]


class Curriculum:
    def __init__(self, courses, backend, state=None):
        self.courses, self.backend = courses, backend
        self.skills = {}
        for name in courses:
            saved = (state or {}).get(name, {})
            self.skills[name] = dict(level=saved.get("level", 0), count=saved.get("count", 0),
                                     recent=deque(saved.get("recent", []), maxlen=40),
                                     wins=saved.get("wins", 0), assigned=0)

    def snapshot(self):
        return {k: dict(level=s["level"], recent=list(s["recent"]), count=s["count"], wins=s["wins"])
                for k, s in self.skills.items()}

    def assign(self, env):
        if hasattr(self, "track"):
            from academy import assign
            return assign(self, env)
        rng = env.np_random
        # All workers concentrate on one weapon for a block of 40 completed episodes.
        # Rehearse learned weapons, then prioritize weak courses after the first rotation.
        total = sum(v["count"] for v in self.skills.values())
        block = total // 40
        if block < len(self.courses):
            key = self.courses[block]
        else:
            def priority(k):
                s = self.skills[k]
                rate = (sum(s["recent"]) + 2) / (len(s["recent"]) + 4)
                return 1.0 - rate + 0.3 * (1 - s["level"] / 4) + 40 / (40 + s["count"])
            if getattr(self, "block", None) != block:
                self.focus = max(self.courses, key=priority)
                self.block = block
            key = self.focus
        completed = [k for k,s in self.skills.items() if k != key and s["count"] >= 32]
        if completed and rng.random() < 0.15:
            key = str(rng.choice(completed))
        skill = self.skills[key]
        skill["assigned"] += 1
        level = skill["level"]
        review = level > 0 and rng.random() < 0.2
        tier = int(rng.integers(level)) if review else level
        scenario = str(rng.choice(LESSONS[tier]))
        # Keep a minority of challenging opponents and escape drills from the beginning.
        if rng.random() < 0.2:
            scenario = str(rng.choice(env.scenarios))
            review = True
        elif self.backend == "sim" and rng.random() < 0.15:
            scenario = str(rng.choice(["terrain", "clutch"]))
            review = True
        env.course, env.level, env.lesson, env.review = key, tier, scenario, review

    def record(self, row):
        if row.get("scenario") == "survival":
            return
        if (hasattr(self, "track") and not row["review"] and
                (not getattr(self,"cap",0) or self.primary_count<self.cap)):
            self.primary_count += 1
            self.main = (self.main + [int(row["success"])])[-100:]
        skill = self.skills[row["course"]]
        skill["assigned"] -= 1
        skill["count"] += 1
        skill["wins"] += int(row["success"])
        if (row["review"] and not hasattr(self, "track")) or row["level"] != skill["level"]:
            return
        recent = skill["recent"]
        recent.append(int(row["success"]))
        if len(recent) == 40 and sum(recent) >= 32 and skill["level"] < len(LESSONS) - 1:
            skill["level"] += 1
            recent.clear()
            print("Promotion:", row["course"], skill["level"] + 1, flush=True)
