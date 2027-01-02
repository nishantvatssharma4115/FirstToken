# FirstToken

A server that runs a language model can work on only a few requests at once. When people arrive in a burst, the rest wait. FirstToken decides who goes next, and measures what that choice costs everyone else. Serving short requests first helps many people and makes the ones with big requests wait much longer. This project makes that trade visible, tests twelve scheduling rules on identical requests, and refuses changes that only look like improvements.

![The overview page. Fourteen requests share one worker. In arrival order a long contract arrives second and blocks the worker, so only 1 of 14 people sees a first word within a second.](docs/images/overview.jpg)

*Overview, simulated. One long contract blocks everybody behind it. Choose another rule on the left and the same requests are answered in a different order.*

![The live queue page. It shows which request is next and why, what the worker is doing, and who is waiting.](docs/images/live-queue.jpg)

*Live queue, real timing with a synthetic worker. The board says who is next and why.*

## Start in 30 seconds

You need Node 22.13 or newer. There is nothing to install.

```sh
node serve.js
```

Open http://127.0.0.1:8787/app/. The server listens on this computer only. The answers are filler text from a synthetic worker. This way of starting runs no language model. [Running a real model](#running-a-real-model) shows the other way.

## What you can do

| Page | What it is for |
|---|---|
| **Overview** | See the problem in one figure, the main findings, and how much of it is real |
| **Live queue** | Send a request or a burst of ten. Watch who goes first and why. Change the rule and the number of workers |
| **Real model** | Send real prompts to a language model on this computer. Send the same set again under another rule. Needs `node serve.js --real` |
| **Policy lab** | Simulate the rules in your browser. Choose the traffic, the load, the workers and whether a worker serves one request or several at once |
| **Experiments** | Run the same requests under several rules with real clocks. Results are stored and can be repeated and exported |
| **Measured** | Read the stored measurements of the real model and of this machine |
| **Models** | See which output-length estimator is in use, which were refused, and the reasons |
| **Failure lab** | Crash, slow down or hang a worker, overload the queue, cancel a request, and watch the system recover |

## Running a real model

This is optional. You need llama.cpp and one model file on your computer. This project uses Qwen2.5-1.5B-Instruct, 4-bit, 1.12 GB. Nothing is downloaded for you. [docs/REAL_MODEL.md](docs/REAL_MODEL.md) gives the steps.

```sh
node serve.js --real
```

Then open http://127.0.0.1:8787/app/#/real. The program loads the model, starts the gateway and stops both on Ctrl-C. If the model cannot be used, it says why and stops. It never falls back to the synthetic worker.

What to expect, on an Apple M3 with 8 GB of memory at normal power:

| Measured at the model server | Value |
|---|---:|
| Loading, with the file probably already in the file cache | 0.6 to 1.6 s |
| Reading a prompt | about 824 tokens per second |
| Writing, one answer alone | about 75 tokens per second |
| Writing all together, 8 requests one at a time | 52 tokens per second |
| Writing all together, the same 8 requests four at a time | 110 tokens per second |

The last two rows count the whole workload, reading included. Source: `research/results/real-hardware.json`. Another machine or model gives other numbers.

[docs/LEARN_REAL_MODEL.md](docs/LEARN_REAL_MODEL.md) explains what changes with a real model. [real/PROTOCOL.md](real/PROTOCOL.md) says how the experiment was planned before the first comparison.

## Several worker processes

```
node fleet/launcher.mjs               three worker processes, page at http://127.0.0.1:8787/app/#/fleet
node fleet/launcher.mjs --demo all    three demonstrations that kill real processes and check what happens
```

One process, the coordinator, keeps the queue and decides. Separate worker processes do the work. Each one can be killed, frozen or cut off, on the page or in the demonstrations, and you can watch what happens to its request: it goes to another worker if no text was shown yet, and it fails with a clear reason if the person had already read a part. The waiting requests are stored, so they survive a crash of the coordinator.

With the real model: `node fleet/real-check.mjs` starts two worker processes in front of one model server, kills them one by one, and checks what happens.

The workers of the launcher are **synthetic**. They wait instead of computing, and everything runs on one computer. It shows how coordination and recovery work, not how fast more hardware would be. Contract: [docs/FLEET.md](docs/FLEET.md). Explained from the beginning: [docs/LEARN_DISTRIBUTED_SYSTEMS.md](docs/LEARN_DISTRIBUTED_SYSTEMS.md). Results: [SESSION_02_FINAL_REPORT.md](SESSION_02_FINAL_REPORT.md).

## Main findings

Square brackets hold 95% intervals. Findings 1 to 8 are simulated with assumed speeds. Finding 9 and the second half of finding 8 use real clocks and a synthetic worker. None of the nine uses a language model. The real model has its own results, which come first.

On the real model:

2,816 real requests, four levels of demand, an 8 GB Apple M3 and a model with 1.5 billion parameters. Intervals are over trials.

- **More demand than the machine can serve (1.3 times):** every rule brings the first word sooner than arrival order, which needs 8.0 s in the mean. Shortest first saves 2.6 s [1.1, 4.0], a credit for waiting 2.4 s [1.0, 3.9], a limit of three overtakes 1.8 s [0.5, 3.0].
- **Who pays:** with shortest first, the longest wait in a run grows by 17.0 s [9.5, 24.4]. With the limit of three, the longest wait is 16.1 s [7.3, 24.9] shorter than that, and 69% of the gain remains. For a small machine we would take the limit. A side study with 24 requests at once: the first text came after 40.0 s in arrival order with one place, 31.2 s with shortest first, 17.8 s with four places, and 12.5 s with both. So serving several at once helps more than the rule, and both together are best.
- **Busy (0.9), everybody at once, and light load:** undecided. The first has intervals that include zero, the second has uneven trials, and in the third there is almost nothing to reorder.
- **The simulator, calibrated on other prompts,** got the direction right in 10 of 10 clear cases, but 4 of 14 means were more than 15% off. That misses the accuracy written down beforehand.

- **Guessing the work from the prompt (Session 3, twice the demand the machine can serve):** not shown to help. First text changed by -4.9% [-12.6%, +2.7%] against the same rule without a guess, in 8 pairs of runs with 384 of the 1,536 requests of the study. The model is rejected and off by default. An answer limit that fits the task ordered requests better than the model did, with limits written by the author of the prompts and not yet measured in the scheduler. Report: [SESSION_03_FINAL_REPORT.md](SESSION_03_FINAL_REPORT.md), how it works: [docs/PREDICTION.md](docs/PREDICTION.md).

This agrees with finding 2 below in direction. It does not agree with finding 3, where the limit gives back almost all of the gain: how much a limit costs depends on the traffic. One laptop, one model, prompts written for the study. Everything else is in [research/REAL_MODEL.md](research/REAL_MODEL.md).

1. **Bursts cause the waiting, not the average load.** In the last 1,764 requests of the recorded traffic, four workers are busy only 18% of the time on average. Still, arrival order gives just 53% of the requests a first token within one second. The reason is timing: 83% of the seconds have no arrival at all, and the busiest second has 38.

2. **Shortest first helps many and harms the biggest.** On the same requests it raises the number on time from 933 to 1,279. For prompts of 4,096 tokens or more, the time within which 95% get a first token rises from 11.7 to 21.1 seconds.

3. **The default bypass limit of 3 protects big requests and gives back almost all of the gain.** The table shows how many workers each rule needs so that 90% of requests are on time, in four parts of the recording.

   | Part of the recording | Arrival order | Shortest prompt | Limit 3 | Limit 32 |
   |---|---:|---:|---:|---:|
   | Training, first third | 11 | 9 | 11 | 10 |
   | Training, second third | 17 | 10 | 16 | 15 |
   | Training, last third | 9 | 7 | 9 | 8 |
   | Validation | 8 | 6 | 8 | 6 |

4. **Waiting credit gains more than a small limit and costs less than shortest first.** With the rule `aging`, a request looks smaller the longer it waits. On other parts of the recording, played at double speed, it puts 13.8 [10.8, 17.1] points more requests on time than arrival order, and the 95% time of long prompts rises by 2.9 [2.4, 3.5] seconds. Shortest first gains 31.5 [27.0, 36.1] points and costs 7.0 [5.6, 8.3] seconds. A limit of 3 gains 2.6 [1.6, 3.6] points and costs 0.2 [0.1, 0.3] seconds.

5. **Output length is barely predictable from this data, and a perfect prediction would add little.** The recording has sizes and times but no text. The best model improves the average error by 0.05 tokens [0.02, 0.09] out of 18. A perfect predictor would add 0.86 points [0.62, 1.14] of requests on time under a limit of 3, and 4.68 points [3.37, 6.47] without a limit.

6. **A slightly better model was still refused.** The model `gbdt-v2` predicts a little better than the constant guess of 13 tokens. Its effect on requests on time is +0.08 points [−0.03, +0.18], so a gain is not shown. The constant stays in use. All five challengers were refused.

7. **Continuous batching changes the advice.** Real servers work on several requests at once. In the simulator, ordering by predicted work then loses most of its advantage over prompt length: 90 ms [56, 132] faster on average for chat-like requests, against 1,131 ms [876, 1,407] with one request per worker. Pausing a running request usually does not pay either, because the paused work must be read again. On chat-like requests it makes the average completion 2.7 seconds [2.1, 3.4] slower than arrival order.

8. **When there is more work than capacity, refusing beats reordering.** Dropping requests that can no longer be on time lifts arrival order from 9.2% [7.3, 11.3] to 86.7% [86.0, 87.4] on time. The price is that 13.3% of the requests get no answer. The live server can do this too, and there it was measured with real clocks: at 125% load arrival order went from 14% to 84% on time (77% to 90% over five runs), and the simulator had calculated 84%. Even big requests did better, 7% to 40%. It is off unless you ask for it, and it only touches requests that state a deadline.

9. **The simulator ranks the rules like the real server.** The live server ran three small workloads of 40 jobs. Both put the rules in the same order. After calibrating on arrival order only, the average error per request was 6 ms of 1,149 for arrival order, 6 ms of 919 for shortest first, and 25 ms of 1,028 with a limit of 3. The error grows when a near tie is decided differently, because everything after it moves. An earlier run had 134 ms for shortest first.

**A correction worth knowing.** An earlier version of the simulator told the rules how slowly one request writes under batching, not what a token costs the machine. That made prediction and pausing look worse, and waiting credit better, than they are. The author of the simulator found the error, fixed it, added a regression test and ran all six experiments again. Finding 7 uses the corrected results.

Sources: `results/benchmark.json` and `data/code.csv` (1, 2), `research/results/capacity.json` (3), `research/REPORT.md` and its data (4, 7, 8), `ml/REPORT.md` (5), `mlops/registry.json` (6), `research/results/drop-late.json` (8, measured), `research/results/sim-vs-measured.json` (9).

## How it fits together

```mermaid
flowchart LR
  page["Browser: web/app"] -->|"requests"| gateway["gateway.js and runtime/api-v1.js"]
  gateway -->|"server-sent events"| page
  gateway --> queue["queue.js: jobs, slots, retries, timeouts"]
  queue --> scheduler["scheduler/index.mjs: twelve rules"]
  queue --> mock["mock-worker.js: synthetic"]
  queue --> llama["llama-worker.js: real model"]
  llama --> server["llama-server: the model server, llama.cpp"]
  queue --> ollama["ollama-worker.js: optional, never run against a real Ollama"]
  gateway --> store[("SQLite: stored experiments")]
  queue --> fleet["fleet/: leases, routing, durable queue (only with --fleet)"]
  fleet --> workers["worker processes"]
  page -->|"policy lab"| sim["sim/: simulator"]
  sim --> scheduler
  research["research/: experiments"] --> sim
  real["real/: experiment on the real model"] -->|"HTTP"| gateway
  real -->|"calibrated speeds"| sim
  ml["ml/: estimators"] --> mlops["mlops/: checks, registry, rollback"]
  mlops -->|"champion"| queue
```

The live server, the simulator and the browser load the same scheduler file. A rule that is tested in the simulator is the rule that runs live. `docs/ARCHITECTURE.md` explains the main decisions.

## How the claims are checked

- **Same requests for every rule.** The research comparisons are paired, and their intervals come from resampling the paired differences.
- **Independent calculations.** The simulator reproduces the original engine exactly on the training and validation rows. It also agrees with textbook waiting-time formulas within 5%.
- **A real server.** Finding 9 compares the simulator with the live server.
- **A plan written first.** The experiment on the real model follows [real/PROTOCOL.md](real/PROTOCOL.md). What changed after the first comparison is listed there.
- **A frozen reference.** `node bench.js --check` recalculates the original study and compares it with `results/benchmark.json`. Never overwrite that file to make a difference go away.
- **Limits set in advance.** `mlops/policy.json` was written before any challenger was evaluated. Models are checked by fingerprint before they are used.
- **Test rows kept apart.** The research and the model checks do not read the last 1,764 rows. The estimator study scored them once, at the end. They are not untouched, because earlier work on this project had already used them.

## What is real

| Kind | What it covers |
|---|---|
| **Simulated, assumed speeds** | Findings 1 to 8, the policy lab and the research. The machine is assumed to read 12,000 tokens and write 100 tokens per second. Good for comparing rules, not for predicting a real machine |
| **Simulated, calibrated on this machine** | The same simulator with speeds fitted to the real model on one laptop. It is tested against measured times, and holds only for that model and machine |
| **Measured with a synthetic worker** | The live queue, the stored experiments and finding 9. Queueing, timing, cancelling and failures really happen. The answers are filler text |
| **Measured with a real model** | The Real model and Measured pages and `real/`. One small model, one laptop, real prompts and real answers. The quality of the answers was not studied |
| **Measured with several processes** | The worker fleet. Messages, stored state, crashes and clocks are real, the workers only wait |
| **Never verified** | Nothing has run on several computers. The Ollama adapter has not run against a real Ollama. Prometheus and Grafana have never been connected |
| **Checked on another machine** | GitHub runs the tests, the frozen benchmark and the model checks on Linux for every pushed change. No real model runs there. It also builds the container, starts it and waits for an answer |

[KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md) has the full list.

## Repository map

| Path | What it holds |
|---|---|
| `scheduler/` | The twelve scheduling rules in one file, used everywhere |
| `queue.js`, `gateway.js`, `serve.js`, `runtime/` | The live server: jobs, worker slots, retries, circuit breaker, API, metrics, storage, and the model in use |
| `mock-worker.js`, `llama-worker.js`, `ollama-worker.js` | The synthetic worker, the llama.cpp worker for a real model, and an optional adapter for Ollama |
| `runtime/llama-server.js` | Starts and stops the installed model server |
| `fleet/` | The coordinator's side of the worker fleet, the worker process, the launcher, the demonstrations and the measurements |
| `real/`, `workloads/` | The experiment on the real model, and its prompts |
| `sim/`, `research/`, `validation/` | The simulator, the experiments, and the comparison with the live server |
| `ml/`, `mlops/` | Estimators of the answer size, and their checks, registry, drift report and rollback |
| `advisor/` | Recommends a rule from the traffic it has seen |
| `web/app/` | The nine pages |
| `ops/` | Runbook, alerts, dashboard, and one command that checks everything |
| `engine.js`, `bench.js`, `train.py`, `models.json`, `results/`, `data/` | The original study, kept as a frozen reference |
| `test/`, `testing/` | Tests, and helpers for them |

## Commands

| Command | What it does |
|---|---|
| `node serve.js` | Start the server on 127.0.0.1:8787 |
| `node serve.js --real` | The same with a real model. See [docs/REAL_MODEL.md](docs/REAL_MODEL.md) |
| `node serve.js --health` | Ask a running server whether it is alive |
| `node serve.js --smoke` | Start on a free port, run a burst of ten, print the result, stop |
| `node fleet/launcher.mjs` | Start one coordinator and three synthetic worker processes. `--demo all` runs the demonstrations |
| `node fleet/measure.mjs routing` | Measure the fleet, see [fleet/PLAN.md](fleet/PLAN.md). Also `overhead`, `scaling`, `capacity`, `recovery`, `overload` |
| `node --test` | Run the tests |
| `node ops/verify.mjs` | Run every check and print a table. The last full result is in [VERIFIED_RESULTS.md](VERIFIED_RESULTS.md) |
| `node bench.js --check` | Recalculate the original study and compare |
| `node bench.js --gate simple` | Apply the original release rule. Exits with 1, because 3 of 12 conditions fail |
| `node research/run.mjs`, then `node research/report.mjs` | Repeat the research and write the report |
| `node research/run.mjs --check-fresh` | Check that the stored results still match the code |
| `node research/capacity.mjs` | Repeat finding 3 |
| `node validation/sim-vs-measured.mjs` | Repeat finding 9. Takes about 45 seconds |
| `node validation/drop-late.mjs` | Repeat the measured half of finding 8. Takes about 45 seconds |
| `node mlops/cli.mjs list` | Show the models. Run it without a command for help |
| `node build.js` | Build `FirstToken.html`, the original offline page |
| `node cap-sweep.js` | Compare bypass limits on the validation rows |

Settings are environment variables: `FIRSTTOKEN_PORT` (8787), `FIRSTTOKEN_POLICY` (`fifo`), `FIRSTTOKEN_CAP` (3), `FIRSTTOKEN_WORKERS` (1), `FIRSTTOKEN_MAX_QUEUE` (64), `FIRSTTOKEN_TIMEOUT_MS` (30000, or 120000 with `--real`), `FIRSTTOKEN_RETRIES` (2) and `FIRSTTOKEN_DB` (`.firsttoken/experiments.sqlite`, or `off`).

The settings of the model server are in [docs/REAL_MODEL.md](docs/REAL_MODEL.md). There is also an adapter for Ollama: `FIRSTTOKEN_WORKER=ollama FIRSTTOKEN_OLLAMA_MODEL=name node serve.js`. It has not been run against a real Ollama, so expect surprises.

| Problem | Fix |
|---|---|
| `EADDRINUSE` | The port is taken. Set `FIRSTTOKEN_PORT=8788` |
| 403 `bad_host` | Use `127.0.0.1` or `localhost` in the address |
| 429 `queue_full` | The queue is full. Wait, cancel something or raise `FIRSTTOKEN_MAX_QUEUE` |
| 409 `busy` | Settings change only while nothing runs. Cancel the jobs or reset the queue |

## The original offline study

This study came first and stays frozen as a reference. It replays the last 1,764 of 8,819 rows of a Microsoft Azure trace. The rows hold times and token counts only. Each simulated worker handles one request until it finishes. There is no batching, no caching and no network delay.

| Rule, four workers | First token within 1 s | Long prompt p95 | Most bypasses | Conditions passed |
|---|---:|---:|---:|---:|
| Arrival order | 933 | 11.72 s | 0 | Reference |
| Shortest input | 1,279 | 21.08 s | 215 | 0 of 12 |
| Shortest input, limit 3 | 964 | 11.77 s | 3 | 9 of 12 |
| Tree, limit 3 | 955 | 12.10 s | 3 | 8 of 12 |
| Neural network, limit 3 | 962 | 11.82 s | 3 | 6 of 12 |

Long prompts have at least 4,096 input tokens. There are 245. The p95 is the time within which 95% received a first token. A rule passes a condition when more requests are on time than in arrival order, and long-prompt p95, first-token p99 and completion p95 each rise by no more than 5%. The twelve conditions combine 2, 4, 6 and 8 workers with half, normal and double arrival speed. The thresholds are illustrative.

`train.py` fitted a median, a regression tree and a small neural network on rows in time order: 5,291 for training, 1,764 for validation, 1,764 for testing. The median, 13 tokens, won on validation. The mean absolute errors on the test rows are 20.09, 20.16 and 20.38 tokens. A constant guess gives the same order as sorting by prompt size. To repeat the training, use Python 3.13 with `requirements.txt` on a copy of the project, because the script replaces `models.json`.

## Learn more

- [LEARN.md](LEARN.md) teaches the whole system from the beginning. [docs/LEARN_REAL_MODEL.md](docs/LEARN_REAL_MODEL.md) is the sequel about a real model.
- [docs/INTERVIEW.md](docs/INTERVIEW.md) has questions and answers. [docs/DEMO.md](docs/DEMO.md) has the scripts for showing the project.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/SCHEDULING.md](docs/SCHEDULING.md) and [docs/INTERFACES.md](docs/INTERFACES.md) hold the design, the rules and the contracts.
- [research/REPORT.md](research/REPORT.md) and [ml/REPORT.md](ml/REPORT.md) hold the full results.
- [ops/RUNBOOK.md](ops/RUNBOOK.md) and [KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md) cover running it and what it cannot do.

## Data credit

Microsoft Azure [original CSV](https://github.com/Azure/AzurePublicDataset/blob/master/data/AzureLLMInferenceTrace_code.csv) and [dataset description](https://github.com/Azure/AzurePublicDataset/blob/master/AzureLLMInferenceDataset2023.md). Pratyush Patel, Esha Choukse, Chaojie Zhang, Aashaka Shah, Íñigo Goiri, Saeed Maleki and Ricardo Bianchini. "Splitwise: Efficient generative LLM inference using phase splitting." ISCA 2024. Data under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), provided as is. The original CSV was renamed code.csv. The offline page embeds a transformed subset. Models and replay measurements are derived separately. No endorsement implied.
