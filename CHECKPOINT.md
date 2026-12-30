# Checkpoint

Session of 30 December 2026, started 07:05 IST. The earlier nine stages are finished and superseded by this session.

**Restore point:** `.snapshots/baseline-2026-12-30-0706.tar.gz` is the project exactly as it was before this session.

**Verified before any change:** `node --test` 106 of 106, `node bench.js --check` matches, `node bench.js --gate simple` exits 1 as documented.

## Done and tested by its own suite

| Area | Where | Evidence |
|---|---|---|
| Twelve scheduling policies behind one interface | `scheduler/` | `test/scheduler.test.mjs`, over 40,000 decisions match `engine.take` |
| Simulator: one request per worker, and continuous batching | `sim/` | `test/sim*.test.mjs` |
| Simulator checked against the real gateway with a synthetic worker | `validation/sim-vs-measured.mjs` | `research/results/sim-vs-measured.json` |
| What a rule is worth in workers | `research/capacity.mjs` | `research/results/capacity.json` |
| Ollama adapter with real prompts, timeouts, token accounting | `ollama-worker.js`, `testing/fake-ollama.mjs` | 42 tests against a synthetic server |
| Estimator study with an oracle bound | `ml/`, `ml/REPORT.md` | constant-v1 stays |
| Model registry and gates | `mlops/` | five challengers evaluated, none promoted |
| Hindsight advisor | `advisor/`, `web/app/components/advice.mjs` | `test/advisor.test.mjs` |
| Legacy `/live` page: rows kept, honest mode text | `web/live.*` | two regression tests that fail on the old code |
| Overview and live queue pages | `web/app/` | overview viewed in a browser |
| LEARN.md, docs/SCHEDULING.md, docs/ARCHITECTURE.md | | worked examples executed |

## In progress

Gateway v1 and reliability fixes (`gateway.js`, `queue.js`, `runtime/`), research experiments (`research/`), and the lab, experiments, models and failure pages.

## Then

1. Run every suite. 2. Try the app against the real gateway in a browser. 3. Independent review and fixes. 4. README, interview guide and scripts from verified numbers. 5. `node ops/verify.mjs`, then write VERIFIED_RESULTS.md.
