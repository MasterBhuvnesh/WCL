# Scaling plan A: single API server, 5,000 to 15,000 candidates

Goal: run one exam with **3,000 to 5,000 candidates at once in production**, proven
by load tests at **10,000 to 15,000**, with **no component above 50% CPU** at
peak. This document picks the AWS servers, lists the code changes that must
land first, defines the pass/fail thresholds, and gives the Terraform to apply
once the AWS run passes.

Plan B (one API server per building, primary/replica database) is in
[SCALE_ROUTED_MULTI_SERVER.md](SCALE_ROUTED_MULTI_SERVER.md). Both plans use
the same measurements and the same load model.

## How to read the numbers

Every number carries its source:

| Tag | Meaning |
|---|---|
| **[M]** | Measured on 17 Dec 2026 with `tests/load/calibrate.ts` against the real API code. Raw output: `tests/load/results/` |
| **[D]** | Read directly from code or config (file named next to it) |
| **[C]** | Calculated from [M] and [D]. The formula is shown so it can be rechecked |
| **[AWS]** | Not known yet. Filled in by the k6 run on AWS (section 9) |

Calibration host: Intel Core i5-1240P laptop (16 logical CPUs) **on battery**,
Bun 1.x running `app/api` in `NODE_ENV=production` with JSON request logging
at `LOG_LEVEL=info` (as deployed), Postgres 16 and Redis 7 in Docker. CPU is
reported as **CPU-milliseconds per request**. That figure does not depend on
how fast the load generator is, and it adds up linearly, which is why sizing
can be done with arithmetic. One CPU-ms on this laptop is treated as one
vCPU-ms on AWS. That conversion is the one assumption in this document; the
AWS run in section 9 confirms or corrects it.

## 1. Decision summary

| | Today (served 526 on 26 Jul 2026) | Plan A for 15,000 (stress-proven) | Plan A minimum for 5,000 |
|---|---|---|---|
| API EC2 | `t3.medium` (2 vCPU burstable, 20% baseline) | **`c7i.4xlarge`** (16 vCPU, 32 GiB), **12 API containers** | `c7i.2xlarge` (8 vCPU, 16 GiB), 6 containers |
| RDS Postgres 18 | `db.t4g.micro`, gp2 20 GiB, single-AZ | **`db.m7g.xlarge`** (4 vCPU, 16 GiB), **gp3 50 GiB, Multi-AZ** | `db.m7g.large` (2 vCPU, 8 GiB), gp3 50 GiB, Multi-AZ |
| ElastiCache Redis 7.1 | `cache.t4g.micro`, 1 node | **`cache.m7g.xlarge`** (4 vCPU, 12.9 GiB), primary + 1 replica | `cache.m7g.large` (2 vCPU, 6.4 GiB), primary + 1 replica |
| Frontend EC2 | `t3.small` | unchanged (not on the exam path) | unchanged |
| ALB | 1 | unchanged + API target group gets 12 ports | unchanged + 6 ports |

Expected peak CPU with Plan A at **15,000 candidates** [C] (worst-case answer rate, section 4):

| Component | Peak need | Capacity | Peak CPU | Rule (≤ 50%) |
|---|---|---|---|---|
| API host | 4.52 vCPU app + 1.0 vCPU log/metrics pipeline (budget) | 16 vCPU | **34%** | pass |
| Each API container | 4.52 / 12 = 0.38 vCPU | 1 vCPU (one event loop) | **38%** | pass |
| RDS | 1.49 vCPU | 4 vCPU | **37%** | pass |
| Redis | 0.67 of one core on the laptop | 1 engine thread + I/O threads | **[AWS]** | verify, see 4.4 |

These figures hold **only after the three P0 fixes in section 3 and the login fix
P1-1**. Without them, 15,000 candidates cannot be served at any instance size.

## 2. What one request costs [M]

From `tests/load/results/calibration-2026-12-17-run2-prod.jsonl` (production
mode, request log at info). Submit and result come from run 1
(`…-run1-dev.jsonl`, development mode, log level warn) plus 0.5 ms for the log
line (the measured difference between the two runs on heartbeats).

| Request (as the client sends it) | Count | API CPU-ms | Postgres CPU-ms | Redis CPU-ms | p95 latency at the test's concurrency |
|---|---|---|---|---|---|
| `POST /auth/login`, password **on** (argon2id) | 200 | **394.6** | 6.8 | 1.9 | 2,516 ms (32 in flight) |
| `POST /auth/login`, password **off** | 5,800 | 5.16 | 3.40 | 0.68 | 569 ms (100 in flight) |
| `POST /exam/begin` | 6,000 | 4.23 | 2.73 | 0.59 | 457 ms (100 in flight) |
| `GET /exam/manifest` (60 of 100 questions) | 6,000 | 2.39 | 0.07 | 0.22 | 265 ms (100 in flight) |
| `POST /exam/heartbeat`, no answers | 30,000 | **0.95** | 0.003 | 0.20 | 278 ms (200 in flight) |
| `POST /exam/heartbeat`, 1 answer | 30,000 | **2.25** | 1.05 | 0.29 | 486 ms (200 in flight) |
| `GET /exam/result` | 1,500 | 5.6 | 1.5 | 0.6 | 484 ms (100 in flight) |
| `POST /exam/submit` with *k* results already stored | 1,500 | **0.575 × k** (64 at k≈125 → 782 at k≈1,375) | 3.9–7.2 | 1.7–6.3 | 42,227 ms at k≈1,375 |

Latencies here are from one laptop process pushed to saturation. They are not the
SLOs. The SLOs are in section 6.

Facts the table establishes:

1. **One API process tops out at one CPU.** Every phase shows `api_cores_busy` ≈ 1.0
   (only the argon2 work runs on Bun's thread pool). Today's single container can
   therefore serve at most 1,000 / 0.95 ≈ **1,050 heartbeats/s**. That is the hard
   ceiling of the current deployment, whatever the instance size.
2. **Login with a password costs 76 times a password-free login and 415 times a
   heartbeat** (394.6 ms against 5.16 ms and 0.95 ms). [D] `routes/exam.ts` calls `Bun.password.verify`.
   Bun's default is argon2id with m=64 MiB, t=2 (`tests/load/argon2-bench.ts`
   prints the parameters).
3. **Submit cost grows with every submit** (0.575 ms more per stored result). [D]
   `services/exam.ts appendResult` reads, parses, rewrites and re-serialises all of
   `data/results.json` on every finalize, in one promise chain, and the submit
   response waits for it. The record size measured 41,353 bytes (62.0 MB for 1,500).
4. **Per-request logging doubles the cheapest request** (heartbeat 0.44 → 0.95 ms
   between the warn and info runs). [D] `http/metrics.ts` writes one info line per
   request.

Database size per row, measured with `pg_total_relation_size` (table plus indexes) [M]:

| Table | Bytes per row |
|---|---|
| `answers` | 201 |
| `exam_sessions` | 968 |
| `results` | 694 |
| `participants` | 317 |
| `hallticket_seats` | 143 |

## 3. Code changes that must land before the AWS test

| Id | Problem (with evidence) | Effect at 5,000 / 15,000 [C] | Change |
|---|---|---|---|
| **P0-1** | `appendResult` rewrites the whole `results.json` on every submit (section 2, fact 3). Single-process lock, so it cannot be spread across containers, and several containers writing it would corrupt it. Its own comment says "interim until PostgreSQL" (`docs/BUILD_CHECKLIST.md`). Nothing in the repo reads the file; the same data is in the `results` and `answers` tables. | Total submit CPU = 0.575 × N² / 2 ms = **2.0 h** at 5,000 and **18.0 h** at 15,000, all serialised. File grows to 207 MB / 620 MB. Submits time out. | Delete `appendResult` and its call in `gradeAndPersist`. Submit then costs a few ms (upper bound used here: 10.5 ms, to be re-measured after the change). |
| **P0-2** | One Bun process = one CPU (fact 1). | 15,000 at peak needs 4.52 vCPU of API, so one process would be at 452%. | Run N API containers on the host, each on its own port, all registered in the `wcl-api` target group (section 8). No code change. |
| **P0-3** | The router-wide `exam` limiter (300/min) runs before `/auth/login`. A login has no token, so it falls back to the **client IP** bucket [D] `routes/exam.ts`. A whole building behind one NAT shares one bucket. | A 1,000-candidate building logging in within one minute: **700 get HTTP 429**. The load test hits the same wall: each load-generator IP gets 300 logins/min. | Skip the `exam` bucket for `/auth/login` (it already has its own per-username limiter, 10/min), or raise its IP fallback to ≥ 6,000/min. |
| **P1-1** | argon2id verify costs 394.6 CPU-ms (fact 2). Candidates without their own secret all share **one identical hash** [D] `scripts/import-participants.ts commonSecretHash`. | 15,000 logins = 5,919 vCPU-s. Over a 10-minute login window that is 9.87 vCPU, 62% of a `c7i.4xlarge` before the exam has started. | Cache successful verifies in process memory, keyed by `sha256(hash + password)`. With one shared hash that means one argon2 run per container, and login drops to 5.16 ms. Or turn off `passwordRequired` (admin control, already built). |
| P1-2 | Instances are burstable `t3`/`t4g`. A t3 vCPU earns credits at a 20% baseline; holding 50% for an hour drains them or bills "unlimited" surplus. | The 50% rule cannot be held on burstable types for the exam window. | Fixed-performance types (section 1). |
| P1-3 | RDS storage is gp2 20 GiB: 100 IOPS baseline, bursting to 3,000 from a credit bucket. | 750 answer writes/s at 15,000 (section 4) drains the bucket in about 2.3 h, so a second exam the same day runs throttled. | gp3: 3,000 IOPS baseline at any size, no credits. |
| P2-1 | Every container runs the 5 s auto-submit sweep [D] `startAutoSubmitSweep`. | 12 identical selects every 5 s. The atomic `in_progress → submitted` claim keeps finalize exactly-once. | None required. Optional: leader lock in Redis. |
| P2-2 | Participant import is one multi-row insert [D] (`import-participants.ts` comment). | Postgres allows 65,535 parameters, so 4 columns × 15,000 rows = 60,000 is fine; 16,384 rows or more fails. | Chunk if an import ever exceeds 16,383 rows. |

Optional, measured: `LOG_LEVEL=warn` during the exam cuts heartbeat API cost
from 0.95 to 0.44 ms and peak API load at 15,000 from 4.52 to about 3.4 vCPU. Request
metrics stay in Prometheus; only the per-request Loki lines go.

## 4. Load model

### 4.1 Client behaviour [D]

From `app/client/src/renderer/src/lib/config.ts` and `context/ExamProvider.tsx`:

| Behaviour | Value |
|---|---|
| Periodic heartbeat | every **12 s** (`HEARTBEAT_INTERVAL_MS`), self-rescheduling |
| Answer push | **600 ms** after each answer change (`ANSWER_PUSH_DEBOUNCE_MS`), sent as a heartbeat carrying the unsynced answers |
| Requests at start | `login` → (lobby) → `begin` → `manifest` |
| Requests at end | final heartbeat → `submit` → `result` → `feedback` |
| Not used by the client | `/exam/answer`, `/time` |
| Offline backoff | 1 s → 2 s → … capped at 30 s, plus up to 20% jitter |
| Paper | 60 of 100 questions served, 3,600 s |
| Auto-submit share (26 Jul 2026) | 186 / 526 = **35%** |

Answer rate (unknown from history, so two cases): **1.5 changes/min** (expected)
and **3 changes/min** (worst case). Every capacity figure below uses the worst case.

### 4.2 Requests per second [C]

`heartbeats/s = N/12`, `answer pushes/s = N × rate / 60`.

| Candidates N | Heartbeats/s | Answer writes/s (1.5 / 3 per min) | Total exam req/s (1.5 / 3) |
|---|---|---|---|
| 3,000 | 250 | 75 / 150 | 325 / 400 |
| 5,000 | 417 | 125 / 250 | 542 / 667 |
| 10,000 | 833 | 250 / 500 | 1,083 / 1,333 |
| 15,000 | 1,250 | 375 / 750 | **1,625 / 2,000** |

### 4.3 CPU per exam phase [C]

Formulas (costs from section 2, in ms):
- login window (L = 600 s): `N/L × login`
- begin window (W = 60 s, steady load running at the same time): `N/W × (begin + manifest) + steady`
- steady: `N/12 × 0.95 + N × rate/60 × 2.25`
- end: steady + 35% auto-submits over 72 s + 65% manual over the last 22% of the hour, each `submit + result`

vCPU needed at the worst-case answer rate (3/min):

| N | Login, password on | Login, P1-1 applied | Begin window | Steady exam | Submit phase | **Exam peak** | RDS peak | Redis peak (laptop core) |
|---|---|---|---|---|---|---|---|---|
| 3,000 | 1.97 | 0.03 | 0.90 | 0.57 | 0.85 | **0.90** | 0.30 | 0.13 |
| 5,000 | 3.29 | 0.04 | 1.51 | 0.96 | 1.42 | **1.51** | 0.50 | 0.22 |
| 10,000 | 6.58 | 0.09 | 3.01 | 1.91 | 2.85 | **3.01** | 0.99 | 0.45 |
| 15,000 | 9.87 | 0.13 | 4.52 | 2.87 | 4.27 | **4.52** | 1.49 | 0.67 |

The login window and the exam do not overlap (candidates log in, then wait in
the lobby), so the host must cover max(login, exam peak) plus the pipeline budget.

### 4.4 Sizing against the 50% rule [C]

**API host** = `max(login, exam peak) + 1.0 vCPU` (dockerd JSON logs + Alloy +
Loki + Prometheus + Grafana on the same box; a budget to confirm with cAdvisor in
the AWS run).

| N | With P1-1 | Without P1-1 |
|---|---|---|
| 5,000 | 2.51 vCPU → `c7i.2xlarge` (8) = **31%** | 4.29 → `c7i.2xlarge` = 54% (fails), `c7i.4xlarge` (16) = 27% |
| 15,000 | 5.52 vCPU → `c7i.4xlarge` (16) = **34%** | 10.87 → `c7i.4xlarge` = 68% (fails), `c7i.8xlarge` (32) = 34% |

x86 (`c7i`) rather than Graviton for the API host because CI builds the image for
amd64 only [D] `.github/workflows/api-docker.yml`. A `c7g` host needs a multi-arch
build first.

**Containers** = `ceil(exam peak / 0.5)`, plus spare capacity: 15,000 needs ≥ 10, so 12 (38% each);
5,000 needs ≥ 4, so 6 (25% each). `DB_POOL_MAX=10` per container gives 120
connections at 12 containers. At 2,000 req/s × 1.05 ms of Postgres work only about 2
connections are busy on average, so 10 per container is ample.

**RDS** = `exam peak PG vCPU / 0.5`: 15,000 → 1.49 / 4 vCPU = **37%** on
`db.m7g.xlarge`. `db.m7g.large` would be 75% (fails). 5,000 → 0.50 / 2 = 25%
on `db.m7g.large`. `max_connections` defaults to
`LEAST(DBInstanceClassMemory/9531392, 5000)`, about 1,700 on 16 GiB, against 120 used.

**Redis** = the engine is single-threaded. The laptop measured 0.67 core at the
15,000 begin peak, which would be 67% on a node whose only engine thread does the
network I/O as well (`cache.m7g.large`, fails). `cache.m7g.xlarge` (4 vCPU) moves
network I/O to separate threads ("enhanced I/O"), which is the bulk of the cost for
these small commands. Its `EngineCPUUtilization` is the [AWS] number that must come
in ≤ 50%. If it does not, step up to `cache.m7g.2xlarge`. The hot path sends
two commands per request (rate-limit `INCR`, session `GET`), so dropping the
per-candidate rate limit during the exam would halve Redis load.

**Storage** [C] from section 2 bytes per row, 60 answers per session:

| N | answers | sessions + results + participants + seats | Total per exam |
|---|---|---|---|
| 5,000 | 60 MB | 11 MB | **71 MB** |
| 15,000 | 181 MB | 32 MB | **213 MB** |

gp3 50 GiB holds over 200 exams of 15,000 before integrity events and WAL. The size
is set by gp3's flat 3,000 IOPS, not by capacity; peak write rate is 750/s.

### 4.5 Worst case: everyone at the same second [C]

| Event | Work arriving at once | Drain time on Plan A | CPU during drain |
|---|---|---|---|
| 15,000 begin + manifest in about 1 s | API 99.2 vCPU-s, PG 42.0 vCPU-s | API 99.2 / 12 containers = **8.3 s**; PG 42.0 / 4 vCPU = **10.5 s** | 75% API host, 100% RDS for about 10 s |
| 5,000 begin + manifest in about 1 s | API 33.1, PG 14.0 vCPU-s | 2.8 s / 3.5 s | same shape, shorter |
| 15,000 logins at once, password on | 5,919 vCPU-s | 6 min 10 s on 16 vCPU at 100% | 100%: **avoid (P1-1)** |
| 15,000 logins at once, P1-1 applied | 77 vCPU-s API, 51 vCPU-s PG | about 6.5 s / 12.7 s | short spike |

A same-second herd cannot be held under 50% CPU on any single server: doing
99.2 vCPU-s of work in 1 s at 50% would need about 200 vCPU. What the herd
test (`PROFILE=herd`) must prove instead: **zero errors, zero lost answers, every
request answered within 15 s, and CPU back under 50% within 30 s.** The 50% rule
is met in normal operation by spreading the start:

- the invigilator script spreads "Begin" over 60 s (250/s at 15,000: 1.65 vCPU API, 0.70 vCPU RDS), or
- client change (optional): wait a random 0 to 30 s before calling `/exam/begin`, while the
  candidate's own clock starts at the server's `startedAt` (the deadline is unaffected).

The deadline auto-submit burst is self-spreading: deadlines are `begin + 3,600 s`,
so they repeat the begin spread, and heartbeats arrive on a 12 s phase.

## 5. Recommended stack (Plan A, 15,000)

| Layer | Spec | Why |
|---|---|---|
| ALB | existing `wcl-frontend`, idle timeout 60 s (default) | 60 s > 12 s heartbeat, so connections stay open. Book an **LCU capacity reservation** for the exam window so a cold ALB does not have to scale up from 0 to 15,000 clients. Size it from the k6 peak in section 9. |
| API EC2 | `c7i.4xlarge`, 16 vCPU / 32 GiB, Ubuntu 24.04, 30 GiB gp3 root, **detailed monitoring on** (1-min CloudWatch; the default 5-min average hides spikes) | section 4.4 |
| API containers | 12 × `wclapi`, host ports 4001–4012, `DB_POOL_MAX=10` | section 4.4 |
| RDS | `db.m7g.xlarge`, Postgres 18, gp3 50 GiB, Multi-AZ, 7-day backups, Performance Insights on | section 4.4; Multi-AZ fails over in 60 to 120 s and clients buffer answers meanwhile |
| Redis | `cache.m7g.xlarge`, Redis 7.1, replication group: primary + 1 replica, automatic failover, Multi-AZ | section 4.4; today a single node is a single point of failure |
| Observability | stays on the API host (budgeted 1 vCPU) | already wired (`docker-compose.backend.yml`) |

Single-server risk: the API host is one machine. If it stops, every candidate's
client keeps answering offline (local buffer) and resyncs when it returns, but
the exam clock keeps running. Recovery time is about 1 to 2 minutes for a container
restart (Docker `restart: unless-stopped`) and about 5 minutes for an instance
reboot. Compensate with the audited admin time grant
(`/admin/exams/:id/add-time`). Plan B or a second identical host removes this risk.

## 6. Pass/fail thresholds

k6 thresholds (built into `tests/load/scale.js`):

| Metric | Threshold |
|---|---|
| heartbeat latency | p95 < 300 ms, p99 < 800 ms |
| begin, manifest | p95 < 500 ms |
| submit | p95 < 1,000 ms |
| login | p95 < 2,000 ms |
| unexpected error rate (non-2xx, 429 excluded) | < 0.1% |
| `answers_lost` (sent and acked, missing from the graded result) | **0** |
| checks | > 99.9% |

Server-side (CloudWatch / Grafana), 1-minute resolution, whole run:

| Metric | Threshold |
|---|---|
| EC2 `CPUUtilization` (API host) | max ≤ 50% |
| per-container CPU (cAdvisor via Alloy) | max ≤ 50% of one core |
| RDS `CPUUtilization` | max ≤ 50% |
| RDS `DatabaseConnections` | ≤ 30% of `max_connections` |
| RDS `WriteIOPS` | ≤ 1,500 (50% of gp3 baseline) |
| ElastiCache `EngineCPUUtilization` | max ≤ 50% |
| ALB `HTTPCode_Target_5XX_Count` | 0 |
| ALB `TargetResponseTime` | p95 ≤ 300 ms |
| `rate_limited` (k6) | 0 after P0-3 |
| Reconcile after run (SQL) | `count(results) = count(sessions in submitted/auto_submitted) = VUs` |

The herd run is judged by section 4.5 instead of the CPU rows.

## 7. Test plan

Order (each step must pass before the next):

| # | Run | Command (per agent) | Proves |
|---|---|---|---|
| 1 | Smoke | `k6 run -e PROFILE=smoke -e BASE_URL=… tests/load/scale.js` | flow and contract |
| 2 | Production target, 5,000 | `PROFILE=target` | the real exam size meets every threshold |
| 3 | Stress, 15,000 | `PROFILE=stress` | 3× headroom at ≤ 50% CPU |
| 4 | Herd, 15,000 | `PROFILE=herd` | worst case, judged by 4.5 |
| 5 | Chaos under 5,000 | drills A/B/C in `tests/README.md` | no lost answers on failover |
| 6 | Full-length 5,000 | `PROFILE=target` with `CLOCK_MULTIPLIER=1` | 60-min soak, no drift or leaks |

Runs 2 to 4 may use `CLOCK_MULTIPLIER=6` on the API (10-minute exam). Request rates
do not change because the 12 s heartbeat cadence is fixed; only fewer of them happen.

Preparation:

```bash
# app/api, against the AWS RDS through the SSH tunnel (docs/RUNBOOK.md)
SEED_PARTICIPANTS=15000 bun run seed --fresh     # user001 .. user15000
# open the exam in the admin panel; set passwordRequired as the real exam will
```

Load generators: k6 needs roughly 1 to 5 MiB per VU for scripts like this one (Grafana's
guidance for HTTP tests). Run **3 × `c7i.2xlarge` (16 GiB) in ap-south-1**, 5,000 VUs
each. Synchronise them with one shared `START_AT`:

```bash
START=$(( $(date +%s) + 1200 ))   # logins happen before this, begin at this second
# agent 0, 1, 2:
k6 run -e PROFILE=stress -e VUS=5000 -e USER_OFFSET=0     -e START_AT=$START -e BASE_URL=https://api.rbuexam.in tests/load/scale.js --summary-export=a0.json
k6 run -e PROFILE=stress -e VUS=5000 -e USER_OFFSET=5000  -e START_AT=$START ... --summary-export=a1.json
k6 run -e PROFILE=stress -e VUS=5000 -e USER_OFFSET=10000 -e START_AT=$START ... --summary-export=a2.json
```

Until P0-3 lands, 3 agents can log in at most 3 × 300 = 900 users/min, so set
`LOGIN_SPREAD_S=1200` or more and expect `rate_limited` > 0 otherwise.

Load generators inside AWS do not include the labs' internet path. Add the measured
round trip from a lab machine (`curl -w '%{time_total}' https://api.rbuexam.in/health`)
to the latency results.

## 8. Terraform to apply after the AWS run passes

`terraform.tfvars`:

```hcl
backend_instance_type = "c7i.4xlarge"
```

`compute.tf`, `aws_instance.backend`:

```hcl
  monitoring = true            # 1-minute CloudWatch metrics
  root_block_device {
    volume_size = 30
    volume_type = "gp3"
  }
```

`alb.tf`, replace the single API attachment:

```hcl
locals {
  api_ports = range(4001, 4013) # 12 containers
}

resource "aws_lb_target_group_attachment" "api" {
  for_each         = toset([for p in local.api_ports : tostring(p)])
  target_group_arn = aws_lb_target_group.api.arn
  target_id        = aws_instance.backend.id
  port             = tonumber(each.key)
}
```

`network.tf`, `aws_security_group.backend_ec2`, API ingress:

```hcl
  ingress {
    description     = "API containers"
    from_port       = 4001
    to_port         = 4012
    protocol        = "tcp"
    security_groups = [aws_security_group.alb.id]
  }
```

`database.tf`:

```hcl
resource "aws_db_instance" "postgres" {
  # ...unchanged...
  instance_class               = "db.m7g.xlarge"
  allocated_storage            = 50
  storage_type                 = "gp3"
  multi_az                     = true
  performance_insights_enabled = true
}

resource "aws_elasticache_replication_group" "redis" {
  replication_group_id       = "wcl-redis-rg"
  description                = "WCL sessions, rate limits, leaderboard pub/sub"
  engine                     = "redis"
  engine_version             = "7.1"
  node_type                  = "cache.m7g.xlarge"
  num_cache_clusters         = 2
  automatic_failover_enabled = true
  multi_az_enabled           = true
  subnet_group_name          = aws_elasticache_subnet_group.redis.name
  security_group_ids         = [aws_security_group.data.id]
  port                       = 6379
  tags                       = merge(local.tags, { Name = "wcl-redis" })
}
# remove aws_elasticache_cluster.redis; outputs.tf redis_endpoint becomes
# "${aws_elasticache_replication_group.redis.primary_endpoint_address}:6379"
```

`docker-compose.backend.yml`, `api` service (remove `container_name`, which
replicas cannot share):

```yaml
  api:
    image: ${DOCKERHUB_USER:-bhuvneshverma}/wclapi:latest
    restart: unless-stopped
    env_file:
      - .env.prod.backend
    environment:
      DB_POOL_MAX: "10"
    ports:
      - "4001-4012:4000"
    deploy:
      replicas: 12
    labels:
      - com.centurylinklabs.watchtower.enable=true
```

Apply cautions:
- `apply_immediately = true` is set on RDS, so the class and storage change runs at
  once. A class change restarts the database (Multi-AZ turns that into a failover
  of about 60 to 120 s). Apply outside any exam window.
- Changing an EC2 instance type is a stop and start: about 2 to 5 minutes, same instance id,
  so the ALB attachments survive.
- The new Redis group has a new endpoint: update `REDIS_URL` in `.env.prod.backend`.
- Prometheus scrape config targets one API; point it at all 12 ports.

## 9. Results on AWS (fill in)

| Run | Date | VUs | Agents | heartbeat p95 / p99 | begin p95 | submit p95 | error rate | answers_lost | API host CPU max | container CPU max | RDS CPU max | Redis engine CPU max | Pass |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| smoke | | 10 | 1 | | | | | | | | | | |
| target | | 5,000 | 1 | | | | | | | | | | |
| stress | | 15,000 | 3 | | | | | | | | | | |
| herd | | 15,000 | 3 | | | | | | | | | | |

After the stress run, compare the measured host CPU with section 4.3's 34%. If it
differs by more than ±20%, rescale every [C] figure by measured ÷ predicted and
recheck section 1.

## 10. Calibration (reproduce section 2)

```bash
docker run -d --name wcl-calib-pg -e POSTGRES_USER=wcl -e POSTGRES_PASSWORD=wcl -e POSTGRES_DB=wcl \
  -p 5432:5432 postgres:16 -c max_connections=300
docker run -d --name wcl-calib-redis -p 6379:6379 redis:7
cd app/api
# app/api/.env points at PRODUCTION; override every connection explicitly:
export DATABASE_URL=postgres://wcl:wcl@localhost:5432/wcl REDIS_URL=redis://localhost:6379 \
  NODE_ENV=production LOG_LEVEL=info JWT_SECRET=calib ADMIN_PASSWORD=calib-admin \
  METRICS_TOKEN=calib PARTICIPANT_PASSWORD=wclrbu2026 CLOCK_MULTIPLIER=1
bun run db:migrate && SEED_PARTICIPANTS=6000 bun run seed --fresh
bun src/index.ts &
cd ../.. && bun tests/load/calibrate.ts          # SUBMITS=0 skips the slow submit phase
bun tests/load/argon2-bench.ts                   # login cost on this machine
```
