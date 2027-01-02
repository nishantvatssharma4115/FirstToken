# Verified results

Only results that were produced by running something, with the command that repeats them. Last full run: 2 January 2027, Apple M3, 8 GB, Node 22.18.0. `ops/last-verify.json` holds the machine-readable version.

## One command: `node ops/verify.mjs`

| Check | Result |
|---|---|
| Offline page matches its sources | passed |
| Tests | 571 of 571 passed, none skipped (Mac). First run on GitHub: 569 of 570, the cause was in the test and is repaired |
| Original benchmark, recalculated | 60 results in 12 conditions match `results/benchmark.json` |
| Stored research was made by the current code | passed, 6 experiments |
| Model files, evaluations and registry | 13 of 13 checks passed |
| Real server start, ten requests, clean stop | 10 of 10 requests finished |

`node bench.js --gate simple` exits with 1. That is the expected result: the rule passes 9 of its 12 conditions.

The frozen files `engine.js`, `models.json`, `data/code.csv`, `results/benchmark.json` and `FirstToken.html` are byte for byte the same as before this work.

## On another machine

[GitHub](https://github.com/nishantvatssharma4115/FirstToken/actions) runs the tests, the benchmark, the research and model checks, and the smoke test on Linux for every change. It also builds the container, starts it with a read-only disk and no privileges, waits for an answer, and checks that it does not run as root.

Its first run failed, and rightly so: the container's own settings stopped the server from starting. That is fixed.

## Measured with a real language model

2,816 requests in the main study, all answered. Repeat the analysis from the stored records with `node real/analyze.mjs --plan real/plans/main-4-workers.json`.

| Demand | Result for the time until the first word, against arrival order |
|---|---|
| Overload, 1.3 | Sooner with all three rules: shortest first 2.6 s [1.1, 4.0], credit for waiting 2.4 s [1.0, 3.9], limit 3 1.8 s [0.5, 3.0], of 8.0 s |
| Busy, 0.9 | Undecided |
| Everybody at once | Undecided, because 3 of 4 trials were uneven |
| Light, 0.5 | Undecided, the difference is 0.04 s |

One place against four, 24 requests at once, 4 trials, 384 requests: first text after 40.0 s in arrival order with one place, 31.2 s with shortest first, 17.8 s with four places, 12.5 s with both. The number of places matters more than the rule.

Under overload the longest wait in a run rises by 17.0 s [9.5, 24.4] with shortest first. With the limit of 3 the change is 0.9 s [-1.4, 3.1], and it is 16.1 s [7.3, 24.9] shorter than with shortest first. Everything else: [SESSION_01_FINAL_REPORT.md](SESSION_01_FINAL_REPORT.md) and [research/REAL_MODEL.md](research/REAL_MODEL.md).

A cancelled request, measured on the real server: about 20 ms until the model stops while it writes, up to 3.7 s while it reads. The place is held for that long (`test/llama-worker.test.mjs`, and seen with the real model).

## Measured with real clocks and a synthetic worker

`node validation/sim-vs-measured.mjs --save`, three workloads of 40 requests, two workers:

| Rule | Measured mean first token | Simulated, calibrated on arrival order | Mean error per request | Same start position |
|---|---:|---:|---:|---:|
| Arrival order | 1,149 ms | 1,151 ms | 6 ms | 100% |
| Shortest prompt | 919 ms | 925 ms | 6 ms | 100% |
| Shortest prompt, limit 3 | 1,028 ms | 1,024 ms | 25 ms | 97% |

An earlier run on the old queue gave errors of 12, 134 and 10 ms, so expect this to vary between runs.

`node validation/drop-late.mjs --save`, five workloads of 200 requests at 125% load, everybody wants a first token within one second. A refused request counts as not on time:

| Rule | Late requests | On time | Lowest to highest run | Simulated | Big prompts on time | Refused |
|---|---|---:|---:|---:|---:|---:|
| Arrival order | served anyway | 13.5% | 7.5% to 19% | 13.8% | 6.9% | 0% |
| Arrival order | refused | 83.8% | 77% to 90% | 83.8% | 40.4% | 16.2% |
| Shortest prompt | served anyway | 72.2% | 66% to 79% | 71.9% | 11.2% | 0% |
| Shortest prompt | refused | 80.4% | 74% to 86% | 80.3% | 41.6% | 19.6% |
| Shortest prompt, limit 3 | served anyway | 20.6% | 14% to 28.5% | 21.1% | 5.5% | 0% |
| Shortest prompt, limit 3 | refused | 81.4% | 75.5% to 86.5% | 81.8% | 39.3% | 18.6% |

`node scheduler/bench.mjs`: at 100 waiting requests every rule decides in under 1 microsecond (median). At 10,000 waiting requests it is between 2 and 84 microseconds, depending on the rule.

## Repeated and identical

All six research experiments were run again after the last change to the scheduler. Every number came out the same. Only the time stamps, durations and code fingerprint differ.

## Defects that were demonstrated and fixed

Each has a regression test that was seen to fail on the code before the fix.

| Found by | Defects |
|---|---|
| First audit | 10 in the runtime, for example a timed-out request freed its worker while the work was still running, so a limit of 1 allowed 4 |
| First audit | 2 in the old live page: rows rebuilt on every event, and text that named the wrong inference mode |
| Integration | The scheduler read remaining tokens as milliseconds. Batching costs were given per request instead of per machine. Worker names were misread by the failure lab |
| Independent review | 8, for example a large first snapshot disconnected normal listeners, and fair sharing did not charge for work that timed out |
| First run on GitHub | The container's host setting stopped the server from starting |
| A later run on GitHub | One test failed once. The cause was real: if a worker's rest ended within microseconds of the queue looking for a free worker, the queue stood still until the next request. The new test makes this happen on purpose. The old code stalled in 6 of 16 runs, the new one in none |

## Looked at in a browser

All six pages against the real gateway at 1280 pixels, and at 375 pixels for overflow, small tap targets and missing labels. In the failure lab: crash, slow, hang, overload and cancel. An experiment was run, repeated in the same order and exported. The skip link and the navigation work from the keyboard. A page that was open while the gateway restarted reconnected by itself.

Not looked at: a screen reader, browsers other than Chromium, and every combination of settings.

What was never verified at all is in [KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md).

## Measured with several worker processes

**Synthetic workers on one laptop.** They wait instead of computing. Repeat one study with `node fleet/measure.mjs routing`, and the tables with `node research/fleet-report.mjs`. All of them: [research/FLEET.md](research/FLEET.md).

| What | Result |
|---|---|
| Cost of a process of its own | 5.0 ms [4.9, 5.1] until the first text |
| Worker killed, request runs again | after 5.5 s (5.2 to 6.1), 10 trials |
| Coordinator killed, request runs again | after 0.43 s (0.41 to 0.51), 10 trials, started again at once |
| One coordinator | about 1,000 very short requests per second |
| Choice of the worker | no useful difference with equal workers. A hint of 0.09 s for `least_work` with unequal ones at low load |
| Three demonstrations, `node fleet/launcher.mjs --demo all` | everything as announced, no process left |
| Two worker processes with the real model, `node fleet/real-check.mjs` | 11 of 11 points as expected, twice. Not a measurement of speed |

**With the real model, one server with four places in every setup.** 6 trials of 3 setups in changing order, 432 answers, all finished, 2 January 2027, on battery. Repeat with `node fleet/real-measure.mjs`, then `--report`.

| Setup | First text | Everything finished | Own processor time per request | Own memory |
|---|---:|---:|---:|---:|
| Gateway alone | 17.6 s | 37.8 s | 12 ms | 62 MB |
| One worker process, 4 places | 17.5 s | 38.2 s | 46 ms | 125 MB |
| Two worker processes, 2 places each | 17.6 s | 38.1 s | 59 ms | 170 MB |

All differences in first text and total time are below 1% and count as practically equal. Nobody had more hardware, so this is the price of coordination and says nothing about scaling.

## Predicted from the prompt

200 test prompts of 40 kinds, answered once by the real model after the predictor was frozen. Intervals are over kinds of request. Repeat with `python3 ml/length/study.py test`.

| What | Result |
|---|---|
| Pairs of requests in the right order, same answer limit for everybody | predictor 68.9%, prompt length 63.1%. Difference 5.9 points [-1.7, 14.1], so **not shown** |
| The same, with a limit set by the app for each kind of answer | predictor 76.1%, the limit alone **87.7%**. The limits were written by the author of the prompts |
| 80% interval of the predictor | held for 78% of the answers [68.5, 86.0]. Where its upper end was below the limit of 1,024 tokens, only for 66% |
| Cost of one prediction | 0.02 ms in the median, 99 of 100 below 0.05 ms |
| First text in the scheduler, against the same rule without a guess | -4.9% [-12.6, 2.7], 8 pairs of runs with 384 requests. **Not shown**. The whole study had 1,536 requests, none failed |
| First text against arrival order | -15.7% [-27.7, -3.7], long prompts +6.7% [-9.7, 23.1] |
| The same rule without a guess, against arrival order | -11.3% [-19.2, -3.5], long prompts **+22.4%** [3.9, 40.9] |
| Decision | rejected. `node mlops/length.mjs promote prompt-ridge-v1` refuses |
