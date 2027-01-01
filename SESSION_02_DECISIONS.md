# Decisions of Session 2

Each one: what, why, what was rejected, what it costs.

1. **The fleet sits behind the existing worker interface.** The queue keeps deciding which request is next, the fleet decides which process runs it. All twelve rules, streaming, limits and pages keep working. Rejected: a second, separate coordinator, which would duplicate the queue and its defects. Cost: the queue needs five small extensions.
2. **One coordinator owns all state.** Simple to reason about, and it fits one computer. Rejected: consensus between several coordinators (Raft), workers that take jobs from a shared table. Cost: when the coordinator is down, nothing is served.
3. **The coordinator pushes, over a connection the worker opened.** The central rule can act the moment a place is free, and workers need no port. Rejected: workers that poll (slower, and the choice of worker would be whoever asks first), connections from coordinator to worker (ports, addresses).
4. **Plain HTTP with JSON lines.** Node has it, it can be read with curl, and the project has no dependencies. Rejected: WebSockets (no built-in server in Node), gRPC (dependencies, code generation). Cost: two directions need two kinds of request.
5. **SQLite with one owner.** Already in Node, transactional, one file. Rejected: Redis Streams, Kafka, PostgreSQL: another service on an 8 GB laptop for one writer. Cost: no second coordinator.
6. **Leases and attempt numbers, not "exactly once".** A worker that is silent may still be computing. So a job may run twice, but only one attempt can change it. Rejected: claiming exactly once.
7. **No automatic second run after text was shown.** The person has read part of an answer, and the second could differ. Cost: such jobs fail although a worker is free.
8. **Prompts are not stored by default.** This was a promise of the project. Cost: after a coordinator crash these jobs must be sent again, and the system says so.
9. **Late binding.** A request goes to a process only when a place is free. Better for the order than a queue per worker. Cost: routing matters less, which is measured and said.
10. **After the review of version 1** (independent, before any code). Accepted: attempts a worker no longer holds are noticed; free places are computed, not counted in slots; a failed write stops the coordinator instead of inventing a final state; a clean stop keeps what a crash would keep; one id cannot be stolen by a second process; the rule itself chooses among the jobs that can run; restored jobs wait out the old lease; separate counters for identity and for the limit; weaker and true wording of three guarantees.
    Left out after the review: a global budget for repeats (it would fail accepted jobs for good), storing prompts on request, a limit per tenant that is on by default.

## Failure suite, fixed before the code

Synthetic jobs, 3 attempts, unless stated. Expected final state:

| # | Scenario | Final state |
|---|---|---|
| 1 | worker killed before accept | done on another worker, 2 attempts |
| 2 | killed while reading the prompt | done, 2 attempts, text once |
| 3 | killed after text | failed `interrupted_after_output`, 1 attempt |
| 4 | killed after done, before the acknowledgement | done if the event was applied, otherwise as 3 |
| 5 | done arrives after the lease ended, no text seen | its done is refused; done by attempt 2 |
| 6 | cancel, then done | cancelled, done is stale |
| 7 | done, then cancel | done, cancel gets 409 |
| 8 | cancel while the worker is suspect | cancelled at once, place free only at lease end |
| 9 | start delivered again after the attempt finished | done, exactly 1 execution |
| 10 | start into a dead command stream | uncharged loss after 3 s, then done |
| 11 | answer to an events request lost | done, each piece once and in order |
| 12 | same process reconnects | attempt continues, done, 1 attempt, late 410 ignored |
| 13 | second process with the same id | gets 409, the first is not affected |
| 14 | replaced after its exit was seen | old attempts lost at once, done, 2 attempts |
| 15 | worker frozen for 10 s | no text: done elsewhere, late events change nothing. With text: as 3 |
| 16 | coordinator frozen for 7 s | attempts lost on waking, not `timeout`; jobs without text done |
| 17 | coordinator crash before the 202 | same key returns the same job, 1 job in the store |
| 18 | crash after output was stored | failed `interrupted_after_output` |
| 19 | crash after the assignment | done, 2 charged attempts, no overlap |
| 20 | restart with a private prompt | failed `resubmit_required` |
| 21 | disk full at the final write | no final state announced, exit 1, restart follows the rules |
| 22 | second coordinator on the same file | refuses to start, the first is not affected |
| 23 | no worker free for one model | the rule's order kept inside that model, 429 at `maxQueue` |
| 24 | drain a busy worker | its job done, no new work, `left` when it ends |
| 25 | clean stop with waiting jobs | still queued in the store, done after the restart |
