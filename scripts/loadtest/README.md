# User-local load rig

Runs user-local helpers against a scratch dashboard with injected faults and load, and prints pass or fail per acceptance line of the robustness plan (section 4). It needs no external service and makes no Claude call.

## Run

```sh
node scripts/loadtest/run.mjs smoke                 # 2 helpers, 20 calls, faults on; about 1 minute
node scripts/loadtest/run.mjs 1                     # one scenario: 1 to 7
node scripts/loadtest/run.mjs all                   # 1-5 side by side, then 6 and 7 each alone in its own process
```

Options: `--dir <work dir>` (default a new directory under the system temp dir; mode 0700), `--db <path>` (copy of a production-like database, taken with `VACUUM INTO`; the source is opened read-only), `--time-scale S` (0.01 to 1, default 0.1, see below), `--time-factor F` (multiplies the fake harness delays, on top of the scale), `--users N`, `--parallel K`, `--calls M`, `--max-minutes N`, `--sequential` (with `all`). Exit code 1 when a line fails.

`RIG_DASH_PROF=<dir>` in the environment writes a CPU profile of each scratch dashboard there (`--cpu-prof`).

Requirements: Node 24, `bwrap` (the helper's own sandbox check), and the repository's dependencies. Run it from the repository root.

## Parts

| File | Role |
|---|---|
| `proxy.mjs` | Fault-injection HTTP proxy between helpers and dashboard. Rates of 502, connection reset, 429 with `Retry-After`, added latency, and a "down" switch that closes the listener. Faults are "before" (the dashboard never sees the request) or "after" (the dashboard acted, the helper never learns). Runtime control on a second port: `GET /state`, `POST /set {rate502, rateReset, rate429, retryAfter, latMin, latMax, afterShare}`, `POST /down?s=N`, `POST /up`. Logs one JSON line per request with the dashboard's own time (`upMs`). Also runs standalone. |
| `fake-harness.mjs` | The `claude` stand-in. Reads a `RIG {nonce, delayMs, ledger}` line from the prompt, reports `start` and `answered` per nonce to the rig's ledger, sleeps, answers in stream-json. The helper bind-mounts it into its sandbox. |
| `preload.mjs` | Loaded into each helper (`NODE_OPTIONS=--import`). Answers the plan-usage endpoint locally and blocks every other non-loopback request. |
| `rig.mjs` | The instance: scratch dashboard (`AUTOCRAFT_DEV_AUTH=1`, own database and home), users and Task Runner credentials, Task Runners (`worker/autocraft.mjs work`, each user's Max calls at once set to K, each in its own process group at nice 15 so the dashboard gets the CPU first, as it would with runners on users' machines, own config and cache), the ledger, and the call driver. |
| `report.mjs` | Collects the numbers and evaluates the acceptance lines. |
| `run.mjs` | Scenarios and the command line. |

## How it models production

- The driver is the job process: it queues calls with `enqueueCall` (so the queue class, order and columns are the real ones) and, every 3 seconds, does what a polling caller does (`seen_at` for open calls, `expireLeases`). It queues a follow-up turn for finished Opus calls that kept their session.
- Write permission comes from `repo_permissions` rows the rig refreshes every 15 seconds: helpers claim without a dashboard session, as the plan's permission track intends.
- Call mix: Opus-like `review.opus` and `premerge.opus` (60-300 s and 60-200 s), Sonnet-like `referee.sonnet` (20-90 s), Haiku-like classify, priority and dupes calls (5-20 s), and lint-like `lint.reference.haiku` calls (2-8 s). All delays are multiplied by the time factor. The time scale (`AUTOCRAFT_REMOTE_TIME_SCALE`, test only, see docs/operations.md) compresses the lease and heartbeat windows, the helpers' timings and the rig's own timings (driver ticks, permission refresh, fault times, the outage and freeze lengths, the idle-helper threshold); the fake harness delays are multiplied by it as well. The gating wait limit scales too (60 s times the scale, at least 5 s). The dashboard and every helper get the variable in their environment, and the driver sets it for itself. Dashboard latency limits are not scaled, so a scaled run loads the dashboard harder than production does. Durations in the report are real seconds; the scenario lines name the scale. Scenario tables below give production-scale times; `--time-scale 1` runs them as written (about 25 minutes for `all`).
- Lint calls and follow-up turns count as gating calls.

## Scenarios and acceptance lines

| # | Scenario | Lines checked |
|---|---|---|
| 1 | 10% 502, 5% resets, 2% 429 (`Retry-After` 2 s), 0-3 s latency | no finished reply lost |
| 2 | Dashboard restarted mid-call, then stopped for 5 minutes | no reply lost; no cool-off |
| 3 | One helper (with its harnesses) frozen with SIGSTOP for 3 minutes, then resumed | no reply lost; no reply accepted from a requeued lease (the frozen helper's calls run again elsewhere, as they must; its late replies are refused) |
| 4 | One helper killed with SIGKILL mid-call, restarted 20 s later | no reply lost |
| 5 | One helper whose harness always fails (5 slots and the fast lane, so it fails 5 calls in a row before the queue drains) | only that helper cooled off; the others finish every call |
| 6 | 50 helpers x 4 slots against 300 mixed calls queued over 25 s, at time scale 0.5 (claim, heartbeat and status intervals about twice production's rate) with harness delays cut to 10% | dashboard p99 under 200 ms, no request over 5 s, no SQLite busy lines, gating p95 wait under 60 s |
| 7 | 20 long-polling runners (protocol 4 claimers in the run process with `wait: 25`; a lease is submitted at once, no harness), 60 calls arriving at random over 120 s, the dashboard restarted at 60 s; time scale 0.25 | pickup p95 under 2 s (scaled); empty claims per minute below polling's (every slot every 15 s); claims held when the dashboard stopped are all answered with an empty reply, none reset |

Every scenario also checks that no helper sat idle for over 90 seconds with calls queued without a reason visible to the user (a cool-off, a readiness other than `ready`, a last error, or a helper that is not running).

Definitions: a lost reply is a call the fake harness answered (ledger) whose call row did not end `done`. Duplicate runs are calls with more than one harness start. A reply accepted from a requeued lease is a call two of whose leases ended `submitted` in the helpers' logs. Latency is the dashboard's time per request as the proxy sees it, excluding injected delay, faults and a held claim's wait (`X-Held-Ms`). SQLite busy errors are lines in the dashboard log matching `SQLITE_BUSY` or `database is locked`. Queue wait is the call's `queued_ms`.

## Output

The report prints at the end; each scenario directory also holds `report.json`, `proxy.jsonl`, `dashboard.log`, and `helpers/hN/helper.log`.

## Known limits

- A scaled run multiplies the helpers' claim rate by 1 / scale. Scenario 6 therefore runs at its own scale, 0.5, unless `--time-scale` is given; `all` runs it in a separate process, since the driver's server modules read the scale once per process.

- The "idle helper has a reason" line reads the helper status table: a helper that is ready, holds no lease and reports no last error while calls wait counts as idle without a reason.
- The helpers run their fast lane, but no line checks it, nor the per-user call limit.
