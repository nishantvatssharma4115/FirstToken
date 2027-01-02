# The model that reads the prompt

An optional estimator guesses from the text of a request how long the answer will be. The rule `guarded` then serves the request with the least expected work
first, and nobody is overtaken more than three times. It is **off by default**, and the one model that exists was **rejected**: on new prompts it ordered 68.9% of the pairs right, prompt length 63.1%, and that difference could be chance. Protocol: [ml/length/PROTOCOL.md](../ml/length/PROTOCOL.md).

## Switch it on and off

```bash
FIRSTTOKEN_LENGTH_MODEL=prompt-ridge-v1 node serve.js --real
```

Naming a rejected model works on purpose, for experiments. Then choose the rule "Predicted, capped" on the page. The value `champion` takes whatever is in charge in the registry. Without the variable nothing changes:
the queue, the rules and the stored results are the same as before. To switch it off, start without the variable.

## What happens with a request

1. The gateway gets a prompt and an answer limit. It counts signs in the prompt, for example "one sentence", "write", a number of words. The features are in `ml/prompt-features.mjs`.
2. A registered model turns them into a low, a middle and a high guess in tokens, never more than the limit.
3. The queue keeps the number. The prompt is not kept by the estimator, and no text reaches metrics, logs or the database.
4. When the answer is finished, its true length is compared with the guess. That is only for watching. A true length never changes a later guess. It can only switch the model off, through the watch on drift.

## When it does not trust itself

Then the request gets a fixed length, whatever its answer limit. If that happens to everybody, the order is that of the shortest prompt with the same limit on overtaking.

| Reason | When |
|---|---|
| `no_prompt` | Only a size was sent, or the request came back after a restart |
| `other_model` | The request asks for, or the workers run, another language model than the one it learned from |
| `unusual_prompt` | More than twice as long as the longest prompt in training, less than half as long as the shortest, or unlike them in its signs |
| `bad_value` | Not a number, out of order, below 1 or above 4,096 tokens |
| `error` | The model or the features failed |
| `too_slow`, `resting` | One guess took more than 5 ms. After three in a row it rests for 30 s |
| `drift` | Fewer than half of the last answers (at least 50) were inside the 80% range. Only requests whose limit left room for a longer answer are counted. It stays off until the gateway starts again |

If the file is missing, has changed, was made for another model or for other features, the gateway starts without it and says why under `GET /v1/prediction`.
It learned from answers at temperature 0. Requests with another temperature are predicted as well, and nobody has measured how well.

## Watching it

`GET /v1/prediction` has the registry, the model in use and its counters. `GET /metrics` has `firsttoken_predictions_total`, `firsttoken_prediction_paused`,
`firsttoken_prediction_inside_interval_ratio` and `firsttoken_prediction_drift`. Labels hold fixed words only.

## Train, test, decide

Each line needs the one before. The test refuses to run twice by accident.

```bash
python3 ml/length/study.py select
```

```bash
python3 ml/length/study.py freeze
```

```bash
node real/length-collect.mjs test
```

```bash
python3 ml/length/study.py test
```

```bash
node mlops/length.mjs evaluate prompt-ridge-v1
```

The files for the pages come last: `node ml/length/cost.mjs`, `node real/length-trials.mjs --forecast`, `node ml/length/report.mjs`.

`evaluate` reads the stored evidence for exactly this file, checks the gates of `mlops/length/policy.json` and writes down the result. `promote` refuses a model that
has not passed every gate. `reject --reason "..."` and `rollback` work as in the older registry, see [ops/RUNBOOK.md](../ops/RUNBOOK.md). Nothing is promoted by itself.
