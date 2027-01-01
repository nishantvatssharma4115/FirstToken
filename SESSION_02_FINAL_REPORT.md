# Session 2, final report: independent worker processes

**DRAFT, not finished.** The measurements were started on 2 January 2027 at 00:47 and their results are not in this text yet. Every place marked OPEN waits for them or for a check that was not done. Where the text says "measured" or speaks of the runs, it describes the plan, not a result.

2 January 2027. Everything is local, nothing was pushed. Code: `fleet/`, contract: [docs/FLEET.md](docs/FLEET.md), measurements: [research/FLEET.md](research/FLEET.md).

Words used for the state of a thing: **designed**, **implemented**, **tested** (an automatic test fails without it), **reviewed** (by somebody who did not write it), **measured**.

## 1. Summary

FirstToken was one process. Now a coordinator can keep the queue while separate worker processes do the work. Each of them can be killed, frozen or cut off. The request then goes to another worker, or it fails with a clear reason if the person had already read part of the answer. Waiting requests are stored and survive a crash of the coordinator.

OPEN (summary).

**What this is not.** All workers in the measurements are synthetic: real processes that wait instead of computing. Everything ran on one laptop with 8 GB. It says nothing about the speed of several computers or graphics chips, and it is not ready for production.

## 2. Architecture before

`node serve.js`: one process with the queue, the rules, the API and the workers as objects in memory. "Worker" meant a place for one running request. A crash lost every waiting request. This mode is unchanged and still the default.

Four things that are easy to mix up, and are kept apart everywhere:

| Word | Meaning |
|---|---|
| Place | Room for one running request |
| Worker process | A program of its own with one or more places. It can die alone |
| Model server | `llama-server`, which computes. Several worker processes may share one |
| Computer | There is one. Several were never tried |

## 3. Architecture after

`node serve.js --fleet` is the coordinator. The queue decides **which request** is next, with the same twelve rules. The fleet decides **which process** runs it. The fleet sits behind the same interface as every other worker, so streaming, limits, metrics and pages work as before. The queue got five small extensions, and each is ignored when the worker does not offer it.

## 4. What was implemented, and where

| Part | File | State |
|---|---|---|
| Messages and their checks, token, times | `fleet/protocol.js` | tested, reviewed twice |
| Who lives, leases, places, budgets, circuit breaker | `fleet/registry.js` | tested, reviewed twice |
| Five ways to choose a worker | `fleet/router.js` | tested, reviewed twice, measured |
| Durable queue | `fleet/store.js`, journal and restore in `queue.js` | tested, reviewed twice |
| Coordinator side of the protocol | `fleet/fleet.js`, `fleet/coordinator.js` | tested, reviewed twice, measured |
| Worker process, synthetic or for llama.cpp | `fleet/agent.js`, `fleet/worker.mjs` | tested, reviewed twice. With a real model: never run with a real model, only against a synthetic model server |
| Launcher and three demonstrations | `fleet/launcher.mjs`, `fleet/demos.mjs` | tested, run by hand |
| Worker fleet page, failure lab for processes | `web/app/views/fleet.mjs`, `web/app/components/fleet-lab.mjs` | tested, seen in a browser |
| Metrics and the event log | `runtime/metrics.js`, `/v1/fleet/history` | tested. Prometheus itself was never connected |
| Measurements | `fleet/PLAN.md`, `fleet/measure.mjs`, `research/fleet-report.mjs` | reviewed, run |

## 5. Processes and communication

```
browser, clients --HTTP, 8787--> coordinator --SQLite, exclusive lock--> fleet.sqlite
                                     ^  ^  ^
             internal protocol, 8788 |  |  |   every connection is opened by the worker
                              worker 1  2  3 --HTTP--> llama-server (only real workers)
launcher: starts and stops all of these, and signals only its own children
```

- Plain HTTP with lines of JSON, version 1, on 127.0.0.1 only. Every call carries a secret of 32 random bytes, compared in constant time.
- The coordinator pushes commands over a connection that the worker holds open. The worker sends a sign of life every second and its events in numbered batches.
- Commands and events have numbers. A repeated one changes nothing, and a gap is sent again.
- The failure lab is closed when the server listens on more than this computer.

## 6. Choosing a worker

`round_robin`, `weighted_round_robin`, `least_outstanding`, `least_work` (default: the earliest expected end of this request, from sizes, predicted lengths and measured speeds) and `power_of_two`. Real answer lengths are never used. Every choice is stored with its reason.

A request is handed over only when a place is free ("late binding"). So a worker never has a queue of its own, the order of the rule is kept, and a dead worker holds only what it was running. The price: with every place busy, there is nothing left to choose.

OPEN (routing).

## 7. Recovery when a worker fails

| What happens | What follows | Checked by |
|---|---|---|
| Killed before any text | After the lease of 6 s without a sign of life, back to the old place in the queue, another worker takes it | tests 1, 2, demonstration 1 |
| Killed after text | Fails with `interrupted_after_output`, never repeated | tests 3, 18, demonstration 2 |
| Frozen, then awake | Work was given away. It notices by its own clock, drops everything and registers again. Late messages are refused | tests 15, 16 |
| Cut off for a moment | Goes on, nothing missing, nothing twice | tests 11, 12 |
| Cut off for longer | The worker stops itself after 5 s, one second before its lease ends | tests 5, 15 |
| Accepts and then hangs | The request ends with `timeout`, and that counts against the worker | new test after the second review |
| Same name started twice | The second one is refused, the first does not notice | test 13 |
| Coordinator killed | See section 8 | tests 17 to 21, demonstration 3 |
| No worker left | Requests wait until the queue is full, `/v1/ready` says 503 | tests |
| A request kills every worker | After 3 attempts it is set aside with its history (`/v1/fleet/dead`) | tests |

The numbers are those of the list in [SESSION_02_DECISIONS.md](SESSION_02_DECISIONS.md). It was fixed before the code was written.

## 8. What is stored, and what is guaranteed

SQLite, one file, one owner. An accepted request is on disk before the client hears "accepted". Every change of state is written before anybody can see it. Prompts and answers are **never** stored.

| Promise | True as long as |
|---|---|
| An accepted request has one state, and a final state never changes | there is one coordinator per file, which the lock enforces |
| Only one attempt can change a request | always: each attempt has its own number, and old numbers are refused |
| A request without visible text runs **at least** once, up to 3 attempts | not "exactly once": a silent worker may still be computing |
| Text is never shown twice, and an answer never starts again after text was shown | the client drops pieces whose number it already has |
| The same idempotency key never makes a second request within 24 hours | the file survives |
| An accepted request survives a crash of the coordinator | only if it states a size. One with a prompt ends with `resubmit_required`, because its prompt was never stored |

Not promised: survival of a power cut. A write takes 0.04 ms. Forcing the drive to empty its own cache would make it 4.0 ms (400 writes each).

## 9. Scheduling and routing together

- The rule chooses among the requests that can run now. One that waits for a missing model does not block the others and is not counted as overtaken.
- A request that comes back keeps its arrival time. So it does not lose its turn, and its second attempt avoids the same worker if another one is free.
- The rules get fixed nominal speeds, never live ones. Otherwise the order would change whenever a worker dies.
- Live comparisons of rules are refused in this mode, because they need a fixed machine.

OPEN (interaction).

## 10. How it was measured

Plan, expectations and program were written and committed before the runs ([fleet/PLAN.md](fleet/PLAN.md)). Every rule gets the same requests in the same order, and the program stops if their answers differ. The order of rules and setups changes from trial to trial. The unit is the trial, intervals are 95% Student t over paired differences. No run was removed. An independent reviewer checked the program first and found faults that would have spoiled two studies. They are listed in the plan. A first series of 2 minutes was thrown away for that reason.

OPEN: power state and conditions of the runs.

## 11. Results

OPEN (results).

## 12. Reliability

OPEN (reliability).

- Ten faults were planted in a copy of the code, one at a time. The tests noticed eight. One of the other two now has a test. The last one, "acknowledge before storing", is still not noticed by any test.
- Every new repair was checked the same way: its test fails when the repair is taken out.
- No process was left behind after any test, demonstration, measurement, or after the measuring program itself had crashed.

## 13. What it costs

OPEN (cost).

Memory: one look while the measurements ran showed about 63 MB for the coordinator and 51 MB for each synthetic worker process.

## 14. Pages

**Worker fleet** (`#/fleet`): every process with its state, its places, its running request and its last sign of life, the log of events, and why a request waits or why it got its worker. **Failure lab, worker processes** (`#/failures/fleet`): three guided experiments that state what should happen, then act, then compare, and nine controls. Everything shown comes from real events.

Seen in a browser with real processes, light and dark, at six widths from 375 to 1280 pixels. All three experiments ended as expected. That found four faults which the tests had not: a table that showed one row three times, an experiment whose request was too short, a menu that overlapped, and workers in changing order. OPEN: using the pages with the keyboard alone was not checked.

## 15. Limits

The full list is in [KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md). The most important:

- One coordinator. While it is down, nothing is served.
- One computer. Real networks were never tried, connections are not encrypted, and there is no sign-in.
- The measured workers wait instead of computing.
- After a restart of the coordinator, a shared model server can get more work than its places for up to 6 s.
- macOS lets only 128 new connections wait. A larger burst in the same instant is refused before the coordinator sees it.

## 16. What the reviews found

| Review | By | Found | Then |
|---|---|---|---|
| The contract, before any code | independent agent | 15 faults | version 2 of the contract |
| The code, by reading | independent agent | 8 findings. The worst: a real fleet would have refused every real worker | all repaired |
| In use, by the integrator | browser and planted faults | 4 faults on the pages, 2 gaps in the tests | repaired, one gap remains |
| The code after running, and the measuring program | another independent agent | 11 findings, none of high severity in the fleet, two in the measuring program | see below |

The second code review in detail:

| Finding | Done |
|---|---|
| Measuring: a study would have stopped halfway, and a queue that never empties would have counted as the fastest | Repaired before the runs |
| Measuring: total time too short, order of a burst not fixed, too many comparisons, load 4% too low, fixed order of setups, polling too often | Repaired before the runs. The polling alone had hidden about a quarter of the throughput with 8 processes |
| Cancelling on a shared model server could take a worker out of service for 30 s | Repaired, tested |
| A request stayed with a worker that had given it up | Repaired: the worker says so when it registers again. Tested |
| A worker that accepts and hangs was never rested | Repaired, tested |
| The failure lab was open to the network if the server was | Repaired, tested |
| Attempt numbers can repeat if the database is deleted while workers live | Not repaired. It costs one extra attempt |
| Two sentences of the contract that the code did not keep, one comment in a test that claimed too much | Corrected |

It also confirmed by reading: no second run after text, one result per request, sound order between cancel and done, no prompt or answer in store or log, bounded metric labels.

## 17. Showing it

```bash
node fleet/launcher.mjs --demo all
```

About a minute in the terminal. Each of the three demonstrations says what should happen, kills a real process, and compares.

```bash
node fleet/launcher.mjs
```

Then open http://127.0.0.1:8787/app/#/failures/fleet. What to click and what to say is in [docs/DEMO.md](docs/DEMO.md), three minutes. Ctrl-C ends everything.

## 18. Questions you should be able to answer

Answers to the first five are in [docs/INTERVIEW.md](docs/INTERVIEW.md), 26 to 30. The rest are in [docs/LEARN_DISTRIBUTED_SYSTEMS.md](docs/LEARN_DISTRIBUTED_SYSTEMS.md), section 34.

1. A worker dies in the middle of a request. What happens?
2. Is that "exactly once"?
3. Why does a worker stop by itself before its lease ends?
4. Did four processes make it four times faster?
5. What does the routing rule bring?
6. Why does silence not prove that a worker is dead?
7. Why is the state written before the text is shown, and not after?
8. What is a fencing number, and which message does it stop?
9. Why is a request not repeated after text was shown, although a worker is free?
10. What would have to change before this runs on two computers?

## 19. Priorities for Session 3

1. **Finish the side study of Session 1**: one worker against four with the real model. About 20 minutes with the charger. Until then, question 4 of the study is open.
2. **A real model in the fleet, measured**: two worker processes sharing one model server, and one of them killed.
3. **More trials in one power state** for busy load and for everybody at once.
4. **Two computers.** Encrypted connections, one secret per worker, backend names that include the computer, and a test with lost and delayed messages.
5. **Start Prometheus and Grafana** with the alerts that exist only on paper.
6. **Storing prompts when the person asks for it**, so that such requests survive a crash. Designed, left out.
7. **A test for "acknowledge only after storing"**, and a first attempt number taken from the clock.

## 20. Acceptance

| Level | State | Evidence |
|---|---|---|
| 1. Separate processes | Reached with synthetic workers | Tests start, kill and freeze real processes. One worker process with a real model: never run with a real model, only against a synthetic model server |
| 2. Intelligent routing | Reached: five strategies, visible reasons, measured | OPEN (level2). |
| 3. Fault tolerance | Reached for the 25 named cases on one computer | Tests and three demonstrations |
| 4. Observability and demonstration | Reached in the application. Prometheus and Grafana never connected | Pages seen in a browser, launcher, `/metrics`, event log |
| 5. Engineering quality | Reached, with one known gap in the tests | 570 of 570 tests passed on 2 January, 00:47 (4 of the 6 steps of the complete check; the last complete one was before the second review, with 565 tests), two independent code reviews, CI extended but not yet run on GitHub because nothing was pushed |

Not reached, and not claimed: several computers, more speed from more hardware, production.
