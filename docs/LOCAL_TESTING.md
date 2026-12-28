# Running the platform locally for testing

All commands are for PowerShell and start from the repository root unless
stated otherwise.

| Service | Address |
|---|---|
| API | http://localhost:4000 |
| Admin panel | http://localhost:5000 |
| Hall-ticket portal | http://localhost:5001 |
| Result portal | http://localhost:5002 |
| Exam client | desktop window |
| PostgreSQL, Redis, Floci (S3 emulator) | ports 5432, 6379, 4566 |

## 1. Prerequisites

- Docker Desktop, running
- Bun 1.3 or newer
- Node.js 20.9 or newer

## 2. Point the terminal at local services

> **Warning.** An existing `app/api/.env` or `app/*/.env.local` may hold
> production addresses, and every app loads its file automatically. Running
> the seed, migrations, or cleanup scripts against them changes production
> data.

Variables set in the terminal take precedence over those files. Paste this
block into **every new terminal** before any other command in this guide:

```powershell
$env:DATABASE_URL = "postgres://wcl:wcl@localhost:5432/wcl"
$env:REDIS_URL = "redis://localhost:6379"
$env:PORT = "4000"
$env:CLOCK_MULTIPLIER = "1"
$env:JWT_SECRET = "local-only-secret"
$env:PARTICIPANT_PASSWORD = "wclrbu2026"
$env:EXAM_ID = "WCL-EXAM"
$env:METRICS_TOKEN = "local-dev-token"
$env:S3_ENDPOINT = "http://localhost:4566"
$env:S3_BUCKET = "wcl-images"
$env:S3_REGION = "us-east-1"
$env:S3_ACCESS_KEY_ID = "test"
$env:S3_SECRET_ACCESS_KEY = "test"
$env:S3_PUBLIC_URL = "http://localhost:4566/wcl-images"
$env:NEXT_PUBLIC_API_BASE = "http://localhost:4000"
$env:VITE_API_BASE = "http://localhost:4000"
```

Confirm the database target. The output must be `localhost:5432`:

```powershell
([uri]$env:DATABASE_URL).Authority -replace '.*@'
```

## 3. Start the database, cache, and image storage

```powershell
docker compose up -d --wait
curl.exe -X PUT http://localhost:4566/wcl-images
```

The second command creates the image bucket and is needed only once.

## 4. Prepare and start the API

```powershell
cd app/api
bun install
bun run db:migrate
bun run seed
bun run dev
```

In another terminal, check that it responds:

```powershell
curl.exe http://localhost:4000/health
```

The seed creates one open exam with 100 questions (60 served per candidate),
700 candidates with seats, and one administrator:

| Role | Sign-in | Secret |
|---|---|---|
| Candidate (client) | `user001` to `user700` | password `wclrbu2026` |
| Candidate (portals) | `user001` | date of birth `02/02/2005` |
| Candidate (portals) | `user002` | date of birth `03/03/2006` |
| Administrator | `admin@wcl.local` | password `adminpass` |

## 5. Start the other applications

Start only what the test requires. Use one terminal per application, with the
block from step 2 pasted in first.

| Application | Command |
|---|---|
| Admin panel | `cd app/admin; bun install; bun run dev` |
| Hall-ticket portal | `cd app/hallticket; bun install; bun run dev` |
| Result portal | `cd app/result; bun install; bun run dev` |
| Exam client | `cd app/client; bun install; bun run dev` |

The client opens in full-screen kiosk mode. Press **Ctrl+Shift+Alt+X** to
release the lockdown and open the developer tools. Press it again to restore
the lockdown.

## 6. Manual end-to-end test

1. Hall-ticket portal: sign in as `user001` with `02/02/2005` and check the
   ticket.
2. Exam client: sign in as `user001`, begin the exam, answer several
   questions, and submit. The score is displayed.
3. Admin panel: sign in and confirm that the session and result appear.
4. Admin panel: open **Exam & questions** and select **Publish results**.
5. Result portal: sign in as `user001` with `02/02/2005` and check the
   scorecard.

A candidate who has submitted cannot sign in to the exam again. Use another
candidate, or reset the session in the admin panel.

To shorten the exam, set `$env:CLOCK_MULTIPLIER = "60"` before starting the
API. One hour then lasts one minute.

## 7. Automated tests

### Integration tests

Two of the five tests need a ten-second exam. Start a second API in a new
terminal, after pasting the block from step 2:

```powershell
$env:PORT = "4600"
$env:CLOCK_MULTIPLIER = "360"
cd app/api
bun src/index.ts
```

Then, from the repository root in another terminal:

```powershell
$env:BASE_URL = "http://localhost:4000"
bun tests/integration/resume.test.ts
bun tests/integration/stale-write.test.ts
bun tests/integration/leaderboard.test.ts

$env:BASE_URL = "http://localhost:4600"
bun tests/integration/deadline.test.ts
bun tests/integration/offline-sync.test.ts
```

Each test prints `PASS` or `FAIL`. They reset their own candidates
(`user692` to `user698`) and can be repeated.

### Load smoke test

This runs ten simulated candidates (`user001` to `user010`) through k6 in
Docker:

```powershell
docker run --rm -v "${PWD}/tests/load:/scripts:ro" -e SCENARIO=smoke -e PARTICIPANT_PW=wclrbu2026 -e BASE_URL=http://host.docker.internal:4000 grafana/k6:1.0.0 run /scripts/exam-flow.js
```

`PARTICIPANT_PW` is required because the script's default does not match the
seed. The run submits those ten exams, so reset the data (step 8) before
repeating it. Larger runs are described in
[tests/README.md](../tests/README.md).

### Static checks

| Directory | Command |
|---|---|
| `app/api` | `bun run typecheck` |
| `app/admin`, `app/hallticket`, `app/result` | `bun run lint` |
| `app/client` | `bun run lint; bun run typecheck` |

## 8. Reset and stop

Reset to the original demo data. This deletes everything in the database that
`DATABASE_URL` points at, so repeat the check in step 2 first:

```powershell
cd app/api
bun run seed --fresh
```

Press **Ctrl+C** in each application terminal, then stop the containers from
the repository root:

```powershell
docker compose down
```

Data is kept for the next run. `docker compose down -v` also deletes the local
database and uploaded images.

## 9. Troubleshooting

| Symptom | Action |
|---|---|
| Address contains `amazonaws.com`, or Redis uses port 6380 | The terminal is using production settings. Stop, and paste the block from step 2. |
| Port already in use | Find the owner with `Get-NetTCPConnection -LocalPort 4000 -State Listen`. |
| `relation "exams" does not exist` | Run `bun run db:migrate`. |
| Seed reports that the exam already exists | Expected on later runs. Use `--fresh` only to reset. |
| Client login returns 409 | The exam was already submitted, or the session is bound to another device. Reset the session or release the device in the admin panel. |
| Login returns 429 | More than 10 attempts in one minute. Wait one minute. |
| Result portal reports that results are not published | Complete step 4 of section 6. |
| Image upload fails | Create the bucket (step 3). |
| Memory fills up with many `node` processes | Observed once with the hall-ticket development server; the cause is not known. Stop that server with Ctrl+C and start fewer applications at once. If it recurs, use `bun run build` followed by `bun run start` in that directory. |
