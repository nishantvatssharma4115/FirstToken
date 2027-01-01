# Running a real language model

FirstToken starts with a synthetic worker, so that it runs anywhere. This page is for running it with a real model on your own
machine. Everything stays local: the model server listens on 127.0.0.1 only, and no prompt leaves the machine.

## What you need

1. **llama.cpp**, a free local model server (MIT licence). On a Mac: `brew install llama.cpp`. Check it with `llama-server --version`.
   The results in this project were made with 0.7.0 (build 11669).
2. **A model file** in the `.gguf` format, in `.firsttoken/models/`. Git ignores that folder. This project uses
   Qwen2.5-1.5B-Instruct, 4-bit (Q4_K_M), 1.12 GB, Apache 2.0 licence:

```bash
mkdir -p .firsttoken/models && curl -L --fail -o .firsttoken/models/qwen2.5-1.5b-instruct-q4_k_m.gguf https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/91cad51170dc346986eccefdc2dd33a9da36ead9/qwen2.5-1.5b-instruct-q4_k_m.gguf
```

The file must have this fingerprint: `6a1a2eb6d15622bf3c96857206351ba97e1af16c30d7a74ee38970e434e9407e`.

```bash
shasum -a 256 .firsttoken/models/qwen2.5-1.5b-instruct-q4_k_m.gguf
```

Nothing in FirstToken ever downloads or installs anything by itself.

## Start

```bash
node serve.js --real
```

This loads the model (1 to 20 seconds), starts the gateway and prints the address. Open http://127.0.0.1:8787/app/#/real. Ctrl-C stops
both. If the model cannot be used, the program says why and stops. It never falls back to the synthetic worker.

| Setting (environment variable) | Meaning | Default |
|---|---|---|
| `FIRSTTOKEN_WORKERS` | requests answered at the same time | 1 |
| `FIRSTTOKEN_LLAMA_SLOTS` | places inside the model server. Never fewer than workers | 2 |
| `FIRSTTOKEN_LLAMA_CONTEXT` | tokens per place, prompt and answer together | 4096 |
| `FIRSTTOKEN_LLAMA_MODEL` | path of the model file, if there are several | the only one in the folder |
| `FIRSTTOKEN_LLAMA_CACHE` | `on`: the server remembers the beginnings of earlier prompts | off |
| `FIRSTTOKEN_LLAMA_URL` | use a llama-server that already runs, on this machine | start one |
| `FIRSTTOKEN_LLAMA_RATES` | reading and writing speed for the rules that weigh time, `900,70` in tokens per second | from the stored calibration, if it is for this model file |
| `FIRSTTOKEN_TIMEOUT_MS` | longest time for one request once it has started | 120000 |

More places cost memory even when unused: about 117 MB each with this model and 4096 tokens.

## Why these server options

A model server can do its own scheduling, and then the rules of this project would not decide anything. So FirstToken starts it with
options that switch that off (`runtime/llama-server.js`):

- The number of workers may not exceed the number of places. Otherwise requests would wait in a second queue inside the server, first
  come first served. The gateway refuses such a setting.
- `--no-kv-unified`: every place has its own fixed memory. With shared memory the server may pause a request and compute it again later.
- `--no-cache-prompt --cache-ram 0`: every prompt is read in full. With the cache, a request costs less if a similar one came before,
  so the order of requests would change the cost of the work itself. For everyday use the cache is good. For a fair comparison it is not.

## If something goes wrong

| What you see | Reason and remedy |
|---|---|
| `llama-server is not installed` | Install llama.cpp, or put `llama-server` on the PATH |
| `no .gguf model in ...` | Download the model as shown above |
| `the model server stopped while loading` | Usually too little free memory, or a damaged file. Check the fingerprint. Try `FIRSTTOKEN_LLAMA_SLOTS=1` |
| `prompt_too_long` | Prompt plus answer limit do not fit into the context. Shorten one of them or raise `FIRSTTOKEN_LLAMA_CONTEXT` |
| `too_many_workers` | More workers than places. Start again with a larger `FIRSTTOKEN_LLAMA_SLOTS` |
| Answers are several times slower than expected | On a Mac, look at Low Power Mode (System Settings, Battery). It slows the graphics chip down |
| `upstream_unreachable`, `breaker_open` | The model server died. The gateway keeps running and tries again by itself. If FirstToken started the server, start FirstToken again |

## Ollama

There is also an adapter for Ollama (`FIRSTTOKEN_WORKER=ollama FIRSTTOKEN_OLLAMA_MODEL=name node serve.js`). It passes its tests against
a synthetic server. **It has not been run against a real Ollama.** `node testing/ollama-validate.mjs --model NAME` checks an installed one.
