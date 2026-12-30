# From print shop to portfolio

The useful demonstration is a choice. A short-job rule looks faster, a long job loses its place repeatedly, and the team has evidence for rejecting the change. Show this within 90 seconds before explaining any technology.

## Tonight's two-hour budget

Time boxes are priorities. The time spent debugging is uncertain. Start in this folder with the command in README.md.

| Minutes | Focus | Check before moving on |
| --- | --- | --- |
| 0–10 | Run the existing dashboard. Ask Claude Code to read TONIGHT.md. | Explain how 215 later requests got ahead of one job. |
| 10–60 | Build the reception desk and waiting line. | A test client submits jobs, a worker finishes one, cancellation frees its slot, a full queue refuses extra work. |
| 60–100 | Put the queue on screen. | Run the same burst twice. See individual jobs change places. |
| 100–120 | Test, document, save the checkpoint. | Restart cleanly and repeat the demo. Keep the local model adapter optional. |

If Claude runs out of usage, the files on disk matter most. Resume in the same directory with the following instruction.

> Read TONIGHT.md and CHECKPOINT.md, inspect the actual files and run the existing checks. Continue the first unfinished milestone. Preserve passing behavior. Update the checkpoint before moving on.

## Engineering budget after the existing simulator

These are estimates for one student using an AI coding assistant. They include debugging and learning time. They exclude waiting for infrastructure, purchases and external reviews.

| Work | Hours | Evidence of completion |
| --- | ---: | --- |
| Queue and web demo | 4–8 | Bounded waiting line, cancellation, repeatable mock run, observable state changes and tests. Tonight covers the first part. |
| Real generation and measurements | 6–12 | A local language model responds incrementally. Record queue time, first visible text, completion, timeouts and failures. |
| Replay versus observed timings | 8–14 | Repeat the same inputs across schedulers, record assumptions and explain when the simulation disagrees with the real machine. |
| Experiment history and reliability | 6–12 | Save run settings, versions and metrics in SQLite. Recover from restart. Distinguish failed and cancelled work. Test worker faults. |
| Model evaluation and versioning | 8–16 | Reproduce the baseline, version features and weights, validate on fresh requests and reject a harmful change. |
| Packaging, CI and interview demo | 8–18 | Reproducible setup, clean-machine checks, readable performance report, short demo and one documented failure. |
| **Portfolio target** | **40–80** | A single-machine system another person can run and evaluate. |
| Multi-worker service and shared storage | 18–36 | Separately running workers, shared queue, deduplication, durable history, recovery from a killed worker. |
| Deployment and monitoring | 12–24 | Containers, health checks, metrics, alert on a queue backlog and a tested rollback. |
| Extended ML research and load tests | 10–20 | Use a fresh workload, compare a text-aware predictor with simple rules and document uncertainty. |
| **Extended target, cumulative** | **80–160** | A tested multi-service portfolio system. Operating a public production service remains out of scope. |

## What to build after tonight

1. Connect a locally installed model through a streaming interface. Start with one active generation. A server with its own queue or batching may undo the order the gateway chose. Measure this before claiming improvements.
2. Save the experiment settings and timing events. Avoid storing user prompts by default. Start with a single database file. Introduce a shared database and a queue broker only when workers run in separate processes and need shared state.
3. Compare the same representative prompts across three rules. Begin with ten jobs for the visual demo. For a stronger evaluation run 30 batches of ten prompts per rule, 900 total generations. Warm up first and randomise rule order per batch. Report paired differences and timeouts. At an assumed five seconds per generation, serial model time alone is 75 minutes. With 300 jobs per rule, p99 depends on just a few observations.
4. Freeze a fresh test workload. The original test results have already informed design choices. Compare median, tree, neural predictor and a future text-aware model. The original trace lacks text. New prompts must come from a separate source you may use. Record feature version, model version, data fingerprint and performance. Keep the simpler rule if the extra inference cost fails to pay off.
5. Package for repeatable deployment. Run baseline regression tests in continuous integration. Demonstrate a rejected candidate without leaving the default build broken. Kill a worker during a demo and show what gets retried, what fails and how a duplicate result is prevented.

## Teaching checkpoints

Ask yourself after each build step whether you can explain it without the code. Why can a short question have a long answer? Why does limiting overtakes fail to guarantee a time limit? Why could the median beat a neural network? Why might a real model reverse a simulated result? What happens if a worker disappears during a response?

A useful commit has a visible behavior, a test and a reason. Do not equate an installed tool with a working feature.
