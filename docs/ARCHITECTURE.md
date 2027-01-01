# Architecture

This page shows the parts, the path of one request, and the main decisions. `docs/INTERFACES.md` is the exact contract between the parts. `LEARN.md` explains every term used here.

## Components

```mermaid
flowchart LR
  browser["Browser: web/app, eight pages"] -->|"HTTP requests"| gateway["gateway.js and runtime/api-v1.js"]
  gateway -->|"server-sent events"| browser
  gateway --> queue["queue.js: jobs, timeouts, retries"]
  queue --> scheduler["scheduler/index.mjs: twelve rules"]
  queue --> slots["runtime/slots.js and breaker.js: worker slots"]
  slots --> mock["mock-worker.js: synthetic"]
  slots --> llama["llama-worker.js: real model"]
  llama -->|"HTTP on this computer"| modelserver["llama-server: the model server, llama.cpp"]
  launcher["runtime/llama-server.js: starts and stops it"] --> modelserver
  slots --> ollama["ollama-worker.js: never run against a real Ollama"]
  gateway --> store[("runtime/store.js: SQLite")]
  gateway --> metrics["runtime/metrics.js: /metrics"]
  browser -->|"policy lab"| sim["sim/index.mjs: simulator"]
  sim --> scheduler
  research["research/"] --> sim
  workloads[("workloads/: real prompts")] --> real["real/: experiment on the real model"]
  real -->|"HTTP"| gateway
  real -->|"calibrated speeds"| sim
  real --> results[("research/results/real-*.json")]
  advisor["advisor/: suggests a rule"] --> sim
  engine["engine.js: original study, frozen"] --> bench["bench.js"]
  data[("data/code.csv")] --> engine
  data --> research
  data --> ml["ml/: features and estimators"]
  ml --> mlops["mlops/: checks, registry, rollback"]
  mlops -->|"champion, after a fingerprint check"| queue
```

The policy lab runs the simulator in the browser, in a background thread. It loads the same scheduler file as the live server.

## The real model

`node serve.js --real` starts an installed `llama-server` with a model file from `.firsttoken/models/`, and uses `llama-worker.js` in place of the synthetic worker. The model server is a separate program. It listens on this computer only, and it has a fixed number of places for requests. A request beyond that number would wait inside it, first come first served, where no rule of this project applies. So the gateway refuses more workers than there are places. [REAL_MODEL.md](REAL_MODEL.md) explains how to run it.

The folder `real/` holds the experiment. It measures the speed of the machine, calibrates the simulator, sends the prompts in `workloads/` through the gateway over HTTP, and analyses the times. [real/PROTOCOL.md](../real/PROTOCOL.md) is the plan.

The project keeps four kinds of evidence apart.

| Evidence | Worker | Speeds |
|---|---|---|
| Original simulation | none | assumed |
| Simulation calibrated on this machine | none | fitted to the real model |
| Live gateway | `mock-worker.js`, synthetic | planned times, real clocks |
| Real model | `llama-worker.js` | whatever the machine does |

## One request's journey

```mermaid
sequenceDiagram
  participant C as Client
  participant G as Gateway
  participant Q as Queue
  participant S as Scheduler
  participant W as Worker
  C->>G: POST job
  G->>G: check host, origin and size
  alt queue is full
    G-->>C: 429 queue_full
  else accepted
    G->>Q: submit
    G-->>C: 202 with the job
    Q->>S: which request goes next
    S-->>Q: the chosen request
    Q->>W: run, with a stop signal
    W-->>Q: first visible text
    Q-->>C: event first_text
    W-->>Q: work has ended
    Q-->>C: event completion
    Q->>S: a slot is free, choose again
  end
```

With the llama.cpp worker, the gateway counts the tokens of a prompt with the model's own tokenizer, chat template included. Without one, and with Ollama, it estimates the size as characters divided by four.

## Job states

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> running: dispatched
  queued --> cancelled: cancelled while waiting
  running --> streaming: first visible text
  running --> queued: retry, only before visible text
  running --> failed
  running --> cancelled
  running --> done: no visible text
  streaming --> done
  streaming --> failed
  streaming --> cancelled
  done --> [*]
  failed --> [*]
  cancelled --> [*]
```

`queue.js` implements this with the helpers in `runtime/`. After a cancel or a timeout the job is over for its caller at once. Its slot is different: it stays in the state `stopping` until the worker's work has really ended. Only then can another job use it. A worker that keeps failing gets no work for a while. Its state is then `open`.

## Decisions

| Decision | Rejected alternative | Why | What it costs |
|---|---|---|---|
| One scheduler file for the live server, the simulator and the browser | A copy in each place | Copies drift apart. Then the simulator would test a different rule from the one that runs live | The file may not use anything that exists only in Node |
| No npm dependencies | A web framework and helper packages | Nothing to install, it works offline, and every line can be explained | More code of our own to test |
| SQLite for stored experiments, in one file. The older `history.js` wrote JSON | A server database such as PostgreSQL | One program on one computer writes the data. SQLite comes with Node and needs no server and no password | One writer at a time, one machine |
| Server-sent events | WebSockets | News flows only from server to page. Commands are ordinary requests. Browsers reconnect by themselves | No messages from page to server on the same connection |
| A snapshot, then numbered events | Asking for the full state every second | The page is right from the first message and a gap in the numbers is visible | The server must number every event |
| Listen on this computer only | Listen on the whole network | There is no login. Anybody who could reach it could send and cancel jobs | Another address must be chosen on purpose with `FIRSTTOKEN_BIND`. The server then prints a warning |
| No claim of preemption | Cancel and restart, called pausing | No worker here can pause an answer. Restarting throws finished work away | A long answer keeps its worker until it ends |
| Load only the registered model, after checking its fingerprints | Load the newest model file | A wrong or damaged file cannot change decisions. If a check fails, a constant is used and the reason is shown | One more step before a new model goes live |
| Hold the slot until the work has stopped | Free it when the stop is requested | Otherwise more jobs run than the limit allows | A slow stop delays the next job |
| No more workers than places in the model server | Let the model server queue the rest | A second queue would decide the order, and no rule would | Places cost memory even when unused |
| Prompt cache and shared memory of the model server off (the cache can be turned on) | The server's defaults | A request then costs the same whatever ran before it, so rules are compared fairly | Repeated beginnings are read again |
| With `--real`, never fall back to the synthetic worker | Start with filler text when the model fails | Filler text must not pass for an answer | The start fails until the cause is fixed |

## When a larger system would be justified

**Redis**, a fast shared store, becomes reasonable when two or more gateway processes must serve one common queue. Then the choice of the next request has to be safe across processes, and a crashed process must give its jobs back. With one process, the event loop already guarantees that only one decision happens at a time.

**PostgreSQL** becomes reasonable when several machines write experiments at the same time, or when the records must survive the loss of a machine.

Until then, both would add ways to fail without solving a problem this project has.
