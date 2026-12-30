# Checkpoint

State on 30 December 2026. All parts are integrated, tested and on GitHub.

**Check it:** `node ops/verify.mjs`. **Run it:** `node serve.js`, then open http://127.0.0.1:8787/app/.

**Restore point:** `.snapshots/baseline-2026-12-30-0706.tar.gz`, kept on the owner's computer, and the first commit in this repository.

| Area | Where | State |
|---|---|---|
| Twelve scheduling rules behind one interface | `scheduler/` | Done |
| Simulator with one request per worker, batching, faults, admission control | `sim/` | Done |
| Six experiments and their report | `research/` | Done, reproducible |
| Simulator compared with the live server | `validation/` | Done, synthetic worker only |
| Gateway: slots, retries, breaker, stored experiments, metrics, idempotency keys | `queue.js`, `gateway.js`, `runtime/` | Done |
| Ollama adapter | `ollama-worker.js` | Tested against a synthetic server, never with a real model |
| Six estimators, release gate, registry, rollback | `ml/`, `mlops/` | Done. The constant stays, five challengers refused |
| Six pages | `web/app/` | Done |
| Container and CI | `Containerfile`, `.github/` | Built and started on GitHub |
| Prometheus, Grafana, compose file | `ops/` | Written, never started |

## Rules for whoever continues

- `engine.js`, `models.json`, `data/code.csv` and `results/benchmark.json` are frozen.
- After a change to `scheduler/`, `sim/` or `research/run.mjs`, run `node research/run.mjs` and `node research/report.mjs`. The verify command fails until you do.
- `docs/INTERFACES.md` is the contract between the parts. Name the unit of every number. Two defects came from a missing one.
- What to do next is in [ACTIVE_BACKLOG.md](ACTIVE_BACKLOG.md).
