# Session 2: independent worker processes, routing, recovery

Started 1 January 2027, 22:35, in the worktree `FirstToken-session2`, branch `session-2`, from `fd01a9f`. Contract: [docs/FLEET.md](docs/FLEET.md). Reasons: [SESSION_02_DECISIONS.md](SESSION_02_DECISIONS.md).
Local work only. No push without the user's permission. Nothing here is merged into `main` before Session 1's measurements have ended and its baseline is verified.

**While `../FirstToken/.firsttoken/measuring` exists: write only. No tests, no servers, no browser, no node programs except `node --check`.**

## Where it stands, 2 January 2027, 00:50. Read this first

The fleet is merged into `main` (local only), runs, and is tested: 570 of 570 tests. Two independent code reviews are worked in. The tables and the order of work further down are history.

**Running or open, in this order:**

1. Six measurements were started at 00:47 in the background: `capacity`, `scaling`, `recovery`, `routing`, `overhead`, `overload`, about one hour. Each saves `research/results/fleet-NAME.json`. If one is missing: `node fleet/measure.mjs NAME --save`, with nothing heavy beside it. All six must come from the same code (`codeSha256`), or `research/fleet-report.mjs` must be told why not.
2. `node research/fleet-report.mjs` writes `research/FLEET.md`. It stops if one of its sentences is not true. Then correct the sentence, not the data. This program has never run on real results.
3. Fill every OPEN in `SESSION_02_FINAL_REPORT.md`, the three RESULT marks in `docs/LEARN_DISTRIBUTED_SYSTEMS.md` that these data answer, answer 30 in `docs/INTERVIEW.md`, and add the fleet to `VERIFIED_RESULTS.md` (still 346 tests there) and `ACTIVE_BACKLOG.md`.
4. `node ops/verify.mjs`, all 6 steps, then commit. No push without the user's permission.
5. With the charger connected: the side study of Session 1, steps in [SESSION_01.md](SESSION_01.md). Never at the same time as 1.
6. Not done: a real model in a worker process, the fleet pages with the keyboard alone.

## State

| Part | Designed | Written | Tested | Reviewed |
|---|---|---|---|---|
| Contract `docs/FLEET.md` | yes, version 2 | yes | | yes, 15 faults found and answered |
| `fleet/protocol.js`, `router.js`, `registry.js` | yes | yes | never run | by reading, repaired |
| `fleet/store.js`, journal and restore in `queue.js` | yes | yes | never run | by reading, repaired |
| `fleet/fleet.js`, `agent.js`, `worker.mjs`, `coordinator.js` | yes | yes | never run | by reading, repaired |
| `fleet/launcher.mjs`, `fleet/demos.mjs` | yes | yes | never run | by reading, repaired |
| Pages: `#/fleet`, `#/failures/fleet` | yes | yes | never run, never seen | |
| Metrics, experiments | yes | | | |
| `docs/LEARN_DISTRIBUTED_SYSTEMS.md` | yes | draft, 10 results missing | | |

## Order of work

```
contract -> review of the contract -> A protocol+router+registry ─┐
                                   -> B store + queue extensions  ├-> D fleet.js+agent+worker -> E failure tests ─┐
                                   -> C pages against the contract ┘         -> F launcher + demonstrations       ├-> review -> repairs -> merge
Session 1 measurements -> Session 1 analysis, baseline ───────────────────────────────────────────────────────────┘
```

Each file has one owner at a time. `queue.js` belongs to B, then to nobody but the integrator.

## Log

- 22:35 Session 1 main study healthy: 12 of 88 runs on disk. Worktree made. Contract version 1 written, sent to an independent reviewer before any code.
- 22:41 Review of version 1 came back with 15 faults. Version 2 written, failure suite of 25 scenarios fixed before the code.
- 22:42 Four builders at work, each with its own files: protocol/router/registry; store/queue/scheduler; fleet/agent/worker; pages.
- 22:44 Launcher and three demonstrations written by the integrator. Only the syntax has been checked.

- 22:59 Protocol, registry, router, store, queue, fleet, agent and worker written by three engineers and wired into `gateway.js`, `serve.js --fleet`, `runtime/api-v1.js`, `runtime/metrics.js`. About 150 KB of code and tests that have only passed `node --check`. Pages still in work.
- 23:05 Pages written. Independent review of the code by reading, and a draft of the learning chapter, started while the measurements go on.
- 23:13 Independent code review (reading only): 8 findings, all repaired in the text. The worst: a real fleet refused every real worker; an unconfirmed start kept its job for up to 30 s. The reviewer also found that no test used the launcher, the coordinator process or the API. `test/fleet-system.test.mjs` now does, for scenarios 17 to 23, 25, a real fleet on a fake model server, orphans and the three demonstrations. Not run yet.

## Next, for the integrator

1. After the measurements: Session 1 analysis and baseline in `../FirstToken` first.
2. Then here, in this order: `node --test test/scheduler-can.test.mjs test/fleet-store.test.mjs test/fleet-queue.test.mjs`; `test/fleet-protocol`, `-router`, `-registry`; `test/fleet-agent`; `test/fleet-processes`; `test/fleet-system`; the old suite; `node fleet/launcher.mjs --demo all`.
3. `scheduler/index.mjs` changed, so the fingerprint of the frozen research is stale: run it again and confirm that only the fingerprint differs.

## Known gaps to settle

- Just after a coordinator restart, a shared model server can get more work than its places until the old workers have registered again (at most one lease).
- A start that is confirmed later than 3 s can run twice for a moment. Fencing keeps the result single.
- A llama worker states its model only when it registers.
- A worker that is frozen while the launcher is killed with SIGKILL may stay stopped for ever: only the launcher would have woken it.
- A backend is known by host and port. Two machines that both say 127.0.0.1 would share one budget.
- `KNOWN_LIMITATIONS.md` must be brought up to date (real model, several processes).
- Not known yet: whether `performance.now()` advances while the Mac sleeps; what `synchronous=FULL` costs per request.
