# How predictable is the output length, and does predicting it help?

**Recommendation: keep `constant-v1`.** Output length is almost unpredictable from the columns in this trace. Gradient
boosting finds a small real signal, but it does not measurably improve scheduling. Even a perfect prediction would add only
0.86 points of on-time requests under the current bypass cap of 3.

Data: 8,819 Azure code requests with arrival time, input tokens and output tokens, no text. The split is chronological:
5,291 train, 1,764 validation, 1,764 test. Brackets are 95% intervals. For models and scheduling they come from resampling
blocks of 100 consecutive rows; in section 1, from resampling single rows.

## 1. Predictability (train and validation rows)

- **Input length says almost nothing.** Rank correlation -0.010 [-0.032, +0.014]. The median output is 12 to 14 tokens in every tenth of input size.
  Mutual information is detectable but tiny: 0.014 nats against 0.009 for shuffled data.
- **Recent requests say almost nothing.** Autocorrelation at lags 1 to 20 never exceeds 0.027; pure noise stays within 0.023 at 19 lags in 20.
- **A repeated input size does, for about 10 seconds.** Correlation with the previous request of exactly the same size: 0.41 [+0.35, +0.48]
  within 1 s, 0.37 [+0.28, +0.46] at 1 to 3 s, 0.25 [+0.14, +0.36] at 3 to 10 s, -0.05 [-0.17, +0.06] at 10 to 60 s. These are probably re-sent or
  slightly edited prompts; without text that cannot be checked. A control, the previous request of another size, gives 0.01.
- **Few requests can use it.** Only 10.9% have a same-size request that finished in the previous 10 s.
- **Rough ceiling.** A model that also sees unfinished and future neighbours, which no server could, lowers the error by 1.5%
  (correlation 0.21). With information available on arrival it is 0.3% (correlation 0.11).
- The longest 5% of outputs cause 52% of the constant's total error, and nothing here announces them.

## 2. Models

Rolling origin: five folds, 4,233 rows, each fold fitted on earlier rows only.

| Estimator | MAE, tokens | Change from constant [95%] | Rank correlation | Coverage of the 80% interval | Mean width |
|---|---|---|---|---|---|
| constant | 17.964 |  | none | 82.4% | 47.4 |
| gradient boosting (gbdt-v2) | 17.912 | -0.052 [-0.090, -0.024] | 0.095 | 82.4% | 48.6 |
| tree (tree-v2) | 18.044 | +0.080 [-0.023, +0.170] | 0.096 | 82.0% | 48.7 |
| neural network (mlp-v2) | 18.491 | +0.527 [+0.345, +0.691] | 0.053 | 79.8% | 50.4 |

Validation: fitted on the training rows only.

| Estimator | MAE, tokens | Change from constant [95%] | Rank correlation | Coverage of the 80% interval | Mean width |
|---|---|---|---|---|---|
| constant | 18.891 |  | none | 80.6% | 47.0 |
| gradient boosting (gbdt-v2) | 18.858 | -0.034 [-0.097, +0.023] | 0.080 | 79.4% | 44.8 |
| tree (tree-v2) | 18.952 | +0.061 [-0.057, +0.156] | 0.092 | 79.2% | 49.7 |
| neural network (mlp-v2) | 19.562 | +0.671 [+0.336, +0.979] | 0.038 | 77.2% | 50.8 |

- Boosting beats the constant in rolling origin by 0.05 tokens, or 0.3%. On validation the interval includes zero.
- The gain comes from repeats: 0.30 tokens on the 558 rows with a finished repeat, 0.01 on the other 3,675. Removing the
  same-size output features raises log error by 0.0030 [+0.0010, +0.0052]; removing input size changes it by -0.0001 [-0.0010, +0.0009].
- The conformal interval covers 82% and 79%, close to the nominal 80%, but is no sharper than the constant's: 48.6 against 47.4
  tokens wide in rolling origin, 44.8 against 47.0 on validation.

**Test rows, scored once after these choices.** They are not pristine: earlier work already reported results on them,
and converting the v1 models recomputed those published scores.
Constant 20.087, boosting 19.963, change -0.125 [-0.182, -0.056], rank correlation 0.18, coverage 80.4%. This agrees with
a real but small effect (0.6%) and does not change the recommendation.

## 3. Does it matter for scheduling?

Validation rows replayed through `engine.take`. On-time means a first token within 1 second. The first three number columns
average 12 conditions (2, 4, 6, 8 workers at 0.5x, 1x, 2x load); the last three are 4 workers at 1x.

| Rule | On time | Points gained over the constant | Over uncapped prompt length | On time of 1,764 | Long-request p95 | Completion p95 |
|---|---|---|---|---|---|---|
| arrival order | 59.7% | -1.63 [-2.06, -1.24] |  | 1075 | 5,939 ms | 6,283 ms |
| constant, capped. Identical to prompt length alone, capped | 61.3% | +0.00 [+0.00, +0.00] |  | 1112 | 6,080 ms | 6,228 ms |
| gbdt-v2, capped | 61.4% | +0.08 [-0.05, +0.17] |  | 1119 | 6,036 ms | 6,186 ms |
| tree-v2, capped | 61.3% | -0.02 [-0.18, +0.10] |  | 1107 | 6,071 ms | 6,164 ms |
| mlp-v2, capped | 61.3% | -0.04 [-0.26, +0.16] |  | 1116 | 6,096 ms | 6,256 ms |
| **perfect oracle, capped** | 62.2% | +0.86 [+0.62, +1.14] |  | 1140 | 6,011 ms | 6,169 ms |
| prompt length alone, uncapped | 78.4% | +17.08 [+13.34, +22.09] |  | 1445 | 13,813 ms | 5,890 ms |
| gbdt-v2, uncapped | 78.6% | +17.28 [+13.49, +22.40] | +0.20 [-0.18, +0.64] | 1461 | 14,082 ms | 5,899 ms |
| **perfect oracle, uncapped** | 83.1% | +21.76 [+17.93, +26.82] | +4.68 [+3.37, +6.47] | 1524 | 9,563 ms | 4,609 ms |

- **Boosting's gain cannot be told from zero**, capped (+0.08 points) or uncapped (+0.20).
- **The cap limits the result, not the prediction.** Removing it gains 17.1 points with no model at all, but raises long-request
  p95 by 127% [+52, +189] at 4 workers. Work on that trade-off is worth more than work on the estimator.
- Without a cap, a perfect prediction would be worth 4.7 points [+3.37, +6.47], so request text or metadata could pay off there.
- On-time points gained under the cap by rank correlation of a simulated estimator: 0.08 gives +0.10; 0.17 gives +0.14; 0.26 gives +0.26; 0.44 gives +0.45; 0.63 gives +0.60; 0.85 gives +0.77; 1.00 gives +0.86.

## 4. Limits

- The trace has no finish times. Training features use those of a simulated arrival-order run with four workers.
- The 10 s window was found on train and validation rows, then confirmed on the training rows alone. Three boosting settings
  were compared inside the training rows, and the smallest won. The first rolling folds overlap those rows, so that interval is slightly optimistic.
- The network was tried in one configuration only. The tree's settings were the best of three in an earlier, interrupted run on the same training folds.
- **Unfinished:** the linear quantile model completed only its settings search inside the training rows. Its log error there was 0.5615, against
  0.5588 for boosting and 0.5616 for the constant on the same rows, so it showed no sign of an advantage. The online model was never run on data. Neither has an artifact.
- Scheduling intervals resample request outcomes and do not re-simulate the queue. Validation has about 18 blocks, so the p95 intervals are rough.

## 5. Reproduce

```
python3 ml/convert_v1.py && python3 ml/analysis.py
python3 ml/train.py gbdt & python3 ml/train.py mlp & python3 ml/train.py tree & wait
node ml/replay.mjs && python3 ml/evaluate.py
node --test test/ml-runtime.test.mjs test/ml-features.test.mjs test/ml-models.test.mjs
```

All numbers above are read from `ml/results/evaluation.json`.
