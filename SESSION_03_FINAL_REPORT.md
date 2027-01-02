# Session 3, final report: can the work be predicted from the prompt, and does it help?

2 January 2027. Local commits only, nothing pushed. Protocol, written before the first answer: [ml/length/PROTOCOL.md](ml/length/PROTOCOL.md). Diary: [SESSION_03.md](SESSION_03.md).

Words used for evidence: **simulated** (calculated), **synthetic** (real clocks, no model), **measured** (the real model on this laptop). Square brackets hold 95% intervals.

## 1. The answer

**Not shown. The model stays switched off and is rejected.**

A small model read each prompt and guessed the length of the answer. The queue then served the least work first, and nobody was overtaken more than three times.

- **Is the guess good?** It put 68.9% of the pairs of requests in the right order, prompt length alone 63.1%. The difference of 5.9 points could be chance [-1.7, 14.1].
- **Does it help?** The first text came 4.9% sooner than under the same rule without a guess. That could be chance as well [-12.6%, +2.7%]. The protocol asked for at least 5% and an interval without zero.
- **Who pays?** Against arrival order, the rule with the guess brought the first text 15.7% sooner [3.7, 27.7]. Long prompts waited 6.7% longer, and anything between 9.7% less and 23.1% more fits the data. Without the guess, the same rule gained 11.3% and long prompts waited 22.4% longer.

One thing looks promising and was **not** the planned question: with the guess, long prompts got their first text 12.8% sooner than without it, and the longest wait was 10.1% shorter. Short prompts probably paid. This is one of many lines that were looked at, so it is a reason for a new test and not a result.

## 2. What was measured

Qwen2.5-1.5B-Instruct (4-bit) with llama.cpp on one Apple M3 with 8 GB. Four places, prompt cache off, demand twice what the machine can serve, 24 requests per run, 8 trials, order of the rules balanced. All 64 runs on mains power, 1,536 requests, none failed.

**Same answer limit for everybody.** This condition decides.

| Rule | First text | Long prompts | Short prompts | Longest wait | Mean time to the end of the answer |
|---|---:|---:|---:|---:|---:|
| Arrival order | 9.1 s | 9.5 s | 8.8 s | 21.4 s | 19.4 s |
| Shortest prompt first | 7.0 s | 11.3 s | 2.6 s | 33.4 s | 16.9 s |
| Shortest prompt, limit 3 | 8.1 s | 11.7 s | 4.6 s | 24.6 s | 18.5 s |
| Predicted work, limit 3 | 7.7 s | 10.2 s | 5.3 s | 22.1 s | 18.0 s |

**Limit set by the app for each kind of answer.** Same prompts, so this is not a second independent study.

| Rule | First text | Long prompts | Short prompts | Longest wait | Mean time to the end of the answer |
|---|---:|---:|---:|---:|---:|
| Arrival order | 7.9 s | 8.6 s | 7.1 s | 17.3 s | 16.7 s |
| Shortest prompt first | 6.2 s | 9.9 s | 2.6 s | 30.5 s | 14.8 s |
| Shortest prompt, limit 3 | 6.9 s | 10.1 s | 3.7 s | 20.1 s | 15.5 s |
| Predicted work, limit 3 | 6.7 s | 8.1 s | 5.2 s | 19.3 s | 15.6 s |

Person by person, against the same rule without the guess: 61 of 192 got their first text at least a quarter of a second sooner, 54 later, 77 about the same. The largest differences were 24 s sooner and 27 s later.

In one trial of the second condition the machine wrote up to 30% slower for one rule than for another. Without that trial the result is the same: -5.4% [-17.9, 7.0].

## 3. The gates

Written down before any answer existed. Every one must pass.

| Gate | Result | Verdict |
|---|---|---|
| P1 orders better than prompt length | +5.9 points [-1.7, 14.1], needed +5 and an interval above 0 | **not shown** |
| P2 its 80% interval is honest | held for 78%, allowed 70 to 90% | passed |
| P3 cost of a prediction | 99 of 100 within 0.05 ms, allowed 2 ms | passed |
| S1 sooner than the same rule without it | -4.9% [-12.6, 2.7], needed -5% and an interval below 0 | **not shown** |
| S2 sooner than arrival order | -15.7% [-27.7, -3.7] | passed |
| H1 long prompts | +6.7% [-9.7, 23.1], allowed +10% and up to +25% at the upper end | passed, and up to 23% is not excluded |
| H2 longest wait | +3.5% [-16.4, 23.3], same limits | passed, and up to 23% is not excluded |
| C1 everything finished | 192 of 192, total time +3%, allowed +5% | passed |

`node mlops/length.mjs promote prompt-ridge-v1` refuses.

## 4. Where a good guess comes from

Pairs of requests in the right order, 200 new prompts of 40 kinds:

| The guess uses | Same limit for all | Limit set by the app | Limit drawn by lot |
|---|---:|---:|---:|
| Prompt length, no model | 63.1% | 59.9% | 60.2% |
| Words and length (the candidate) | 68.9% | 76.1% | 71.4% |
| Answer limit only | 63.1% | **87.7%** | 63.0% |

The middle column is the trap. If the limit already says how long the answer should be, almost any model looks good: even a constant guess, cut at the limit, reaches 81.1%. The earlier "85% against 77%" of this project had that fault. With equal limits the effect shrinks, and with a limit drawn by lot the limit alone is not shown to help (+2.8 points [-0.5, 6.2]).

It is also an idea: an app that states a fitting limit gives the scheduler better information than the words do, at no cost. Ordering by that limit was only **simulated** here (9.3% sooner than without a guess [-1.7, 20.2]).

Trees were 1.1 points above the candidate on the test prompts. They were not chosen beforehand, and choosing them now would be choosing by the test. A neural network was not justified by 200 training answers.

## 5. One and two worker processes with the real model

One model server with four places in every setup, 6 trials, 432 answers, all finished, on battery.

| Setup | First text | Everything finished | Own processor time per request | Own memory |
|---|---:|---:|---:|---:|
| Gateway alone | 17.6 s | 37.8 s | 12 ms | 62 MB |
| One worker process | 17.5 s | 38.2 s | 46 ms | 125 MB |
| Two worker processes | 17.6 s | 38.1 s | 59 ms | 170 MB |

All differences in time are below 1%. This is the price of coordination. Nobody had more hardware, so it says nothing about scaling.

## 6. What was built

| Part | Where | Checked by |
|---|---|---|
| Optional estimator with fallbacks, off by default | `runtime/length-model.js`, `ml/prompt-features.mjs` | tests, two reviews |
| Registry line with gates, promotion, rejection, rollback, fingerprints of the evidence | `mlops/length.mjs` | tests; refusal tried |
| Study: selection, freezing, one test | `ml/length/study.py` | tests, parity of Python and JavaScript |
| Trials, analysis, pages | `real/length-*.mjs`, `web/app/components/prediction.mjs` | tests, browser at normal width and 375 px |
| Worker process comparison | `fleet/real-measure.mjs` | run with the real model |
| Two tests that needed a process list | `test/fleet-system.test.mjs`, `test/llama-worker.test.mjs` | pass where processes cannot be listed; planted faults are still found |

What the two reviews and the pilot found was repaired before any trial counted. The worst: a request that never showed text could have turned a loss into a pass.

## 7. Limits

- One laptop, one small model, temperature 0. Prompts written for this study by language models, 40 kinds in the test.
- 8 trials can show an effect of about 8% and not less. "Not shown" is not "no effect".
- 38 of 200 test answers were cut at 1,024 tokens. Their full length is unknown.
- The simulator, given the true lengths, came within 6% of all eight measured means. In Session 1 it missed its own 15% criterion in four cells, so this is encouraging and not a validation.
- The tests without a process list pass in an environment that hides processes. On GitHub they have not run, because nothing was pushed. The run there is still red from the earlier push.

## 8. Repeat it

```bash
node real/length-value.mjs --plan real/plans/length-value.json
```

```bash
node mlops/length.mjs verify
```

```bash
node ops/verify.mjs
```

These read stored data. New measurements need the model, mains power and about 80 minutes: `node real/run.mjs --plan real/plans/length-value.json` continues where it stopped and does nothing when all 64 runs exist. The 90-second demo is in [docs/DEMO.md](docs/DEMO.md).
