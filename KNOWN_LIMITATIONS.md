# Known limitations

What this project does not do, has not checked, or cannot claim.

## Never verified

- **One real model on one laptop, nothing else.** Qwen2.5-1.5B with llama.cpp on an Apple M3 with 8 GB. No other model, machine or runtime. The Ollama adapter has still only met a synthetic server.
- **The quality of the answers** was not judged.
- **One place against four** was measured with 4 bursts of 24 requests. All runs with one place came first, so a slow change of the machine in between cannot be excluded.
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

## Limits of the prediction study

- **The prompts were written by language models for this study**, in 80 kinds of request. 40 kinds decide the test, and that is few: the interval is 16 points wide.
- **The true length of long answers is unknown.** 38 of 200 test answers were cut at 1,024 tokens. Only what was served up to the limit is compared.
- **The same author chose the "limit set by the app".** How well a limit alone works depends on how well real developers choose theirs.
- **One language model at temperature 0.** The predictor learned how this model answers. It says so and refuses others, but other temperatures are not checked.
- **8 trials find a true effect of 8% only about half of the time.** "Not shown" is not "no effect". Harm to long prompts of up to 23% against arrival order is not excluded.
- **The predictor's 80% interval is too narrow** where the answer limit does not help it: it held for 66% of those answers.
- **The forecast of the trials comes from the simulator**, which missed its own accuracy criterion in Session 1.

## Limits of the design

- **A cancelled request can hold its place for some seconds.** llama.cpp reads a prompt to the end before it notices. The place stays taken until then, so that the next request does not wait where nobody sees it.
- **Requests that arrive while the model loads** use up their retries quickly. If the model server comes back with fewer places, nothing lowers the number of workers. If the gateway is killed with SIGKILL, the model server stays.
- **One machine.** `node serve.js` is one process with its queue in memory: a restart loses waiting requests. `node serve.js --fleet` stores them, but only the coordinator and the workers on this computer take part.
- **A burst of more than 128 new connections** in the same instant is cut by macOS (`kern.ipc.somaxconn`), before the gateway sees it. Clients should keep connections open.
- **No preemption of a live request.** Neither the synthetic worker nor Ollama can pause a generation and continue it later, so preemptive scheduling exists only in the simulator, and the gateway refuses it.
- **A model server with its own queue can undo the chosen order.** If Ollama accepts fewer requests at a time than the gateway sends, it queues the rest itself, out of sight of the scheduler.
- **Fair sharing between tenants needs to know the worker's speed.** The synthetic worker states it. For Ollama it is unknown, so a request that fails is charged for the text it produced, not for the time it held the model.
- **Refusing late requests needs a deadline and a known speed.** Only requests that state a deadline can be refused. For Ollama the speed is unknown, so a request is refused only once its deadline has passed.
- **A bypass limit is not a time limit.** It bounds how often a request is overtaken, not how long it waits.
- **No user accounts or encryption.** The gateway listens on this computer only by default and is not built to be exposed to a network.

## Limits of the worker fleet

- **One coordinator.** When it is down, nothing is accepted and nothing runs. It is a single point of failure on purpose: several of them would need consensus.
- **Never tried on several computers.** All processes share one clock, one drive and one processor. Real networks lose and delay messages in ways that loopback does not. The listener refuses addresses that are not local, and the connections are not encrypted.
- **Synthetic workers wait, they do not compute.** More worker processes look faster only because waiting costs nothing. This says nothing about more graphics chips. With the real model, two worker processes were practically as fast as one (within 1%), because they share one model server.
- **A request may run twice.** A worker that is silent may still be computing when another one starts. Only one attempt can change the request, and text is never shown from both. This is not "exactly once".
- **An answer that had begun is not repeated.** If its worker dies, the request fails with `interrupted_after_output`, although another worker may be free.
- **Requests with a prompt do not survive a crash of the coordinator.** Prompts are never stored, so these requests end with `resubmit_required`.
- **Power cuts are not covered.** The store survives the death of the process. On macOS it does not ask the drive to empty its own cache (`fullfsync` is off, which would cost about 4 ms per write).
- **Just after a coordinator restart, a shared model server can get more work than its places**, until the old workers are back, at most one lease of 6 s.
- **A start that is confirmed too late can run twice for a moment.** The late one is stopped and cannot change the request.
- **A backend is known by host and port.** Two computers that both say 127.0.0.1 would share one budget. A llama worker states its model only when it registers.
- **If the launcher itself is killed with SIGKILL**, a worker that was frozen at that moment stays frozen, and the temporary folder stays.
- **No test notices if the last message is acknowledged before the end is stored.** The code stores first. Ten faults were planted on purpose and this is the only one that no test found.
