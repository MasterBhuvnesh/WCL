# Scaling plan B: one API server per building, primary/replica database

Same goal as Plan A ([SCALE_SINGLE_SERVER.md](SCALE_SINGLE_SERVER.md)): 3,000
to 5,000 candidates in production, proven at 10,000 to 15,000, with **no component above 50% CPU**.
The difference is the shape. Each building's candidates are routed to that
building's own API server, all writes go to one primary database, and
non-exam reads go to a read replica.

Status: **tested on AWS on 17 Dec 2026** on the same stack as Plan A, run `planb`:
three building servers behind the ALB, 6,600 candidates at the stress sizes, 0
errors, 0 lost answers, every server at or below 23.2% CPU (section 7).

Tags are as in Plan A: [AWS] measured on AWS, [M] measured on a laptop, [D] from
code, [C] calculated, [P] AWS price list. The code fixes in Plan A, section 3 apply
here unchanged.

## 1. What routing does and does not buy

The API keeps **no state in process memory** (the password-verify cache is per
process and only saves CPU). Sessions, deadlines, rate-limit counters and the
question bank live in Redis; answers and results live in Postgres [D]
(`services/exam.ts`, `redis.ts`). Any API process can therefore serve
any candidate, so routing by building:

- **adds isolation**: a crash, bad deploy or overload on building A's server
  affects building A's candidates only.
- **allows per-building schedules**: buildings can start minutes apart, which
  shrinks the begin herd (Plan A, section 6) to one building at a time.
- **does not add capacity** over the same number of vCPUs in one pool behind a
  round-robin ALB. Total load is identical; it is just divided along fixed lines,
  so each building server must carry its own peak with its own headroom.

The data tier sees exactly the same load as in Plan A at the same candidate
count. Routing happens above it.

## 2. Topology

```mermaid
flowchart TB
    subgraph Buildings
        A["Building A labs<br/>egress IP a.a.a.a"]
        B["Building B labs<br/>egress IP b.b.b.b"]
        C["Building C labs"]
        ADM["Admins / other IPs"]
    end
    ALB["ALB api.rbuexam.in<br/>rules: source IP → building target group"]
    A --> ALB
    B --> ALB
    C --> ALB
    ADM --> ALB
    ALB -->|"rule 11"| SA["api-A EC2"]
    ALB -->|"rule 12"| SB["api-B EC2"]
    ALB -->|"rule 13"| SC["api-C EC2"]
    ALB -->|"rule 20 (default API)"| SS["standby EC2<br/>+ observability"]
    SA & SB & SC & SS --> R[("Redis replication group<br/>shared by all servers")]
    SA & SB & SC & SS -->|"all exam reads + writes"| P[("RDS primary, Multi-AZ")]
    P -.->|"async replication"| RR[("RDS read replica")]
    HT["hall-ticket portal"] --> RR
    RES["result portal"] --> RR
```

## 3. Routing method

The ALB picks a building target group per request. Three ways to tell the
buildings apart:

| Method | How the ALB matches | Client change | Use when |
|---|---|---|---|
| **Source IP** (recommended) | `source_ip` condition with the building's public egress CIDR(s) | none | each building leaves the internet through its own public IP(s). **Input needed:** each building's egress IPs (`curl ifconfig.me` from a lab machine). If the whole campus shares one NAT IP, this method cannot separate buildings. |
| Host name | `host_header` = `api-a.rbuexam.in` etc. | the client bakes its API URL at build time [D] (`VITE_API_BASE`), so one build per building or a runtime setting | buildings share one egress IP. Use `api-a.rbuexam.in`, **not** `a.api.rbuexam.in`: the wildcard certificate `*.rbuexam.in` covers one level only [D] `acm.tf`. |
| Header | `http_header` `X-WCL-Building` | client sends the header | load tests only: k6 from AWS cannot come from the buildings' IPs. `tests/load/scale.js` sends it when `BUILDING=A` is set. |

Requests that match no building rule (admins, unknown IPs) fall through to the
existing API rule (priority 20), which forwards to the standby server.

**Failover.** Each building rule forwards to two target groups with weights,
building = 100 and standby = 0. If a building server fails, flip that building
to 0/100 (`terraform apply -var 'failover={A=true}'`, or one
`aws elbv2 modify-rule`). The clients keep buffering answers and resync within
the 1 to 30 s backoff [D] (`ExamProvider.tsx`). Health checks alone cannot do this:
when every target in a group is unhealthy the ALB fails open and keeps sending
to them.

## 4. Sizing [AWS]

Measured in run `planb` (section 7): each building server a `c7i.large` (2 vCPU,
4 GiB) with 2 API containers, every candidate changing 3 answers a minute (twice
the expected rate), begin spread over 60 s:

| Building server | Candidates (3× the building) | CPU 5 s max | CPU 1-min max | Busiest container, of one core |
|---|---|---|---|---|
| A, `c7i.large` | 3,000 | **21.3%** * | 21.6% | 22% |
| B, `c7i.large` | 1,500 | **12.1%** * | 12.6% | 11% |
| C, `c7i.large` | 2,100 | **23.2%** | 16.8% | 17% |
| standby (Plan A server, `c7i.2xlarge`) | none routed to it | 1.3% | 1.9% | 5% |

\* Excludes the 18:23:58 check, when I ran a log query on the building servers
(A reached 29.5% and B 16.4% for one sample then).

That is **0.14 to 0.22 vCPU per 1,000 candidates** at the peak on a small server
(A: 0.43 vCPU for 3,000; C: 0.46 vCPU for 2,100) [C]; plan with 0.2. It is higher
than Plan A's 0.119 because each small server carries its own fixed overhead.

Each building server will also run the log/metrics shipper (Alloy), budget
**0.25 vCPU** (12.5% of a `c7i.large`, not measured); Loki, Prometheus and
Grafana stay on the standby server.

### 4.1 Building servers

| Building | Candidates | Server | Containers | Expected CPU at 1× [C] | Measured at 3× [AWS] | At 3× with Alloy [C] |
|---|---|---|---|---|---|---|
| A | 1,000 | `c7i.large` | 2 | about 10% + 12.5% = 23% | 21.3% | 34% |
| B | 500 | `c7i.large` | 2 | about 5% + 12.5% = 18% | 12.1% | 25% |
| C | 700 | `c7i.large` | 2 | about 7% + 12.5% = 20% | 23.2% | 36% |
| D, E | not given | `c7i.large` up to about 3,000 candidates | 2 | 0.2 vCPU per 1,000 | – | – |

2 containers per server so one crashed container does not empty the target group.
A building larger than about 3,000 candidates moves to `c7i.xlarge`.

Not measured in Plan B: a same-second herd per building. From Plan A's herd
(0.256 vCPU per 1,000 [AWS]) [C]: building A at 1× would reach about 25% with
Alloy, and building A at 3× about 51%. So at 3× keep the 60 s begin spread.

**Standby server**: it must take over the largest building when that building's
server fails (building A at 3×: 0.43 vCPU measured) and runs Loki, Prometheus and
Grafana (budget 1 vCPU). `c7i.xlarge` (4 vCPU): (0.43 + 1) ÷ 4 = **36%** [C].

### 4.2 Data tier

Total candidates decide this, not the layout. Same as Plan A and measured there:
`db.m7g.large` Multi-AZ peaked at 25.8% and `cache.m7g.large` at 5.8% engine CPU
with 15,000 candidates [AWS]. With Plan B's 6,600: RDS 13.8%, Redis 2.6% [AWS].

Connections: (sum of containers) × `DB_POOL_MAX=10`. Three building servers + a
`c7i.xlarge` standby with 4 containers = 2 + 2 + 2 + 4 = 10 containers = 100
connections against 832 `max_connections` on `db.m7g.large` [AWS]. In run `planb`
(standby with 6 containers) 80 were open at the peak.

### 4.3 Bill of materials [P]

| # | Service | Exact configuration | Count | $/hour | $/month (730 h) |
|---|---|---|---|---|---|
| 1 | EC2, building servers | `c7i.large` (2 vCPU, 4 GiB), Ubuntu 24.04 amd64, 2 × `wclapi` + Alloy + Watchtower | 3 (A, B, C) | 0.268 | 195.46 |
| 2 | EC2, standby | `c7i.xlarge` (4 vCPU, 8 GiB), 4 × `wclapi` + Loki, Prometheus, Grafana | 1 | 0.179 | 130.31 |
| 3 | EBS | gp3: 20 GiB per building server, 30 GiB standby (90 GiB) | 4 volumes | – | 8.21 |
| 4 | RDS primary | `db.m7g.large`, PostgreSQL 18, Multi-AZ, Performance Insights | 1 | 0.479 | 349.67 |
| 5 | RDS primary storage | gp3 50 GiB, Multi-AZ | 1 | – | 13.10 |
| 6 | RDS read replica | `db.m7g.large`, single-AZ, gp3 50 GiB | 1 | 0.240 | 175.20 + 6.55 |
| 7 | ElastiCache Redis | `cache.m7g.large`, Redis 7.1, primary + replica, automatic failover | 2 nodes | 0.328 | 239.44 |
| 8 | ALB | existing, + 1 listener rule and 1 target group per building | 1 | 0.0239 + LCU | 17.45 + LCU |
| 9 | EC2, frontend | `t3.small`, unchanged | 1 | 0.0224 | 16.35 |
| | **Total, running all month** | | | **1.54 + LCU** | **≈ 1,152** |

Each extra building (D, E) adds one `c7i.large`: $0.089/hour, $65.15 + $1.82 EBS a
month. Without the read replica (item 6) Plan B costs $1.30/hour. No message queue is
needed; Redis pub/sub covers the live leaderboard (Plan A, section 5).

## 5. Primary / replica: which reads may move

Exam reads must stay on the primary. The replica is asynchronous: a write
committed on the primary appears on the replica after `ReplicaLag`, usually under a
second but unbounded under load. Reading exam state from it would give wrong
answers:

| Read | Where it happens [D] | On a lagging replica |
|---|---|---|
| answers for grading | `gradeAndPersist` right after the last answer write | **misses the final answers, so the score is wrong** |
| existing session at login | `/auth/login` | a just-created session is invisible, so a second session row gets inserted |
| session row on finalize/regrade | `finalize`, `regrade` | double-grading guard reads stale status |
| exam row, question ids | `/exam/begin` | safe, but only 2.7 ms of Postgres CPU per begin to save |

The exam hot path already avoids Postgres for reads: sessions, participants and
the question bank are served from Redis [D] `getSession`, `getParticipantByUsername`,
`getBank`. Measured result: a manifest request costs **0.03 Postgres CPU-ms** and an
empty heartbeat **0.002** [M] (Plan A, section 4). So the cache does the job the user's idea assigns to it.
The replica's job is to keep non-exam reads off the primary:

| Reader | Move to replica | Change |
|---|---|---|
| Hall-ticket portal (`app/hallticket/lib/candidates.ts`) | yes | point its `DATABASE_URL` at the replica endpoint: **no code change** |
| Result portal (`app/result/lib/results.ts`) | yes | same: **no code change** |
| Admin reports: results list, exports, leaderboard rebuild, integrity review | yes | code change: a second, read-only Drizzle client (`DATABASE_READ_URL`) used by admin `GET` routes in `routes/admin.ts` |
| Admin writes, every exam route | no | stays on the primary |

Replica sizing: `db.m7g.large`, single-AZ (it can be rebuilt from the primary).
Add an alarm on `ReplicaLag` > 5 s: the result portal reads from it right after results are published.

## 6. Terraform to apply to production

Variables:

```hcl
variable "buildings" {
  description = "Per-building API servers. cidrs = the building's public egress IPs."
  type = map(object({
    instance_type = string
    containers    = number
    cidrs         = list(string)
    priority      = number   # 11..19, must be below the generic API rule (20)
  }))
  # example, fill in real CIDRs:
  # A = { instance_type = "c7i.large",  containers = 2, cidrs = ["a.a.a.a/32"], priority = 11 }
  # B = { instance_type = "c7i.large",  containers = 2, cidrs = ["b.b.b.b/32"], priority = 12 }
  # C = { instance_type = "c7i.large",  containers = 2, cidrs = ["c.c.c.c/32"], priority = 13 }
}

variable "failover" {
  description = "Building key => true sends that building to the standby server."
  type        = map(bool)
  default     = {}
}
```

Servers, target groups and attachments:

```hcl
resource "aws_instance" "api_building" {
  for_each               = var.buildings
  ami                    = data.aws_ssm_parameter.ubuntu_2404.value
  instance_type          = each.value.instance_type
  key_name               = aws_key_pair.backend.key_name
  subnet_id              = data.aws_subnet.primary.id
  vpc_security_group_ids = [aws_security_group.backend_ec2.id]
  user_data              = file("${path.module}/user-data.sh")
  monitoring             = true
  tags                   = merge(local.tags, { Name = "wcl-api-${lower(each.key)}" })
  root_block_device {
    volume_size = 30
    volume_type = "gp3"
  }
  lifecycle { ignore_changes = [ami] }
}

resource "aws_lb_target_group" "api_building" {
  for_each    = var.buildings
  name        = "wcl-api-${lower(each.key)}"
  port        = 4001
  protocol    = "HTTP"
  vpc_id      = data.aws_vpc.default.id
  target_type = "instance"
  health_check { path = "/health" }
  tags        = local.tags
}

locals {
  building_ports = merge([
    for k, b in var.buildings : {
      for p in range(4001, 4001 + b.containers) : "${k}:${p}" => { building = k, port = p }
    }
  ]...)
}

resource "aws_lb_target_group_attachment" "api_building" {
  for_each         = local.building_ports
  target_group_arn = aws_lb_target_group.api_building[each.value.building].arn
  target_id        = aws_instance.api_building[each.value.building].id
  port             = each.value.port
}
```

The standby server is the existing `aws_instance.backend` (set
`backend_instance_type = "c7i.xlarge"`) and stays in the existing `wcl-api` target
group, attached on ports 4001 to 4004 the same way as Plan A, section 9. Widen the
`backend_ec2` API ingress to `4001-4006`.

Routing rules:

```hcl
resource "aws_lb_listener_rule" "api_building" {
  for_each     = var.buildings
  listener_arn = aws_lb_listener.https.arn
  priority     = each.value.priority

  action {
    type = "forward"
    forward {
      target_group {
        arn    = aws_lb_target_group.api_building[each.key].arn
        weight = lookup(var.failover, each.key, false) ? 0 : 100
      }
      target_group {
        arn    = aws_lb_target_group.api.arn # standby
        weight = lookup(var.failover, each.key, false) ? 100 : 0
      }
    }
  }

  condition {
    host_header { values = ["api.${var.root_domain}"] }
  }
  condition {
    source_ip { values = each.value.cidrs }
  }
}

# Load-test twin of each rule: same target, matched by header instead of IP.
# Remove after testing.
resource "aws_lb_listener_rule" "api_building_test" {
  for_each     = var.buildings
  listener_arn = aws_lb_listener.https.arn
  priority     = each.value.priority - 10 # 1..9

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.api_building[each.key].arn
  }

  condition {
    host_header { values = ["api.${var.root_domain}"] }
  }
  condition {
    http_header {
      http_header_name = "X-WCL-Building"
      values           = [each.key]
    }
  }
}
```

Read replica:

```hcl
resource "aws_db_instance" "postgres_replica" {
  identifier             = "wcl-db-replica"
  replicate_source_db    = aws_db_instance.postgres.identifier
  instance_class         = "db.m7g.large"
  storage_type           = "gp3"
  vpc_security_group_ids = [aws_security_group.data.id]
  publicly_accessible    = true # same model as the primary: closed by wcl-sg
  skip_final_snapshot    = true
  tags                   = merge(local.tags, { Name = "wcl-db-replica" })
}

output "rds_replica_endpoint" {
  value = aws_db_instance.postgres_replica.endpoint
}
```

The primary's settings (`db.m7g.large`, gp3 50 GiB, Multi-AZ) and the Redis
replication group (`cache.m7g.large` × 2) are the same as Plan A, section 9. `backup_retention_period` must stay above
0 on the primary, or the replica cannot be created.

Each building server runs `docker-compose.backend.yml` reduced to `api` (with
`replicas: <containers>` and `ports: "4001-400N:4000"`), `watchtower` and
`alloy`. Point its Alloy at the standby server's Loki and Prometheus.

## 7. Results on AWS [AWS]

Run `planb`, 17 Dec 2026, 18:09–18:32 UTC. The test stack's version of this layout
is `terraform/loadtest/planb.tf`: three `c7i.large` building servers with 2
containers each, one target group per building, and a listener rule per building
matching the `X-WCL-Building` header (the load generators run inside AWS, so they
cannot come from the buildings' real IPs). Data tier: `db.m7g.large` Multi-AZ and
`cache.m7g.large` × 2, as in Plan A. One k6 load generator per building, all with
one shared start second, logins spread over 600 s, begin over 60 s, 3 answer
changes a minute, 10-minute exam (`CLOCK_MULTIPLIER=6`).

```bash
cd terraform/loadtest
terraform apply -var 'buildings={A=1,B=1,C=1}' ...      # plus the stack S variables
PLAN_B="A:3000 B:1500 C:2100" K6_EXTRA="-e ANSWERS_PER_MIN=3" ./run.sh start planb stress 0 0 600 60
./run.sh collect planb
```

| Building | Candidates | Requests | Failures | Answers lost | heartbeat p95 (ms) | begin p95 (ms) | Server CPU 5 s max |
|---|---|---|---|---|---|---|---|
| A | 3,000 | 232,837 | 0 | 0 | 6.9 | 12.8 | 21.3% |
| B | 1,500 | 116,515 | 0 | 0 | 5.8 | 9.6 | 12.1% |
| C | 2,100 | 163,494 | 0 | 0 | 7.1 | 12.8 | 23.2% |
| **All** | **6,600** | **512,846** | **0** | **0** | worst 7.1 (p99 10.7) | worst 12.8 | – |

Worst agent, other endpoints: login p95 15.9 ms, manifest p95 5.0 ms, submit p95
16.6 ms. Data tier: RDS CPU 13.8%, 80 connections, 321 write IOPS; Redis engine
2.6%; ALB peak 884 requests/s, target 5xx 0. Database check after the run: 4,236
submitted + 2,364 auto-submitted = 6,600 results, 0 sessions without a result.

Routing was exact. Each building server's log shows exactly its own candidates'
requests (A: 3,000 begins, B: 1,500, C: 2,100), and the standby server's CPU stayed
at 1.3% (health checks only). A probe before the run with header A, B, C and none
reached A, B, C and the standby server respectively.

Not tested, still to run before relying on Plan B:

| Check | How | Pass |
|---|---|---|
| failover | mid-run, stop building A's instance, then flip `failover={A=true}` | k6 `answers_lost` = 0 for agent A; errors only during the flip |
| replica isolation | export results and load the result portal during a stress run | primary CPU unchanged; `ReplicaLag` < 5 s |
| source-IP rules | one request from each real building | each reaches its own server |

## 8. Plan A or Plan B

| | Plan A, one server | Plan B, routed per building | Alternative: two identical servers, round robin |
|---|---|---|---|
| API servers for A + B + C at 3× (6,600) | 1 × `c7i.2xlarge` (8 vCPU); tested to 15,000 at 22.4% | 3 × `c7i.large` + `c7i.xlarge` standby (10 vCPU); tested at 23.2% max | 2 × `c7i.xlarge` (8 vCPU) [C] |
| API cost per hour [P] | $0.357 | 3 × $0.089 + $0.179 = $0.446, plus D and E | $0.357 |
| One server lost | everyone loses the API until restart | one building, until the failover flip | half the capacity, no outage; ALB health checks reroute by themselves |
| Per-building start times | no | yes | no |
| Operational parts | fewest | most: per-building rules, IPs, failover flips | few |
| Code changes beyond Plan A's fixes | none | admin read client (optional) | none |

The data tier (`db.m7g.large` + `cache.m7g.large` × 2, $0.807/hour) is the same in
all three. Both plans are measured to hold their load under 25% CPU, so pick on
operations, not capacity: Plan B if building isolation or staggered building start
times matter, Plan A plus a second identical server if the goal is capacity with
redundancy.
