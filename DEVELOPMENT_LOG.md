# Development log

## 30 December 2026

Times are IST.

- **07:05** Verified the earlier state independently: 106 tests pass, benchmark matches, gate exits 1. Archived a baseline.
- **07:09** Found a defect the earlier reports missed: a timed-out job freed its worker slot while the work was still running. With a limit of 1, four pieces of work ran at once.
- **07:12** Wrote the module contract, then started parallel work on scheduler, simulator, runtime, inference, learning and operations.
- **07:15** Legacy `/live` page: rows are kept instead of rebuilt, and the text names the inference mode that is really running. Both regression tests fail on the old code.
- **07:20** Added the hindsight advisor. Its first version resampled single requests; changed to blocks of neighbouring requests, because waits in one queue are not independent.
- **07:22** Validated the simulator against the real gateway with a synthetic worker. Measured what each rule is worth in workers.
- **07:22** Integration defect: the scheduler read the simulator's remaining tokens as milliseconds, so `srpt` almost never paused anything. The contract had not named a unit. Fixed, named, and covered by a test across both modules.
- **07:24** The Ollama adapter followed redirects, which could have sent a prompt off this machine. Fixed.
- **07:25** Six estimators evaluated against the scheduling gate. None beat the constant. `gbdt-v2` predicts slightly better and was still refused.
- **07:29** Gateway v1 landed: twelve policies, slots that stay reserved until work really stops, exclusive comparisons, retries before first text only, circuit breaker, SQLite experiments, metrics. All ten defect tests fail on the baseline.
- **07:30** All six pages checked against the real gateway at 1280 px, and all six at 375 px for overflow, tap target size and missing labels.
- **07:31** Research correction: in batching mode the scheduler was told how fast one request writes instead of what it costs the machine. Fixed with a regression test, all six experiments re-run, three findings revised, two of them less flattering.
- **07:36** The gateway serves the registry's champion, with a constant as the fallback, and supports idempotency keys. README, interview guide and demo scripts written from the result files.
- **07:38** The container list missed three things the server needs. A new test copies exactly what the image would hold into an empty folder, starts the server there and loads every page module.
- **07:39** The failure lab called the only worker "w11" and reported every worker event as "back on the live queue", because it expected numbers and the gateway sends names. The wording is now one module, tested with events from the real queue.
- **07:42** Published on GitHub. The first run there passed all tests and built the container, which then did not start: its host setting had a port in it. Fixed. The file-set test now uses the image's own settings. The second run passed.
- **07:45** Fixed the eight defects found by the independent review, with seven regression tests.
- **07:47** Ran the research again after the scheduler change: identical numbers. Compared the simulator with the live server again on the new queue.
- **07:48** Full verification: 6 of 6 checks, 276 of 276 tests.
- **07:54** The live gateway can refuse requests that can no longer be on time (`dropLate`, off by default). Measured on the real queue with a synthetic worker at 125% load: arrival order 14% to 84% on time, simulated 84%. Two runs gave the same picture. Requests that were picked but never started no longer count against their tenant.
- **07:58** Tried by hand on the real server: stopping it while busy (new requests get 503, work in progress finishes, exit code 0) and a client that disappears during an experiment (workers free after 28 ms, nothing half finished is stored). Both correct.
- **08:01** A test failed once on GitHub, on a commit that changed only notes. It was not bad luck but a lost wake-up in the queue after a circuit breaker's rest. Fixed, with a test that forces the moment. Full verification: 6 of 6 checks, 281 of 281 tests.

## 31 December 2026 to 2 January 2027

- Session 1, the scheduler with a real model: [SESSION_01_FINAL_REPORT.md](SESSION_01_FINAL_REPORT.md).
- Session 2, independent worker processes: [SESSION_02_FINAL_REPORT.md](SESSION_02_FINAL_REPORT.md).
- Session 3, predicting the work from the prompt: diary with times in [SESSION_03.md](SESSION_03.md), result in [SESSION_03_FINAL_REPORT.md](SESSION_03_FINAL_REPORT.md).
