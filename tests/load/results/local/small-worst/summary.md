## small-worst

### k6 (3 agent(s))

| Metric | Value |
|---|---|
| Candidates (iterations) | 5,001 |
| HTTP requests | 344,604 |
| Mean request rate over the whole run, all agents | 231.8 req/s |
| HTTP failures (non-2xx/3xx) | 38,871 (11.2799%) |
| Script errors (unexpected status) | 12,135 |
| 429 rate-limited | 0 |
| Answers lost | 373 |
| Auto-submitted by server | 0 |
| Logged in after exam start | 0 |
| Checks failed | 9,165 of 312,588 |
| Thresholds crossed | answers_lost count==0, checks rate>0.999, errors rate<0.001, http_req_duration{name:heartbeat} p(95)<300, http_req_duration{name:heartbeat} p(99)<800, http_req_duration{name:submit} p(95)<1000 |

| Endpoint (ms) | med | p(95) | p(99) | max |
|---|---|---|---|---|
| login | 10.9 | 35.7 | 69.5 | 533.5 |
| begin | 9.9 | 28.4 | 53.4 | 146.3 |
| manifest | 3.2 | 9.3 | 17.9 | 52.2 |
| heartbeat | 16.4 | 24,425.4 | 58,733.8 | 100,059.2 |
| submit | 40,773.9 | 89,982.6 | 110,993.7 | 129,303.1 |

### Host CPU (5 s samples, % of all the host's vCPUs)

| Statistic | API host |
|---|---|
| Samples | 106 |
| Max | 83.5% |
| p99 | 74.8% |
| p95 | 51.6% |
| Mean while busy (>5%) | 31.4% |
| Samples above 50% | 6 |
| Busiest API container, max (100% = 1 vCPU) | 206% |

