# Active backlog

Ranked by engineering value. An item moves to `DEVELOPMENT_LOG.md` when it is integrated and tested.

## In progress

| # | Item | Why it matters |
|---|---|---|
| 1 | Slot is freed while the worker is still running (timeout, cancel) | Real concurrency exceeds the configured limit. Reproduced: limit 1, observed 4 |
| 2 | `/compare` runs beside the live queue on the same worker | Exceeds the limit and contaminates the measurement |
| 3 | Mock output length depends on the global job id | The same demo gives different results each time |
| 4 | Interchangeable scheduling policies behind one interface | The same code runs live, in the simulator and in the browser |
| 5 | Simulator with continuous batching, faults, admission control | Tests whether conclusions survive a realistic server |
| 6 | Ollama adapter sends the user's prompt, with timeouts and token accounting | Today it sends a fixed placeholder |
| 7 | Estimator study with an oracle upper bound | Is output length predictable, and would it help? |
| 8 | Model registry with evaluation, rejection and rollback | A harmful model must be refused with evidence |
| 9 | New application: overview, live queue, lab, experiments, models, failures | Understand the problem in 60 seconds |
| 10 | Legacy `/live` page rebuilds its rows on every event | A tap can be lost while rows are replaced |

## Next

- Validate the simulator against timings measured from the real gateway with a synthetic worker.
- Independent review of the integrated system, then fix what it finds.
- README, LEARN.md, architecture and interview material, written from verified results only.
- Recommend a policy from observed workload characteristics, based on the research results.
