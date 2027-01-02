# Session 2: independent worker processes, routing, recovery

Started 1 January 2027, 22:35, in the worktree `FirstToken-session2`, branch `session-2`, from `fd01a9f`. Contract: [docs/FLEET.md](docs/FLEET.md). Reasons: [SESSION_02_DECISIONS.md](SESSION_02_DECISIONS.md).
No push without the user's permission. Nothing here was merged into `main` before Session 1's measurements had ended and its baseline was verified.

**While `../FirstToken/.firsttoken/measuring` exists: write only. No tests, no servers, no browser, no node programs except `node --check`.**

## Where it stands, 2 January 2027. Read this first

Done on one computer with synthetic workers, and measured. In `main`, pushed to GitHub on 2 January with the user's permission. Results: [SESSION_02_FINAL_REPORT.md](SESSION_02_FINAL_REPORT.md). The tables and the order of work further down are history.

Also checked on 2 January: two worker processes with the real model (`node fleet/real-check.mjs`), and both pages with the keyboard alone. Nothing of this session is left open. What comes next is in [ACTIVE_BACKLOG.md](ACTIVE_BACKLOG.md).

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
