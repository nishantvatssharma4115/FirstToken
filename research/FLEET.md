# The worker fleet, measured

Made by `research/fleet-report.mjs` from `research/results/fleet-*.json`. Do not edit. The plan, with what was expected, was written first: [fleet/PLAN.md](../fleet/PLAN.md).

**The workers are synthetic.** They are real processes, and the messages, the store and the clocks are real. But they wait instead of computing. These numbers say what coordination costs and how it reacts to failures, on one laptop (Apple M3, Node v22.18.0). They do not say how fast several computers would be. Every request finished, except 3 in part 6 whose worker was killed in the middle of the answer.

Intervals are 95% Student t over paired trials. "Clear" means that the interval excludes zero. 24 comparisons of routing rules are made here, so one or two may look clear by chance. "Strictly" means that the difference also holds when all of them are judged together.

## 1. What does a process of its own cost?

The same 60 small requests one after another, 6 pairs. With a worker process, the first text comes 5.0 ms later [4.9, 5.1] and the end 5.8 ms later [5.4, 6.3] than in one process, where the first text takes 139 ms. 200 requests at once on 8 places take the same time within 1%.

## 2. When does the coordinator become the limit?

| Worker processes | Places | Requests per second | Lowest to highest trial |
|---|---:|---:|---:|
| 1 | 8 | 233 | 215 to 242 |
| 2 | 16 | 445 | 422 to 466 |
| 4 | 32 | 848 | 825 to 863 |
| 8 | 64 | 998 | 873 to 1,064 |

400 requests of about 35 ms, all at once. Up to 4 processes the rate almost doubles each time. With 8 it hardly grows: near 998 requests per second, coordinator, client and workers together have no more room on this laptop. The real model needs about a second per request here, so coordination is far from being its limit.

## 3. More processes

| Setup | Time for 40 requests | Times as fast |
|---|---:|---:|
| 1 process | 15.2 s | 1.00 |
| 2 processes | 7.7 s | 1.97 |
| 4 processes | 4.1 s | 3.69 |
| 1 process with 4 places | 4.1 s | 3.71 |

**This is not a speed-up of computing.** Waiting can be done any number of times in parallel. One process with 4 places is as fast as 4 processes with one. Processes are worth having for another reason: one can die without the others.

## 4. After a failure

Time in seconds from the failure, 10 trials each: middle value, lowest and highest.

| What fails | Noticed | The request runs again |
|---|---:|---:|
| Worker killed | 5.43 (5.13 to 5.95) | 5.54 (5.17 to 6.08) |
| Worker frozen | 5.35 (5.13 to 5.80) | 5.45 (5.32 to 5.95) |
| Coordinator killed | 0.22 (0.17 to 0.27) | 0.43 (0.41 to 0.51) |

For the coordinator, "noticed" means that it answers again and both workers are back. The launcher's usual pause of 0.5 s before the restart was left out. A dead worker costs more time than a dead coordinator, because its silence has to be waited for: the lease is 6 s from the last sign of life. Somebody who watches the processes directly would know at once.

## 5. Which worker should get the request?

Four workers, 6 trials of 40 requests per line, 7,200 requests. Times in seconds.

**Equal workers** (speeds 2, 2, 2, 2)

| Load | Rule | First text, mean | 90% | Longest | Against round robin, s | Clear? |
|---|---:|---:|---:|---:|---:|---:|
| load 0.4 | round robin | 0.29 | 0.90 | 1.3 |  |  |
| load 0.4 | weighted round robin | 0.29 | 0.90 | 1.3 | 0.00 [0.00, 0.00] | undecided |
| load 0.4 | fewest running | 0.29 | 0.90 | 1.3 | 0.00 [0.00, 0.00] | undecided |
| load 0.4 | least work (default) | 0.29 | 0.90 | 1.3 | 0.00 [0.00, 0.00] | undecided |
| load 0.4 | two at random | 0.29 | 0.90 | 1.3 | 0.00 [0.00, 0.00] | undecided |
| load 0.85 | round robin | 0.45 | 1.01 | 1.5 |  |  |
| load 0.85 | weighted round robin | 0.45 | 1.01 | 1.5 | 0.00 [0.00, 0.00] | undecided |
| load 0.85 | fewest running | 0.45 | 1.01 | 1.5 | 0.00 [0.00, 0.00] | undecided |
| load 0.85 | least work (default) | 0.45 | 1.01 | 1.5 | 0.00 [0.00, 0.00] | undecided |
| load 0.85 | two at random | 0.45 | 1.01 | 1.5 | +0.00 [0.00, 0.00] | undecided |
| all at once | round robin | 1.87 | 3.31 | 3.9 |  |  |
| all at once | weighted round robin | 1.86 | 3.30 | 3.9 | 0.00 [−0.01, 0.00] | sooner |
| all at once | fewest running | 1.87 | 3.30 | 3.9 | 0.00 [−0.01, 0.01] | undecided |
| all at once | least work (default) | 1.87 | 3.31 | 3.9 | 0.00 [0.00, 0.00] | undecided |
| all at once | two at random | 1.86 | 3.29 | 3.9 | 0.00 [−0.01, 0.00] | undecided |

**Unequal workers** (speeds 4, 2, 1, 1)

| Load | Rule | First text, mean | 90% | Longest | Against round robin, s | Clear? |
|---|---:|---:|---:|---:|---:|---:|
| load 0.4 | round robin | 0.33 | 1.03 | 2.0 |  |  |
| load 0.4 | weighted round robin | 0.36 | 0.94 | 2.3 | +0.02 [−0.01, 0.06] | undecided |
| load 0.4 | fewest running | 0.33 | 0.91 | 2.3 | −0.01 [−0.05, 0.03] | undecided |
| load 0.4 | least work (default) | 0.24 | 0.65 | 1.6 | −0.09 [−0.16, −0.02] | sooner |
| load 0.4 | two at random | 0.36 | 1.05 | 2.2 | +0.03 [−0.02, 0.09] | undecided |
| load 0.85 | round robin | 0.47 | 1.03 | 2.2 |  |  |
| load 0.85 | weighted round robin | 0.51 | 1.03 | 2.4 | +0.04 [−0.04, 0.12] | undecided |
| load 0.85 | fewest running | 0.52 | 1.01 | 2.6 | +0.05 [−0.04, 0.14] | undecided |
| load 0.85 | least work (default) | 0.44 | 0.95 | 2.4 | −0.03 [−0.06, 0.01] | undecided |
| load 0.85 | two at random | 0.48 | 1.03 | 2.2 | +0.01 [−0.03, 0.06] | undecided |
| all at once | round robin | 1.86 | 3.26 | 4.5 |  |  |
| all at once | weighted round robin | 1.87 | 3.27 | 4.2 | +0.00 [−0.04, 0.04] | undecided |
| all at once | fewest running | 1.87 | 3.29 | 4.4 | +0.00 [−0.03, 0.03] | undecided |
| all at once | least work (default) | 1.87 | 3.27 | 4.4 | +0.00 [−0.01, 0.01] | undecided |
| all at once | two at random | 1.87 | 3.28 | 4.1 | +0.00 [−0.04, 0.05] | undecided |

Clear differences against round robin. Equal workers: load 0.4: none; load 0.85: none; all at once: weighted round robin sooner. Unequal workers: load 0.4: least work (default) sooner; load 0.85: none; all at once: none.

With unequal workers at load 0.4, least work brings the first text 0.09 s sooner than round robin [0.02, 0.16]. This was expected beforehand, but it does not hold when all 24 comparisons are judged together, so it is a hint and not a proof. None of the comparisons passes that strict test. The one clear difference between equal workers is a few thousandths of a second and has no practical meaning.

A request is handed over only when a place is free. So under heavy load there is rarely a choice, and which *request* goes next matters more than which *worker* gets it.

## 6. Too much work for five seconds

Load 0.5, then 1.8 for 5 s, then 0.5 again. 5 trials. Times in seconds.

| Setup | Queue empty again after | Longest queue | First text, mean | Longest | Waited over 3 s |
|---|---:|---:|---:|---:|---:|
| arrival order | 9.4 | 50 | 1.21 | 5.6 | 57 |
| shortest first | 8.8 | 25 | 0.66 | 12.0 | 18 |
| arrival order, one worker lost | 25.6 | 58 | 2.54 | 8.4 | 137 |

Against arrival order, paired: with shortest first the mean changes by −0.55 [−0.77, −0.33] s and the longest wait by +6.4 [5.7, 7.0] s. The queue is empty 0.7 s sooner [0.2, 1.2]. With one of four workers killed during the overload the mean changes by +1.33 [0.97, 1.70] s. Of the 5 requests that the killed workers were running, 3 had shown text and failed with `interrupted_after_output`, and 2 had not and were finished by another worker. Nothing else was lost.
