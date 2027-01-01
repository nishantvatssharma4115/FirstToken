# Session 1: a real language model

Started 31 December 2026, from commit `7f4ce2f` (281 tests, all checks passing, verified again before any change).
Goal: find out whether the scheduling results, so far simulated, survive a real model on this Mac.

## Decisions and why

| Decision | Reason |
|---|---|
| llama.cpp instead of Ollama | It was already installed. It reports progress while reading a prompt, exact token counts and its own timings, and lets us switch off its prompt cache and shared memory. Both would distort a comparison of rules |
| Qwen2.5-1.5B-Instruct, 4-bit, 1.12 GB | Fits an 8 GB Mac that already swaps. Free licence, ungated official file, answers directly without a hidden thinking phase, ordinary attention, so that reading cost grows evenly with length. A 3B model needs about 2 GB. Newer small models of the same size have hybrid attention and thinking modes, which would complicate the measurement |
| Places in the model server = at least the number of workers, never fewer | Otherwise a second queue forms inside the server and no rule decides anything |
| Temperature 0 and a fixed seed | The same prompt should get the same answer under every rule, so that answer length cannot be mistaken for an effect of the rule |
| Repetition is counted in trials, not requests | Requests in one queue delay each other |
| Analysis code written before any policy result existed | So that the numbers cannot shape the method |

## Log

- Baseline verified, corpus of 192 real prompts written and checked (calibration 32, development 30, validation 30, evaluation 100).
- Shared connection code moved out of the Ollama adapter (`runtime/upstream.js`), llama.cpp adapter added, 29 Ollama tests still pass.
- Model downloaded with the user's approval, fingerprint verified. First real answer: "Bonjour." at 22:19.
- The Mac was on battery with Low Power Mode on. Every run now records the power state.
- 22:19 to 22:35 hardware measured (`research/results/real-hardware.json`), on battery with Low Power Mode on. Reading about 275 tokens/s (it wandered between
  200 and 480), writing about 24 to 27 tokens/s alone. Four answers at once: 50.6 tokens/s together against 24.0 alone. Four requests to a server
  with 2 places: 2 of them waited inside the server. Same prompt twice with the cache on: 3080 ms, then 30 ms.
- An independent review of the method, before any comparison, found 12 problems. All fixed. The two worst: the list of runs was nested, so nothing would
  have run; and the live aging rule used 12,000 tokens/s instead of the measured speed, which made it arrival order.
- 22:45 The user switched Low Power Mode off. The first hardware results are kept as `real-hardware-low-power.json`; everything else is measured in the new state.
- Failure tests done (`test/llama-worker.test.mjs`, `test/llama-gateway.test.mjs`, 37 tests): ten defects found and fixed. Known and left: jobs submitted while the
  model is still loading use up their retries in under a second; if the model server comes back with fewer places than workers, nothing lowers the
  number of workers; if the gateway is killed with SIGKILL, the model server stays.
- 22:57 Hardware measured again at normal power (`real-hardware.json`): reading 824 tokens/s, writing 75 alone, 110 in total with four at once against 52 with one
  (whole workload). Under 150 s of steady load with two at once, writing stayed at about 55 tokens/s per answer. (An earlier version of this line said that it falls by a
  quarter from heat. That was wrong: it compared one answer alone with two at once.) Four workers confirmed.
- 23:07 First calibration thrown away: the lid was closed and the Mac slept 410 seconds inside it. The code had saved it without a word. Now a pause is
  detected in calibration and experiment; the calibration refuses to save, and the experiment repeats the whole trial.
- Second calibration: sound (four at once 1.89 times the throughput). Tuning first ran with one worker, so without a queue; fixed, credit 0.1 by the written rule.
- 31 Dec 23:12 to 23:18 validation plan run on the real model (192 answers, all finished). The simulator ranks the four rules as measured in both conditions; the means
  of all eight cells are within 13%. Single requests are less exact (mean absolute error 1.4 s). The original simulation with assumed speeds is off by 83%.
- The runner did not exit afterwards (it and its keep-awake helper waited for each other) and sat idle until 1 Jan 22:10. Fixed. It now also stops below 20% battery.
- 1 Jan 22:17:51 main study started, charger connected. macOS did update and iCloud work in the first minutes (load average up to 28). Look at trial 0 for it.
- 1 Jan: the user withdrew the approval to push. Nothing goes to GitHub without their word. They asked for `SESSION_01_FINAL_REPORT.md` with 15 named points.

## What is left

Only the two side studies, when the charger is connected. They run from the frozen copy `../FirstToken-measure` (commit `5a7ce40`), so this folder may change: 

1. There: `node real/run.mjs --plan real/plans/side-1-worker.json`, then `side-4-workers.json`. Nothing heavy beside it. Whole trials are kept if it stops.
2. Copy the two new files from its `real/data/` to this folder.
3. Here: `node real/analyze.mjs --plan real/plans/side-1-worker.json --out real-side-1 --save`, the same for `side-4-workers` with `--out real-side-4`, `node real/ledger.mjs --save`, `node research/real-report.mjs`.
4. Correct the places that call it unfinished: final report (points 6, 13, 15), KNOWN_LIMITATIONS, ACTIVE_BACKLOG, docs/LEARN_REAL_MODEL.md. Remove the copy with `git worktree remove ../FirstToken-measure`.

The open points of the code review of 1 January are all done: journal and lock for the runner, unknown worker kinds refused, cancellation measured and repaired, ledger note.

## Two workstreams since 1 Jan 22:35

Session 2 (independent worker processes) is built in a separate Git worktree, `../FirstToken-session2`, branch `session-2`, from `fd01a9f`. Nothing of it is merged here before the
measurements have ended and a Session 1 baseline has passed `node ops/verify.mjs`. No push without the user's permission. Its state: `SESSION_02.md` in that folder.

**Power during the main study.** Started 1 Jan 22:10 when the charger was connected. macOS reports battery power from about 23:04 on (70%, Low Power Mode off). The study was not stopped: it stops by itself only below 20% or if Low Power Mode changes.
The analysis must compare the trials before and after this moment, and name the trial in which it happened.

## Main study finished, 2 Jan 00:01

88 of 88 runs, 2,816 answers, all done, none repeated, no sleep, one session. 38 runs on mains, 50 on battery (from trial `burst/2` on). Results in `research/results/real-policies.json`, `real-simulation.json`, `real-lengths.json`, `real-ledger.json`.

- Overload: shortest first -2.58 s (-4.01 to -1.14), limit 3 -1.77 s (-3.01 to -0.52), credit for waiting -2.45 s (-3.92 to -0.98) in the mean time to first text, against 7.98 s in arrival order. All 8 trials point the same way, on mains and on battery.
- Busy: undecided for all three rules. Light: no measurable difference.
- Burst: sooner for two rules, but 3 of its 4 trials were uneven (more than 25% between the runs), and the conclusion does not survive without them: undecided, as fixed in `444c771` before the results.
- Simulator: right order in 10 of 10 clear pairs, but 4 of 14 means are more than 15% off (busy, arrival order: -23.8%). The criterion written before measuring is **not met**.
- Side studies with 1 and 4 workers: stopped by the battery guard after one run each (set aside). They continue when the charger is connected. They run from a frozen copy, see "What is left".
