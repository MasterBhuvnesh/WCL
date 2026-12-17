/**
 * scale.js — k6 load test that reproduces the real Electron client, at 5k–15k
 * concurrent candidates. Use this for capacity planning; exam-flow.js stays as
 * the quick functional load test.
 *
 * What one VU (= one candidate) does, matching app/client/src/renderer:
 *   1. POST /auth/login          at a random moment in [0, LOGIN_SPREAD_S]
 *   2. waits in the lobby until START_AT (the invigilator says "begin")
 *   3. POST /exam/begin, GET /exam/manifest   at START_AT + rand(BEGIN_SPREAD_S)
 *   4. until the deadline:
 *        POST /exam/heartbeat every 12 s            (HEARTBEAT_INTERVAL_MS)
 *        answer changes at ANSWERS_PER_MIN, each pushed 600 ms later
 *        through /exam/heartbeat with the unsynced answers
 *                                                   (ANSWER_PUSH_DEBOUNCE_MS)
 *   5. 1 - AUTO_FRACTION of VUs submit manually in the last quarter of the
 *      exam; the rest keep heartbeating until the server auto-submits them
 *      (26 Jul 2026: 186 of 526 = 35% were auto-submitted)
 *   6. GET /exam/result (retries while grading lags), POST /exam/feedback
 *   7. checks that the graded result holds every answer this VU sent
 *      (answers_lost must stay 0)
 *
 * The client never calls /exam/answer or /time, so neither does this script.
 *
 * Profiles (PROFILE=…), each overridable by the knobs below:
 *   smoke    10 VUs, everything spread              (proves the flow)
 *   target   5,000 VUs, logins over 10 min, begin over 60 s   (production target)
 *   stress   15,000 VUs, same spreads                (3x headroom)
 *   herd     15,000 VUs, all log in at once AND all begin in the same second
 *            (the worst case: everyone hits at t=0)
 *
 * Knobs (env):
 *   BASE_URL          API base URL                       default http://localhost:4000
 *   VUS               candidates on THIS load generator  profile default
 *   USER_OFFSET       first username index - 1           default 0
 *                     (distributed run: agent k gets USER_OFFSET = k * VUS)
 *   LOGIN_SPREAD_S    logins spread over this window     profile default
 *   START_AT          unix seconds when everyone begins  default test start + LOGIN_SPREAD_S + 15
 *                     (set the same value on every agent to synchronise them)
 *   BEGIN_SPREAD_S    begins spread over this window     profile default
 *   ANSWERS_PER_MIN   answer changes per candidate/min   default 1.5
 *   AUTO_FRACTION     share left to the server's auto-submit   default 0.35
 *   BUILDING          sends X-WCL-Building: <value>, for the routed plan's test rules
 *                     (docs/SCALE_ROUTED_MULTI_SERVER.md)      default unset
 *   EXAM_ID           default WCL-EXAM
 *   PARTICIPANT_PW    default wclrbu2026 (seed default)
 *
 * The exam length comes from the server (/exam/begin durationSeconds). For a
 * shorter run start the API with CLOCK_MULTIPLIER, e.g. 6 makes the hour 10 min;
 * the 12 s heartbeat cadence, and so the steady request rate, is unchanged.
 *
 * Prepare:  SEED_PARTICIPANTS=15000 bun run seed --fresh   (app/api)
 *           then open the exam in the admin panel.
 * Run:      k6 run -e PROFILE=smoke tests/load/scale.js
 *           k6 run -e PROFILE=target -e BASE_URL=https://api.example.com tests/load/scale.js
 * Results:  k6 run ... --summary-export=summary.json
 */

import http from "k6/http";
import exec from "k6/execution";
import { check, sleep } from "k6";
import { Counter, Rate, Trend } from "k6/metrics";

const PROFILES = {
  smoke: { vus: 10, loginSpread: 5, beginSpread: 5 },
  target: { vus: 5000, loginSpread: 600, beginSpread: 60 },
  stress: { vus: 15000, loginSpread: 600, beginSpread: 60 },
  herd: { vus: 15000, loginSpread: 0, beginSpread: 1 },
};
const PROFILE = PROFILES[__ENV.PROFILE] ? __ENV.PROFILE : "smoke";
const P = PROFILES[PROFILE];

const BASE_URL = (__ENV.BASE_URL || "http://localhost:4000").replace(/\/$/, "");
const EXAM_ID = __ENV.EXAM_ID || "WCL-EXAM";
const PASSWORD = __ENV.PARTICIPANT_PW || "wclrbu2026";
const VUS = Number(__ENV.VUS || P.vus);
const USER_OFFSET = Number(__ENV.USER_OFFSET || 0);
const LOGIN_SPREAD_S = Number(__ENV.LOGIN_SPREAD_S ?? P.loginSpread);
const BEGIN_SPREAD_S = Number(__ENV.BEGIN_SPREAD_S ?? P.beginSpread);
const ANSWERS_PER_MIN = Number(__ENV.ANSWERS_PER_MIN || 1.5);
const AUTO_FRACTION = Number(__ENV.AUTO_FRACTION ?? 0.35);
const BUILDING = __ENV.BUILDING || "";

// Client constants (app/client/src/renderer/src/lib/config.ts).
const HEARTBEAT_S = 12;
const PUSH_DEBOUNCE_S = 0.6;
// Stop answering this long before the deadline so no answer lands in the
// server's 10 s grace edge and skews answers_lost.
const ANSWER_CUTOFF_S = 15;

const errors = new Rate("errors"); // unexpected status, 429 excluded
const rateLimited = new Counter("rate_limited");
const answersLost = new Counter("answers_lost"); // sent and acked but missing from the result
const autoSubmitted = new Counter("auto_submitted");
const lobbyWaitTooShort = new Counter("lobby_overrun"); // login finished after START_AT
const flow = new Trend("flow_duration_ms", true);

// Generous ceiling: login spread + lobby + a 60 min exam + auto-submit + result.
const MAX_DURATION_S = LOGIN_SPREAD_S + 15 + BEGIN_SPREAD_S + 3600 + 300;

export const options = {
  scenarios: {
    [PROFILE]: {
      executor: "per-vu-iterations",
      vus: VUS,
      iterations: 1,
      maxDuration: `${MAX_DURATION_S}s`,
      exec: "candidate",
      gracefulStop: "60s",
    },
  },
  thresholds: {
    // Pass/fail targets. They are the SLO table in docs/SCALE_SINGLE_SERVER.md.
    "http_req_duration{name:heartbeat}": ["p(95)<300", "p(99)<800"],
    "http_req_duration{name:begin}": ["p(95)<500"],
    "http_req_duration{name:manifest}": ["p(95)<500"],
    "http_req_duration{name:submit}": ["p(95)<1000"],
    "http_req_duration{name:login}": ["p(95)<2000"],
    errors: ["rate<0.001"],
    answers_lost: ["count==0"],
    checks: ["rate>0.999"],
  },
};

function track(res, expected) {
  if (res.status === 429) {
    rateLimited.add(1);
    errors.add(false);
    return false;
  }
  const ok = res.status === expected;
  errors.add(!ok);
  return ok;
}

function call(method, path, name, token, body) {
  const params = { headers: { "Content-Type": "application/json" }, tags: { name } };
  if (token) params.headers.Authorization = `Bearer ${token}`;
  if (BUILDING) params.headers["X-WCL-Building"] = BUILDING;
  const payload = body === undefined ? null : JSON.stringify(body);
  return method === "GET"
    ? http.get(`${BASE_URL}${path}`, params)
    : http.post(`${BASE_URL}${path}`, payload ?? "{}", params);
}

// Same format as app/api/src/seed.ts: user001 .. user999, user1000 ...
function username() {
  return `user${String(USER_OFFSET + exec.vu.idInTest).padStart(3, "0")}`;
}

function sleepUntil(epochMs) {
  const s = (epochMs - Date.now()) / 1000;
  if (s > 0) sleep(s);
}

// Exponential gap between answer changes, mean 60 / ANSWERS_PER_MIN seconds,
// never shorter than the debounce (each change then gets its own push).
function nextAnswerGap() {
  const mean = 60 / ANSWERS_PER_MIN;
  return Math.max(PUSH_DEBOUNCE_S, -Math.log(1 - Math.random()) * mean);
}

export function candidate() {
  const user = username();
  const testStart = exec.scenario.startTime;
  const startAt = __ENV.START_AT
    ? Number(__ENV.START_AT) * 1000
    : testStart + (LOGIN_SPREAD_S + 15) * 1000;

  // 1. Login at a random point in the login window.
  sleepUntil(testStart + Math.random() * LOGIN_SPREAD_S * 1000);
  const t0 = Date.now();
  const login = call("POST", "/auth/login", "login", null, {
    username: user,
    password: PASSWORD,
    examId: EXAM_ID,
    deviceId: `k6-${user}`,
  });
  check(login, { "login 200": (r) => r.status === 200 });
  if (!track(login, 200)) return;
  const token = login.json("token");

  // 2. Lobby, then 3. begin + manifest.
  if (Date.now() > startAt) lobbyWaitTooShort.add(1);
  sleepUntil(startAt + Math.random() * BEGIN_SPREAD_S * 1000);
  const begin = call("POST", "/exam/begin", "begin", token);
  check(begin, { "begin 200": (r) => r.status === 200 });
  if (!track(begin, 200)) return;
  const deadlineMs = Date.parse(begin.json("deadlineAt"));
  const durationS = begin.json("durationSeconds");

  const man = call("GET", "/exam/manifest", "manifest", token);
  check(man, { "manifest 200": (r) => r.status === 200 });
  if (!track(man, 200)) return;
  const questions = man.json("questions") || [];
  if (questions.length === 0) return;

  // 4. Exam loop: two timers, like the client.
  const latest = {}; // questionId -> selectedOptionIds (what we expect graded)
  let unsynced = {}; // questionId -> answer not yet acked
  let seq = 0;
  let status = "in_progress";

  const auto = Math.random() < AUTO_FRACTION;
  const submitAt = auto
    ? Infinity
    : Date.now() + durationS * 1000 * (0.75 + Math.random() * 0.22);
  const answerStop = deadlineMs - ANSWER_CUTOFF_S * 1000;

  let nextBeat = Date.now() + HEARTBEAT_S * 1000;
  let nextAnswer = Date.now() + nextAnswerGap() * 1000;
  let pushAt = Infinity;

  const heartbeat = () => {
    const batch = Object.values(unsynced);
    const res = call("POST", "/exam/heartbeat", "heartbeat", token, { answers: batch });
    check(res, { "heartbeat 200": (r) => r.status === 200 });
    if (!track(res, 200)) return;
    for (const id of res.json("acked") || []) delete unsynced[id];
    status = res.json("status");
  };

  while (status === "in_progress") {
    const now = Date.now();
    if (now >= submitAt) break;
    // Auto-submit candidates wait for the server; give up a minute past the deadline.
    if (now > deadlineMs + 60_000) break;

    const due = Math.min(nextBeat, pushAt, nextAnswer < answerStop ? nextAnswer : Infinity, submitAt);
    sleepUntil(due);
    const t = Date.now();

    if (t >= nextAnswer && nextAnswer < answerStop) {
      const q = questions[Math.floor(Math.random() * questions.length)];
      const opt = q.options[Math.floor(Math.random() * q.options.length)];
      seq += 1;
      latest[q.questionId] = [opt.optionId];
      unsynced[q.questionId] = {
        questionId: q.questionId,
        selectedOptionIds: [opt.optionId],
        status: "answered",
        clientSeq: seq,
        answeredAt: new Date().toISOString(),
      };
      pushAt = t + PUSH_DEBOUNCE_S * 1000;
      nextAnswer = t + nextAnswerGap() * 1000;
    }
    if (t >= pushAt) {
      pushAt = Infinity;
      heartbeat();
    }
    if (t >= nextBeat && status === "in_progress") {
      heartbeat();
      nextBeat = Date.now() + HEARTBEAT_S * 1000;
    }
  }

  // 5. Submit (manual) or confirm the server auto-submitted us.
  if (status === "in_progress") {
    heartbeat(); // the client syncs before submitting
    const sub = call("POST", "/exam/submit", "submit", token);
    check(sub, { "submit 200": (r) => r.status === 200 });
    track(sub, 200);
  } else if (status === "auto_submitted") {
    autoSubmitted.add(1);
  }

  // 6. Result (grading can lag the status flip: 409 "Result not ready").
  let result = null;
  for (let i = 0; i < 10; i++) {
    const r = call("GET", "/exam/result", "result", token);
    if (r.status === 200) {
      result = r;
      break;
    }
    if (r.status !== 409) {
      track(r, 200);
      break;
    }
    sleep(1);
  }
  check(result, { "result 200": (r) => r !== null });
  if (result) {
    errors.add(false);
    // 7. Every answer we sent must be in the graded result.
    const graded = {};
    for (const q of result.json("questions") || []) graded[q.questionId] = q.selectedOptionIds;
    for (const id of Object.keys(latest)) {
      const got = graded[id] || [];
      if (got.length !== 1 || got[0] !== latest[id][0]) answersLost.add(1);
    }
  } else {
    errors.add(true);
  }

  const fb = call("POST", "/exam/feedback", "feedback", token, {
    platformRating: 5,
    infrastructureRating: 5,
  });
  track(fb, 200);

  flow.add(Date.now() - t0);
}
