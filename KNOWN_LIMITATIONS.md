# Known limitations

What this project does not do, has not checked, or cannot claim.

## Never verified

- **No real language model has been contacted.** Ollama is not installed on the development machine. The adapter is tested over real sockets against a synthetic server that speaks the same streaming format. To check it with a real model, run `node testing/ollama-validate.mjs --model NAME`.
- **The container has only run on GitHub's test machine**, which builds it, starts it and asks for its health. Nobody has used it for longer. `ops/compose.yaml` has never been started.
- **Prometheus and Grafana have never scraped or displayed this service.** The metrics text format is covered by tests.

## Limits of the evidence

- **Simulated latencies come from assumed speeds**, not from hardware measurements. They support comparisons between scheduling rules on identical workloads. They do not predict the latency of a real deployment.
- **The Azure trace has no text**, only arrival times and token counts. No estimator here can learn from what a request says.
- **The test split is not pristine.** Earlier work on this project looked at it before this session. New choices were made on training and validation rows or on synthetic workloads.
- **One trace is one workload.** It covers coding requests over about an hour in November 2023. Another service could behave differently.

## Limits of the design

- **One process, one machine.** The queue lives in memory. A restart loses waiting requests, though stored experiments survive.
- **No preemption of a live request.** Neither the synthetic worker nor Ollama can pause a generation and continue it later, so preemptive scheduling exists only in the simulator, and the gateway refuses it.
- **A model server with its own queue can undo the chosen order.** If Ollama accepts fewer requests at a time than the gateway sends, it queues the rest itself, out of sight of the scheduler.
- **Fair sharing between tenants needs to know the worker's speed.** The synthetic worker states it. For Ollama it is unknown, so a request that fails is charged for the text it produced, not for the time it held the model.
- **Refusing late requests needs a deadline and a known speed.** Only requests that state a deadline can be refused. For Ollama the speed is unknown, so a request is refused only once its deadline has passed.
- **A bypass limit is not a time limit.** It bounds how often a request is overtaken, not how long it waits.
- **No user accounts or encryption.** The gateway listens on this computer only by default and is not built to be exposed to a network.
