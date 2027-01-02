# Session 3: can the work be predicted from the prompt, and does it help?

Started 2 January 2027, 17:55. Local only: nothing is pushed, published or downloaded. Protocol: [ml/length/PROTOCOL.md](ml/length/PROTOCOL.md).

## State at the start

HEAD `d7c43d2`, clean, no FirstToken job running, battery 77% and not charging, Low Power Mode off, 24 GB of disk free.
The main study of Session 1 (88 runs) and both side studies (8 runs each) were complete and are not repeated.

## Milestones

| Time | What | Evidence |
|---|---|---|
| 18:02 | Two tests asked `pgrep` for processes and failed where processes cannot be listed (status 3 was read as an answer). They now use recorded parents, the closing of a shared pipe and `ESRCH`. Planted faults are still found | `275d438` |
| 18:03 | Protocol, 200 training and 200 test prompts in 80 families, fingerprints, all before any answer | `9ea6106` |
| 18:07 | Optional estimator, registry line with gates, queue, metrics, API. Off by default | `3f2a659` |
| 18:09 | Tests of the estimator, trial generator | `9334db3` |
| 18:14 | 200 training prompts answered by the real model, none failed, 44 reach the limit of 1,024 tokens | `real/data/length-train.jsonl` |
| 18:16 | Design of the trials chosen by simulation, with the expected result written down: about 2% gain, main gate almost never passed | `ml/length/results/design.json`, protocol |
| 18:18 | Selection: ridge on signs in the prompt. Equal limits: pair order 0.673, prompt length 0.647 (+0.026, interval -0.055 to +0.110). With limits set by a developer the limit alone reaches 0.838. Neural network not justified | `ml/length/results/selection.json` |
| 18:18 | Model frozen and registered as a candidate, before any test answer | `ml/length/frozen.json` |
| 18:24 | Two independent reviews, 15 findings, all repaired with tests before any trial. The worst: a request without visible text could turn a loss into a pass | protocol, last section; `test/prompt-study.test.mjs` |
| | The reviews also showed that the cross-validated comparison was unfair to every fitted model. Inside folds: +0.052 (-0.039 to +0.156) instead of +0.026 | `ml/length/results/selection-within-folds.json` |
| 18:30 | Test, once: pair order 0.689 against 0.631 for prompt length, +0.059 (-0.017 to +0.141). Gate P1 **not shown**, so the model is rejected whatever the trials say. P2 passed (interval right for 78%), P3 passed (99 of 100 predictions within 0.05 ms) | `ml/length/results/test.json`, `cost.json` |
| 18:33 | Pilot, 4 runs through the gateway, no process left behind. It found a circular import that stopped the runner | `real/data/length-pilot.jsonl` |
| 18:50 | One and two worker processes, 6 trials of 3 setups, 432 answers, all finished, on battery. First text and total time practically equal (all within 1%). Cost: 12, 46 and 59 ms of own processor time per request | `research/results/fleet-real.json` |
| | Candidate rejected in the registry, promotion refused (exit 1). Results on Models and Experiments, checked at normal width and 375 px; one part was too wide for a phone, repaired | `ml/length/report.mjs` |
| 18:53 to 20:11 | Main study on mains power: 64 runs, 1,536 requests, none failed, run identifiers `equal/0/fifo` to `app/7/capped`, plan hash `e2cca1838cf8`. Against the same rule without a guess -4.9% [-12.6, 2.7]: S1 **not shown** | `real/data/length-value.jsonl`, `research/results/length-value.json` |
| | Evaluated, still rejected, promotion refused. Main numbers calculated a second time from the raw file with separate code: identical | `mlops/length/evaluations/` |
| | Interrupted a small run on purpose: it finished the running request set, exited with 0 and left no process. Started again, it repeated the trial from the beginning and kept the interrupted one apart | `real/data/length-resume-check*.jsonl` |
| 20:16 | Full verification: 6 of 6 steps, 597 of 597 tests, none skipped | `node ops/verify.mjs` |
| 20:18 | Independent review of the report against the raw data: no wrong number, 11 corrections of wording and missing caveats, all made. The most important: the 80% interval held for only 66% where the answer limit did not help it, and the simple rule with a limit of 3 would not pass the limits on harm either | report, sections 1, 3, 4 and 7 |

## Next steps

Nothing of this session is left open, except what needs a decision or a new study:

1. The repaired tests (`275d438`) have not run on GitHub. Pushing needs the user's yes.
2. Session 4, most valuable first: measure ordering by the answer limit that an app states, with limits that were not written by the author of the prompts. Then the limit on overtaking, which made long prompts wait 22.4% longer here. Then more kinds of request for the predictor.

## How to continue after an interruption

Every command keeps what is finished and can be run again. One at a time: they refuse to run beside each other.

```bash
node real/length-collect.mjs train
```

```bash
node real/length-collect.mjs test
```

```bash
node real/run.mjs --plan real/plans/length-value.json
```

```bash
node fleet/real-measure.mjs
```
