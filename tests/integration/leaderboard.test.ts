/**
 * leaderboard.test.ts: rank by highest score, then least time taken.
 *
 * Three candidates submit; the admin score edit then fixes their scores, so the
 * result does not depend on the shuffled paper. SLOW and FAST tie on score.
 *
 * Run:  BASE_URL=http://localhost:4000 bun tests/integration/leaderboard.test.ts
 */

import { adminLogin, api, beginFresh, BASE_URL, check, eq, EXAM_ID, resetSession, run, sleep } from "./_lib.ts";

const [TOP, FAST, SLOW] = ["user692", "user693", "user694"];

await run("leaderboard", async () => {
  try {
    // Usernames alone would order FAST before SLOW, so SLOW also starts first.
    const slow = await beginFresh(SLOW);
    const top = await beginFresh(TOP);
    await sleep(2100);
    const fast = await beginFresh(FAST);
    for (const s of [fast, slow, top]) {
      eq((await api("/exam/submit", { method: "POST", token: s.token })).status, 200, "submitted");
    }

    const token = await adminLogin();
    // Above any real score, so all three land on the first page.
    for (const [s, finalScore] of [[top, 1000], [fast, 999], [slow, 999]] as const) {
      const r = await api(`/admin/results/${s.sessionId}`, { method: "PATCH", token, body: { finalScore } });
      eq(r.status, 200, `score set to ${finalScore}`);
    }

    const board = await api(`/admin/leaderboard?examId=${EXAM_ID}&limit=3`, { token });
    const e = board.json.entries as any[];
    eq(e.map((x) => [x.rank, x.username]), [[1, TOP], [2, FAST], [3, SLOW]], "score first, then least time");
    check(e[2].durationSeconds - e[1].durationSeconds >= 2, "tie decided by durationSeconds");
    check(Boolean(e[0].startedAt && e[0].submittedAt), "start and submit times present");

    const csv = await fetch(`${BASE_URL}/admin/export/leaderboard.csv?examId=${EXAM_ID}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const lines = (await csv.text()).split("\r\n");
    eq(lines[0], "Rank,Username,Name,Duration,Duration (sec),Score,Started at,Submitted at", "CSV header");
    check(/^2,user693,[^,]*,00:00:\d\d,\d+,999,/.test(lines[2]), "CSV follows the same order");
  } finally {
    // Remove the artificial scores.
    for (const u of [TOP, FAST, SLOW]) await resetSession(u);
  }
});
