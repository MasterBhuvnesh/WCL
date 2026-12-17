"""Summarise one AWS load-test run collected by terraform/loadtest/run.sh.

    python tests/load/aws_summary.py tests/load/results/aws/<run>

Reads every k6 --summary-export (<run>-aN.json), the 5 s CPU sampler CSV and
cloudwatch.json in the folder, and prints markdown tables. Latency rows show
the worst agent (highest value) per statistic, so nothing is averaged away.
"""

import csv
import json
import sys
from collections import defaultdict
from pathlib import Path

ENDPOINTS = ["login", "begin", "manifest", "heartbeat", "submit", "result"]
STATS = ["med", "p(95)", "p(99)", "max"]


def pct(values, p):
    s = sorted(values)
    return s[min(len(s) - 1, int(round(p / 100 * (len(s) - 1))))] if s else 0.0


def k6(run):
    agents = [json.loads(p.read_text())["metrics"] for p in sorted(run.glob("*-a[0-9].json"))]
    assert agents, f"no k6 summaries in {run}"
    total = lambda m, f="count": sum(a.get(m, {}).get(f, 0) for a in agents)
    print(f"### k6 ({len(agents)} agent(s))\n")
    print("| Metric | Value |\n|---|---|")
    print(f"| Candidates (iterations) | {total('iterations'):,} |")
    print(f"| HTTP requests | {total('http_reqs'):,} |")
    print(f"| Mean request rate over the whole run, all agents | {sum(a['http_reqs']['rate'] for a in agents):.1f} req/s |")
    failed = total("http_req_failed", "passes")
    print(f"| HTTP failures (non-2xx/3xx) | {failed:,} ({failed / max(1, total('http_reqs')):.4%}) |")
    errs = total("errors", "passes")
    print(f"| Script errors (unexpected status) | {errs:,} |")
    print(f"| 429 rate-limited | {total('rate_limited'):,} |")
    print(f"| Answers lost | {total('answers_lost'):,} |")
    print(f"| Auto-submitted by server | {total('auto_submitted'):,} |")
    print(f"| Logged in after exam start | {total('lobby_overrun'):,} |")
    checks_f = total("checks", "fails")
    print(f"| Checks failed | {checks_f:,} of {checks_f + total('checks', 'passes'):,} |")
    crossed = sorted({f"{m} {t}" for a in agents for m, v in a.items() for t, bad in v.get("thresholds", {}).items() if bad})
    print(f"| Thresholds crossed | {', '.join(crossed) or 'none'} |\n")

    print("| Endpoint (ms) | " + " | ".join(STATS) + " |")
    print("|---|" + "---|" * len(STATS))
    for e in ENDPOINTS:
        key = f"http_req_duration{{name:{e}}}"
        rows = [a[key] for a in agents if key in a]
        if not rows:
            continue
        cells = " | ".join(f"{max(r[s] for r in rows):,.1f}" for s in STATS)
        print(f"| {e} | {cells} |")
    print()


def sampler(run):
    files = sorted(run.glob("samples-*.csv"))
    if not files:
        return
    cols = []
    for f in files:
        host, cont = [], defaultdict(list)
        for r in csv.DictReader(f.open()):
            try:
                v = float(r["cpu_pct"])
            except ValueError:
                continue
            (host.append(v) if r["kind"] == "host" else cont[r["name"]].append(v))
        label = f.stem.replace(f"samples-{run.name}", "").lstrip("-") or "API host"
        busy = [v for v in host if v > 5] or host
        peak = max(max(v) for v in cont.values()) if cont else 0
        cols.append((label, [len(host), f"{max(host):.1f}%", f"{pct(host, 99):.1f}%", f"{pct(host, 95):.1f}%",
                             f"{sum(busy) / len(busy):.1f}%", sum(v > 50 for v in host), f"{peak:.0f}%"]))
    rows = ["Samples", "Max", "p99", "p95", "Mean while busy (>5%)", "Samples above 50%",
            "Busiest API container, max (100% = 1 vCPU)"]
    print("### Host CPU (5 s samples, % of all the host's vCPUs)\n")
    print("| Statistic | " + " | ".join(c[0] for c in cols) + " |")
    print("|---|" + "---|" * len(cols))
    for i, r in enumerate(rows):
        print(f"| {r} | " + " | ".join(str(c[1][i]) for c in cols) + " |")
    print()


def cloudwatch(run):
    p = run / "cloudwatch.json"
    if not p.exists():
        return
    print("### CloudWatch (1-minute datapoints over the run)\n")
    print("| Metric | Max | Sum |\n|---|---|---|")
    for r in json.loads(p.read_text())["MetricDataResults"]:
        v = r["Values"]
        if not v:
            print(f"| {r['Id']} | - | - |")
            continue
        scale = 1 / 2**20 if "mem" in r["Id"] else 1000 if "alb_tgt" in r["Id"] else 1
        unit = " MiB" if "mem" in r["Id"] else " ms" if "alb_tgt" in r["Id"] else ""
        agg = min(v) if "min" in r["Id"] else max(v)
        summed = f"{sum(v):,.0f}" if r["Id"] in ("alb_requests", "redis_cmds", "redis001_cmds", "redis002_cmds", "alb_new_conn", "alb_5xx_tgt", "alb_5xx_elb") else ""
        print(f"| {r['Id']} | {agg * scale:,.1f}{unit} | {summed} |")
        if r["Id"] == "alb_requests":
            print(f"| alb_peak_req_per_s (busiest minute / 60) | {max(v) / 60:,.1f} | |")
    print()


if __name__ == "__main__":
    run = Path(sys.argv[1])
    print(f"## {run.name}\n")
    k6(run)
    sampler(run)
    cloudwatch(run)
