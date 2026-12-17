/**
 * calibrate.ts — measures what each API request COSTS, so server sizing is
 * arithmetic instead of guessing. Local only (it reads Docker cgroup counters).
 *
 * For every endpoint the real client calls it fires a fixed number of requests
 * and reports latency plus CPU-milliseconds per request spent in:
 *   - the API process        (process_cpu_seconds_total from GET /metrics)
 *   - the Postgres container (cgroup cpu.stat usage_usec)
 *   - the Redis container    (cgroup cpu.stat usage_usec)
 * CPU-ms per request does not depend on how fast the load generator is, which
 * is why it is the number the sizing docs are built on.
 *
 * Setup (see docs/SCALE_SINGLE_SERVER.md, "Calibration"):
 *   docker run -d --name wcl-calib-pg -e POSTGRES_USER=wcl -e POSTGRES_PASSWORD=wcl \
 *     -e POSTGRES_DB=wcl -p 5432:5432 postgres:16 -c max_connections=300
 *   docker run -d --name wcl-calib-redis -p 6379:6379 redis:7
 *   (app/api, with DATABASE_URL/REDIS_URL pointing at those containers)
 *   bun run db:migrate && SEED_PARTICIPANTS=6000 bun run seed --fresh
 *   METRICS_TOKEN=calib bun src/index.ts
 *   bun tests/load/calibrate.ts
 *
 * Each login sends a distinct X-Forwarded-For so the per-IP login fallback
 * bucket (300/min) models 6,000 separate machines instead of one.
 */

const BASE = process.env.BASE_URL ?? "http://localhost:4000";
const METRICS_TOKEN = process.env.METRICS_TOKEN ?? "calib";
const PASSWORD = process.env.PARTICIPANT_PW ?? "wclrbu2026";
const USERS = Number(process.env.USERS ?? 6000);
const PW_LOGINS = Number(process.env.PW_LOGINS ?? 600);
const PG = process.env.PG_CONTAINER ?? "wcl-calib-pg";
const REDIS = process.env.REDIS_CONTAINER ?? "wcl-calib-redis";

function cgroupCpuMs(container: string): number {
  const out = Bun.spawnSync(["docker", "exec", container, "cat", "/sys/fs/cgroup/cpu.stat"]);
  const m = out.stdout.toString().match(/usage_usec (\d+)/);
  return m ? Number(m[1]) / 1000 : NaN;
}

async function apiMetrics(): Promise<{ cpuMs: number; rssMb: number }> {
  const text = await (
    await fetch(`${BASE}/metrics`, { headers: { Authorization: `Bearer ${METRICS_TOKEN}` } })
  ).text();
  const num = (name: string) => Number(text.match(new RegExp(`^${name} ([0-9.e+-]+)`, "m"))?.[1]);
  return { cpuMs: num("process_cpu_seconds_total") * 1000, rssMb: num("process_resident_memory_bytes") / 1e6 };
}

function pct(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? NaN;
}

const rows: Record<string, unknown>[] = [];

/** Fire `n` requests with `concurrency` in flight; fn(i) returns the HTTP status. */
async function phase(name: string, n: number, concurrency: number, fn: (i: number) => Promise<number>) {
  const lat: number[] = [];
  const statuses: Record<number, number> = {};
  const api0 = await apiMetrics();
  const pg0 = cgroupCpuMs(PG);
  const rd0 = cgroupCpuMs(REDIS);
  const t0 = performance.now();
  let next = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < n) {
        const i = next++;
        const s = performance.now();
        const status = await fn(i).catch(() => 0);
        lat.push(performance.now() - s);
        statuses[status] = (statuses[status] ?? 0) + 1;
      }
    }),
  );
  const wallMs = performance.now() - t0;
  const api1 = await apiMetrics();
  const pg1 = cgroupCpuMs(PG);
  const rd1 = cgroupCpuMs(REDIS);
  lat.sort((a, b) => a - b);
  const row = {
    phase: name,
    requests: n,
    in_flight: concurrency,
    "req/s": +((n / wallMs) * 1000).toFixed(0),
    p50_ms: +pct(lat, 50).toFixed(1),
    p95_ms: +pct(lat, 95).toFixed(1),
    p99_ms: +pct(lat, 99).toFixed(1),
    api_cpu_ms: +((api1.cpuMs - api0.cpuMs) / n).toFixed(3),
    api_cores_busy: +((api1.cpuMs - api0.cpuMs) / wallMs).toFixed(2),
    pg_cpu_ms: +((pg1 - pg0) / n).toFixed(3),
    redis_cpu_ms: +((rd1 - rd0) / n).toFixed(3),
    api_rss_mb: +api1.rssMb.toFixed(0),
    statuses: JSON.stringify(statuses),
  };
  rows.push(row);
  console.log(JSON.stringify(row));
}

function psql(sql: string): void {
  Bun.spawnSync(["docker", "exec", PG, "psql", "-U", "wcl", "-d", "wcl", "-c", sql]);
}

const post = (path: string, token: string | null, body: unknown, ip?: string) =>
  fetch(`${BASE}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(ip ? { "X-Forwarded-For": ip } : {}),
    },
    body: JSON.stringify(body ?? {}),
  });
const get = (path: string, token: string) =>
  fetch(`${BASE}${path}`, { headers: { Authorization: `Bearer ${token}` } });

const user = (i: number) => `user${String(i + 1).padStart(3, "0")}`;
const ipOf = (i: number) => `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`;
const tokens: string[] = new Array(USERS);
const manifests: { questionId: string; options: { optionId: string }[] }[][] = new Array(USERS);

async function login(i: number): Promise<number> {
  const r = await post("/auth/login", null, { username: user(i), password: PASSWORD, examId: "WCL-EXAM", deviceId: `cal-${i}` }, ipOf(i));
  if (r.ok) tokens[i] = ((await r.json()) as { token: string }).token;
  else await r.arrayBuffer();
  return r.status;
}

psql("UPDATE exams SET password_required = true, is_open = true");
await phase("login (password on, argon2id)", PW_LOGINS, 32, (i) => login(i));
psql("UPDATE exams SET password_required = false");
await phase("login (password off)", USERS - PW_LOGINS, 100, (i) => login(i + PW_LOGINS));
psql("UPDATE exams SET password_required = true");

await phase("begin", USERS, 100, async (i) => {
  const r = await post("/exam/begin", tokens[i], {});
  await r.arrayBuffer();
  return r.status;
});
await phase("manifest", USERS, 100, async (i) => {
  const r = await get("/exam/manifest", tokens[i]);
  if (r.ok) manifests[i] = ((await r.json()) as { questions: typeof manifests[number] }).questions;
  else await r.arrayBuffer();
  return r.status;
});

const ROUNDS = 5;
await phase("heartbeat (no answers)", USERS * ROUNDS, 200, async (k) => {
  const r = await post("/exam/heartbeat", tokens[k % USERS], { answers: [] });
  await r.arrayBuffer();
  return r.status;
});
let seq = 0;
await phase("heartbeat (1 answer)", USERS * ROUNDS, 200, async (k) => {
  const i = k % USERS;
  const q = manifests[i][Math.floor(k / USERS)];
  const r = await post("/exam/heartbeat", tokens[i], {
    answers: [{ questionId: q.questionId, selectedOptionIds: [q.options[0].optionId], status: "answered", clientSeq: ++seq, answeredAt: new Date().toISOString() }],
  });
  await r.arrayBuffer();
  return r.status;
});

// Submit in slices: before the fix the results.json rewrite made later submits dearer.
// Capped: each submit rewrites the whole file, so 6,000 would take hours.
const SUBMITS = Number(process.env.SUBMITS ?? 1500);
const SLICE = Number(process.env.SUBMIT_SLICE ?? 250);
for (let s = 0; s < SUBMITS; s += SLICE) {
  await phase(`submit #${s + 1}-${s + SLICE}`, SLICE, 50, async (j) => {
    const r = await post("/exam/submit", tokens[s + j], {});
    await r.arrayBuffer();
    return r.status;
  });
}
await phase("result", SUBMITS, 100, async (i) => {
  const r = await get("/exam/result", tokens[i]);
  await r.arrayBuffer();
  return r.status;
});

console.log("\n--- summary ---");
console.table(rows);
