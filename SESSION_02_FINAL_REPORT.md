# Session 2, final report: independent worker processes

2 January 2027. Pushed to GitHub on the same day, after the report was written. Code: `fleet/`, contract: [docs/FLEET.md](docs/FLEET.md), measurements: [research/FLEET.md](research/FLEET.md).

Words used for the state of a thing: **designed**, **implemented**, **tested** (an automatic test fails without it), **reviewed** (by somebody who did not write it), **measured**.

## 1. Summary

FirstToken was one process. Now a coordinator can keep the queue while separate worker processes do the work. Each of them can be killed, frozen or cut off. The request then goes to another worker, or it fails with a clear reason if the person had already read part of the answer. Waiting requests are stored and survive a crash of the coordinator.

Measured with synthetic workers:

- A process of its own costs 5.0 ms [4.9, 5.1] per request until the first text.
- A killed worker's request runs again after 5.5 s (middle of 10 trials, 5.2 to 6.1). That is almost all waiting for the lease to end.
- After a crash of the coordinator, work goes on within 0.4 to 0.5 s, if it is started again at once.
- Which worker gets a request hardly matters here. With equal workers there is no useful difference. With unequal workers and little load, `least_work` was 0.09 s [0.02, 0.16] sooner than taking turns, which is a hint and not a proof.
- Which request goes first matters far more: after too much work, shortest first cut the mean wait from 1.21 to 0.66 s and raised the longest from 5.6 to 12.0 s.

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
| Worker process, synthetic or for llama.cpp | `fleet/agent.js`, `fleet/worker.mjs` | tested, reviewed twice. With a real model: checked, see section 12 |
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

Measured, 7,200 requests: with equal workers no useful difference between the five. With workers of speed 4, 2, 1 and 1 and load 0.4, `least_work` was 0.09 s [0.02, 0.16] sooner than `round_robin`, of 0.33 s. That was expected beforehand, but it does not survive a strict correction for 24 comparisons. At load 0.85 and with everybody at once, nothing could be shown. So `least_work` stays the default because it was never clearly worse, not because a large gain was shown. Waiting, longest wait, total time and fairness for every rule are in `research/results/fleet-routing.json`.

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

The measurement agrees with the design: where there is a queue, the order of the requests decides, and the choice of the worker adds nothing that could be shown.

## 10. How it was measured

Plan, expectations and program were written and committed before the runs ([fleet/PLAN.md](fleet/PLAN.md)). Every rule gets the same requests in the same order, and the program stops if their answers differ. The order of rules and setups changes from trial to trial. The unit is the trial, intervals are 95% Student t over paired differences. No run was removed. An independent reviewer checked the program first and found faults that would have spoiled two studies. They are listed in the plan. A first series of 2 minutes was thrown away for that reason.

All runs were made on battery power on 2 January 2027, 00:47 to 01:39, with nothing heavy beside them. Writing and committing text files went on during the first minutes.

## 11. Results

| Question | Expected | Measured |
|---|---|---|
| Cost of a process of its own, first text | below 10 ms | 5.0 ms [4.9, 5.1], end of the answer 5.8 ms [5.4, 6.3], 6 pairs |
| 200 requests at once on 8 places, one process against two | | same time within 1% |
| 40 requests on 1, 2, 4 processes | almost 2 and 4 times | 1.97 and 3.69 times. One process with 4 places: 3.71 |
| Requests per second through one coordinator | limit at a few hundred | 233, 445, 848, 998 with 1, 2, 4, 8 processes of 8 places |
| Equal workers, five rules | no clear difference | none of practical size |
| Unequal workers, load 0.4 | `least_work` clearly better | 0.09 s sooner, a hint only |
| Queue empty again after 5 s of load 1.8 | about 8 s | 9.4 s. Shortest first 0.7 s sooner. With one of four workers lost 25.6 s |
| First text, mean, in the same trials | fewer wait long with shortest first | 1.21 s, shortest first 0.66 s, one worker lost 2.54 s |
| Longest wait, same trials | | 5.6 s, shortest first 12.0 s, one worker lost 8.4 s |

**More processes do not compute more.** The synthetic workers only wait, and waiting can be done many times in parallel. One process with 4 places is as fast as 4 processes. All tables: [research/FLEET.md](research/FLEET.md).

## 12. Reliability

| What fails | Noticed after | The request runs again after |
|---|---|---|
| Worker killed | 5.43 s (5.13 to 5.95) | 5.54 s (5.17 to 6.08) |
| Worker frozen | 5.35 s (5.13 to 5.80) | 5.45 s (5.32 to 5.95) |
| Coordinator killed | 0.22 s (0.17 to 0.27), both workers back | 0.43 s (0.41 to 0.51) |

Middle, lowest and highest of 10 trials. All 30 requests finished on the second attempt. The coordinator was started again at once; the launcher normally waits 0.5 s first. It was expected to take longer.

In the overload study, 5 workers were killed under load. 3 had shown text, and those requests failed with `interrupted_after_output`. 2 had not, and another worker finished them. No other request was lost in any study.


**With the real model**, two worker processes in front of one `llama-server` with four places (`node fleet/real-check.mjs`, run twice on 2 January, 11 of 11 points as expected both times):

- 12 prompts at once: all finished, split 8 and 4, never more than 4 at once in the model server, and nobody waited inside it.
- One process killed while the model read a long prompt: the other one answered, about 9 s after the kill, nothing missing or double. That is the lease plus 2 s, in which the model server may still be busy, plus the answer.
- One process killed while it wrote: `interrupted_after_output`, one attempt, and the next request was served.
- Two of the prompts were searched for in the store, and neither was there.

This shows that it works. It is not a measurement of speed.

- Ten faults were planted in a copy of the code, one at a time. The tests noticed eight. One of the other two now has a test. The last one, "acknowledge before storing", is still not noticed by any test.
- Every new repair was checked the same way: its test fails when the repair is taken out.
- No process was left behind after any test, demonstration, measurement, or after the measuring program itself had crashed.

## 13. What it costs

Per request 5.0 ms until the first text, with three stored writes before it and four in all (0.04 ms each). Near 1,000 requests per second, coordinator, client and workers together have no more room on this laptop. The real model finishes about one request per second here, so coordination is not its limit.

Memory: one look while the measurements ran: about 63 MB for the coordinator and 51 MB for each synthetic worker process.

## 14. Pages

**Worker fleet** (`#/fleet`): every process with its state, its places, its running request and its last sign of life, the log of events, and why a request waits or why it got its worker. **Failure lab, worker processes** (`#/failures/fleet`): three guided experiments that state what should happen, then act, then compare, and nine controls. Everything shown comes from real events.

Seen in a browser with real processes, light and dark, at six widths from 375 to 1280 pixels. All three experiments ended as expected. That found four faults which the tests had not: a table that showed one row three times, an experiment whose request was too short, a menu that overlapped, and workers in changing order. On 2 January both pages were used with the keyboard alone: every control is reachable, the focus is always visible, and a whole experiment ran with Tab and Return. A screen reader was not tried.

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

1. **Measure the fleet with the real model.** It works, but what the processes cost there, and how the rules behave, is not measured.
2. **More trials in one power state** for busy load and for everybody at once.
3. **Repeat "one place against four"** with both alternating. It was measured on 2 January and decided for a burst of 24 requests: the number of places matters more than the rule.
4. **Two computers.** Encrypted connections, one secret per worker, backend names that include the computer, and a test with lost and delayed messages.
5. **Start Prometheus and Grafana** with the alerts that exist only on paper.
6. **Storing prompts when the person asks for it**, so that such requests survive a crash. Designed, left out.
7. **A test for "acknowledge only after storing"**, and a first attempt number taken from the clock.

## 20. Acceptance

| Level | State | Evidence |
|---|---|---|
| 1. Separate processes | Reached, with synthetic workers and with the real model | Tests start, kill and freeze real processes. The same with the real model, two worker processes on one model server (`node fleet/real-check.mjs`) |
| 2. Intelligent routing | Reached: five strategies, visible reasons, measured | 7,200 requests. The benefit shown is small, and only with unequal workers |
| 3. Fault tolerance | Reached for the 25 named cases on one computer | Tests and three demonstrations |
| 4. Observability and demonstration | Reached in the application. Prometheus and Grafana never connected | Pages seen in a browser, launcher, `/metrics`, event log |
| 5. Engineering quality | Reached, with one known gap in the tests | 571 of 571 tests on the Mac, 6 of 6 steps of the complete check, two independent code reviews. The first run on GitHub (Linux, 2 January) passed 569 of 570 tests and stopped there, so its fleet demonstrations did not run. See the note below the table |

**The first run on GitHub.** Test 12 expected one attempt and saw two. The log does not show why. Delaying a worker on purpose gives the same result: it confirms its start after more than the 500 ms that this test allowed, so the coordinator gives the request out again. That happens before any text, and the text comes once, as the rules say (the real limit is 3 s). The tests with real processes now allow 5 s, test 12 also checks that the attempt stays the same once text has begun, and a new test covers the late start. Looking for it under heavy load showed a second fault in the tests: one of them deleted the temporary folders of other tests that ran at the same time. Both are repaired. No code of the product was changed.

Not reached, and not claimed: several computers, more speed from more hardware, production.
