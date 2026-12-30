# mlp-v1 against constant-v1

**The candidate did not pass (the data cannot settle it).** Prediction error changed by +1.17% (95% interval +0.44% to +2.01%); the limit is +2.00%: cannot be ruled safe. On-time requests changed by +0.05 points on average (95% interval -0.12 points to +0.22 points): a gain is not shown. No check found harm. The champion stays because a replacement has to be shown to be better and safe.

Decision on 2026-12-30T01:50:28.776Z: **rejected**. Prediction error changed by +1.17% (95% interval +0.44% to +2.01%); the limit is +2.00%: cannot be ruled safe. On-time requests changed by +0.05 points on average (95% interval -0.12 points to +0.22 points): a gain is not shown. No check found harm. The champion stays because a replacement has to be shown to be better and safe.

## Checks

Change is candidate minus champion. The range is a 95% interval for the true change.

| Check | Change | Range | Limit | Result |
| --- | ---: | ---: | ---: | --- |
| Prediction error (mean absolute error) | +1.17% | +0.44% to +2.01% | at most +2.0% | Not shown |
| Requests with first token on time | +0.05 pts | -0.12 pts to +0.22 pts | above 0 pts | Not shown |
| Long prompts, first token p95 | +0.9% | -0.9% to +1.6% | at most +5.0% | Pass |
| All prompts, first token p99 | -0.5% | -1.0% to +1.4% | at most +5.0% | Pass |
| All prompts, completion p95 | +0.8% | -0.6% to +1.6% | at most +5.0% | Pass |
| Shown harm in any single condition | 0 |  | 0 | Pass |

Mean absolute error at 4 workers and 1x: 18.89 tokens for constant-v1, 19.11 for mlp-v1, as its manifest states.

Why these limits:

- Prediction error (mean absolute error): 2% of a 20 token error is 0.4 tokens, or 4 ms at 100 tokens/s: too small for any request to notice. A larger loss means the candidate has learned less than the model it would replace.
- Requests with first token on time: Requests that get their first token within the target are what the scheduler exists to increase. Replacing a champion costs review and risk, so the average gain must be shown to be above zero, not merely possible.
- Long prompts, first token p95: Long prompts (4,096 tokens or more) are the ones a size-based rule can starve. 5% is the limit already used by the release gate in engine.js.
- All prompts, first token p99: Protects the slowest 1% of first tokens for prompts of any size. Same 5% limit as engine.js.
- All prompts, completion p95: A quicker first token must not be paid for with a later finish. Same 5% limit as engine.js.
- Shown harm in any single condition: An average can hide one bad condition. In any single condition the evaluation also fails when the whole interval of a tail latency lies above its limit, or when the whole interval of the on-time change lies more than 1 point (about 18 requests) below zero.

## Every condition

Seconds, champion then candidate. Bold marks harm that the whole interval supports.

| Workers | Speed | On time | Long prompts p95 | First token p99 | Completion p95 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 2 | 0.5x | 882 → 892 | 11.87 → 11.76 (-0.9%) | 15.37 → 15.18 (-1.2%) | 11.91 → 11.83 (-0.7%) |
| 2 | 1x | 216 → 216 | 29.20 → 33.32 (+14.1%) | 35.88 → 35.79 (-0.2%) | 28.79 → 32.62 (+13.3%) |
| 2 | 2x | 17 → 19 | 100.66 → 100.46 (-0.2%) | 113.48 → 113.75 (+0.2%) | 101.15 → 101.08 (-0.1%) |
| 4 | 0.5x | 1558 → 1557 | 2.38 → 2.42 (+1.9%) | 2.57 → 2.55 (-0.8%) | 2.28 → 2.30 (+1.1%) |
| 4 | 1x | 1112 → 1114 | 6.08 → 6.02 (-1.1%) | 7.68 → 7.61 (-1.0%) | 6.23 → 6.16 (-1.1%) |
| 4 | 2x | 335 → 330 | 14.67 → 14.67 (+0.0%) | 17.10 → 17.01 (-0.5%) | 14.36 → 14.31 (-0.4%) |
| 6 | 0.5x | 1745 → 1746 | 0.98 → 0.96 (-1.9%) | 1.03 → 1.02 (-0.7%) | 1.28 → 1.28 (0.0%) |
| 6 | 1x | 1461 → 1459 | 2.53 → 2.55 (+1.0%) | 2.74 → 2.71 (-1.0%) | 2.51 → 2.50 (-0.4%) |
| 6 | 2x | 918 → 921 | 6.29 → 6.23 (-1.0%) | 6.92 → 6.90 (-0.3%) | 6.12 → 6.09 (-0.6%) |
| 8 | 0.5x | 1764 → 1764 | 0.63 → 0.63 (0.0%) | 0.63 → 0.63 (0.0%) | 1.16 → 1.16 (0.0%) |
| 8 | 1x | 1678 → 1681 | 1.40 → 1.40 (-0.1%) | 1.32 → 1.32 (+0.6%) | 1.41 → 1.42 (+0.1%) |
| 8 | 2x | 1291 → 1289 | 3.28 → 3.29 (+0.3%) | 3.82 → 3.80 (-0.7%) | 3.44 → 3.41 (-0.8%) |

## How it was measured

- Rows 5291 to 7054 of the trace: the 1764 validation requests, 248 of them long. The test rows were not read.
- Both models chose under the same rule (guarded, cap 3) with identical arrivals, for 2, 4, 6, 8 workers at 0.5x, 1x, 2x speed.
- 2000 paired resamples of blocks of 100 rows, seed 20231116. Requests that arrive together wait together, so rows are not independent. Whole blocks of 100 consecutive rows are resampled, the same blocks for both models and for all twelve conditions. 100 rows keep a burst in one piece and still leave about 17 independent pieces. The verdict is recomputed with other block lengths to show whether it depends on this choice.
- Same data, other block lengths: 25 rows gives inconclusive, 50 rows gives inconclusive, 200 rows gives inconclusive.
- 1 evaluation used these rows before this one. Every further look at the same rows makes a lucky pass more likely.
- The latencies are simulated with fixed processing speeds. They are not measurements of a real model server.

## Inputs

- policySha256: `3f3c49ca9a847d78a8c49d1f98f1edb31c4d5466cb57780380148b38eec7a828`
- datasetSha256: `54e9a6d2a4bd06ba1e060304b900abbc74cbea53de96506e60fe5bb4f2277fb6`
- championManifestSha256: `2886c5feb2595b21bb3bd9de6191b03daf7829d86e243232914f9178b495a0f3`
- candidateManifestSha256: `ae7b472c6094ee2600a3319b81bc4dd83e1269ced8a1a285f0052cd025d2d1b7`
- Run on 2026-12-30T01:50:28.527Z with Node v22.18.0, 0.855 s.
