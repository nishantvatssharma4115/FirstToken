# Protocol: can the work of a request be predicted from its prompt, and does that help?

Written on 2 January 2027 before any answer to the new prompts existed. Changes made later are listed at the end with time and reason.

## The decision

Should FirstToken offer a rule that orders requests by *predicted* work, instead of by the length of the prompt? The answer is yes only if every gate
below is passed. "Not shown" counts as no: the simple rule stays.

## What is predicted

| Word | Meaning |
|---|---|
| Full length | Tokens the model writes until it stops by itself. Unknown when an answer is cut off: then only "at least this long" is known |
| Served length | `min(full length, answer limit)`, what a request really costs. Tokens |
| Work | Milliseconds: prompt tokens × reading time + served length × writing time, at the speeds of `research/results/real-calibration.json` |

At temperature 0 the limit does not change the text, it only cuts it. So each prompt is answered **once** with a limit of 1,024, and the served length under any
smaller limit follows by arithmetic. A sample of 24 prompts is answered again with its real limit to check that.

The predictor learns `log(1 + full length)`. Answers that reach 1,024 are kept with the value 1,024 and counted in every table.

## Data

- **Exploratory, used for nothing but ideas:** the 92 and 100 prompts of Session 1. Many of their answers were cut off, and their limits were set by hand to fit the expected answer.
- **Training:** 200 new prompts in 40 families. **Test:** 200 other prompts in 40 other families with other documents, by another author.
  A family is one kind of request with its own wording. The families, not the prompts, are the independent pieces.
- The author of the test set had not seen the training prompts or any code, but **did know the goal** of the study. So the set is independent, not blind to the purpose.
  Both authors are language models of the same maker. Nobody can claim that these are real users.
- The person who builds the predictor does not read the test prompts, and no test answer exists until the model is frozen and committed.
- 5 test prompts share a stock phrase of eight words with the training set. The result is also given without them.

## Three kinds of limit

| Name | Limit | Why |
|---|---|---|
| **equal** | 1,024 for everybody | The main case. The limit says nothing, as in most chat products |
| app | What a developer would have set for this kind of request | Realistic when every feature has its own limit. The limit then carries the developer's guess |
| lot | 128, 256, 512 or 1,024, drawn by lot | The limit caps the work but knows nothing of the request |

How much of a predictor's quality comes from the limit alone is the difference between its results in *app* and *equal*.

## What is compared

Inputs: nothing (constant), prompt length, answer limit only, words of the prompt with its length, words with length and limit. In every case the prediction of the
full length is cut at the limit, because the limit is known.

Models: ridge regression, gradient-boosted trees, ridge on hashed words. A small neural network is trained **only if** the trees beat ridge on the same inputs in
cross-validation by at least 0.01 in pair order, with a 95% interval above zero. Without that there is no sign of a shape that a line misses.

Selection happens in the training set alone, by 10-fold cross-validation with whole families held out, repeated with 5 different splits, on the *equal* limit. The simplest model
within 0.01 of the best is taken. The order from simple to complex: constant, prompt length, ridge, ridge on hashed words, trees, neural network. Then it is
fitted on all training prompts, written to a file with its fingerprint, and committed. After that the test answers are collected.

**Measures.** Main: *pair order*, the share of pairs whose work differs by at least 200 ms that are put in the right order, ties count half. 0.5 is a coin.
Also: rank correlation, mean absolute error in tokens, median error factor, and how often the 80% interval is right.
Uncertainty: 2,000 bootstrap samples of whole families.

**Gates for the predictor, on the test set, equal limit:**

| Gate | Passed if |
|---|---|
| P1 order | pair order is at least 0.05 above ordering by prompt length, and the 95% interval of the difference is above 0 |
| P2 interval | the 80% interval holds for 70% to 90% of the answers |
| P3 cost | 99 of 100 predictions take at most 2 ms, in the gateway's language, on this computer |

If P1 fails, the predictor is rejected. The scheduling runs are still made, as a test of the whole path, and reported as such.

## Scheduling with the real model

Four rules, each on the same trials: `fifo` (arrival order), `short` (shortest prompt), `capped` (shortest prompt, at most 3 overtakes), `predicted`
(least predicted work, at most 3 overtakes, `guarded` with this predictor). All through the gateway with Qwen2.5-1.5B and four places.

- A **trial** is a set of test prompts with at most one of each family and arrival times from a seed. No prompt is in two trials of the same condition. Half the prompts have a document.
- Order of the rules within a trial: Williams square, so over four trials each rule is once in each place.
- The main condition uses the **equal** limit. The second condition uses the *app* limit on the same prompts, so the two conditions are not independent.
- Size, load and number of trials are chosen by simulation on **training** prompts and written into the plan file before the first run.
- The client knows the measured full lengths, only to space the arrivals to the stated load. The gateway gets prompt and limit, nothing else.
- Nothing about the rules is shown while it runs. An interrupted trial is set aside and repeated whole.

**Gates for the rule, equal limit:**

| Gate | Passed if |
|---|---|
| S1 value (**main measure**) | the mean time to the first visible text is lower with `predicted` than with `capped`: the 95% interval of the paired differences over trials is below 0, and the mean gain is at least 5% |
| S2 against the default | the same against `fifo`, without the 5% |
| H1 long prompts | for prompts of 400 tokens or more, the mean first text is at most 10% later than with `fifo`, and the upper end of the 95% interval at most 25% |
| H2 worst wait | the longest wait of a run is on average at most 10% longer than with `fifo`, and the upper end at most 25% |
| C1 completion | as many requests finish as with `fifo`, and the time to finish everything is at most 5% longer |

`capped` is the comparison that matters, because the two rules differ in nothing but the prediction. An interval that touches the line counts as not shown.

Also reported per trial: individual winners and losers, the first text of requests with long answers, uneven trials (writing speed more than 25% apart, as in `real/PROTOCOL.md`), power source, sleep and
errors. Simulated, synthetic and measured numbers never share a table without a label. The calibrated simulator missed its 15% criterion in four cells in Session 1, so it chooses the design and decides nothing.

## Two worker processes

One model server with four places. Three setups: the gateway alone with four places, one worker process with four places, two worker processes with two places each. Same prompts, arrival order,
everybody at once, order of the setups rotating. The question is what a process **costs**. More processes cannot be faster here: they share one graphics chip and the same four places.
If the difference between one and two processes is within 5% of the mean first text and of the total time, it is called practically equal; if the interval is wider than that, undecided.

## What may not happen

- No true answer length reaches a rule, a predictor or the gateway before the answer is finished.
- No prompt text and no answer is written to a log, a metric, a result file or the database. The test sets themselves are public files written for this purpose.
- No candidate becomes the default by itself. Promotion is a command that a person gives, and it refuses a candidate that has not passed.

## Changes after this was written

**2 January, 18:16, after the training answers and before any test answer.**

- The assumption "served = min(full, limit)" was checked on 24 training prompts: 23 agree exactly. One was full at 494 tokens and wrote at least 512 in the check.
  Answers that are written side by side can differ a little even at temperature 0. The trials use the lengths that were really served.
- Design of the trials, chosen by `node real/length-trials.mjs --design` on training prompts (`results/design.json`): 24 requests, 8 trials, demand 2.0 times what the
  machine can do. In the simulation a **perfect** predictor passes S1 there in 98% of the studies, so the trials can see an effect of the size that matters.
  16 requests in 12 trials would see it as well, but its short queues make the harm to long prompts look smaller, so the harder design was taken.
- **Expected result, written down now:** the simulation gives the real predictor about 2% over `capped` and lets it pass S1 almost never. This is a forecast, not evidence.

**2 January, after an independent review, before the test answers were judged and before the first scheduling trial.** No gate and no threshold changed.

- The cross-validated pair order compares prompts from different folds, which were judged by different fitted models. That pushes every fitted model down: a constant got
  0.564, although it must order exactly like prompt length (0.647). Counting only pairs inside one fold (`study.py within`), the chosen ridge has 0.697 against 0.645 for prompt length,
  +0.052 with an interval of -0.039 to +0.156, trees 0.671, hashed words 0.633. The choice is the same. The frozen model was not touched.
- For the same reason the forecast of "about 2%" above is probably too low. The design simulation used those predictions. It stays as it was written.
- Missing times could count as zero in the analysis and look like a gain. Now a comparison with a missing time has no result, and no result is never a pass.
- The gates now refuse a study with missing trials, open problems in the main condition, other evidence than the one that was evaluated, or a cost measured with another model.
- The relative limits of H1 and H2 divide by the mean of the reference and take it as fixed, as written above. The interval with a varying reference is reported next to it.
- The gateway gives an unusual prompt a fixed length instead of the model's. P1 and P2 judge the model itself. How many test prompts are affected is reported.
- Fallback requests keep the same length whatever their answer limit. The watch on drift ignores requests whose limit leaves no room for a longer answer.
