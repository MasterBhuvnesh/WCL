# Scaling plan A: single API server, 5,000 to 15,000 candidates

Goal: run one exam with **3,000 to 5,000 candidates at once in production**, proven
by load tests at **10,000 to 15,000**, with **no component above 50% CPU**.

Status: **tested on AWS on 17 Dec 2026** (ap-south-1, account `wcladmin`), with
the real API code and a throwaway copy of the production architecture. Every
server choice below rests on a measured run. Plan B (one API server per building)
is in [SCALE_ROUTED_MULTI_SERVER.md](SCALE_ROUTED_MULTI_SERVER.md) and was tested
on the same stack.

## How to read the numbers

| Tag | Meaning |
|---|---|
| **[AWS]** | Measured on AWS on 17 Dec 2026: k6 on 3 load generators, CloudWatch at 1-minute resolution, and a 5-second CPU sampler on the API host. Raw files: `tests/load/results/aws/<run>/` |
| **[M]** | Measured on a laptop with `tests/load/calibrate.ts` (section 4). Used to design the test, superseded by [AWS] for sizing |
| **[D]** | Read directly from code or config (file named next to it) |
| **[C]** | Calculated from [AWS] or [M] numbers; the formula is shown |
| **[P]** | AWS on-demand price list, Asia Pacific (Mumbai), read with the AWS Price List API on 17 Dec 2026 |

CPU percentages are of the whole machine unless the row says "of one core".
"5 s max" is the highest 5-second sample from the host sampler; "1-min max" is
the highest CloudWatch 1-minute average. The rule (≤ 50%) is judged on the 5 s max,
the stricter of the two.

## 1. Decision

Deploy this stack. It held **15,000 candidates at twice the expected answer rate
at 22% CPU**, a full 60-minute exam of 15,000 at 22% with no drift, and a
same-second herd of 15,000 at 48% [AWS]:

| Layer | Recommended (tested) | Today (served 526 on 26 Jul 2026) |
|---|---|---|
| API server | **EC2 `c7i.2xlarge`** (8 vCPU Intel Sapphire Rapids, 16 GiB), Ubuntu 24.04, 30 GiB gp3 root, detailed monitoring on | `t3.medium` (2 vCPU burstable, 20% baseline) |
| API processes | **6 API containers** on host ports 4001–4006, `DB_POOL_MAX=10` each | 1 container |
| Database | **RDS `db.m7g.large`** (2 vCPU Graviton3, 8 GiB), PostgreSQL 18, **gp3 50 GiB (3,000 IOPS, 125 MiB/s)**, **Multi-AZ**, Performance Insights on | `db.t4g.micro`, gp2 20 GiB, single-AZ |
| Cache | **ElastiCache `cache.m7g.large`** (2 vCPU, 6.38 GiB), Redis 7.1, **primary + 1 replica**, automatic failover, Multi-AZ | `cache.t4g.micro`, 1 node |
| Load balancer | existing ALB, API target group with the 6 container ports | 1 target |
| Frontend server | unchanged `t3.small` (not on the exam path) | `t3.small` |
| Code | the 5 fixes in section 3 (branch `loadtest/scale-15k`) | – |

Measured peak CPU on exactly this stack [AWS]:

| Component | 15,000, 3 answers/min, begin over 60 s (`small-worst`) | 15,000 herd: all log in at once, all begin within 1 s (`small-herd`) | ≤ 50%? |
|---|---|---|---|
| API host, 5 s max | **22.4%** | **48.0%** (the deadline auto-submit wave) | pass, pass |
| API host, 1-min max | 24.2% | 23.4% | pass, pass |
| Busiest API container, of one core | 31% | 85% for one 5 s sample | pass, herd only |
| RDS `CPUUtilization`, 1-min max | **25.8%** | 26.8% | pass, pass |
| Redis `EngineCPUUtilization`, 1-min max | **5.8%** | 5.9% | pass, pass |
| Errors / answers lost | 0 / 0 of 1,164,282 requests | 0 / 0 of 1,162,015 requests | – |

For the production size, 3,000 to 5,000 candidates, the same stack runs at about a
third of these figures [C] (15,000 ÷ 3): API host about 7% normal and 16% in a herd,
RDS about 9%, Redis about 2%.

Two limits to know:

1. **Observability was not running in the test.** Production runs Alloy, Loki,
   Prometheus and Grafana on the API host [D] `docker-compose.backend.yml`. Budget
   1 vCPU for them (12.5% of a `c7i.2xlarge`; not measured). With it, 15,000 at the
   worst answer rate is about 35%. A same-second herd of more than about 10,000 could
   then pass 50% for a few seconds. For exams that large, keep the 60 s begin spread
   (invigilator procedure, section 6) or move observability to the frontend server.
2. **The first stack tried was 4× too big.** `c7i.4xlarge` + `db.m7g.xlarge` +
   `cache.m7g.xlarge` peaked at 13.4% / 9.8% / 5.2% with 15,000 candidates
   (`stress`). It also passes, and costs $1.17 an hour more (section 5).

## 2. Results on AWS [AWS]

Two stacks were tested, in this order:

- **L** (first plan): `c7i.4xlarge` with 12 containers, `db.m7g.xlarge`, `cache.m7g.xlarge` × 2.
- **S** (recommended): `c7i.2xlarge` with 6 containers, `db.m7g.large`, `cache.m7g.large` × 2.

Both: RDS PostgreSQL 18.3 Multi-AZ, gp3 50 GiB; Redis 7.1.0 primary + replica;
internal ALB; 3 × `c7i.2xlarge` load generators running k6 v2.4.0, all in
ap-south-1a; API image built from this branch, `NODE_ENV=production`,
`LOG_LEVEL=info` (one JSON log line per request, as deployed).

Exam timing: `CLOCK_MULTIPLIER=6` makes the 60-minute exam last 10 minutes.
Request **rates** are unchanged, because the client sends a heartbeat every 12
wall-clock seconds and k6 changes answers per wall-clock minute. Only the number of
heartbeats per candidate shrinks. The `soak` run uses the real 60 minutes.

### 2.1 Every run

| Run | Stack | Candidates | Answers/min | Login spread / begin spread | Requests | HTTP failures | Answers lost | Result |
|---|---|---|---|---|---|---|---|---|
| `smoke` | L | 10 | 1.5 | 0 s / 1 s | 678 | 0 | 0 | pass |
| `target` | L | 5,000 | 1.5 | 600 s / 60 s | 322,830 | 1 (ALB 502, fixed by P0-4) | 0 | pass |
| `stress` | L | 15,000 | 1.5 | 600 s / 60 s | 970,777 | 0 | 0 | pass |
| `small-worst` | S | 15,000 | **3** | 600 s / 60 s | 1,164,282 | 0 | 0 | pass |
| `small-herd` | S | 15,000 | **3** | **0 s / 1 s** | 1,162,015 | 0 | 0 | pass (herd rules, section 6) |
| `soak` | S | 15,000 | 1.5 | 600 s / 60 s, **real 60-minute exam** | 5,388,328 | 0 | 0 | pass |

Latency seen by k6 (ms, the worst of the 3 load generators for each statistic):

| Run | heartbeat p95 / p99 / max | begin p95 | manifest p95 | submit p95 | login p95 |
|---|---|---|---|---|---|
| `smoke` | 9.4 / 12.8 / 263.4 | 26.9 | 13.7 | 21.7 | 225.0 |
| `target` | 6.4 / 8.9 / 296.1 | 12.9 | 4.7 | 16.7 | 16.8 |
| `stress` | 6.3 / 8.9 / 288.6 | 12.2 | 4.1 | 16.4 | 16.0 |
| `small-worst` | 6.2 / 12.1 / 360.1 | 10.6 | 4.0 | 15.8 | 13.4 |
| `small-herd` | 6.4 / 12.1 / 3,096.7 | **5,976.0** (max 6,213) | 11.7 | 15.6 | **2,595.3** (max 2,675) |
| `soak` | 5.7 / 7.1 / 237.4 | 10.7 | 4.0 | 14.3 | 13.4 |

Server side:

| Run | API host 5 s max / 1-min max | Busiest container (of one core) | RDS CPU | RDS connections | RDS write IOPS | Redis engine CPU | ALB peak req/s | ALB target p95 / p99 (ms) | Load generator CPU |
|---|---|---|---|---|---|---|---|---|---|
| `smoke` | 2.6% / 1.7% | 3% | 1.7% | 14 | 14.5 | 0.2% | 1.4 | 223 / 243 | ≤ 0.6% |
| `target` | 5.4% / 6.7% | 11% | 4.7% | 54 | 160 | 2.0% | 552 | 17.9 / 155 | ≤ 5.9% |
| `stress` | 12.9% / 13.4% | 21% | 9.8% | 92 | 426 | 5.2% | 1,686 | 16.5 / 130 | ≤ 5.5% |
| `small-worst` | **22.4%** / 24.2% * | 31% | **25.8%** | 66 | 530 | 5.8% | 2,001 | 13.4 / 27.0 | ≤ 6.1% |
| `small-herd` | **48.0%** / 23.4% | 85% | 26.8% | 66 | 538 | 5.9% | 2,159 | 5,183 / 5,908 | ≤ 6.1% |
| `soak` | 22.3% / 22.9% * | 29% | 20.3% | 43 | 352 | 4.7% | 1,624 | 13.6 / 26.2 | ≤ 6.7% |

\* Excludes samples taken while I ran a log query on the API host to check progress
(`small-worst`: one sample at 25.3%; `soak`: see 2.4). CloudWatch's 1-minute values
cannot be split and include them.

ALB `HTTPCode_Target_5XX_Count` was 0 in every run and `UnHealthyHostCount` 0.
The load generators stayed under 7% CPU, so they were never the bottleneck.

### 2.2 Data checks after every run

SQL against the test database after each run [AWS]:

| Run | Sessions submitted | Sessions auto-submitted | Results rows | Sessions without a result |
|---|---|---|---|---|
| `stress` | 9,743 | 5,257 | 15,000 | 0 |
| `small-worst` | 9,719 | 5,281 | 15,000 | 0 |
| `small-herd` | 9,814 | 5,186 | 15,000 | 0 |
| `soak` | 9,753 | 5,247 | 15,000 | 0 |

k6 compares every graded result with the answers it sent and acknowledged
(`answers_lost`): 0 in every run. About 35% auto-submit by design (the share seen
on 26 Jul 2026).

### 2.3 Memory and size

| Item | Measured |
|---|---|
| API container memory | 38–93 MiB normal, up to 222 MiB in the herd; flat over the 60-minute run |
| RDS freeable memory, minimum | 4,700 MiB of 8 GiB (`db.m7g.large`) |
| Redis memory, peak | 35.9 MB of 4.79 GiB `maxmemory` |
| Database after one 15,000 exam, 10-minute run, 12.1 answers per candidate | 70 MB (`answers` 34 MB, `exam_sessions` 14 MB, `participants` 5.6 MB, `results` 3.1 MB) |
| Database settings, `db.m7g.large` | `max_connections` 832 (66 used at peak), `shared_buffers` 1.85 GiB, SSL on |

A real 60-minute exam stores up to 60 answer rows per candidate: 159 MB for 15,000
(section 2.4).

### 2.4 Full-length run (`soak`)

Run `soak`, stack S, 17 Dec 2026 18:35–19:48 UTC: 15,000 candidates, the **real
60-minute exam** (`CLOCK_MULTIPLIER=1`), 1.5 answer changes a minute, logins over
600 s, begin over 60 s from 18:46:34.

| Measure | Result |
|---|---|
| Requests / HTTP failures / answers lost | 5,388,328 / **0** / **0** |
| Sessions submitted + auto-submitted = results | 9,753 + 5,247 = 15,000; 0 sessions without a result |
| Latency (ms) | heartbeat p95 5.7, p99 7.1, max 237; begin p95 10.7; manifest p95 4.0; submit p95 14.3; login p95 13.4 |
| API host CPU, mean during the exam | 12.9% (18:50–19:00), 13.1% (19:10–19:20), 13.4% (19:25–19:35): **no drift** |
| API host CPU, 5 s max | **22.3%** (19:07:30); begin burst 19.7% |
| Busiest container | 28.6% of one core |
| Container memory | at most 93 MiB in the first 10 minutes, at most 76 MiB in the last 10: **no growth** |
| RDS | CPU 20.3% (the begin minute), 43 connections, 352 write IOPS, freeable memory never below 4,746 MiB |
| Redis | engine CPU 4.7% |
| ALB | peak 1,624 requests/s, target p95 13.6 ms / p99 26.2 ms, 0 5xx |
| Database after the exam | **159 MB**: `answers` 122 MB (44.5 rows per candidate, 667,500 rows), `exam_sessions` 15 MB, `participants` 5.2 MB, `results` 3.1 MB |

Monitoring cost, measured by accident: while the run was going, I checked progress
every 10 minutes with `docker logs` piped through `grep` over about 900,000 log lines
on the API host. Each check pushed the host to 33–36% for about 30 s (the 5 s max
including those windows is 36.4%; CloudWatch's 1-min max 22.9% falls in them too).
**Do not grep container logs on the API host during an exam**; query Loki on
another machine instead.

Storage: one 15,000-candidate exam takes 159 MB, so gp3 50 GiB holds over 300 such
exams before WAL and integrity events. The size is chosen for gp3's flat 3,000 IOPS,
not for capacity; the peak was 538 write IOPS.

## 3. Code changes (branch `loadtest/scale-15k`)

| Id | Problem found | Fix | Proof |
|---|---|---|---|
| **P0-1** | Every submit read and rewrote the whole `data/results.json` inside one promise chain, and the response waited for it. Cost grew 0.575 CPU-ms per stored result [M]: 2.0 h of CPU at 5,000 submits, 18.0 h at 15,000. Nothing read the file; the `results` table holds the same data. | Removed the file feed (`e686b0b`). | Submit is flat at 4.8–6.2 CPU-ms for submits 1 to 6,000 [M]; submit p95 15.8 ms at 15,000 [AWS]. |
| **P0-2** | One Bun process uses one CPU. | 6 API containers on one host (section 9). Config only. | Busiest container 31% of a core at 15,000 [AWS]. |
| **P0-3** | Login went through the router-wide limiter (300/min) keyed by client IP. A building behind one NAT got 300 logins a minute: 700 of 1,000 refused. | Login skips that bucket and has its own 6,000/min per-IP backstop plus the per-username limit (`e686b0b`). | 0 rate-limited of 15,000 logins arriving from 3 IPs in 1 second [AWS]. |
| **P0-4** | Bun closes idle keep-alive sockets after about 6 s; the ALB reuses them for up to 60 s, and answers 502 itself when it picks a closing one. | `keepAliveTimeout` 65 s, `headersTimeout` 66 s (`5cc30b6`). | ALB 5xx: 1 in 322,830 before, 0 in 9,198,248 requests after [AWS]. |
| **P1-1** | One argon2id password verify costs 394.6 CPU-ms [M], and candidates without their own secret share one hash. 15,000 logins = 5,919 CPU-s. | Successful verifies cached by `sha256(hash + password)`; concurrent logins share the verify already running (`e686b0b`, `81e0f89`). | 600 simultaneous logins on one process: 11.2 CPU-s before the second commit, 4.7 after [M]. Login p95 13–17 ms [AWS]. |
| — | `seed --fresh` left the `participant:*` cache in Redis, so logins after a reseed failed with a foreign-key error. Test tooling only. | `0792038` | – |
| P1-2 | Burstable `t3`/`t4g` earn CPU at 20% baseline, so 50% cannot be held for an exam. | Fixed-performance types (section 1). | – |
| P1-3 | gp2 20 GiB has 100 IOPS baseline, bursting from credits. | gp3 50 GiB: 3,000 IOPS flat. | Peak 538 write IOPS [AWS] = 18% of gp3 baseline. |

Not changed, and fine as is: every container runs the 5 s auto-submit sweep; the
atomic `in_progress → submitted` claim keeps grading exactly-once (0 duplicate
results in every run).

## 4. Laptop calibration and how it compared [M]

Before AWS, per-request CPU was measured on an i5-1240P laptop on battery
(`tests/load/calibrate.ts`, production mode, logging at info):

| Request | API CPU-ms | Postgres CPU-ms | Redis CPU-ms |
|---|---|---|---|
| `POST /auth/login`, password on, first verify | 394.6 | 6.8 | 1.9 |
| `POST /auth/login`, password on, after P1-1 (average over 600) | 32.7 | 3.8 | 0.8 |
| `POST /auth/login`, password off | 5.1 | 3.0 | 0.6 |
| `POST /exam/begin` | 4.3 | 2.6 | 0.5 |
| `GET /exam/manifest` (60 of 100 questions) | 2.0 | 0.03 | 0.2 |
| `POST /exam/heartbeat`, no answers | 0.83 | 0.002 | 0.16 |
| `POST /exam/heartbeat`, 1 answer | 2.2 | 1.0 | 0.3 |
| `POST /exam/submit`, after P0-1 | 4.8–6.2 | 2.9–3.7 | 0.6–0.7 |
| `GET /exam/result` | 4.6 | 1.3 | 0.4 |

Raw: `tests/load/results/calibration-2026-12-17-run3-fixed.jsonl` (after the fixes),
`-run2-prod.jsonl` and `-run1-dev.jsonl` (before).

The model built from these costs over-predicted AWS by about 2× [C]:

| 15,000, 3 answers/min | Model (laptop CPU-ms) | AWS measured | Measured ÷ model |
|---|---|---|---|
| API, begin peak | 4.52 vCPU | 1.79 vCPU (22.4% of 8) | 0.40 |
| API, steady exam | 2.87 vCPU | 1.27 vCPU (15.9% of 8) | 0.44 |
| RDS, peak | 1.49 vCPU | 0.52 vCPU (25.8% of 2) | 0.35 |
| Redis, peak | 0.67 core | 0.06 core (5.8% engine) | 0.09 |

A `c7i` vCPU does the laptop's work (on battery) in under half the time, and
ElastiCache's I/O threads take most of Redis's work off the engine thread. That is
why the first stack (L) was 4× oversized, and why sizing now uses section 7's
measured figures.

## 5. Bill of materials and cost [P]

Everything the exam path needs, exactly as tested in stack S:

| # | Service | Exact configuration | Count | $/hour | $/month (730 h) |
|---|---|---|---|---|---|
| 1 | EC2 (API) | `c7i.2xlarge`, 8 vCPU, 16 GiB, Ubuntu 24.04 LTS amd64, Docker, 6 × `wclapi` containers | 1 | 0.357 | 260.61 |
| 2 | EBS (API root) | gp3, 30 GiB, 3,000 IOPS, 125 MiB/s | 1 | – | 2.74 |
| 3 | RDS PostgreSQL | `db.m7g.large`, PostgreSQL 18, Multi-AZ, Performance Insights (7-day, free tier), automated backups 7 days | 1 | 0.479 | 349.67 |
| 4 | RDS storage | gp3, 50 GiB, Multi-AZ (3,000 IOPS / 125 MiB/s included below 400 GiB) | 1 | – | 13.10 |
| 5 | ElastiCache Redis | `cache.m7g.large`, Redis 7.1, replication group: 1 primary + 1 replica, automatic failover, Multi-AZ | 2 nodes | 0.328 | 239.44 |
| 6 | ALB | existing `wcl-frontend`, HTTPS 443, API target group with ports 4001–4006 | 1 | 0.0239 + LCU | 17.45 + LCU |
| 7 | EC2 (frontend) | `t3.small`, unchanged | 1 | 0.0224 | 16.35 |
| | **Total, running all month** | | | **1.21 + LCU** | **≈ 900** |

Not needed: a message queue. The API's only messaging is Redis pub/sub on the same
ElastiCache group (`wcl:*` channels: live leaderboard and admin events to the admin
WebSocket) [D] `services/exam.ts`, `routes/admin.ts`, `ws.ts`; no RabbitMQ, SQS or
Kafka is used or required. No CDN or NAT gateway is on the exam path either.

ALB capacity units (LCU, $0.008 each per hour) are set by the busiest dimension.
At 15,000 candidates that was new connections [AWS]: 191/s with the 60 s begin
spread (7.6 LCU) and 475/s in the herd (19 LCU), so $0.06 to $0.15 for each exam hour.

Ways to pay less:
- Stop the API EC2 outside exam days (`aws ec2 stop-instances`); RDS can be stopped
  for up to 7 days at a time. Running only 3 days a month cuts items 1 and 3 by about 90%.
- One-year reserved instances or a Compute Savings Plan cut items 1, 3 and 5 by
  roughly 30–40% if the stack runs all year.
- The tested-but-oversized stack L would cost $2.38/hour (+$1.17).

Settings that are part of the tested configuration:

| Where | Setting | Value |
|---|---|---|
| API env | `NODE_ENV` / `LOG_LEVEL` / `DB_POOL_MAX` / `TRUST_PROXY_HOPS` | `production` / `info` / `10` / `1` |
| API env | `DATABASE_URL` | must end `?sslmode=require` (RDS PostgreSQL 18 requires TLS) |
| API code | `server.keepAliveTimeout` / `headersTimeout` | 65,000 / 66,000 ms (P0-4) |
| ALB | idle timeout | 60 s (default), below the API's 65 s |
| ALB target group | health check | `GET /health`, every 10 s, 2 healthy / 3 unhealthy |
| RDS | `max_connections` (default for 8 GiB) | 832, of which 60 are API pools (6 × 10) |
| Redis | `maxmemory` / policy | 4.79 GiB / `volatile-lru` (defaults) |
| Host | kernel | `net.core.somaxconn=65535`, `net.ipv4.tcp_max_syn_backlog=65535`, `net.ipv4.ip_local_port_range=1024 65535` |

## 6. Worst case: everyone at the same second [AWS]

`small-herd` put 15,000 logins into one second, then 15,000 begins into one
second. Because everyone began together, all 5,186 deadline auto-submits also fell
in one second at the end. Results:

| Moment | What happened |
|---|---|
| Login herd | 15,000/15,000 succeeded; p95 2.6 s, max 2.7 s |
| Begin herd | 15,000/15,000 succeeded; p95 6.0 s, max 6.2 s. Host CPU 45.8% for one 5 s sample, 12.9% in the next |
| During the exam | Heartbeats arrive in synchronised 12 s waves: host CPU swings 10–20% |
| Deadline herd | 5,186 auto-submits at once: host CPU 48.0% for one 5 s sample, the run's maximum |
| Data | 0 errors, 0 lost answers, 15,000 results |

Herd pass rules (set before the test): zero errors, zero lost answers, every request
answered within 15 s, CPU back under 50% within 30 s. **All met.** The normal
latency thresholds (begin p95 < 500 ms, login p95 < 2 s) are not expected to hold in
a herd and did not.

In normal operation, keep exam start below that peak with the existing procedure:
the invigilator script spreads "Begin" over 60 s (as in `small-worst`, 22.4%).
Deadlines then repeat the same spread.

## 7. Capacity per 1,000 candidates [C from AWS]

From `small-worst` (3 answers/min) and `small-herd`, divided by 15:

| Per 1,000 candidates | Normal (begin over 60 s) | Same-second herd |
|---|---|---|
| API host CPU | 0.119 vCPU at peak, 0.085 vCPU steady | 0.256 vCPU |
| RDS CPU | 0.034 vCPU | 0.036 vCPU |
| Redis engine | 0.4% of one core | 0.4% |
| RDS write IOPS | 35 | 36 |
| ALB requests | 133 req/s | 144 req/s |

Size any exam with these, then add 1 vCPU for observability on the API host:

| Candidates | API host need (normal / herd) | On `c7i.2xlarge` (8 vCPU), with observability | RDS on `db.m7g.large` | Redis on `cache.m7g.large` |
|---|---|---|---|---|
| 3,000 | 0.36 / 0.77 + 1 | 17% / 22% | 5% | 1% |
| 5,000 | 0.60 / 1.28 + 1 | 20% / 29% | 9% | 2% |
| 10,000 | 1.19 / 2.56 + 1 | 27% / 45% | 17% | 4% |
| 15,000 | 1.79 / 3.84 + 1 | 35% / **61%** | 26% | 6% |

Containers: keep each under 50% of one core in normal operation. The busiest
container ran at 31% with 2,500 candidates per container (15,000 ÷ 6), so 6
containers cover 15,000.

## 8. Pass/fail thresholds

k6 thresholds in `tests/load/scale.js`:

| Metric | Threshold |
|---|---|
| heartbeat latency | p95 < 300 ms, p99 < 800 ms |
| begin, manifest | p95 < 500 ms |
| submit | p95 < 1,000 ms |
| login | p95 < 2,000 ms |
| unexpected error rate (non-2xx, 429 excluded) | < 0.1% |
| `answers_lost` (sent and acked, missing from the graded result) | **0** |
| checks | > 99.9% |

Server side, whole run: API host, RDS and Redis engine CPU max ≤ 50%; RDS
connections ≤ 30% of `max_connections`; RDS write IOPS ≤ 1,500 (50% of gp3);
ALB target 5xx = 0; reconcile `results = submitted + auto_submitted = candidates`.
A herd run is judged by section 6 instead of the latency and container rows.

## 9. Terraform to apply to production

`terraform.tfvars`:

```hcl
backend_instance_type = "c7i.2xlarge"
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
  api_ports = range(4001, 4007) # 6 containers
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
    to_port         = 4006
    protocol        = "tcp"
    security_groups = [aws_security_group.alb.id]
  }
```

`database.tf`:

```hcl
resource "aws_db_instance" "postgres" {
  # ...unchanged...
  instance_class               = "db.m7g.large"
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
  node_type                  = "cache.m7g.large"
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
      - "4001-4006:4000"
    deploy:
      replicas: 6
    labels:
      - com.centurylinklabs.watchtower.enable=true
```

`.env.prod.backend`: append `?sslmode=require` to `DATABASE_URL` if it is not
there, and set `REDIS_URL` to the replication group's primary endpoint.

Apply cautions:
- Merge branch `loadtest/scale-15k` first: without P0-1 and P0-4 the new servers
  do not help.
- RDS class and storage changes run at once (`apply_immediately = true`). Changing
  the class restarts the database; with Multi-AZ that is a failover of about 60 to 120 s.
  In the test the change took 13 minutes in total. Apply outside any exam window.
- An EC2 type change is a stop and start (about 2 to 5 minutes, same instance id,
  so the ALB attachments survive).
- The ElastiCache change creates a new endpoint. In the test, resizing the group
  moved the primary role to the other node; the primary endpoint followed it.
- Point the Prometheus scrape config at all 6 ports.

## 10. Reproduce the test

The test stack is `terraform/loadtest/` (its own state; does not touch production):

```bash
cd terraform/loadtest
terraform init && terraform apply                      # stack S (defaults); ~15 min (Multi-AZ RDS)
# stack L instead: -var api_instance_type=c7i.4xlarge -var api_containers=12 \
#   -var db_instance_class=db.m7g.xlarge -var redis_node_type=cache.m7g.xlarge
# build and push the API image (amd64) to the ECR repo in `terraform output ecr_repository_url`, tag "fixed"
./ssm.sh "$(terraform output -raw api_instance_id)" '/srv/wcl/start.sh'
./ssm.sh "$(terraform output -raw api_instance_id)" 'cd /srv/wcl && ./oneoff.sh bunx drizzle-kit migrate'
aws s3 cp ../../tests/load/scale.js "s3://$(terraform output -raw results_bucket)/scale.js"

./run.sh start stress stress 5000 3 600 60             # name profile vus/agent agents login_spread begin_spread
K6_EXTRA="-e ANSWERS_PER_MIN=3" ./run.sh start small-herd herd 5000 3 0 1
# soak: real exam clock on the running host (clock_multiplier only applies at creation)
./ssm.sh "$(terraform output -raw api_instance_id)" \
  'sed -i "s/^CLOCK_MULTIPLIER=.*/CLOCK_MULTIPLIER=1/" /srv/wcl/.env && cd /srv/wcl && docker compose up -d --force-recreate'
./run.sh start soak stress 5000 3 600 60
./run.sh collect stress                                 # after k6 finishes
python ../../tests/load/aws_summary.py ../../tests/load/results/aws/stress
terraform destroy
```

`run.sh` reseeds the database for every run, starts the CPU sampler, gives all
agents one shared start second, and `collect` pulls the k6 summaries, the CPU
samples and CloudWatch metrics. Laptop calibration (section 4):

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
cd ../.. && bun tests/load/calibrate.ts
bun tests/load/argon2-bench.ts
```
