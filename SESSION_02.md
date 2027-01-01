# Session 2: independent worker processes, routing, recovery

Started 1 January 2027, 22:35, in the worktree `FirstToken-session2`, branch `session-2`, from `fd01a9f`. Contract: [docs/FLEET.md](docs/FLEET.md). Reasons: [SESSION_02_DECISIONS.md](SESSION_02_DECISIONS.md).
Local work only. No push without the user's permission. Nothing here is merged into `main` before Session 1's measurements have ended and its baseline is verified.

**While `../FirstToken/.firsttoken/measuring` exists: write only. No tests, no servers, no browser, no node programs except `node --check`.**

## State

| Part | Designed | Written | Tested | Reviewed |
|---|---|---|---|---|
| Contract `docs/FLEET.md` | yes, version 2 | yes | | yes, 15 faults found and answered |
| `fleet/protocol.js`, `router.js`, `registry.js` | yes | | | |
| `fleet/store.js`, journal and restore in `queue.js` | yes | | | |
| `fleet/fleet.js`, `agent.js`, `worker.mjs` | yes | | | |
| `fleet/launcher.mjs`, `fleet/demos.mjs` | yes | yes, never run | | |
| Pages fleet and lab | yes | | | |
| Metrics, experiments | yes | | | |
| `docs/LEARN_DISTRIBUTED_SYSTEMS.md` | | | | |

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

## Next, for the integrator

1. Read the four reports, settle mismatches. Wire `gateway.js`, `serve.js --fleet`, `runtime/api-v1.js`, `runtime/metrics.js`.
2. After the measurements: Session 1 analysis and baseline first, then the tests here, smallest first.
