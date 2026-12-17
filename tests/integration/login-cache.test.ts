/**
 * login-cache.test.ts — the verified-password cache never lets a wrong password in.
 *
 * routes/exam.ts remembers successful argon2id checks keyed by
 * sha256(stored hash + password), so candidates sharing the common exam
 * password cost one argon2 run per process instead of one per login. This
 * proves the cache only short-cuts a password that already verified: after it
 * is warm, a wrong password for the same or another shared-hash candidate is
 * still rejected. Needs the exam's passwordRequired on (seed default).
 *
 * Run:  BASE_URL=http://localhost:4000 bun tests/integration/login-cache.test.ts
 */

import { api, EXAM_ID, eq, PARTICIPANT_PW, run } from "./_lib.ts";

const USERS = [process.env.CACHE_USER_A ?? "user693", process.env.CACHE_USER_B ?? "user694"];

const loginAs = (username: string, password: string) =>
  api("/auth/login", { body: { username, password, examId: EXAM_ID } });

await run("login-cache", async () => {
  const [a, b] = USERS;
  eq((await loginAs(a, PARTICIPANT_PW)).status, 200, "first correct login verifies (cache warm-up)");
  eq((await loginAs(a, PARTICIPANT_PW)).status, 200, "second correct login (cache hit)");
  eq((await loginAs(a, `${PARTICIPANT_PW}x`)).status, 401, "wrong password rejected after cache is warm");
  eq((await loginAs(b, PARTICIPANT_PW)).status, 200, "other candidate with the shared hash logs in");
  eq((await loginAs(b, "")).status, 401, "empty password rejected for the other candidate");
});
