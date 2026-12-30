# Active backlog

Open work, most valuable first. Finished work is in [DEVELOPMENT_LOG.md](DEVELOPMENT_LOG.md).

| # | Item | Why it matters |
|---|---|---|
| 1 | Run with a real Ollama model | Everything so far uses a synthetic worker or a simulator. `node testing/ollama-validate.mjs --model NAME` is ready. Needs Ollama and a model on the machine |
| 2 | Refuse requests that can no longer be on time, in the live gateway | The strongest result of the research, from 9% to 87% on time at 125% load, exists only in the simulator |
| 3 | Choose a better default than a bypass limit of 3 | It protects big requests but gives back almost all of the gain. `aging` and a limit of 32 look better. It needs a stated limit on harm, decided before the comparison |
| 4 | Measure the speed of a real worker while it serves | `edf`, `wfq` and `srpt` need token speeds. The synthetic worker states them. For Ollama the scheduler uses assumed ones |
| 5 | Start the compose file with Prometheus and Grafana | Alerts and dashboard were written against the documented metric names and never seen working |
| 6 | Independent review of what the first one did not reach | Ollama adapter, experiments under load, shutdown, advisor, drift report |
| 7 | `edf` estimates first tokens about 23 ms too early under batching | Small, and only in the simulator |
