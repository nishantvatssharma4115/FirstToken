# Protocol: do scheduling rules help a real local model?

Written before any rule was compared on real answers. An independent review of the first version found twelve problems, among them two faults in
the code; this is the corrected version. Anything changed after the first comparison is listed at the end with its reason.

## Questions

1. With more demand than the machine can serve at once, does *shortest prompt first* lower the mean time until a person sees the first word,
   compared with arrival order? **Main comparison: `short` against `fifo` under overload. Second: the same under the busy condition.**
2. Who pays? Does it make people with long prompts wait longer, and does a bypass limit or credit for waiting repair that?
3. Does the rule matter at all when the machine is mostly idle?
4. What matters more: the rule, or how many requests the machine works on at once?
5. Does the simulator, calibrated on other prompts, predict the measured times and the ranking of the rules?

Expected before measuring: yes for 1; long prompts pay in 2, less with a limit; little difference in 3; 4 and 5 are open.
A result against these expectations is reported in the same place and the same way.

## What is compared

| Rule | Setting | Why it is in |
|---|---|---|
| `fifo` | none | the baseline, and what every model server does by default |
| `short` | none | the strongest rule that needs no prediction |
| `capped` (`simple`) | at most 3 later requests may go first | the project's compromise so far |
| `aging` | prompt size only. Credit: the smallest whose longest wait is at most 25% above that of arrival order, in the calibrated simulator on DEVELOPMENT prompts | bounds overtaking by time instead of by count |

Rules that need a predicted answer length are left out: the current predictor is a constant, so they would order exactly like `short`.
No rule sees the category, the expected shape, or the length of an answer. The gateway receives the prompt and the answer limit, nothing else.

## Data

`workloads/`: calibration prompts fit the simulator's speeds. Development prompts choose the aging credit. Validation prompts test the calibrated
simulator before the comparison. Evaluation prompts (100, frozen by SHA-256 in the manifest) are used for the comparison of rules, and for testing
the simulator a second time. A separate small study of answer lengths (`lengths.mjs`) learns from the first three splits and is tested on the evaluation prompts.

## Design

- A **trial** is a draw of prompts and arrival times from a seed: equal numbers from the four shapes (short or long prompt, short or long expected
  answer), exponential gaps, stretched so that the estimated work equals the stated load. Every rule serves the same trial.
- The order of the rules within a trial follows a Williams square, so over four trials every rule is once in every place.
- **Load** is the estimated work of the trial divided by what the machine can finish until the last arrival. Every run starts from an empty queue and ends
  when everything is answered. It is a wave of requests, not a steady state. The load really reached is reported.
- **Main study:** 4 workers, because this machine writes twice as many tokens per second with 4 requests at once as with 1. 32 requests per trial.
  Overload (1.3) 8 trials, busy (0.9) 8 trials, burst (everything within half a second) 4 trials, light (0.5) 4 trials with `fifo` and `short` only.
- **Side study:** 1 worker, `fifo` and `short`, 4 trials of a burst of 24, and the same trials with 4 workers, for question 4.
- **What this can find** (`power.mjs`, simulated on development prompts before the first run): with 8 trials, `short` against `fifo` would be noticed in
  about 93 of 100 studies under overload (expected effect about 18%) and in 30 of 100 under the busy condition (about 7%, less than the 10% that
  matters here). With everybody at once, 4 trials are enough (about 34%). So "undecided" under the busy condition would be no surprise.
- The aging credit chosen by the rule above, on development prompts: 0.1.
- The number of trials is fixed before the first run. The program shows no result of a rule while it runs. An interrupted trial is repeated whole.
- One model server and one gateway process per session, a warm-up on development prompts that is thrown away, prompt cache off,
  temperature 0, fixed seed, context 4096, and exactly as many places in the model server as workers.
- Before each run the queue is empty and every slot is free. The experiment stops if Low Power Mode is switched, because it changes the speed several times over.
  If the computer sleeps during a run (closing the lid does that whatever a program asks), the whole trial is set aside in a file of its own and repeated. Memory, swap, graphics chip and
  processor use are recorded per run, and writing speed by rule and by place in the trial is checked for drift.

## Measures

- **Main measure:** mean time to the first visible text, seen by the client: from sending the request until the first piece of the answer that is
  not blank arrives over HTTP.
- **For the losers:** the same mean for long prompts only (400 tokens or more), the longest wait of a run, how often a request was overtaken.
- **On time:** first text within 10 seconds, the time after which people usually turn to something else.
- **Fairness:** Jain's index over requests of (time needed alone / time in the system), and the longest wait. They can disagree, so both are shown.
- **Machine:** time to finish the whole workload and tokens written, which a rule should not change.
- Requests that fail, time out or are refused stay in the denominator of every rate. A trial in which the rules finish different numbers of requests is named.

## Statistics

The unit is the trial. For each rule: mean of the per-trial differences from arrival order, with a 95% Student t interval. If the interval excludes
zero, the rule is called sooner or later. If the whole interval lies within 10% of the arrival-order mean, the difference does not matter.
Otherwise the answer is **undecided**. Only the two comparisons named in question 1 are tests; the others describe, and with this many intervals one
of them can exclude zero by chance. Percentiles above the 90th are not reported. The study is **exploratory**: one machine, one model, one set of prompts.

The simulator counts as useful if it ranks the rules as measured wherever the measured difference is clear, and if its mean time per condition is within 15%.
It receives the measured answer lengths, because it must know how long the machine is busy; the simulated rules do not see them.

## Added on 1 January 2027, 22:20, while the first trial was running and before any result of a rule had been seen

Connecting the charger made macOS start its own maintenance (updates, photo analysis), which shares the processor and the graphics chip. Nothing is switched off for
the experiment. Instead, fixed in advance: a trial is called **uneven** if the median writing time per token of its slowest run is more than 25% above that
of its fastest run, among the runs of that trial. The main result uses **all** trials. Next to it stands the same analysis without the uneven ones, and how many
there were. If the two disagree about a conclusion, the conclusion is called undecided.

Noted by a reviewer at 22:25, before any result was seen: part of the unevenness can come from the rules themselves, because writing pauses while another prompt is
read and the order decides when. So an uneven trial is not proof of interference. The rule above stays as it was written.
