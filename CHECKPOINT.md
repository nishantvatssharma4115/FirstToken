# Checkpoint

State on 2 January 2027. All parts are integrated and tested. GitHub shows the state of 30 December, because nothing has been pushed since then.

**Real model:** `node serve.js --real`, explained in [docs/REAL_MODEL.md](docs/REAL_MODEL.md). **What Session 1 found:** [SESSION_01_FINAL_REPORT.md](SESSION_01_FINAL_REPORT.md).

**Worker fleet:** `node fleet/launcher.mjs`, explained in [docs/FLEET.md](docs/FLEET.md) and [docs/LEARN_DISTRIBUTED_SYSTEMS.md](docs/LEARN_DISTRIBUTED_SYSTEMS.md). **What Session 2 found:** [SESSION_02_FINAL_REPORT.md](SESSION_02_FINAL_REPORT.md).

**Check it:** `node ops/verify.mjs`. **Run it:** `node serve.js`, then open http://127.0.0.1:8787/app/.

**Restore point:** `.snapshots/baseline-2026-12-30-0706.tar.gz`, kept on the owner's computer, and the first commit in this repository.

| Area | Where | State |
|---|---|---|
| Twelve scheduling rules behind one interface | `scheduler/` | Done |
| Simulator with one request per worker, batching, faults, admission control | `sim/` | Done |
| Six experiments and their report | `research/` | Done, reproducible |
| Simulator compared with the live server | `validation/` | Done, synthetic worker only |
| Gateway: slots, retries, breaker, stored experiments, metrics, idempotency keys | `queue.js`, `gateway.js`, `runtime/` | Done |
| Real model with llama.cpp: adapter, hardware test, calibration, study, pages | `llama-worker.js`, `real/`, `research/REAL_MODEL.md` | Done, except for the side study with one worker |
| Worker fleet: one coordinator, several worker processes, leases, durable queue, launcher, failure lab | `fleet/`, `docs/FLEET.md` | Done on one computer with synthetic workers |
| Ollama adapter | `ollama-worker.js` | Tested against a synthetic server, never with a real model |
| Six estimators, release gate, registry, rollback | `ml/`, `mlops/` | Done. The constant stays, five challengers refused |
| Nine pages and the failure lab for the fleet | `web/app/` | Done |
| Container and CI | `Containerfile`, `.github/` | Built and started on GitHub |
| Prometheus, Grafana, compose file | `ops/` | Written, never started |

## Rules for whoever continues

- `engine.js`, `models.json`, `data/code.csv` and `results/benchmark.json` are frozen.
- After a change to `scheduler/`, `sim/` or `research/run.mjs`, run `node research/run.mjs` and `node research/report.mjs`. The verify command fails until you do.
- Measurements with the real model run alone: `real/run.mjs` takes `.firsttoken/measuring` as its lock. Do nothing heavy beside it, and do not edit the files that it loads.
- `docs/INTERFACES.md` is the contract between the parts. Name the unit of every number. Two defects came from a missing one.
- What to do next is in [ACTIVE_BACKLOG.md](ACTIVE_BACKLOG.md).
