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
