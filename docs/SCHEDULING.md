# Scheduling policies

Every policy here is implemented in `scheduler/index.mjs`. The rules below are taken from that file. `LEARN.md` explains the ideas from the beginning. This page is the reference.

The live queue, `queue.js`, and the simulator, `sim/index.mjs`, load that same file. The live queue refuses `srpt`, because no worker in this project can pause.

## Shared rules

- **Work** is the predicted time to serve a request: prompt tokens / 12,000 per second plus predicted output tokens / 100 per second. These rates are assumptions and can be set. With a real model, the live queue uses the speeds from the calibration of that model file, or from `FIRSTTOKEN_LLAMA_RATES`. Without either, the assumed ones stay. The examples below use the assumed ones. A request without a prediction counts as 100 output tokens by default.
- A request is **overtaken** when a later arrival is served first. The scheduler counts this in `passed`.
- **Ties** go to the older request.
- **No policy reads the true output size.** Only the simulator and the worker know it.
- **No policy pauses a running request in the live server.** A started request keeps its worker until it stops.
- **Cost of a decision:** one walk along the waiting requests. That is small for queues of the sizes used here.

The first examples share this queue. One worker becomes free after all four have arrived.

| Request | Prompt tokens | Predicted output | Reading | Work |
|---|---:|---:|---:|---:|
| A (oldest) | 6,000 | 100 | 500 ms | 1,500 ms |
| B | 600 | 60 | 50 ms | 650 ms |
| C | 1,200 | 10 | 100 ms | 200 ms |
| D (newest) | 2,400 | 20 | 200 ms | 400 ms |

## Overview

| Policy | Order | Guarantee against starvation | Needs |
|---|---|---|---|
| `fifo` | Oldest first | Never overtaken | Nothing |
| `short` | Shortest prompt | None | Prompt size |
| `simple` | Shortest prompt, limited | Overtaken at most `cap` times | Prompt size |
| `sjf` | Least work | None | Prediction |
| `guarded` | Least work, limited | Overtaken at most `cap` times | Prediction |
| `robust` | Least cautious work, limited | Overtaken at most `cap` times | Prediction with a range |
| `aging` | Least work minus waiting credit | Overtaken only by arrivals within a fixed time | Prediction, optional |
| `priority` | Most urgent class | Overtaken only by arrivals within a fixed time | Class |
| `edf` | Soonest deadline that can be met | Late requests get a fixed share of turns | Deadline |
| `wfq` | Tenant that used the least | Each tenant gets its share | Tenant, prediction |
| `adaptive` | Arrival order, or `guarded` when busy | Overtaken at most `cap` times | Prediction |
| `srpt` | Least remaining work, with pausing | None | Prediction, pausing |

No guarantee in this table is a promise about seconds of waiting. That also depends on how long the requests ahead take.

## Arrival order (`fifo`)

**Idea.** Serve requests in the order they came.

**Rule.** Take the oldest.

**Example.** A, B, C, D.

**Wins** when the queue is short or all requests are about the same size. **Fails** when a big request comes first and everybody behind it waits. **Costs** nothing and needs no information.

## Shortest prompt (`short`)

**Idea.** Quick reads go first.

**Rule.** Take the request with the fewest prompt tokens. There is no limit on overtaking.

**Example.** B, C, D, A.

**Wins** when reading is most of the work. **Fails** when short prompts keep coming: a long one can wait for ever. It also cannot see that B will write a long answer. **Costs** the people with long prompts. In the recorded study one request was overtaken 215 times.

## Shortest prompt with a limit (`simple`)

**Idea.** Quick reads go first, but nobody is overtaken too often.

**Rule.** Walk from the oldest to the newest and remember the shortest prompt. Stop at the first request that has been overtaken `cap` times. It can still be chosen, but nothing behind it can. `cap` is 3 by default. With 0 this is arrival order.

**Example with `cap` 1.** B goes first and overtakes A. A is now at its limit, so A follows. Then C, D. The order is B, A, C, D.

**Wins** when you want part of the gain and a firm promise, without predictions. **Fails** in a deep queue: most requests reach the limit, and the order becomes arrival order. **Costs** most of the gain of `short`. In the recorded study with four workers, 964 requests were on time, against 933 in arrival order and 1,279 without a limit.

**Guarantee.** If `m` requests are waiting when yours arrives, at most `m + cap` start before it.

## Least predicted work (`sjf`)

**Idea.** The smallest total job goes first.

**Rule.** Take the request with the least work. There is no limit on overtaking.

**Example.** C, D, B, A. Compare `short`: B drops back because its answer is expected to be long.

**Wins** when predictions are good. For known sizes, one worker, everybody already waiting and no pausing, no other order has a lower average wait. **Fails** under steady load, where big requests starve, and when a wrong "this is short" blocks a worker. **Costs** a prediction for each request. If the estimator says the same number for everybody, the order is the same as `short`.

## Least predicted work with a limit (`guarded`)

**Idea.** `sjf` with the promise of `simple`.

**Rule.** The same walk as `simple`, ranked by work.

**Example with `cap` 1.** C goes first and overtakes A and B. Both are at the limit, so A and B follow, then D. The order is C, A, B, D.

**Wins** when sizes vary, predictions help and long requests need protection. **Fails** in a deep queue, like `simple`. **Costs** a prediction. The guarantee is the same as for `simple`, and it holds even if every prediction is wrong.

## Cautious prediction with a limit (`robust`)

**Idea.** Treat a request that might be long as longer than its best guess.

**Rule.** Plan the output as prediction + `caution` × (upper estimate − prediction). `caution` is 0.5 by default. Then apply the rule of `guarded`. Without a range, the prediction is used as it is.

**Example.** The upper estimate for C is 200 tokens, and the others are certain. C is planned as 10 + 0.5 × 190 = 105 tokens, or 1,150 ms of work. The order becomes D, B, C, A instead of C, D, B, A.

**Wins** when some requests are much harder to predict than others. **Fails** to change anything when all ranges are missing or equally wide. **Costs** an estimator with honest ranges. The guarantee is the same as for `simple`.

## Size with waiting credit (`aging`)

**Idea.** Waiting makes a request look smaller.

**Rule.** Score = work − `credit` × time waited. The lowest goes first. `credit` is 0.1, so each second of waiting takes off 100 ms. Set `usePrediction` to 0 to count only the prompt.

**Example.** A has 1,500 ms of work. A small request of 150 ms arrives 10 seconds later. The score of A is 1,500 − 1,000 = 500, so the small one goes first. If it arrives 14 seconds later, the score of A is 100, and A goes first.

**Wins** when you want a time limit on overtaking and not a count. **Fails** when the credit is badly set: too high gives arrival order, too low gives no useful protection. **Costs** one setting that needs tuning.

**Guarantee.** A request with work S can be overtaken only by requests that arrive less than S / `credit` after it. For A that is 15 seconds. The number of bypasses in that time has no limit.

## Priority classes (`priority`)

**Idea.** Urgent work goes first, and waiting makes work more urgent.

**Rule.** Class 0 is the most urgent. After every `promoteMs` of waiting, 5 seconds by default, a request moves up one class. The lowest class number goes first, and the oldest within a class.

**Example.** P has class 2 and arrives at 0 s. Q has class 1 and arrives at 1 s. R has class 0 and arrives at 9 s. At 9.5 s, Q has moved up to class 0 and is older than R. P has reached class 1. The order is Q, R, P.

**Wins** when some requests really are more urgent. **Fails** when everybody claims class 0, which gives arrival order. It ignores size. **Costs** somebody who decides who may use which class.

**Guarantee.** A request of class p can be overtaken only by requests that arrive less than p × `promoteMs` after it.

## Earliest deadline (`edf`)

**Idea.** Serve the request whose time is running out, if it can still be saved.

**Rule.** The deadline is for the first token. Without one, it is `targetMs` (1 second) after arrival. A request is late when even an immediate start would miss its deadline. Requests that are not late go first, soonest deadline first. While both kinds wait, one late request, the oldest, gets a turn after every `lateEvery` (4) others.

**Example.** X needs 110 ms to its first token and has 50 ms left, so it is late. Y needs 60 ms and has 300 ms left. Z needs 60 ms and has 200 ms left. The order is Z, Y, X. The textbook version would serve X first, for nothing.

**Wins** when deadlines differ and most can be met. **Fails** when everybody has the same limit, which is close to arrival order. One long answer can still make others late. **Costs** a deadline for each request.

**Guarantee.** No promise to meet a deadline. A late request with m older ones waiting is served within (m + 1) × (`lateEvery` + 1) turns.

## Fair share by tenant (`wfq`)

**Idea.** Share the worker time between customers, not between requests.

**Rule.** Each tenant has an account of the time it has used, divided by its weight. The lowest account goes next, with its oldest request. A request is charged its predicted work when it starts, and corrected when the real size is known. A tenant that was idle does not save up unused time. This is start-time fair queuing.

**Example.** Tenant T sends three requests of 200 ms. Just after that, tenant U sends one. The order is T, U, T, T. In arrival order U would be last.

**Wins** when one customer can send far more than the others. **Fails** to help anybody when there is only one tenant, which gives arrival order. It does not help short requests within a tenant. **Costs** knowing who is asking. A customer with many accounts gets many shares.

**Guarantee.** A busy tenant cannot push another below its share. There is no limit on the bypasses of a single request.

## Adaptive (`adaptive`)

**Idea.** Stay simple while it is quiet, and sort by size when it is busy.

**Rule.** Start in arrival order. When `enter` (3) or more requests wait for each worker, switch to the rule of `guarded`. When `exit` (1) or fewer wait for each worker, switch back. Two thresholds stop it from switching back and forth.

**Example.** With four workers it starts to sort by size when the twelfth request is waiting. It returns to arrival order when four are left.

**Wins** when load comes in waves. **Fails** to add anything under steady load, where one fixed policy does the same. **Costs** three settings. The guarantee is the same as for `simple`.

## Least remaining work, with pausing (`srpt`)

**Idea.** Always run the job that will be done soonest, even if another has started.

**Rule.** The queue is ordered like `sjf`. A running request is paused only if a waiting one needs less than `ratio` (half) of its remaining work and saves at least `minGainMs` (250 ms).

**Example.** The running request has 300 predicted tokens left, or 3,000 ms. A waiting one needs 200 ms. It is less than half and saves 2,800 ms, so the running one is paused. If only 35 tokens are left, or 350 ms, nothing is paused.

**Wins** when pausing is free and a few huge answers block many tiny ones. **Fails** in this live system, because no worker here can pause and continue. **It is for simulation only.** Long requests can be paused again and again. **Costs** memory and time for saving a paused answer on a real server. No guarantee against starvation.

## How the policies will be compared

The research run gives every policy the same requests in the simulator. It reports the share of first tokens on time, the slow end for everybody and for long prompts separately, the largest number of bypasses, and fairness between tenants. It uses the recorded traffic and generated workloads, and both the simple server model and the one with continuous batching. All of that is simulation with assumed speeds.

A second study uses the real model. It compares `fifo`, `short`, `simple` with a limit of 3, and `aging` with prompt size only. [real/PROTOCOL.md](../real/PROTOCOL.md) fixes the plan and the measures. It also tests the simulator, calibrated on this machine, against the measured times. Runs with the synthetic worker are a third thing again: real clocks, but planned times in place of a model.

The result, as the change of the mean time to first text against `fifo` at 1.3 times the capacity, and the change of the longest wait in a run, both with 95% intervals over 8 trials:

| Rule | First text | Longest wait |
|---|---:|---:|
| `short` | −2.6 s [−4.0, −1.1] | +17.0 s [9.5, 24.4] |
| `aging`, credit 0.1 | −2.4 s [−3.9, −1.0] | +5.7 s [3.6, 7.8] |
| `simple`, limit 3 | −1.8 s [−3.0, −0.5] | +0.9 s [−1.4, 3.1] |

At 0.9 of the capacity, with everybody at once, and at light load the comparison is undecided. The study is in [research/REAL_MODEL.md](../research/REAL_MODEL.md).
