# Scaling plan B: one API server per building, primary/replica database

Same goal as Plan A ([SCALE_SINGLE_SERVER.md](SCALE_SINGLE_SERVER.md)): 3,000
to 5,000 candidates in production, proven at 10,000 to 15,000, with **no component above 50% CPU**.
The difference is the shape. Each building's candidates are routed to that
building's own API server, all writes go to one primary database, and
non-exam reads go to a read replica.

All costs, tags ([M] measured, [D] from code, [C] calculated, [AWS] to measure)
and the load model are taken from Plan A, sections 2 to 4. Read those first. The
P0 code fixes (Plan A, section 3) apply here unchanged; without P0-1 no server
layout can finish a 5,000-candidate submit phase.

## 1. What routing does and does not buy

The API keeps **no state in process memory**. Sessions, deadlines, rate-limit
counters and the question bank live in Redis; answers and results live in
Postgres [D] (`services/exam.ts`, `redis.ts`). Any API process can therefore serve
any candidate, so routing by building:

- **adds isolation**: a crash, bad deploy or overload on building A's server
  affects building A's candidates only.
- **allows per-building schedules**: buildings can start minutes apart, which
  shrinks the begin herd (Plan A, section 4.5) to one building at a time.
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

## 4. Sizing

Per 1,000 candidates at the worst-case answer rate (3/min), from Plan A, section 4.3
(15,000 figures ÷ 15) [C]:

| Per 1,000 candidates | vCPU |
|---|---|
| API exam peak (begin window + steady) | 0.301 |
| API login window, password on, 10 min | 0.658 |
| API login window, P1-1 applied | 0.009 |
| Postgres exam peak | 0.099 |
| Redis exam peak (laptop core) | 0.045 |

Each building server also runs the log/metrics shipper (Alloy) only, budget
**0.25 vCPU**; Loki, Prometheus and Grafana move to the standby server.

### 4.1 Building servers [C]

`server need = max(login, exam peak) + 0.25`, kept ≤ 50% of the instance's vCPUs.
Buildings D and E were not given; add their rows the same way.

| Building | Candidates | Need with P1-1 | Instance, CPU % | Need without P1-1 | Instance, CPU % | Containers |
|---|---|---|---|---|---|---|
| A | 1,000 | 0.55 | `c7i.large` (2 vCPU), **28%** | 0.91 | `c7i.large`, 45% | 2 |
| B | 500 | 0.40 | `c7i.large`, **20%** | 0.58 | `c7i.large`, 29% | 2 |
| C | 700 | 0.46 | `c7i.large`, **23%** | 0.71 | `c7i.large`, 36% | 2 |
| A × 3 (stress) | 3,000 | 1.15 | `c7i.xlarge` (4 vCPU), **29%** | 2.22 | `c7i.2xlarge` (8 vCPU), 28% | 2 |
| B × 3 (stress) | 1,500 | 0.70 | `c7i.large`, **35%** | 1.24 | `c7i.xlarge`, 31% | 2 |
| C × 3 (stress) | 2,100 | 0.88 | `c7i.large`, **44%** | 1.63 | `c7i.xlarge`, 41% | 2 |

Containers per server = `ceil(exam peak / 0.5)`, at least 2 so one crashed
container does not empty the target group.

Choose the stress row as the deployed size if the load test is to prove 3×
headroom per building, which is the Plan B equivalent of Plan A's 15,000 run.

**Standby server**: it must absorb the largest building at stress, so **`c7i.xlarge`**
(1.15 vCPU need = 29%, with P1-1), plus Loki/Prometheus/Grafana (about 1 vCPU [AWS]).
At the default 2 to 3 containers it also serves admin traffic.

### 4.2 Data tier [C]

Total candidates decide this, not the layout. Same as Plan A:

| Total candidates | RDS primary | Peak RDS CPU | Redis | Peak Redis (laptop core) |
|---|---|---|---|---|
| 5,000 | `db.m7g.large`, Multi-AZ, gp3 50 GiB | 0.50 / 2 = 25% | `cache.m7g.large` primary + replica | 0.22 |
| 15,000 | `db.m7g.xlarge`, Multi-AZ, gp3 50 GiB | 1.49 / 4 = 37% | `cache.m7g.xlarge` primary + replica | 0.67, [AWS] see Plan A 4.4 |

Connections: (sum of containers) × `DB_POOL_MAX=10`. Six servers × 2 to 3 containers
= at most 180 connections against about 870 (`db.m7g.large`) or 1,700
(`db.m7g.xlarge`) `max_connections`.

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
`getBank`. Measured result: a manifest request costs **0.07 Postgres CPU-ms** and an
empty heartbeat **0.003** [M]. So the cache does the job the user's idea assigns to it.
The replica's job is to keep non-exam reads off the primary:

| Reader | Move to replica | Change |
|---|---|---|
| Hall-ticket portal (`app/hallticket/lib/candidates.ts`) | yes | point its `DATABASE_URL` at the replica endpoint: **no code change** |
| Result portal (`app/result/lib/results.ts`) | yes | same: **no code change** |
| Admin reports: results list, exports, leaderboard rebuild, integrity review | yes | code change: a second, read-only Drizzle client (`DATABASE_READ_URL`) used by admin `GET` routes in `routes/admin.ts` |
| Admin writes, every exam route | no | stays on the primary |

Replica sizing: `db.m7g.large`, single-AZ (it can be rebuilt from the primary).
Add an alarm on `ReplicaLag` > 5 s: the result portal reads from it right after results are published.

## 6. Terraform to apply after the AWS run passes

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
  # A = { instance_type = "c7i.xlarge", containers = 2, cidrs = ["a.a.a.a/32"], priority = 11 }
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
group, attached on ports 4001 to 4003 as in Plan A, section 8. Widen the
`backend_ec2` API ingress to `4001-4012`.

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

The primary's settings (`db.m7g.xlarge`, gp3, Multi-AZ) and the Redis replication
group are the same as Plan A, section 8. `backup_retention_period` must stay above
0 on the primary, or the replica cannot be created.

Each building server runs `docker-compose.backend.yml` reduced to `api` (with
`replicas: <containers>` and `ports: "4001-400N:4000"`), `watchtower` and
`alloy`. Point its Alloy at the standby server's Loki and Prometheus.

## 7. Test plan

The same `tests/load/scale.js`, one k6 agent per building, sending the building
header so the test rules route it:

```bash
START=$(( $(date +%s) + 1200 ))
# building A at 3x (3,000), B at 3x (1,500), C at 3x (2,100); disjoint user ranges
k6 run -e PROFILE=stress -e VUS=3000 -e USER_OFFSET=0    -e BUILDING=A -e START_AT=$START -e BASE_URL=https://api.rbuexam.in tests/load/scale.js --summary-export=A.json
k6 run -e PROFILE=stress -e VUS=1500 -e USER_OFFSET=3000 -e BUILDING=B -e START_AT=$START ... --summary-export=B.json
k6 run -e PROFILE=stress -e VUS=2100 -e USER_OFFSET=4500 -e BUILDING=C -e START_AT=$START ... --summary-export=C.json
```

Pass criteria: Plan A, section 6 thresholds, applied **per building server**
(EC2 and per-container CPU ≤ 50%) plus the shared data tier. Two more checks specific to Plan B:

| Check | How | Pass |
|---|---|---|
| routing is exact | ALB `RequestCount` per target group during the run | each building group receives only its agent's traffic |
| failover | mid-run, stop building A's instance, then flip `failover={A=true}` | k6 `answers_lost` = 0 for agent A; error spike limited to the flip window |
| replica isolation | run a results CSV export and result-portal load during the stress run | primary CPU unchanged; `ReplicaLag` < 5 s |

Results table: copy Plan A, section 9, with one row per building plus one for the data tier.

## 8. Plan A or Plan B

| | Plan A, one large server | Plan B, routed per building | Alternative: two identical servers, round robin |
|---|---|---|---|
| Servers for 15,000-equivalent | 1 × `c7i.4xlarge` (16 vCPU) | 3 building servers (2 + 2 + 4 vCPU at stress) + `c7i.xlarge` standby, about 12 vCPU plus D and E | 2 × `c7i.2xlarge` (16 vCPU total) |
| One server lost | everyone loses the API until restart | one building, until the failover flip | half the capacity, no outage; ALB health checks reroute alone |
| Per-building start times | no | yes | no |
| Operational parts | fewest | most: per-building rules, IPs, failover flips | few |
| Code changes beyond P0 | none | admin read client (optional) | none |

Both documents rest on the same measured costs. Pick on operations, not capacity:
Plan B if building isolation or staggered building start times matter, Plan A plus a
second identical server if the goal is simply capacity with redundancy.
