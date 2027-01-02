# Session 1: final report

2 January 2027. A real language model behind FirstToken, and an honest test of whether scheduling rules help.

**In short.** With more demand than the laptop can serve, all three rules that prefer short prompts bring the first word sooner than arrival order. Shortest first saves 2.6 s of 8.0 s. A few people pay with a wait that is 17 s longer, and a limit of three overtakes avoids most of that and keeps 69% of the gain. At lower demand the study could not decide. The simulator gets the direction right but misses the accuracy that was demanded in advance. The side study of one place against four is finished too (2 January, 8 runs each, no open run): for a burst of 24 requests, the number of places matters more than the rule.

Each statement below is marked: **measured** (real model, stored record), **simulated**, **tested** (an automatic test that can fail), or **looked at** (by eye or by reading).

## 1. What was implemented since `7f4ce2f`

| Part | Where |
|---|---|
| Adapter for a local llama.cpp server: streaming, exact token counts, progress while reading, error codes, limits | `llama-worker.js`, `runtime/upstream.js` |
| Start, watch and stop the model server; never download, never fall back to the mock | `runtime/llama-server.js`, `serve.js --real` |
| Time stamps for every step of a request, and generation settings in the API | `queue.js`, `runtime/api-v1.js` |
| 192 written prompts in four separate groups (calibration 32, development 30, validation 30, evaluation 100) | `workloads/` |
| Protocol, plans, hardware test, calibration, runner, analysis, simulator comparison, study of answer lengths, count of all answers | `real/` |
| Pages "Real model" and "Measured" | `web/app/` |
| Research report with 22 sections, built from the data. Its sentences stop the build if the data does not support them | `research/REAL_MODEL.md`, `research/real-report.mjs`, `research/real-conclusions.mjs` |
| Learning chapter on real models with exercises, operating guide | `docs/LEARN_REAL_MODEL.md`, `docs/REAL_MODEL.md` |
| A stand-in for llama-server, for tests | `testing/fake-llama.mjs` |

## 2. Commit and working tree

Branch `main`, the measured and verified state is commit `07f2ef4`. The working tree is clean after the commit that contains this report. Everything was pushed to GitHub on 2 January, after both sessions, with your permission. Session 2 is merged into `main`.

## 3. Model and runtime

Qwen2.5-1.5B-Instruct, 4-bit (Q4_K_M), 1,117,320,736 bytes, Apache 2.0, SHA-256 `6a1a2eb6…407e`, downloaded once with permission from the official repository. llama.cpp 0.7.0 (build 11669). Apple M3, 8 GB, macOS 27.3.1, Node 22.18.0. Four places with 4,096 tokens each, prompt cache off, temperature 0, fixed seed, all layers on the GPU, loopback only. Everything is stored in `environment` of [real-policies.json](research/results/real-policies.json).

## 4. How many real answers

Recorded one by one (**measured**, [real-ledger.json](research/results/real-ledger.json)):

| File | Used in results | Runs | Attempted | Finished | Failed | Cancelled or refused | Cut at the answer limit |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| lengths.jsonl | yes | 3 | 92 | 92 | 0 | 0 | 44 |
| main-4-workers.jsonl | yes | 88 | 2816 | 2816 | 0 | 0 | 1324 |
| side-1-worker.jsonl | yes | 8 | 192 | 192 | 0 | 0 | 100 |
| side-1-worker.set-aside.jsonl | no, set aside | 1 | 24 | 24 | 0 | 0 | 12 |
| side-4-workers.jsonl | yes | 8 | 192 | 192 | 0 | 0 | 96 |
| side-4-workers.set-aside.jsonl | no, set aside | 1 | 24 | 24 | 0 | 0 | 12 |
| validation-4-workers.jsonl | yes | 8 | 192 | 192 | 0 | 0 | 92 |

**3,532 attempted, 3,532 finished, 0 failed.** 48 of them belong to two trials that were interrupted by the battery guard. They are kept but not used. In the main study all 88 planned runs exist exactly once.

From tests that store only summaries, so the number follows from the program:

| What | Attempted | Finished |
| --- | ---: | ---: |
| real-hardware-low-power | 191 | all |
| real-hardware | 249 | all |
| calibration, rehearsal on a busy machine, never saved | 74 | the 32 alone finished; for the rest no count was kept |
| calibration during which the computer slept, thrown away | 74 | the 32 alone finished; for the rest no count was kept |
| calibration in use | 74 | the 32 alone finished; for the rest no count was kept |
| warm-ups of the experiments, thrown away | 40 | no count was kept |

Not counted: requests sent by hand, listed in the file. "Cut at the answer limit" means that the answer reached the length that was asked for. The limits were set on purpose, to keep the work the same. So 47% of the answers in the main study end at their limit.

## 5. Hardware (**measured**)

|  | Normal power | Low Power Mode |
| --- | ---: | ---: |
| Reading, tokens per second | 824 | 275 |
| 1 at once: tokens per second, all together | 52 | 24 |
| 1 at once: first text, ms | 451 | 808 |
| 1 at once: gap between tokens, ms | 13.6 | 32.5 |
| 2 at once: tokens per second, all together | 75.2 | 30.3 |
| 2 at once: first text, ms | 826 | 1572 |
| 2 at once: gap between tokens, ms | 18.1 | 48.1 |
| 4 at once: tokens per second, all together | 110 | 50.6 |
| 4 at once: first text, ms | 1645 | 3075 |
| 4 at once: gap between tokens, ms | 19.3 | 46.7 |

- Four requests to a server with two places: two of them waited inside the server, where no rule can see them. So FirstToken never sends more than the server has places for.
- The same prompt again with the prompt cache on: 16 ms until the first text, without it 1,898 ms.
- 150 s of steady work, two at once: writing stayed between 54 and 56 tokens per second per answer. No slowdown from heat was seen.
- A cancelled request: while the model writes, it stops after about 20 ms. While it reads, it reads to the end, up to 3.7 s here. See defect 9.

Data: [real-hardware.json](research/results/real-hardware.json), [real-hardware-low-power.json](research/results/real-hardware-low-power.json).

## 6. Every condition and every rule (**measured**)

Intervals are 95%, over trials. A negative number means sooner than arrival order.

| Demand | Rule | Trials | First text, mean s | Against arrival order, s | Long prompts, s | Short prompts, s | Conclusion |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Overload | Arrival order | 8 | 7.98 |  |  |  | reference |
| Overload | Shortest prompt first | 8 | 5.40 | −2.58 [−4.01, −1.14] | +0.7 [−0.1, 1.4] | −5.8 [−8.4, −3.2] | sooner |
| Overload | Shortest first, limit 3 | 8 | 6.21 | −1.77 [−3.01, −0.52] | +0.2 [−1.1, 1.4] | −3.7 [−5.3, −2.1] | sooner |
| Overload | Shortest first, credit for waiting | 8 | 5.53 | −2.45 [−3.92, −0.98] | +0.5 [−0.6, 1.6] | −5.4 [−7.9, −2.9] | sooner |
| Busy | Arrival order | 8 | 2.29 |  |  |  | reference |
| Busy | Shortest prompt first | 8 | 1.82 | −0.46 [−1.15, 0.22] | −0.2 [−0.7, 0.4] | −0.8 [−1.6, 0.1] | undecided |
| Busy | Shortest first, limit 3 | 8 | 1.88 | −0.41 [−1.05, 0.24] | −0.1 [−0.7, 0.4] | −0.7 [−1.5, 0.2] | undecided |
| Busy | Shortest first, credit for waiting | 8 | 1.98 | −0.31 [−0.88, 0.27] | +0.0 [−0.4, 0.5] | −0.6 [−1.4, 0.2] | undecided |
| Everybody at once | Arrival order | 4 | 25.69 |  |  |  | reference |
| Everybody at once | Shortest prompt first | 4 | 20.99 | −4.70 [−6.82, −2.58] | +4.4 [−1.6, 10.4] | −13.8 [−17.2, −10.4] | undecided |
| Everybody at once | Shortest first, limit 3 | 4 | 24.19 | −1.50 [−3.03, 0.02] | +2.4 [0.6, 4.1] | −5.4 [−7.7, −3.0] | undecided |
| Everybody at once | Shortest first, credit for waiting | 4 | 20.31 | −5.38 [−8.78, −1.98] | +3.5 [−3.2, 10.3] | −14.3 [−18.4, −10.1] | undecided |
| Light | Arrival order | 4 | 1.18 |  |  |  | reference |
| Light | Shortest prompt first | 4 | 1.14 | −0.04 [−0.20, 0.11] | −0.0 [−0.2, 0.1] | −0.1 [−0.2, 0.1] | undecided |

A side study with 24 requests at once: the first text came after 40.0 s in arrival order with one place, 31.2 s with shortest first, 17.8 s with four places, and 12.5 s with both. So serving several at once helps more than the rule, and both together are best. 4 trials, all clear, but the runs with one place were all made before those with four.

Two comparisons were the main ones, fixed in advance: shortest first against arrival order under overload (**sooner**) and at busy load (**undecided**). "Everybody at once" looks clear for two rules, but 3 of its 4 trials were uneven, which means that the machine wrote more than 25% slower for one rule than for another. By a rule added while the first trial was running, before any comparison had been looked at, such a result has to survive without those trials. It cannot, so it counts as undecided.

The rule or the number of workers? **Answered for a burst of 24 requests:** the number of places matters more. With one place, even shortest first was still 13.3 s [6.5, 20.2] later than four places in arrival order. Not answered for steady demand, and the two blocks ran one after the other.

## 7. Uncertainty and fairness (**measured**)

| Demand | Rule | Jain's index | Difference | Longest wait in a run, mean s | Difference, s | Overtaken at most |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Overload | Arrival order | 0.680 |  | 15.1 |  | 0 |
| Overload | Shortest prompt first | 0.770 | +0.090 [0.034, 0.147] | 32.1 | +17.0 [9.5, 24.4] | 24 |
| Overload | Shortest first, limit 3 | 0.728 | +0.048 [0.010, 0.086] | 16.0 | +0.9 [−1.4, 3.1] | 3 |
| Overload | Shortest first, credit for waiting | 0.755 | +0.075 [0.035, 0.115] | 20.8 | +5.7 [3.6, 7.8] | 13 |
| Busy | Arrival order | 0.826 |  | 8.1 |  | 0 |
| Busy | Shortest prompt first | 0.848 | +0.022 [−0.004, 0.048] | 8.2 | +0.1 [−2.8, 3.1] | 6 |
| Busy | Shortest first, limit 3 | 0.849 | +0.024 [−0.002, 0.049] | 7.7 | −0.4 [−2.6, 1.9] | 3 |
| Busy | Shortest first, credit for waiting | 0.843 | +0.017 [0.003, 0.031] | 7.9 | −0.2 [−2.6, 2.2] | 5 |
| Everybody at once | Arrival order | 0.495 |  | 53.2 |  | 0 |
| Everybody at once | Shortest prompt first | 0.508 | +0.013 [−0.065, 0.090] | 52.7 | −0.5 [−4.3, 3.3] | 23 |
| Everybody at once | Shortest first, limit 3 | 0.498 | +0.003 [−0.056, 0.062] | 52.5 | −0.7 [−2.5, 1.2] | 3 |
| Everybody at once | Shortest first, credit for waiting | 0.506 | +0.011 [−0.056, 0.078] | 52.6 | −0.7 [−4.7, 3.4] | 23 |
| Light | Arrival order | 0.902 |  | 4.5 |  | 0 |
| Light | Shortest prompt first | 0.902 | 0.000 [−0.017, 0.017] | 5.3 | +0.7 [−1.4, 2.9] | 1 |

Jain's index compares how much each request was slowed down. 1 is perfectly even. It rises with every rule under overload, and the longest wait rises too with two of them. So "fairer" depends on the meaning. With the limit of three, the longest wait is 16.1 s [7.3, 24.9] shorter than with shortest first and 4.9 s [1.9, 7.9] shorter than with the credit. Against arrival order a small rise is likely (6 of 8 trials) but not shown. It keeps 69% of the gain. Preferring it is a judgement made after seeing the results.

The charger was unplugged at about 23:04. 38 runs were on mains, 50 on battery. Every trial compares its rules within itself, and one trial contains both states. Under overload shortest first saved 3.2 to 6.0 s in the trials on mains and 0.4 to 2.6 s in those on battery. The direction is the same in all eight. The size is not, but the trials also differ in their prompts, so the power state cannot be named as the reason.

## 8. Simulation before and after calibration

| Data | Simulation | Requests | Mean absolute error, s | Root mean square error, s | Bias, s | Of the measured mean |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Validation prompts | calibrated | 192 | 1.36 | 3.05 | −0.31 | 13.0% |
| Validation prompts | original, before calibration | 192 | 8.75 | 11.25 | −8.73 | 83.1% |
| Evaluation prompts (main study) | calibrated | 2816 | 1.48 | 3.45 | −0.78 | 20.4% |
| Evaluation prompts (main study) | original, before calibration | 2816 | 6.13 | 10.43 | −6.13 | 84.4% |

| Demand | Rule | Error of the calibrated simulation | Error of the original |
| --- | ---: | ---: | ---: |
| overload | fifo | −9.8% | −99.0% |
| overload | short | −9.7% | −98.6% |
| overload | capped | −4.4% | −98.7% |
| overload | aging | −6.8% | −98.6% |
| busy | fifo | −23.8% | −97.0% |
| busy | short | −9.2% | −96.2% |
| busy | capped | −12.2% | −96.3% |
| busy | aging | −15.6% | −96.5% |
| burst | fifo | −6.0% | −76.3% |
| burst | short | −18.0% | −72.9% |
| burst | capped | −8.5% | −75.3% |
| burst | aging | −15.1% | −71.4% |
| light | fifo | −14.4% | −94.2% |
| light | short | −11.2% | −94.0% |

The criterion was written down before measuring: every mean within 15%, and the right order wherever the measured difference is clear. **It is not met.** The direction is right in 10 of 10 clear pairs, but 4 of 14 means are more than 15% off. All errors point the same way: the simulator is too optimistic. It was not adjusted afterwards. Looked at later: it had been calibrated on battery, and for the trials on battery its means are off by only +2% (overload) and −5% (busy), on mains by −19% and −29%. Data: [real-simulation.json](research/results/real-simulation.json), [real-simulation-validation.json](research/results/real-simulation-validation.json).

## 9. Defects

| # | Defect | State |
|---|---|---|
| 1 | The list of runs was nested, so the first version of the experiment would have run nothing | Fixed, tested. Found by the review of the method |
| 2 | The waiting credit used an assumed reading speed of 12,000 tokens per second, which made the rule equal to arrival order | Fixed, tested. Same review, which found 12 problems in all |
| 3 | Ten defects in the adapter and its start and stop, found by breaking things on purpose | Fixed, 37 tests |
| 4 | A calibration was saved although the computer had slept during it | Thrown away. Sleep is now noticed, tested |
| 5 | The choice of the waiting credit first ran with one worker, so without a real queue | Fixed and repeated, before any comparison |
| 6 | The runner and its keep-awake helper waited for each other. **The study stood still from 31 December 23:18 to 1 January 22:10** | Fixed. I also told you at first that nothing was running, which was wrong |
| 7 | I had claimed that heat slows writing down. That compared one answer alone with two at once | Corrected everywhere |
| 8 | 13 findings of a code review, for example a load figure at half its true value and a page that quoted unproven differences | Fixed, tests pass |
| 9 | A cancelled request counted as gone when the connection closed, but the model read on for up to 3.7 s. The next request would have waited in a hidden queue | Fixed today, tested, and confirmed with the real model: the place is now held until the server has let go. The study is not affected, because it cancels nothing |
| 10 | The runner kept the runs of an unfinished trial in memory, and two runners could have run at once | Fixed today, tested |
| 11 | An unknown `FIRSTTOKEN_WORKER` started the mock without a word | Fixed today, tested |
| 12 | The results page said "on mains power" for a study that was mostly on battery | Fixed today |
| 13 | An independent reviewer recomputed every table from the raw records with separate code. **The numbers agree.** 8 sentences claimed more than the data shows, for example that the limit "avoids" the longer wait, and that every answer arrived completely | Corrected in the report and in 7 documents |

Known and left: requests that arrive while the model still loads use up their retries quickly. If the model server returns with fewer places, nothing lowers the number of workers. If the gateway is killed with SIGKILL, the model server stays.

## 10. Regression (**tested**)

`node ops/verify.mjs` on 2 January: **6 of 6 steps passed, 346 of 346 tests**, none skipped. At the start of the session there were 281. The original benchmark is recalculated exactly (60 results in 12 conditions), and the frozen files are unchanged. Machine-readable: [ops/last-verify.json](ops/last-verify.json). These tests ran on this Mac only. Later counts are in the reports of Sessions 2 and 3.

## 11. In the browser (**looked at**, 2 January, with the real model)

- "Real model": eight prompts sent, answers streamed, one cancelled while waiting, the same set sent again with another rule, and both runs compared.
- "Measured": the finished study, all numbers as in the file, both downloads (JSON and CSV).
- Widths 1024 and 375 pixels, no sideways scrolling, no message in the console.
- Not checked: a screen reader, and browsers other than Chromium.

## 12. Limitations and technical debt

- One laptop, one model, one runtime, prompts written for this study. Answer quality was not measured.
- Few trials: 8 and 4. Busy and "everybody at once" need more, in one power state.
- Waves of 32 requests that start from an empty queue, not hours of steady traffic.
- The prompt cache was off. With it, the order would change the cost of reading.
- The full list is in [KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md) and in sections 16 to 19 of [the research report](research/REAL_MODEL.md).

## 13. What was asked for and is not met

| Criterion | State |
|---|---|
| Level 1, ready for inference | Met |
| Level 2, real inference through the whole system | Met |
| Level 3, empirical validation | Measured completely, with one goal missed. The main study is complete. The simulator misses its criterion, which is a result and not a gap. The study of one place against four was finished on 2 January, 13:05 |
| Level 4, portfolio quality | Met as far as it can be judged from inside. Nobody outside has used or read it |
| Changes on GitHub | Done on 2 January, after you gave the permission again |

## 14. Ready for Session 2?

Yes. The baseline is verified, and the branch `session-2` has passed the same complete check on its own. The side studies were made afterwards from a frozen copy of the measured code (commit `5a7ce40`), so merging could not change them.

## 15. What Session 2 should do first

1. Merge the worker processes and repeat the complete check.
2. Measure what the separation costs compared with one process, and how long recovery takes.
3. Compare the routing rules, clearly marked as synthetic.
4. Repeat the side study with one and four places alternating, because the two blocks ran one after the other.
5. Later, in Session 3: more trials at busy load in one power state, the prompt cache, and a second machine.
