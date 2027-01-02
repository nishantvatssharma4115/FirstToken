# Learn FirstToken as a distributed system

This guide follows [LEARN.md](../LEARN.md) and [LEARN_REAL_MODEL.md](LEARN_REAL_MODEL.md). Those explain queues, scheduling rules and a real language model. This one explains what changes when the work is done by other processes, and any of them can die, freeze or go silent.

**Read this first: what has been shown.** The fleet code runs. The complete test suite passes, 565 tests on 2 January 2027, and some of them kill and freeze real processes. The three demonstrations (`node fleet/launcher.mjs --demo all`) ended as they had announced. All of this happened on one laptop mostly with synthetic workers, which wait instead of computing. One check uses the real model. Tests show that the named cases work. They do not show that no other case fails.

The contract between the parts is [FLEET.md](FLEET.md). The reasons for the choices are in [SESSION_02_DECISIONS.md](../SESSION_02_DECISIONS.md).

Each topic has four parts: an everyday picture, what this project does, a small example with numbers, and what was rejected. Example numbers are practice numbers or settings read from the code. Where a number was measured, the text says so.

## 1. Process, thread, machine

**The picture.** A machine is a house with its electricity and water. A process is a flat in the house, with its own rooms and its own key. A thread is one person who works in a flat. A fire in one flat need not burn the next one. A power cut stops the whole house.

**Here.** A **process** is a running program with its own memory. A **thread** is one line of execution inside a process. Node.js runs your JavaScript on one main thread. A **machine** is one computer with its own processor, memory, disk and clock.

The fleet uses several processes on one computer. [fleet/launcher.mjs](../fleet/launcher.mjs), function `createLauncher`, starts one coordinator and some worker processes with `fork`. Each has its own memory. They talk only through messages.

**Example.** The launcher starts 1 coordinator and 3 workers. With the launcher itself that is 5 processes. It is still 1 machine. If one worker is killed, 4 processes remain. If the laptop loses power, 0 remain.

**Rejected.** Worker threads inside one process would be cheaper. But one bad crash or one out-of-memory error can end all of them together. The project wants to study one part dying while the others live.

## 2. Worker process, place, backend, model server

**The picture.** A restaurant has waiters, and each waiter can carry a fixed number of orders. All waiters give the orders to the same cook. Hiring more waiters does not make the cook faster.

**Here.** These are the words of the contract.

- A **worker process** runs requests. Its program is [fleet/worker.mjs](../fleet/worker.mjs), and the protocol part is `createAgent` in [fleet/agent.js](../fleet/agent.js).
- A **place** is room for one running request inside a worker process.
- A **backend** is what really computes. It is either a synthetic timer or one model server.
- A **model server** is the program that holds the model in memory, here llama-server.

A synthetic worker computes nothing. `syntheticAdapter` waits 0.25 ms per input token and 30 ms per piece of text, both divided by its speed. A llama worker sends the prompt to a llama-server that is already running.

**Several processes on one laptop are not several computers.** They share one processor, one memory, one disk, one power cable and one operating system. They give you separate failures of processes. They do not give you more computing power, separate failures of machines, or a network that loses messages on its own. Several llama workers on one llama-server also do not give you several models.

**Example.** A llama-server has 2 places. Two worker processes connect to it, and each registers 2 places. The sum of worker places is 4. The backend budget is still 2. The registry starts at most 2 requests on that server.

**Rejected.** Counting only worker places. That would show 4 free places and push 2 requests into a hidden queue inside llama-server, where no scheduling rule applies.

## 3. The coordinator

**The picture.** A taxi dispatcher. Drivers do the driving. Only the dispatcher's book says which ride belongs to which driver.

**Here.** The **coordinator** is one process that owns the queue and every decision. Its parts:

| Part | File | Question it answers |
|---|---|---|
| Queue | [queue.js](../queue.js), `createQueue` | Which request is next? |
| Router | [fleet/router.js](../fleet/router.js), `createRouter` | Which worker gets it? |
| Registry | [fleet/registry.js](../fleet/registry.js), `createRegistry` | Who is alive and has room? |
| Store | [fleet/store.js](../fleet/store.js), `openFleetStore` | What must survive a crash? |
| Fleet | [fleet/fleet.js](../fleet/fleet.js), `createFleet` | How are messages carried? When is a run over? |

[fleet/coordinator.js](../fleet/coordinator.js), `createCoordinator`, puts them together. You start this mode with `node serve.js --fleet`. Without that flag the program runs as before, in one process.

The fleet hides behind the same `run(job, ctx)` interface that every worker in this project has. So the queue sees one large worker with a changing number of places.

Workers only report. They never decide the state of a job.

**Example.** Three workers each finish something at the same moment. Their three messages reach one process with one main thread. They are handled one after the other. There is no moment when two parts of the program change the same job at once.

**Rejected.** Several coordinators that agree among themselves, and workers that take jobs from a shared table. The first needs a consensus protocol (section 27). The second moves the choice of the next job into a race between workers. The price of one coordinator: while it is down, nothing is served.

## 4. Identity and incarnation

**The picture.** A job title and a person. "Night guard" stays the same. The person in the job can change. A key that was given to the old guard must not work for the new one by accident.

**Here.**

| Name | What it is | Changes when |
|---|---|---|
| `workerId` | stable name, such as `w2` | never, you choose it |
| `incarnation` | random 128-bit value made by a process at start | every restart of the process |
| `session` | random value given by the coordinator at registration | every registration |
| `epoch` | number of the coordinator's life, stored on disk | every start of the coordinator |
| attempt id | `<jobId>.<epoch>.<n>` | every start of a job |

Attempts belong to the incarnation, not to the session. A worker that only lost its connection keeps its work. A restarted process does not have the work in memory, so it cannot claim it.

**Example.** Worker `w2` runs `job-000007.1.1` as incarnation A. The process dies and starts again as incarnation B. Same name, new process. B knows nothing about `job-000007`.

**Rejected.** Using only the name. Then a new empty process would look like the old busy one. Using the process number of the operating system was also not chosen: it means nothing on another machine, and the launcher deliberately never accepts a number from outside.

## 5. Registration

**The picture.** A new worker signs in at the front desk. He says his name, what he can do, and what he is already holding.

**Here.** `register` in [fleet/agent.js](../fleet/agent.js) sends name, incarnation, places, models, kind, backend, speeds, ready flag and `holding`, the list of attempts it still has. `register` in [fleet/registry.js](../fleet/registry.js) answers with a session. The fleet adds the times to use and the list `stop` of attempts to abort. The worker opens every connection, so it needs no port of its own.

Three rules decide what happens when the name is already known:

1. Same incarnation: a reconnection. Its attempts continue.
2. Other incarnation, old one still within its lease: the newcomer gets `409 id_in_use` and tries again every second.
3. Other incarnation with `replaces` naming the old one: the old attempts are lost at once. Only the launcher passes this, after it saw the old process exit.

Every message is checked strictly in [fleet/protocol.js](../fleet/protocol.js). Unknown fields are refused. Every call needs a token, compared in constant time by `authorized`.

**Example.** You start `w1` twice by mistake. The second one gets 409 again and again. The first one is not disturbed.

**Rejected.** "The newest registration wins." Then a wrong start command could steal the identity of a working process.

## 6. Heartbeats

**The picture.** A diver pulls the rope once a second. Nothing else needs to be said. A missing pull is the news.

**Here.** `beat` in the agent sends a heartbeat. The next one is planned 1,000 ms after the answer arrives. It carries a rising number `n`, the ready flag, `holding`, the draining flag, `seen` (the number of the last command it read) and some counters.

The heartbeat does two jobs. It says "I am alive". It also says "this is what I hold". The registry compares that list with its own in `reconcile`. An attempt that the worker should have read about and does not list is lost at once. An attempt that the worker lists but the coordinator does not know is answered with "stop it".

**Example.** The coordinator believes that `w3` runs `job-000004.1.1`. The start command had number 5. A heartbeat arrives with `seen: 6` and an empty `holding`. The worker has read past the start and does not have the attempt. It is lost now, without waiting for any time limit.

**Rejected.** An empty "ping" heartbeat. It proves that the process lives, but not that it still has the work.

## 7. Leases and timeouts

**The picture.** You borrow a book for 6 days. Every time you call the library, the 6 days start again. If you do not call, the library gives your reservation to the next reader. You, at home, stop using it after 5 days, to be safe.

**Here.** A **lease** is a permission that ends by itself unless it is renewed. The defaults are in `TIMES` in [fleet/protocol.js](../fleet/protocol.js).

| Time | Value | Who measures | Meaning |
|---|---:|---|---|
| heartbeat | 1,000 ms | worker | how often it reports |
| suspect | 2,500 ms | coordinator | no new work for this worker |
| self-stop | 5,000 ms | worker | it aborts all its work |
| lease | 6,000 ms | coordinator | it takes the work away |

`checkTimes` refuses any set of values that breaks `heartbeat * 2 < suspect < self-stop < lease`.

**Each number has a reason.**

- 1,000 and 2,500: at least two heartbeats must be missing before anybody worries. One late message is normal.
- 5,000 and 6,000: the worker must stop before the coordinator gives the work away. The 1,000 ms between them is the safety margin.

**The two clocks start at different moments.** The worker counts from the moment it **sent** the last heartbeat that was answered (`onTime`). The coordinator counts from the moment it **received** the last message (`contact` in the registry). The send comes first. So the worker's clock is ahead in the safe direction.

**Worked example.** The network between one worker and the coordinator is cut.

| Time | Event |
|---:|---|
| 0 ms | The worker sends a heartbeat. It is received and answered |
| 100 ms | The cut happens |
| 1,000 ms | Next heartbeat fails. The worker retries after a short pause |
| 2,500 ms | Coordinator: `suspect`. No new work for this worker |
| 5,000 ms | Worker: 5,000 ms since the answered send. It aborts all work |
| 6,000 ms | Coordinator: lease over. Attempts are lost |
| after that | The job goes back to the queue with a short random delay |

```mermaid
sequenceDiagram
  participant W as Worker
  participant C as Coordinator
  W->>C: heartbeat at 0 ms
  C-->>W: answer
  Note over W,C: connection is cut
  Note over C: 2500 ms, suspect, no new work
  Note over W: 5000 ms, self-stop, abort all work
  Note over C: 6000 ms, lease over, attempt lost
  C->>C: job goes back to the queue
```

One exception in [fleet/fleet.js](../fleet/fleet.js), function `free`: if other live workers use the same backend, the coordinator waits 2,000 ms more before it frees the run. The old request may still be inside the model server. In the example the job then goes back at about 8,000 ms.

The job also has its own time limit, `timeoutMs` in the queue. It must be longer than the lease. A job that reaches it fails with `timeout` and is not repeated.

**The trade-off.** A short lease notices death fast, and it also kills healthy workers that were only slow. A long lease is patient, and the user waits longer after a real death.

**Measured.** In 10 trials, the second attempt started 5.5 s after the worker was killed (5.2 to 6.1). The lease is 6 s, counted from the last sign of life. That sign is up to one second old when the worker dies, so 5 to 6 s is what you should expect.

**Rejected.** One timeout only, on the coordinator side. Then the worker would never stop by itself, and it would go on computing work that was already given away. The times can be set in code, but `serve.js` does not read them from the command line or the environment.

## 8. Why silence does not mean death

**The picture.** A friend does not answer the phone. He may be dead, asleep, in a tunnel, or his phone is broken. From your side all four look the same.

**Here.** The coordinator can only see that no message came. The possible causes include:

- the process ended;
- the process is frozen;
- the process is very busy;
- its message is lost or late;
- the coordinator itself was asleep.

So the code never says "dead". It says `unreachable`. It means "I will not wait any longer", not "I know what happened".

The last cause in the list is handled on purpose. `awake` in the fleet notices when its own timer comes back more than 2,000 ms late. Then `resumeAfterPause` gives every live session a new full lease, because the silence was the coordinator's own. The workers may still have stopped themselves during the pause. Then they register again and their lists show what they no longer hold.

**Example.** The coordinator is frozen for 7,000 ms. On waking, every worker looks 7,000 ms silent. Without `awake`, all leases would end at once.

**Rejected.** Asking the operating system whether the process exists. It works only on one machine, and a process that exists can still be stuck.

## 9. Monotonic clocks and wall clocks

**The picture.** A wall clock tells you the date. Somebody can set it back. A stopwatch only counts forward. You time a race with a stopwatch.

**Here.** `performance.now()` is a **monotonic** clock: it only moves forward and has no date. `Date.now()` is the **wall clock**: it has a date and can jump when the computer corrects its time.

- Leases, self-stop and backoff use the monotonic clock.
- The store uses the wall clock, for display, deadlines and order after a restart. A monotonic value means nothing in a new process.
- Times of two different processes are never subtracted. Workers report durations.

After a restart, `restore` in [queue.js](../queue.js) turns the stored wall time into an age, and never lets an arrival be in the future.

**Example.** The wall clock jumps back by one hour. A lease measured with it would last one hour and 6 seconds. A lease measured with the monotonic clock is not affected.

**What happens when the Mac sleeps?** Measured on 2 January 2027: Node's clock showed 176,639 s since the start of the computer, and the clock of macOS that stops during sleep showed 86,759 s. So `performance.now()` runs on during sleep. That is the safe direction. Leases run out while everybody sleeps, and a worker that wakes up sees at once that its time is over. Other languages may use the clock that stops, so look it up before you copy this design.

**Rejected.** Synchronised timestamps between processes. On one machine they would seem to work, and on several machines they would fail in ways that are hard to see.

## 10. Frozen processes

**The picture.** A man falls asleep in the middle of a sentence. When he wakes, he finishes the sentence. For him no time has passed.

**Here.** A process can be stopped by a signal (SIGSTOP), by a sleeping laptop, or by a very long pause. A frozen process cannot run its own timers. So the self-stop of section 7 cannot happen in time. Then two executions of one job can overlap.

Two defences exist:

1. On waking, the agent checks the time **before** it does anything else. `onTime` is called before sending, before obeying a command and before passing on text. If more than 5,000 ms have passed, all work is discarded and the worker registers again.
2. Even if a stale message gets out, the coordinator refuses it. That is fencing, the next section.

The launcher can freeze a worker on purpose: the `freeze` action sends SIGSTOP and later SIGCONT.

**Example.** A worker is frozen for 10,000 ms. At 6,000 ms its job starts again elsewhere. At 10,000 ms it wakes, sees that 10,000 is more than 5,000, and drops the old work.

**Rejected.** Claiming that the self-stop alone prevents overlap. It is only true while processes get processor time.

## 11. Fencing tokens

**The picture.** A hotel changes the code of a room for every new guest. The old guest may still have his card. The door does not open for it.

**Here.** A **fencing token** is a value that shows which permission is the current one. Here it is the attempt id `<jobId>.<epoch>.<n>`, built by `attemptId`. Only the current attempt of a job may change the job. Only the incarnation that owns the attempt may speak for it. `events` in [fleet/fleet.js](../fleet/fleet.js) checks both. Anything else is counted as `stale`, changes nothing, and is acknowledged so that the worker can forget it.

**Example.**

1. `job-000007.1.1` runs on `w1`. `w1` freezes.
2. The lease ends. The job starts on `w2` as `job-000007.1.2`.
3. `w1` wakes and sends `done` for `job-000007.1.1`.
4. The current attempt is `.2`. The message is refused.

The `epoch` covers a restart of the coordinator: an attempt from life 1 can never look like an attempt from life 2.

**Rejected.** Trusting the worker name. "`w1` says job 7 is done" does not say which start of job 7 it means.

## 12. At most once, at least once, exactly once

**The picture.** You send a letter and get no reply. If you send it once and stop, the reader gets it at most once. If you send it again until a reply comes, he gets it at least once, perhaps twice.

**Here.** Be exact about what is counted.

| Thing counted | What the project gives |
|---|---|
| Execution of a job with no visible text yet | at least once, up to 3 charged attempts, then it fails |
| Accepted result | at most once, by fencing |
| Final state of a job | set once, never changed |
| A job after text was shown | never started again by the system |
| Execution exactly once | **not** given |

Why not exactly once? The coordinator cannot know whether a silent worker did the work. It must choose: run again (maybe twice) or do not (maybe never). No protocol removes this choice.

**Example.** A job runs twice because a worker froze. The user gets one answer. The processor did the work two times. That is "at least once execution, at most one accepted result".

**Rejected.** Writing "exactly once" in the documents. Decision 6 in [SESSION_02_DECISIONS.md](../SESSION_02_DECISIONS.md) says why.

## 13. Idempotency keys

**The picture.** You pay at a shop and the screen freezes. You press "pay" again. A receipt number makes sure that you pay once.

**Here.** Section 12 is about messages between coordinator and workers. This one is about the client. A client may send `Idempotency-Key` with `POST /v1/jobs`. `once` in [runtime/idempotency.js](../runtime/idempotency.js) stores a hash of the key and a hash of key plus body. In fleet mode the key is written in the same transaction as the job (`accepted` in the store), and kept for 24 hours.

- Same key, same body: the same job is returned.
- Same key, other body: `409 idempotency_conflict`.

An operation is **idempotent** when doing it twice has the same effect as doing it once. The key makes "create a job" idempotent.

**Example.** The client sends a request with key `abc`. The coordinator stores the job and crashes before the reply. The client sends again with `abc`. It gets the job that already exists. There are not two jobs.

The key does not bring back the prompt. If that job had a private prompt, the repeat returns a failed job with `resubmit_required`, and the client must use a **new** key to send it again.

**Rejected.** Keys in memory only, as in single-process mode. A restart would forget them exactly when clients retry.

## 14. The answer finished, but the confirmation was lost

This is the classic hard case. There are two forms of it.

**Form A: the reply to the worker is lost.** The coordinator applied `done` and stored it. The HTTP reply does not reach the worker. The worker sends the same events again. The coordinator sees numbers it already has, counts them as `repeated`, and acknowledges again. Nothing runs twice.

**Form B: the events never arrive, and the lease ends.** The worker has a complete answer, and the coordinator has not heard of the end.

- If the coordinator accepted **no** text: the job runs again. The first answer is thrown away.
- If the coordinator accepted **some** text: the job fails with `interrupted_after_output`, even if the worker had the whole rest.

**Example.** An answer has 10 pieces. The coordinator received 6, then the worker became unreachable. The user has 6 pieces and a clear failure. He does not get pieces 7 to 10, and he does not get a second different answer.

**Rejected.** Keeping the coordinator waiting until the worker returns. It may never return.

## 15. Sequence numbers, acknowledgement, replay, gaps

**The picture.** You dictate numbered pages over a bad phone line. The listener says "I have up to page 3". You repeat from page 4.

**Here.** Every event of an attempt has `seq`, starting at 1 with no holes. The types are `accepted`, `rejected`, `headers`, `progress`, `text`, `usage`, and one final event. `put` in the agent numbers them and keeps them until they are acknowledged. `acknowledged` removes them.

The coordinator applies an event only if `seq` is exactly the last one plus 1.

- Smaller or equal: a repeat. Ignored, acknowledged again.
- Larger: a **gap**. Refused. The reply says how far it got, and the worker sends from there.

The reply to `events` is sent only after the queue has dealt with the events and the store has written what must be written. So a worker does not forget a final result too early.

**Example.** The worker sends 1 `accepted`, 2 `text`, 3 `text`, 4 `done`. Suppose only 1 and 2 were applied before, and a new batch brings 2, 3, 4. Event 2 is a repeat. Events 3 and 4 are applied. The reply is `ack: 4`.

Commands in the other direction also have numbers, `c`, per session. The worker ignores a number it has already read. After a reconnection, `openCommands` sends again only what still makes sense.

**Toward the browser** it is the same idea with other names. The coordinator numbers text pieces from 0 and replays all of them from memory when a client reconnects. The client drops numbers it has ([web/app/lib/answers.mjs](../web/app/lib/answers.mjs)). After a coordinator restart nothing can be replayed, because text is never stored.

**Backlog limit.** A worker keeps at most 256 KiB of unacknowledged events for one attempt. If that fills up, it aborts the attempt with `output_backlog`.

**Rejected.** Sending text without numbers and trusting the connection. TCP keeps order inside one connection. It says nothing after the connection breaks and a second one starts.

## 16. Durable and temporary state

**The picture.** What is written in the ship's log survives the captain's bad memory. What he only thinks is gone when he sleeps.

**Here.** **Durable** state is on disk and survives a crash. **Temporary** state is in memory.

| Durable, in SQLite | Temporary, in memory |
|---|---|
| job state, sizes, priority, tenant, model, limits | the prompt |
| attempt records | generated text |
| counters: starts and charged attempts | who is connected, and sessions |
| whether text was shown | breakers, observed speeds |
| idempotency hashes | backoff timers |
| epoch and next job number | live progress of a run |

The registry is not stored at all. After a restart, workers register again and tell what they hold. That is cheaper and more honest than a stored list that may be wrong.

Every job has a `recipe`. `generated` means that the job was only a size, so its input can be made again. `private` means that there was a prompt (or stop texts). The prompt is not stored, so such a job cannot continue after a crash.

**Rejected.** Storing prompts by default. The project promised not to. Storing them on request is designed and left out of this version.

## 17. Transactions, write-ahead log, fsync, and why the store comes first

**The picture.** An accountant first writes "I will move 10 from A to B" in a journal, with a signature. Then he changes the books. If he faints, the journal says what was decided.

**Here.**

- A **transaction** is a group of changes that happens completely or not at all. `tx` in the store does `BEGIN IMMEDIATE`, the changes, then `COMMIT`.
- A **write-ahead log (WAL)** is a side file. SQLite appends the changes there first and moves them into the main file later.
- **fsync** is a request to the operating system: put these bytes on the disk now, not only in memory. `PRAGMA synchronous = FULL` makes SQLite ask for this at each commit.

The limit: on macOS a normal fsync does not force the drive to empty its own cache. So a power failure is **not** covered by the claims. A crash of the coordinator process is what the design is for.

**Store first, effect second.** Each change is stored before anybody can see it.

| Step | Stored first | Then |
|---|---|---|
| accept | job, counter, key | reply 202 |
| assign | attempt, worker | start command is sent |
| first piece of text | `output_started = 1` | piece reaches the client |
| end | final state | events are acknowledged |

**Why this order.** Look at the first text. Suppose the code showed the text first and stored the flag second, and crashed between. After the restart the store says "no text shown". The job runs again, and the user sees a second, perhaps different answer. With the chosen order the only possible error is the harmless direction: the store says "shown" although the piece never left, and the job is failed although it could have run again.

**When a write fails.** If the write of a new job fails cleanly, the client gets `503 store_unavailable` and nothing was promised. Any other failed write of a job stops the coordinator (`die` in the queue, `halt` in the fleet). It announces no more final states, because it cannot know what the next coordinator will read.

**What it costs.** Measured with 400 small transactions on this laptop: a median of 0.04 ms with `synchronous=FULL`, against 0.01 ms with `NORMAL`. That is cheap for a reason. On macOS, `FULL` hands the data to the drive but does not ask the drive to empty its own cache. With `PRAGMA fullfsync=1` it does, and the median is 4.0 ms. So the store as it is survives the death of the process. It does not promise to survive a power cut.

**Rejected.** Redis Streams, Kafka or PostgreSQL. Each is another service to run on an 8 GB laptop, for a single writer. Also rejected: writing JSON files by hand, which gives no transactions.

## 18. Compare-and-set

**The picture.** "Change the sign to SOLD, but only if it still says FOR SALE."

**Here.** **Compare-and-set** changes a value only if it still has the expected old value, in one indivisible step. The store does it in SQL. The statement that assigns a job ends with `WHERE id = ? AND state = 'queued' AND attempt IS NULL`. The statement that marks output ends with `WHERE ... AND attempt = ?`.

The helper `one` checks that exactly 1 row changed. Zero rows means that somebody acted on an old view of the job. That is an error, never a silent "no".

The database also has rules of its own, as `CHECK` constraints. For example, a job is `assigned` if and only if it has an attempt.

**Example.** An old part of the program tries to finish `job-000007` naming attempt `.1`. The row now holds attempt `.2`. Zero rows change, the transaction is rolled back, and the coordinator stops.

**Rejected.** Read, then decide, then write without a condition. Inside one thread it would often work. It would hide a bug instead of reporting it.

## 19. Crash recovery, step by step

**The picture.** The night dispatcher faints. The day dispatcher reads the book, calls the drivers, and decides ride by ride.

**Here.** In order:

1. `openFleetStore` takes an exclusive lock on the database. A second coordinator on the same file refuses to start.
2. The epoch is raised by 1.
3. `recover` looks at every job that has not ended. Each assigned attempt becomes `lost`, and it is charged.
4. For each job, the first matching line wins:

| Condition | Result |
|---|---|
| text was shown | failed `interrupted_after_output` |
| 3 charged attempts or 20 starts | failed `attempts_exhausted` |
| recipe is `private` | failed `resubmit_required` |
| otherwise | queued again |

5. `restore` in the queue puts queued jobs back with their id, order, priority, deadline and counts.
6. A job whose attempt was cut off waits. It waits until the old process has registered and no longer lists the attempt, or for one lease. `holding` in the queue ends the wait early.
7. Only now do the listeners open.
8. Workers get `410 session_ended`, drop their work and register again. The coordinator does not take over running attempts.

```mermaid
sequenceDiagram
  participant W as Worker
  participant C1 as Coordinator, epoch 1
  participant S as Store
  participant C2 as Coordinator, epoch 2
  C1->>S: job assigned as job-000007.1.1
  C1->>W: start
  Note over C1: crash
  C2->>S: lock, epoch becomes 2
  C2->>S: attempt .1.1 lost, job queued
  W->>C2: heartbeat with old session
  C2-->>W: 410 session_ended
  W->>W: stop the old work
  W->>C2: register, holding .1.1 until it has stopped
  W->>C2: heartbeat, holding nothing
  C2->>W: start job-000007.2.2
```

**One gap to know.** Just after a restart the new coordinator does not yet know which old requests still run in a shared model server. Until the old workers have registered, at most one lease, that server can get more work than its places. [SESSION_02.md](../SESSION_02.md) lists this.

**Measured.** The launcher started a new coordinator at once. The request was running again 0.43 s after the kill (0.41 to 0.51, 10 trials), and all 10 finished on their second attempt. This is much faster than after the death of a worker, because nobody has to wait for silence.

**Rejected.** Letting the new coordinator adopt running attempts. It would need the lost text, which was never stored.

## 20. Why an answer is not restarted after text was shown

**The picture.** A translator stops in the middle of a sentence. A second translator may choose other words. You cannot glue the two halves.

**Here.** `repeatOrEnd` in the queue looks at `chunks`, the number of pieces passed on. If it is above 0, the job ends as `interrupted_after_output`. Blank pieces count too, because they were passed on. The client decides whether to ask again.

```mermaid
flowchart TD
  A[Attempt is lost or fails in a repeatable way] --> B{Was any text accepted?}
  B -- no --> C{Attempts left?}
  C -- yes --> D[Back to the queue, random delay, avoid that worker]
  C -- no --> E[failed attempts_exhausted]
  B -- yes --> F[failed interrupted_after_output, no second run]
```

A failure that a repeat cannot help, such as a prompt that is too long, ends with its own code and is not repeated at all.

**Example.** A worker dies while reading a 16,000-token prompt: the user sees nothing and the job starts again. It dies after the word "The": the user gets a failure.

**The price.** Such a job fails although another worker is free.

**Rejected.** Asking a second model run to continue from the shown text. That is a different request with a different result, and neither of the adapters here does it. Also rejected: silently replacing the text on screen.

## 21. Retries, exponential backoff, jitter, retry storms

**The picture.** A door is stuck. You do not push every millisecond. You wait a bit, then longer. And if a hundred people wait, they should not all push in the same second.

**Here.**

- A **retry** is another try after a failure.
- **Exponential backoff** doubles the waiting limit each time.
- **Jitter** adds randomness, so that many clients do not move together.
- A **retry storm** is a wave of retries that overloads a system that was already in trouble.

`repeatOrEnd` uses "full jitter": the delay is a random number from 1 up to `min(200 * 2^(n-1), 10000)` ms, where `n` is the number of starts so far.

| Start that failed | Upper limit of the delay |
|---:|---:|
| 1 | 200 ms |
| 2 | 400 ms |
| 7 | 10,000 ms (the cap) |

**Not every loss is charged.** A rejection, an unconfirmed start and a worker that leaves before accepting do not count against the 3 attempts. A job still has at most 20 starts.

**Example.** One worker with 4 places dies. Four jobs are lost at the same moment. Their delays might be 12, 87, 140 and 190 ms. They come back spread out. The limit of attempts stops a "poison" job, one that kills every worker it touches, after 3 charged tries. It then appears in `GET /v1/fleet/dead`, a **dead letter** list.

The worker also backs off when it cannot reach the coordinator (`register` and `send` in the agent).

**Rejected.** Immediate retry, and a fixed delay. Also left out after review: one global budget for retries, because it would fail accepted jobs for good.

## 22. Circuit breakers

**The picture.** A fuse. When something keeps going wrong, it cuts the line. Later you try again carefully.

**Here.** `createBreaker` in [runtime/breaker.js](../runtime/breaker.js). The registry keeps one per `workerId`, so it survives a restart of that process.

| State | Meaning |
|---|---|
| closed | normal work |
| open | no work for a cooldown |
| half open | one trial job. Success closes it, failure opens it again for twice as long |

Defaults: 3 failures in a row, 5,000 ms cooldown, at most 60,000 ms. One death of a process counts as one failure, not one per place. Faults that come from the request, such as `context_exceeded`, are not blamed on the worker.

**Example.** `w2` fails 3 jobs. It rests 5 s. The trial fails: it rests 10 s. Next trial fails: 20 s.

**Rejected.** Removing a bad worker for good. Many faults pass by themselves.

## 23. Backpressure and admission

**The picture.** A restaurant that is full tells you at the door to come back in ten minutes. It does not let you stand in the kitchen.

**Here.** **Backpressure** means that a slow part tells the faster part before it to slow down. **Admission control** means deciding at the door whether to accept.

- `submit` refuses with `429 queue_full` when the waiting queue is full (64 by default) and no free place could take this job.
- The reply carries `retry-after`, from 1 to 60 seconds, computed by `retryAfter`.
- A limit per tenant, `maxQueuePerTenant`, exists and is off by default.
- Bounds also exist inside: 64 events per request, 256 KiB of backlog per attempt, and a command stream that nobody reads is closed.

**Example** (practice numbers). 10 jobs wait, each 2,000 input tokens with no length prediction, so 13 output pieces are assumed. With nominal speeds of 4,000 tokens per second reading and 33.3 writing, one job is 0.50 + 0.39 = 0.89 s. Ten are 8.9 s. Divided by 3 configured workers and rounded up, `retry-after` is 3.

The speeds and the worker number here are configured values, not the live fleet. So the hint is rough.

**Rejected.** An unbounded queue. It turns overload into very long waits and then into lack of memory.

## 24. Scheduling against routing

**The picture.** At a bank, one rule says which customer is next. Another says which counter serves him.

**Here.** **Scheduling** orders the requests. **Routing** picks a worker. The queue schedules with the rules of [LEARN.md](../LEARN.md). `choose` in [fleet/router.js](../fleet/router.js) routes.

The router only sees workers that can take the job now: right state, right model, free place, room in the backend. The worker that just lost this job is left out if another can take it.

The five strategies:

| Strategy | Rule |
|---|---|
| `round_robin` | next name in a circle |
| `weighted_round_robin` | in proportion to places, spread evenly over time |
| `least_outstanding` | smallest share of busy places, `active / places` |
| `least_work` (default) | earliest expected finish of this job |
| `power_of_two` | pick two at random, take the less loaded |

Ties go to the worker that was used longest ago.

**Example 1** (practice numbers). Three idle workers with one place each and speeds 2, 1 and 0.5. A job has 2,000 input tokens and 30 predicted output tokens. Speed 1 reads 4,000 tokens per second and writes 33.3.

| Worker | Reading | Writing | Expected |
|---|---:|---:|---:|
| A, speed 2 | 250 ms | 450 ms | 700 ms |
| B, speed 1 | 500 ms | 900 ms | 1,400 ms |
| C, speed 0.5 | 1,000 ms | 1,800 ms | 2,800 ms |

`least_work` chooses A. `least_outstanding` sees 0 for all three and takes the one used longest ago, which may be slow C. `round_robin` takes whoever is next.

**Example 2** (practice numbers). Now A has 4 places and 2 are busy, with 1,400 ms of work left in total. B has 1 idle place, C has 2 idle places.

- `least_outstanding`: A = 0.5, B = 0, C = 0. It picks B or C.
- `least_work`: A = 1400 / 4 + 700 = 1,050. B = 1,400. C = 2,800. It picks A.

**Example 3.** `weighted_round_robin` with places 4, 1 and 2, all free every time. Seven choices are A, C, A, B, A, C, A. So A gets 4, C gets 2, B gets 1.

**Where speeds come from.** First the speeds the worker has observed, then the ones it stated, then the average of the others. Only things known before the run are used. A real answer length is never used.

**Measured.** Four synthetic workers, 6 trials of 40 requests for each rule. With equal workers the five rules were the same for all practical purposes. With speeds 4, 2, 1 and 1 and load 0.4, `least_work` brought the first text 0.09 s [0.02, 0.16] sooner than `round_robin`, of 0.33 s. With 24 comparisons, one or two look clear by chance, and this one does not pass a strict correction. So call it a hint. At higher load nothing could be shown, because there is rarely a choice.

### Late binding

A request gets a worker only when that worker has a free place. Until then it waits in one queue. This is **late binding**.

**Picture.** One line at the airport for all counters, not one line per counter.

**Example.** With a queue per worker, a short job can be stuck behind a long one on worker 1 while worker 2 is idle. With one queue it goes to worker 2 when worker 2 is free.

**The consequence to say honestly.** When only one place is free, routing has no choice at all. Under heavy load the scheduling rule matters and the router hardly does. Routing also cannot repair a bad order.

### Herding

**Herding** means that many decision makers see the same "idle" worker and all send to it. It happens when load information is old. `power_of_two` is the usual answer.

Here one coordinator routes, and `assign` counts the place at once. So jobs do not herd onto one worker through old counts. A different herd remains: all workers reconnecting together after a restart. Their retry pauses have random jitter for this reason.

**Rejected.** Queues inside each worker, and workers that ask for work when they like, which gives the job to whoever asks first.

## 25. A shared backend budget

**The picture.** Three cooks, one oven with two shelves. The limit is the oven.

**Here.** Each worker states `backend: {id, places}`. `budget`, `load` and `spare` in the registry count running attempts per backend id. If workers disagree about the number, the smallest counts. The count includes **held** places: attempts that may still be computing although they can no longer change any job.

**Example.** Budget 2. `w1` runs one job and then becomes unreachable. Its place stays held until the lease end plus 2,000 ms. During that time only 1 new request can run on the backend, not 2.

**Limit.** A frozen worker can keep its request inside llama-server longer than that. The extra request then waits inside the server.

**Rejected.** Freeing the place at once. The model server would then quietly queue work.

## 26. Draining

**The picture.** A shop closes. No new customers enter. Those inside finish their shopping.

**Here.** **Draining** means: finish what runs, take nothing new.

- One worker: `POST /v1/fleet/lab` with `drain`. Its state becomes `draining`. `resume` undoes it.
- A worker that is told to end (`stop` in the agent) drains, waits for its work, sends `leave`, and exits. After a grace time it stops waiting.
- The coordinator: on stop, `drain` in the queue waits only for running jobs. Waiting jobs stay in the store for the next start. Nothing is cancelled.

The launcher stops the coordinator first and the workers after it, so that running requests still have workers.

`POST /v1/reset` is different: it cancels, and stores the cancellation.

**Example.** `w1` runs one job. You drain it. A second job arrives and goes to `w2`. The first job ends on `w1`.

**Rejected.** Killing the worker to remove it. Every job on it would then count as lost.

## 27. Single point of failure, and what consensus would add

**The picture.** A village with one well. When the well is broken, nobody drinks, however many buckets they have.

**Here.** A **single point of failure** is a part whose failure stops everything. The coordinator is one. So are the database file, the laptop and, with one model server, the model.

A crash of the coordinator is survivable: a supervisor can start it again, and the store tells it what was open. The launcher does this a limited number of times. But there is a pause, private jobs must be sent again, and jobs with visible text fail.

**Consensus** is a way for several machines to agree on one sequence of decisions although some of them fail. **Raft** is a well-known method. One node is the leader. A decision counts when a majority has stored it. If the leader dies, the others elect a new one with a higher term number, which works like the epoch here.

**Example.** 3 coordinators tolerate 1 failure. 5 tolerate 2. With 2, neither can tell "the other is dead" from "the line is cut".

**What it would cost here.** At least three machines to mean anything, a replicated log, elections, and workers that can find the new leader. Three coordinators on one laptop would add complexity and protect against almost nothing.

**Rejected.** Raft, for exactly that reason (decision 2).

## 28. Push against pull

**The picture.** Push: the boss hands you a task. Pull: you go to the board and take one.

**Here.** The coordinator **pushes** commands, over a connection that the **worker opened**. The worker sends `GET /fleet/v1/commands`, and the reply never ends. Each command is one line of JSON. A ping comes every second, and the worker opens a new stream after 2,500 ms of silence.

**Why.** The central rule can act the moment a place is free. The worker needs no port and no address that the coordinator must know.

**Rejected.** Polling, where workers ask again and again: slower, and the first to ask gets the job. Connections from coordinator to worker: they need ports and addresses.

## 29. HTTP streaming, WebSockets, gRPC, message brokers

**The picture.** A radio (one way, continuous), a phone (both ways), a phone with a strict form to fill in, and a post office.

| Way | What it is | Here |
|---|---|---|
| HTTP with a streaming reply | the server keeps writing into one reply | used: server-sent events to clients, JSON lines to workers |
| WebSockets | one connection, both directions | rejected: Node has no built-in server for it |
| gRPC | typed calls from a schema, with streams | rejected: dependencies and code generation |
| Message broker (Redis Streams, Kafka, RabbitMQ) | a service that stores and hands out messages | rejected: one more service, for one writer |

**The price of the choice.** Two directions need two kinds of request: the command stream down, and POST calls up. The gain: no dependencies, and you can read everything with `curl`.

**Example.** One worker holds 1 long GET for commands, and makes short POSTs for heartbeats and events. It has at most one heartbeat and one events request in flight.

## 30. Observability of a distributed system

**The picture.** In one room you can see everything. In a building with many rooms you need a log at the door and a number on every parcel.

**Here.** With several processes, no debugger shows the whole story. The parts that help:

- **Correlation.** The attempt id appears in commands, events, the history table and the pages.
- **State snapshot.** `GET /v1/fleet` lists workers with state and reason, places, last contact, breaker, backends and counters.
- **History.** `GET /v1/fleet/history` returns a bounded event log from the store, 5,000 rows at most, with codes and names only.
- **Live events.** `/v1/events` sends `assigned`, `attempt_lost`, `fleet_worker`, `stale`, `coordinator_paused` and `recovered`.
- **Reasons.** A waiting job says why (`backend_full`, `no_worker_for_model` and others). An assigned job carries `why`: the strategy and the value of each worker it compared.
- **Metrics.** [runtime/metrics.js](../runtime/metrics.js) adds fleet gauges and counters. No Prometheus server is set up to read them.
- **Dead letters.** `GET /v1/fleet/dead`.

**Example.** A job took 2 attempts. The history shows `assigned` to `w1`, `fleet_worker` with `w1` unreachable, `requeued` with code `lease_expired`, `assigned` to `w3`, `done`.

There is no distributed tracing tool here. **Rejected** for now: one more dependency and service.

## 31. Privacy of stored work

**The picture.** A copy shop keeps a list of orders and page counts. It does not keep your pages.

**Here.**

- The store is never given a prompt or generated text. It gets sizes, names, codes, hashes and times. `plainValues` drops anything in a history detail that looks like a sentence.
- The idempotency key is stored as a hash. The body hash includes the key, so that a short prompt cannot easily be guessed from it.
- `secure_delete=ON` makes SQLite overwrite deleted content.
- The database and token files are readable by their owner only.

Be exact about what is **not** protected:

- Prompts and text are in the memory of the coordinator and the worker.
- A worker receives the prompt. Whoever has the fleet token can register a worker and receive prompts.
- The connections are plain HTTP on 127.0.0.1. There is no encryption and no user sign-in.
- Tenant and model names are stored as they are.

**Example.** After a crash, the database says "job-000009, 1,200 input tokens, private, failed, resubmit_required". It cannot say what the question was.

## 32. The life of a request

```mermaid
sequenceDiagram
  participant U as Client
  participant C as Coordinator
  participant S as Store
  participant W as Worker
  U->>C: POST /v1/jobs
  C->>S: accepted
  C-->>U: 202 with job id
  Note over C: rule picks the job, router picks the worker
  C->>S: assigned
  C->>W: start on command stream
  W->>C: accepted, seq 1
  W->>C: text, seq 2
  C->>S: output started
  C-->>U: text over server-sent events
  W->>C: done
  C->>S: final state
  C-->>U: end
  C-->>W: acknowledgement
```

The functions on the way: `submit` and `start` in the queue, `run` in the fleet, `obey` and `begin` in the agent, `apply` and `over` in the fleet.

## 33. Guarantees and non-guarantees

These are design claims. None has been tested by running it.

| Claim | In simple words | It depends on |
|---|---|---|
| One state per job | One book says what happened. Final states do not change | one coordinator per database file |
| One accepted result | Late or old results are refused | fencing |
| Runs again if no text was shown | Up to the limit, and perhaps more than once in total | it is not exactly once |
| No silent restart after text | You get an error, not a second answer | the store written first |
| Nothing shown twice within one stream | The client drops numbers it has | no replay after a coordinator restart |
| Same key, same job | For 24 hours | the database file survives |
| Accepted jobs survive a coordinator crash | Only size-only jobs continue. Others are reported | not a power failure |
| Places and backend budget are respected | No overfilling | honest, unfrozen workers, and see section 19 |
| A job is not assigned for ever | Lease or job time limit ends it | the coordinator runs |

| Not guaranteed | Why |
|---|---|
| Exactly-once execution | silence cannot be told from death |
| No overlapping executions | a frozen process cannot stop itself |
| Service while the coordinator is down | there is only one |
| Private prompts surviving a crash | they are not stored |
| Survival of power loss or a dead disk | no copy elsewhere, drive cache |
| Work across several machines | never tried, and see question 20 |
| Security against a hostile network | plain HTTP, loopback only |

## 34. Interview questions

The answers say "I" for the project. Say it only where it is true of you. Learn the honest state by heart: tested on one laptop, with synthetic workers.

### Beginner

**1. What is a coordinator in your project?**
One process that owns the queue and every decision. It chooses the next request and the worker for it, and it writes job state to SQLite. Workers only run requests and report.

**2. What is the difference between a process and a machine?**
A process is a running program with its own memory. A machine is a computer. I run several processes on one laptop. They can fail one by one, but they share the processor, the memory and the power.

**3. Why do workers send heartbeats?**
So that the coordinator can notice silence. My heartbeat also lists the attempts the worker holds, so a lost attempt is noticed without waiting for a time limit.

**4. What is a lease?**
A permission that ends unless it is renewed. Mine is 6,000 ms. A worker that is not heard from loses its work. The worker itself stops after 5,000 ms without an answered heartbeat.

**5. If a worker stops answering, is it dead?**
Not necessarily. It can be frozen or slow, or the message can be lost. I call it unreachable and I protect the result with attempt ids.

**6. What is an idempotency key for?**
A client that got no reply can send the request again with the same key. It gets the same job, not a second one.

**7. Why is there a maximum queue length?**
Without it, overload becomes endless waiting and then lack of memory. I answer 429 with a hint about when to come back.

**8. What do you store on disk, and what not?**
States, sizes, names, codes, hashes and times. No prompts and no answers.

### Intermediate

**9. Is your system exactly once?**
No. Execution is at least once for jobs without visible text, up to a limit. At most one attempt's result is accepted. A silent worker may have done the work, and I cannot know it.

**10. What is a fencing token, and where is it in your code?**
The attempt id, `<jobId>.<epoch>.<n>`. A message about any other attempt than the current one changes nothing. It is checked in `events` in `fleet/fleet.js`, and the store repeats the check in its SQL conditions.

**11. Why do you write to the database before you act?**
So that a crash leaves the safe error. Before the first text reaches the client, the flag "output started" is stored. The worst case is a job failed although it could have been repeated. The opposite order could show a user two different answers.

**12. Why do you not retry after text was shown?**
The user read part of an answer. A second run can choose other words. I report the interruption and let the client decide.

**13. Why exponential backoff with jitter?**
Doubling gives a struggling part time to recover. Randomness stops many lost jobs from returning together. I also cap the attempts, so one poison job cannot circle for ever.

**14. Scheduling or routing: what is the difference?**
Scheduling decides the order of requests. Routing decides which worker runs one. I bind late, so routing only matters when more than one place is free.

**15. Push or pull?**
Push. The worker opens a long HTTP reply and the coordinator writes commands into it. The rule can act as soon as a place is free, and workers need no port.

**16. Why SQLite and not Kafka or Redis?**
There is one writer on one laptop. SQLite gives transactions in one file with no extra service. The price is that a second coordinator is impossible.

### Advanced

**17. Walk me through a coordinator crash.**
The new process locks the store and raises the epoch. Every open attempt becomes lost. Jobs with visible text fail, exhausted ones fail, private ones ask to be resent, and size-only ones are queued again. A job that was cut off waits until its old worker no longer holds the attempt, or one lease. Old workers get 410, stop their work and register again.

**18. A worker freezes for ten seconds. What can go wrong?**
Its job starts elsewhere after the lease, while the old execution still exists. Both may compute for a while. On waking, the worker checks its clock first and drops the work. If a stale message still gets out, fencing refuses it. The cost is wasted computation, and a model server may briefly have more work than its places.

**19. Is this production ready?**
No. It works in the tests and demonstrations on one laptop. By design it has one coordinator, no copy of the database, no encryption, no sign-in, loopback only, and no handling of power failure. It is a careful study of failure handling on one computer. Before production I would add TLS and authentication per worker, decide about high availability, and test on several machines.

**20. Did you test on several machines?**
No. Everything is meant for one laptop, and the listener refuses any address that is not local. Several things would have to change first: encrypted and authenticated connections, a backend id that includes the host (today two llama servers on `127.0.0.1:8080` on two machines would get the same id), and tests with real network delay and loss. Processes on one machine share a clock source and a processor, so they hide problems that machines show.

**21. Is this not just a toy Kafka?**
No, it solves a different problem. Kafka is a replicated, partitioned log: producers append, consumers read at their own pace, and messages stay for replay. Here one coordinator picks the next job by a rule such as shortest first, gives it to a chosen worker, follows one streaming answer and decides what a failure means. It has no partitions, no replicas and no consumer groups. "Toy" is fair for the size and the one-machine limit. A broker could replace parts of my storage and delivery. The decisions about attempts, visible text and scheduling would remain.

**22. What would you change to remove the single point of failure?**
I would replicate the decisions with a consensus protocol such as Raft on at least three machines, or move the state into a replicated database and let one coordinator at a time hold a lease with a fencing number. Then workers must find the new leader. Streamed text is a separate problem: it lives in the coordinator's memory, so a failover would still break open streams unless text were replicated too, which changes the privacy promise.

## 35. Where to go next

| Read | For |
|---|---|
| [FLEET.md](FLEET.md) | the contract |
| [fleet/registry.js](../fleet/registry.js) | the shortest way to understand leases and places |
| [fleet/demos.mjs](../fleet/demos.mjs) | three failures, each with its expected outcome stated first |
| [test/fleet-processes.test.mjs](../test/fleet-processes.test.mjs) | tests with real processes that are killed and frozen |

**Measured cost.** A worker process of its own adds 5.0 ms [4.9, 5.1] until the first text. All measurements: [research/FLEET.md](../research/FLEET.md).
**Checked, not measured.** Two worker processes in front of one real model server finish real prompts, and when one is killed the other takes over (`node fleet/real-check.mjs`). How fast that is compared with one process was not measured. Do not expect more speed: there is still one model on one chip.

**One last exercise.** For each arrow in the diagram of section 32, ask: what if the sender dies just before it, and just after it? If you can answer all of them from the code, you can defend the project.
