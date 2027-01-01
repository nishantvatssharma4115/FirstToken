# Known limitations

What this project does not do, has not checked, or cannot claim.

## Never verified

- **One real model on one laptop, nothing else.** Qwen2.5-1.5B with llama.cpp on an Apple M3 with 8 GB. No other model, machine or runtime. The Ollama adapter has still only met a synthetic server.
- **The quality of the answers** was not judged.
- **One worker against four:** the study that separates the effect of the rule from the number of workers is not finished (8 runs each are missing).
- **The container has only run on GitHub's test machine**, which builds it, starts it and asks for its health. Nobody has used it for longer. `ops/compose.yaml` has never been started.
- **Prometheus and Grafana have never scraped or displayed this service.** The metrics text format is covered by tests.

## Limits of the evidence

- **The real study has few trials:** 8 under overload and at busy load, 4 in the other two conditions. Only the overload result is decided. Part of it ran on mains power, part on battery.
- **The prompts were written for the study**, half short and half long. Real traffic is messier. Each run starts with an empty queue.
- **Almost half of the answers in the study were cut at a token limit** that we had set, to keep the work the same for every rule.
- **The prompt cache was off.** With it on, the order of the requests changes the cost of reading.
- **The calibrated simulator predicts the direction of clear differences, not waiting times.** 4 of 14 means were more than 15% off, always too optimistic.
- **Simulated latencies come from assumed speeds**, not from hardware measurements. They support comparisons between scheduling rules on identical workloads. They do not predict the latency of a real deployment.
- **The Azure trace has no text**, only arrival times and token counts. No estimator here can learn from what a request says.
- **The test split is not pristine.** Earlier work on this project looked at it before this session. New choices were made on training and validation rows or on synthetic workloads.
- **One trace is one workload.** It covers coding requests over about an hour in November 2023. Another service could behave differently.

## Limits of the design

- **A cancelled request can hold its place for some seconds.** llama.cpp reads a prompt to the end before it notices. The place stays taken until then, so that the next request does not wait where nobody sees it.
- **Requests that arrive while the model loads** use up their retries quickly. If the model server comes back with fewer places, nothing lowers the number of workers. If the gateway is killed with SIGKILL, the model server stays.
- **One process, one machine.** The queue lives in memory. A restart loses waiting requests, though stored experiments survive.
- **No preemption of a live request.** Neither the synthetic worker nor Ollama can pause a generation and continue it later, so preemptive scheduling exists only in the simulator, and the gateway refuses it.
- **A model server with its own queue can undo the chosen order.** If Ollama accepts fewer requests at a time than the gateway sends, it queues the rest itself, out of sight of the scheduler.
- **Fair sharing between tenants needs to know the worker's speed.** The synthetic worker states it. For Ollama it is unknown, so a request that fails is charged for the text it produced, not for the time it held the model.
- **Refusing late requests needs a deadline and a known speed.** Only requests that state a deadline can be refused. For Ollama the speed is unknown, so a request is refused only once its deadline has passed.
- **A bypass limit is not a time limit.** It bounds how often a request is overtaken, not how long it waits.
- **No user accounts or encryption.** The gateway listens on this computer only by default and is not built to be exposed to a network.
