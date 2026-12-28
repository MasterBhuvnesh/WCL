## smoke

### k6 (1 agent(s))

| Metric | Value |
|---|---|
| Candidates (iterations) | 10 |
| HTTP requests | 655 |
| Mean request rate over the whole run, all agents | 1.0 req/s |
| HTTP failures (non-2xx/3xx) | 0 (0.0000%) |
| Script errors (unexpected status) | 0 |
| 429 rate-limited | 0 |
| Answers lost | 0 |
| Auto-submitted by server | 5 |
| Logged in after exam start | 0 |
| Checks failed | 0 of 645 |
| Thresholds crossed | none |

| Endpoint (ms) | med | p(95) | p(99) | max |
|---|---|---|---|---|
| login | 313.3 | 373.8 | 379.1 | 380.4 |
| begin | 20.4 | 44.7 | 45.4 | 45.5 |
| manifest | 5.9 | 11.7 | 14.5 | 15.2 |
| heartbeat | 4.4 | 24.9 | 37.5 | 96.6 |
| submit | 38.9 | 48.5 | 50.0 | 50.4 |

### Host CPU (5 s samples, % of all the host's vCPUs)

| Statistic | API host |
|---|---|
| Samples | 81 |
| Max | 11.6% |
| p99 | 5.0% |
| p95 | 3.0% |
| Mean while busy (>5%) | 11.6% |
| Samples above 50% | 0 |
| Busiest API container, max (100% = 1 vCPU) | 7% |

