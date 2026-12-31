# Protocol: do scheduling rules help a real local model?

Written before any rule was compared on real answers. Anything changed later is listed at the end with its reason.

## Questions

1. With more demand than the machine can serve at once, does *shortest prompt first* lower the mean time until a person sees the first word,
   compared with arrival order?
2. Who pays? Does it make people with long prompts wait longer, and does a bypass limit or credit for waiting repair that?
3. Does the rule matter at all when the machine is mostly idle?
4. Does the simulator, calibrated on other prompts, predict the measured times and the ranking of the rules?

Expected before measuring: yes for 1; long prompts pay in 2, less with a limit; no clear difference in 3; 4 is open.
A result against these expectations is reported in the same place and the same way.

## What is compared

| Rule | Setting | Why it is in |
|---|---|---|
| `fifo` | none | the baseline, and what every model server does by default |
| `short` | none | the strongest rule that needs no prediction |
| `capped` (`simple`) | at most 3 later requests may go first | the project's compromise so far |
| `aging` | prompt size only, credit per ms waited chosen on the DEVELOPMENT prompts in the simulator | bounds overtaking by time instead of by count |

Rules that need a predicted answer length are left out: the current predictor is a constant, so they would order exactly like `short`.
No rule sees the category, the expected shape, or the length of an answer. The gateway receives the prompt and the answer limit, nothing else.

## Data

`workloads/`: calibration prompts fit the simulator's speeds. Development prompts choose the aging credit. Validation prompts test the simulator
once. Evaluation prompts (100, frozen by SHA-256 in the manifest) are used for the comparison of rules only.

## Design

- A **trial** draws prompts and Poisson arrival times from a seed. Every rule serves the same trial. The order of the rules within a trial is drawn at random.
- Load is the mean arrival rate divided by what the machine can finish, with the service time from the calibration.
- Conditions: light (0.5), busy (0.9), overload (1.3), and a burst (everything within half a second).
- The number of trials is fixed before the first run. No trial is added because of what the results look like. If a run is interrupted, whole
  trials are reported and the rest is named as missing.
- One model server and one gateway process per session, a warm-up on development prompts that is thrown away, prompt cache off,
  temperature 0, fixed seed, context 4096, and as many places in the model server as workers.
- Before each run the queue is empty and every slot is free. Memory, swap, graphics chip and processor use, and power state are recorded per run.

## Measures

- **Main measure:** mean time to the first visible text, seen by the client: from sending the request until the first piece of the answer that is
  not blank arrives over HTTP.
- **For the losers:** the same mean for long prompts only (400 tokens or more), the longest wait of a run, how often a request was overtaken.
- **Fairness:** Jain's index over requests of (time needed alone / time in the system), and the longest wait. They can disagree, so both are shown.
- **Machine:** time to finish the whole workload and tokens written, which a rule should not change.
- Requests that fail, time out or are refused stay in the denominator of every rate and are counted next to every average.

## Statistics

The unit is the trial. For each rule: mean of the per-trial differences from arrival order, with a 95% Student t interval. An interval that
contains zero is called "no clear difference". One main measure and three rules under four conditions make 12 comparisons; the other measures are
descriptive. Percentiles above the 90th are not reported. With this few trials the study is **exploratory**: it is about one machine, one model
and one set of prompts.
