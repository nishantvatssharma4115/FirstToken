# Session 2: independent worker processes, routing, recovery

Started 1 January 2027, 22:35, in the worktree `FirstToken-session2`, branch `session-2`, from `fd01a9f`. Contract: [docs/FLEET.md](docs/FLEET.md). Reasons: [SESSION_02_DECISIONS.md](SESSION_02_DECISIONS.md).
Local work only. No push without the user's permission. Nothing here is merged into `main` before Session 1's measurements have ended and its baseline is verified.

**While `../FirstToken/.firsttoken/measuring` exists: write only. No tests, no servers, no browser, no node programs except `node --check`.**

## State

| Part | Designed | Written | Tested | Reviewed |
|---|---|---|---|---|
| Contract `docs/FLEET.md` | yes | yes | | in progress |
| `fleet/protocol.js`, `router.js`, `registry.js` | yes | | | |
| `fleet/store.js`, journal and restore in `queue.js` | yes | | | |
| `fleet/fleet.js`, `agent.js`, `worker.mjs` | yes | | | |
| `fleet/launcher.mjs`, lab, demonstrations | yes | | | |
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
