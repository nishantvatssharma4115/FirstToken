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
  (whole workload). Under steady load writing falls by a quarter within 150 seconds, so the machine warms up. Four workers confirmed.
- 23:07 First calibration thrown away: the lid was closed and the Mac slept 410 seconds inside it. The code had saved it without a word. Now a pause is
  detected in calibration and experiment; the calibration refuses to save, and the experiment repeats the whole trial.
- Second calibration: sound (four at once 1.89 times the throughput). Tuning first ran with one worker, so without a queue; fixed, credit 0.1 by the written rule.
- 31 Dec 23:12 to 23:18 validation plan run on the real model (192 answers, all finished). The simulator ranks the four rules as measured in both conditions; the means
  of all eight cells are within 13%. Single requests are less exact (mean absolute error 1.4 s). The original simulation with assumed speeds is off by 83%.
- The runner did not exit afterwards (it and its keep-awake helper waited for each other) and sat idle until 1 Jan 22:10. Fixed. It now also stops below 20% battery.
- 1 Jan 22:17:51 main study started, charger connected. macOS did update and iCloud work in the first minutes (load average up to 28). Look at trial 0 for it.
- 1 Jan: the user withdrew the approval to push. Nothing goes to GitHub without their word. They asked for `SESSION_01_FINAL_REPORT.md` with 15 named points.

## Next steps, in this order

0. `node real/characterize.mjs --save` again, in the new power state (about 4 minutes).
1. `node real/calibrate.mjs --workers 4 --save` on a quiet machine (about 6 minutes). Not while other work runs. Same power state as the runs that follow.
2. `node real/simulate.mjs --tune` prints the aging credit. Then write the plans: `python3 real/make-plans.py CREDIT` creates `real/plans/*.json`.
3. `node real/run.mjs --plan real/plans/validation-4-workers.json`, then `node real/simulate.mjs --plan ... --save real-simulation-validation`. This also rehearses the pipeline.
4. Commit the plans. Then the main study: `node real/run.mjs --plan real/plans/main-4-workers.json` (about 3 hours, resumable, repeat the command after an interruption),
   then `side-1-worker` and `side-4-workers` (about 25 minutes together). Nothing else may use the machine heavily: no test suites, no browser work.
5. `node real/lengths.mjs --collect` (about 6 minutes).
6. `real/analyze.mjs --plan main --save`, `real/simulate.mjs --plan main --save real-simulation`, `real/lengths.mjs --plan main --save`.
7. Report generator for `research/REAL_MODEL.md` (22 sections of the brief, numbers from the JSON files, guarded conclusions), learning chapter `docs/LEARN_REAL_MODEL.md`,
   interview questions, README, CHECKPOINT, VERIFIED_RESULTS, KNOWN_LIMITATIONS, ACTIVE_BACKLOG, INTERFACES (worker contract: headers, progress, tokens, usage; job fields:
   phase, progress, timing, engine; API: temperature, seed, stop, prompt_too_long, too_many_workers; `rates`, `maxParallel`, `countTokens`).
8. Try the real model by hand in the browser: send, stream, cancel, compare, shut down while busy. Then an independent final review (a strong model), repairs, full
   `node ops/verify.mjs`, scan for private strings, push.
   The container file list (`Containerfile`, checked by `test/ops-verify.test.mjs`) must include `llama-worker.js` if `serve.js` needs it at start.

Helpers that were at work at 22:36: failure tests (`test/llama-worker.test.mjs`, `test/llama-gateway.test.mjs`) and the two pages (`#/real`, `#/measured`).
