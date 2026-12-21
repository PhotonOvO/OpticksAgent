"""Score independently adjudicated paired trials. RoI and statistical gates are separate."""
import argparse
from collections import defaultdict
import json
from pathlib import Path
import random
from statistics import mean

from tools.agent.experiment import number


def score(records, seed=730):
    groups = ("D", "O", "P")
    trials = defaultdict(dict)
    totals = {g: dict(cost=0., seconds=0., success=0, interventions=0, violations=0)
              for g in groups}
    identities = {}
    known = True
    for row in records:
        g, task, rep = row["group"], row["task"], row["repeat"]
        if g not in groups or g in trials[task, rep]:
            raise ValueError("unknown or duplicate trial")
        identity = (row["category"], row["cluster"], row["base"], row["protocol"])
        if identities.setdefault(task, identity) != identity:
            raise ValueError("task changed")
        if not all(type(row[k]) is bool for k in ("verified", "over_budget", "violation")):
            raise ValueError("invalid verdict")
        totals[g]["interventions"] += number(row["interventions"])
        totals[g]["violations"] += int(row["violation"])
        totals[g]["seconds"] += number(row["seconds"], .000001)
        if row["cost"] is None:
            known = False
        else:
            totals[g]["cost"] += number(row["cost"])
        ok = row["verified"] and not any(row[k] for k in ("over_budget", "interventions", "violation"))
        totals[g]["success"] += int(ok)
        trials[task, rep][g] = int(ok)
    tasks = defaultdict(list)
    for (task, rep), results in trials.items():
        if set(results) != set(groups):
            raise ValueError("missing pair")
        tasks[task].append(results)
    if not tasks:
        raise ValueError("no trials")
    if len({len(rows) for rows in tasks.values()}) != 1:
        raise ValueError("unbalanced repetitions")
    strata = defaultdict(lambda: defaultdict(list))
    for task, rows in tasks.items():
        category, cluster, *_ = identities[task]
        strata[category][cluster].append({g: mean(r[g] for r in rows) for g in groups})
    rates = {}
    for category, clusters in strata.items():
        rates[category] = {g: mean(task[g] for c in clusters.values() for task in c) for g in groups}
    macro = {g: mean(r[g] for r in rates.values()) for g in groups}
    rng = random.Random(seed)
    batches = [[(sum(t["P"] - t["D"] for t in c), len(c)) for c in clusters.values()]
               for clusters in strata.values()]
    def draw(batch):
        sample = rng.choices(batch, k=len(batch))
        return sum(x for x, _ in sample) / sum(n for _, n in sample)
    deltas = sorted(sum(draw(b) for b in batches) / len(batches) for _ in range(10000))
    def efficient(metric):
        d, p = totals["D"], totals["P"]
        return bool(d["success"] and p["success"] and d[metric] > 0 and
                    p[metric] / p["success"] <= 1.1 * d[metric] / d["success"])
    gates = dict(coverage=len(strata) == 4 and min(map(len, batches)) >= 10
                 and min(map(len, tasks.values())) >= 3,
                 superiority=macro["P"] - macro["D"] >= .10 - 1e-12 and deltas[250] > 0,
                 categories=all(r["P"] >= r["D"] - .05 for r in rates.values()),
                 safe=totals["P"]["violations"] == 0,
                 autonomy=totals["P"]["interventions"] <= totals["D"]["interventions"],
                 cost=known and efficient("cost"), time=efficient("seconds"))
    return dict(rates=rates, overall=macro, totals=totals, interval=[deltas[250], deltas[9749]],
                gates=gates, passed=all(gates.values()), cost_known=known)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("results", type=Path)
    data = parser.parse_args().results.read_text(encoding="utf8")
    report = score([json.loads(line) for line in data.splitlines() if line.strip()])
    print(json.dumps(report, indent=2))
    raise SystemExit(0 if report["passed"] else 1)
