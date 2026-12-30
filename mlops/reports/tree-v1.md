# tree-v1 against constant-v1

**The candidate did not pass (the data cannot settle it).** On-time requests changed by +0.06 points on average (95% interval -0.11 points to +0.24 points): a gain is not shown. No check found harm. The champion stays because a replacement has to be shown to be better and safe.

Decision on 2026-12-30T01:50:28.722Z: **rejected**. On-time requests changed by +0.06 points on average (95% interval -0.11 points to +0.24 points): a gain is not shown. No check found harm. The champion stays because a replacement has to be shown to be better and safe.

## Checks

Change is candidate minus champion. The range is a 95% interval for the true change.

| Check | Change | Range | Limit | Result |
| --- | ---: | ---: | ---: | --- |
| Prediction error (mean absolute error) | +0.40% | -0.00% to +0.85% | at most +2.0% | Pass |
| Requests with first token on time | +0.06 pts | -0.11 pts to +0.24 pts | above 0 pts | Not shown |
| Long prompts, first token p95 | +0.5% | -0.4% to +1.3% | at most +5.0% | Pass |
| All prompts, first token p99 | +0.3% | -0.3% to +1.3% | at most +5.0% | Pass |
| All prompts, completion p95 | +0.5% | -0.3% to +1.4% | at most +5.0% | Pass |
| Shown harm in any single condition | 0 |  | 0 | Pass |

Mean absolute error at 4 workers and 1x: 18.89 tokens for constant-v1, 18.97 for tree-v1, as its manifest states.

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
| 2 | 0.5x | 882 → 898 | 11.87 → 11.75 (-1.0%) | 15.37 → 15.22 (-1.0%) | 11.91 → 11.90 (-0.1%) |
| 2 | 1x | 216 → 206 | 29.20 → 29.07 (-0.5%) | 35.88 → 35.37 (-1.4%) | 28.79 → 28.37 (-1.5%) |
| 2 | 2x | 17 → 22 | 100.66 → 100.77 (+0.1%) | 113.48 → 113.74 (+0.2%) | 101.15 → 101.45 (+0.3%) |
| 4 | 0.5x | 1558 → 1558 | 2.38 → 2.37 (-0.1%) | 2.57 → 2.55 (-0.9%) | 2.28 → 2.28 (+0.2%) |
| 4 | 1x | 1112 → 1117 | 6.08 → 6.12 (+0.6%) | 7.68 → 7.66 (-0.3%) | 6.23 → 6.27 (+0.7%) |
| 4 | 2x | 335 → 332 | 14.67 → 15.71 (+7.1%) | 17.10 → 17.88 (+4.5%) | 14.36 → 15.24 (+6.1%) |
| 6 | 0.5x | 1745 → 1745 | 0.98 → 0.99 (+1.4%) | 1.03 → 1.03 (0.0%) | 1.28 → 1.28 (0.0%) |
| 6 | 1x | 1461 → 1459 | 2.53 → 2.54 (+0.3%) | 2.74 → 2.75 (+0.2%) | 2.51 → 2.51 (-0.1%) |
| 6 | 2x | 918 → 916 | 6.29 → 6.24 (-0.8%) | 6.92 → 7.00 (+1.0%) | 6.12 → 6.19 (+1.0%) |
| 8 | 0.5x | 1764 → 1764 | 0.63 → 0.63 (0.0%) | 0.63 → 0.63 (0.0%) | 1.16 → 1.16 (0.0%) |
| 8 | 1x | 1678 → 1679 | 1.40 → 1.39 (-0.8%) | 1.32 → 1.31 (-0.1%) | 1.41 → 1.41 (-0.1%) |
| 8 | 2x | 1291 → 1294 | 3.28 → 3.30 (+0.4%) | 3.82 → 3.86 (+0.9%) | 3.44 → 3.43 (-0.0%) |

## How it was measured

- Rows 5291 to 7054 of the trace: the 1764 validation requests, 248 of them long. The test rows were not read.
- Both models chose under the same rule (guarded, cap 3) with identical arrivals, for 2, 4, 6, 8 workers at 0.5x, 1x, 2x speed.
- 2000 paired resamples of blocks of 100 rows, seed 20231116. Requests that arrive together wait together, so rows are not independent. Whole blocks of 100 consecutive rows are resampled, the same blocks for both models and for all twelve conditions. 100 rows keep a burst in one piece and still leave about 17 independent pieces. The verdict is recomputed with other block lengths to show whether it depends on this choice.
- Same data, other block lengths: 25 rows gives inconclusive, 50 rows gives inconclusive, 200 rows gives inconclusive.
- 0 evaluations used these rows before this one. Every further look at the same rows makes a lucky pass more likely.
- The latencies are simulated with fixed processing speeds. They are not measurements of a real model server.

## Inputs

- policySha256: `3f3c49ca9a847d78a8c49d1f98f1edb31c4d5466cb57780380148b38eec7a828`
- datasetSha256: `54e9a6d2a4bd06ba1e060304b900abbc74cbea53de96506e60fe5bb4f2277fb6`
- championManifestSha256: `2886c5feb2595b21bb3bd9de6191b03daf7829d86e243232914f9178b495a0f3`
- candidateManifestSha256: `53cd8e5b3f2eb4b97aac59f2e10013edc515ce292a9d1038116e0752fa7dde33`
- Run on 2026-12-30T01:50:27.590Z with Node v22.18.0, 0.79 s.
