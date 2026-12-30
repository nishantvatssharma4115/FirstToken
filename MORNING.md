# MORNING (cumulative)

## Stage 1/9 - local queue backend (TONIGHT.md section A)
Files: queue.js (queue/dispatcher, uses engine.take), mock-worker.js (MOCK output only),
gateway.js (HTTP + SSE), serve.js (CLI + smoke), test/gateway.test.js.

Start: `node serve.js` then open http://127.0.0.1:8787/health.
Env: FIRSTTOKEN_PORT, _POLICY (fifo|short|simple), _CAP, _MAX_QUEUE (64), _WORKERS (1), _TIMEOUT_MS.
Try: `curl -X POST 127.0.0.1:8787/demo/burst`, then `curl 127.0.0.1:8787/events`.
Endpoints: POST/GET/DELETE /jobs[/:id], GET /health /events /state, POST /config /reset /demo/burst.
Checks: `node --test`, `node bench.js --check`.
Status: DONE. node --test 48/48 pass; bench --check matches reference. Smoke: `node serve.js --smoke` (not run by me; covered by a test).
How it decides: arrival order (fifo), smallest prompt first (short), or smallest first but a job that was passed `cap` times goes next (simple).
Limitation: all output is a labelled mock; no live model was contacted.

## Stage 2/9 - live view (section B) - AUTOMATED TESTS PASSED
New: web/live.html|css|js, test/live-ui.test.js; gateway serves / , /live; queue snapshot has nextId, jobs have startOrder.
Run `node serve.js`, open http://127.0.0.1:8787/live. All 59 automated tests passed after repairing the next-job assertion and reconnect handling. The benchmark matched the reference. Real browser layout remains unverified.

## Stage 3/9 - optional Ollama adapter (section C) - AUTOMATED TESTS PASSED
New: ollama-worker.js, test/ollama.test.js. Opt-in: `FIRSTTOKEN_WORKER=ollama FIRSTTOKEN_OLLAMA_MODEL=<installed model> node serve.js` (checks /api/tags first, never pulls, loopback only; fixed placeholder prompt).
Time to first upstream packet (firstPacketMs) is kept separate from first visible text. 69/69 tests pass using synthetic chunks only. LIVE MODEL VALIDATION PENDING; nothing was contacted.

## Stage 4/9 - policy comparison - AUTOMATED TESTS PASSED
New: compare.js, test/compare.test.js; gateway.js gained POST /compare (returns paired JSON plus a text `report`) and GET /compare (last result).
Body (all optional): {seed, count, cap, policies, metric: firstTextMs|waitMs|totalMs, runTimeoutMs}. No seed = built-in 10-job burst. Each policy runs on a fresh private queue, so the live queue is untouched. Labels L01.. are stable across policies.
Per job: winners = lowest metric, losers = highest, unfinished ranks worst, all tied = none. The summary lists failed, cancelled and incomplete jobs per policy.
81/81 tests pass; bench matches. Limitations: mock data, timings vary by run, no /live panel yet.

## Stage 6/9 - opt-in history and replay - AUTOMATED TESTS PASSED
New: history.js, test/history.test.js; gateway.js wiring. Off by default: `FIRSTTOKEN_HISTORY_FILE=/path/h.json node serve.js`. Each POST /compare saves one record.
GET/DELETE /history, GET /history/run-000001, POST /history/run-000001/replay (re-runs seed+settings, compares burst and start order; not re-saved).
Saved: settings, model id, seed, burst sizes, aggregate numbers only. Never prompts, output, error text, job ids. Records are rebuilt from a whitelist on save and load; corrupt file is renamed .corrupt; max 50 records/256KB.
93/93 tests pass; bench matches. Limits: timings are not replayed exactly; tested via in-process handlers.

## Stage 5/9 - fault demo - AUTOMATED TESTS PASSED
New: fault-demo.js (`node fault-demo.js` prints a timeline and PASS/FAIL invariants), test/fault-demo.test.js. Mock in-process workers: overload (7 accepted, 13 x 429), slow, crash, hung then timeout, running and queued cancels, dead SSE listener, recovery, then a 300-job sustained run. Checks: no stranded slots, no duplicate completions, bounded events and jobs. 83/83 tests pass; bench matches. Limits: queue-level only (no sockets), real timers.

## Stage 7/9 - bypass-cap sensitivity - AUTOMATED TESTS PASSED
New: cap-sweep.js, test/cap-sweep.test.js. `node cap-sweep.js` (add `--save` for results/cap-sensitivity.json) sweeps caps 0-32 plus uncapped on validation rows only, 12 worker/speed configs, reporting on-time gain, long-prompt p95, completion p95, p99 vs FIFO and the gate verdict. Cap 0 equals FIFO. Test rows and benchmark.json are never touched.
98/98 tests pass; bench matches. Limit: I could not run the CLI directly (restricted shell), so no numbers or snapshot were reviewed; run it yourself first.

## Stage 9/9 - release review - AUTOMATED TESTS PASSED
Start: `node serve.js`, open http://127.0.0.1:8787/live. Walkthrough in DEMO.md. Checks: `node --test` (106/106), `node bench.js --check` (table printed, gates as reference), `node build.js` ran.
Review (release-reviewer, read-only): privacy and test-set leakage clean. Fixed: Ollama mode now labelled (banner, tag, run label via snap.mock); focus kept/moved to Jobs heading after Cancel; page-wide single-key shortcuts removed (arrow keys only inside rule group); empty cap no longer runs as 0; stronger focus ring; 44px tap targets, skip link, announce live region, full-width controls under 720px.
Known gaps (not fixed): real browser/narrow layout never viewed; rows rebuilt on each SSE event (a tap mid-rebuild may be lost); /live reruns use different mock output lengths because mock chunk count depends on the job id (/compare is fair); /compare shares the worker so can exceed FIRSTTOKEN_WORKERS with Ollama; Ollama sends one fixed prompt so size ordering is not real; narrow table cards lose header semantics in Safari; intro text still says "no model is running"; results/history-fail.log is an obsolete leftover (safe to delete).

## Stage 8/9 - handoff - AUTOMATED TESTS PASSED
New: `node serve.js --health` (loopback probe, exit 0/1), Containerfile + .dockerignore (optional, NOT built or run, loopback-only so published ports won't reach it), README troubleshooting table, test/api-validation.test.js (8 tests: sizes, malformed/oversized bodies, id shapes, Host/Origin, 429, port config, health). 106/106 tests pass; bench matches; build ran. Note: malformed /jobs/* ids answer 405 (existing behaviour), tests accept 404 or 405.
