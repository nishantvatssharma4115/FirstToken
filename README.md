# FirstToken

A coding assistant has more work than it can handle at once. How should it choose who goes next? This prototype replays real request metadata, compares five scheduling configurations and catches improvements that come at the expense of people who already wait longest.

## Start

Open FirstToken.html for the offline demo. It works without installation. Choose Shortest prompt, inspect Most bypassed, switch to Capped shortest, then change the worker count from four to eight. Watch the release verdict. Select Export replay to inspect the underlying paired job records.

Run these commands from this directory with Node 22.18.0. No npm packages are required for the existing replay.

```sh
node build.js
node --test
node bench.js --check
```

The tests include a simulated DOM check. The GitHub Actions workflow runs equivalent checks once placed in a GitHub repository. It has not run remotely. For the separate release decision, run `node bench.js --gate simple`. That command should exit 1 because three of twelve conditions fail. A failing candidate is a valid result. Do not overwrite results/benchmark.json to pass a test.

If using Claude Code, open a terminal in this directory and run the following. The brief is portable and can also be read directly.

```sh
claude "Read TONIGHT.md and implement it now. Resume from CHECKPOINT.md if present."
```

## Handoff: health check, troubleshooting, optional container

Local use needs only Node 22 and no packages: `node serve.js` (127.0.0.1:8787, mock worker, FIFO). In a second terminal, `node serve.js --health` prints `{"ok":true,...}` and exits 0, or prints `{"ok":false,"reason":...}` and exits 1. It honours `FIRSTTOKEN_PORT` and only ever contacts 127.0.0.1.

| Symptom | Likely cause and fix |
|---|---|
| `EADDRINUSE` on start | Port taken. Stop the other process or set `FIRSTTOKEN_PORT=8788`. |
| `FIRSTTOKEN_PORT must be 0..65535` | Non-numeric or out-of-range value in the environment. |
| `/` returns 404 `not_built` | Run `node build.js` to create FirstToken.html. |
| 403 `bad_host` | Browse via `127.0.0.1` or `localhost`, not a LAN name or proxy. |
| 403 `bad_origin` | A write came from another origin. Use the page the gateway serves. |
| 429 `queue_full` | Waiting queue is at `FIRSTTOKEN_MAX_QUEUE` (default 64). Wait, cancel or raise it. |
| 409 `busy` on `/config` | Settings change only when idle. Cancel jobs or `POST /reset`. |
| `Ollama not usable (...)` | Opt-in worker needs an installed model and local Ollama. Unset `FIRSTTOKEN_WORKER` to use the mock. |
| Port in use or sockets blocked in a sandbox | Socket tests skip rather than fail. Live HTTP is then unverified. |

An optional Containerfile is provided. It has not been built or run, and no image is published. The gateway deliberately binds loopback only, so a published container port will not reach it. Use it for `docker run --rm IMAGE node serve.js --smoke` or an in-container health probe (its HEALTHCHECK runs `node serve.js --health`), not as a network service. Making it reachable would need a deliberate, separate bind-address change that this project does not make.

Public job API validation is covered by `test/api-validation.test.js` (sizes, bodies, id shapes, Host/Origin, queue overflow).

## What is measured

The final 1,764 requests from an 8,819-row Microsoft Azure code trace are the test workload. They contain times and token counts only. Each independent simulated worker handles one request until it finishes. The default assumes four workers, 12,000 input tokens/s and 100 generated tokens/s per worker. No continuous batching, caching, network delay or device profiling. The speeds are assumptions. These are simulated latencies, not performance measurements of Azure or your Mac.

First token time = queue delay + input processing time + one output token. Completion uses all output tokens. The scheduler never sees actual output size in advance. A bypass cap limits how many later arrivals can go ahead. It cannot guarantee a time limit.

| Rule | First token within 1 s | Long prompt p95 | Max bypasses | Runs passed |
| --- | ---: | ---: | ---: | ---: |
| Arrival order | 933 | 11.72 s | 0 | Reference |
| Shortest input | 1,279 | 21.08 s | 215 | 0/12 |
| Shortest input with cap 3 | 964 | 11.77 s | 3 | 9/12 |
| Tree with cap 3 | 955 | 12.10 s | 3 | 8/12 |
| Neural predictor with cap 3 | 962 | 11.82 s | 3 | 6/12 |

Long prompts contain at least 4,096 input tokens. There are 245 of them. p95 is the time by which 95% received a first token. Passing requires more on-time requests with no more than 5% increase in each of long-prompt p95, overall first-token p99 and completion p95. The thresholds are illustrative. The matrix combines 2, 4, 6 and 8 workers with 0.5×, 1× and 2× arrival rates. All runs reuse the same test trace.

## Reproducibility

- engine.js handles parsing, features, model inference, queue selection, simulation and scoring.
- web/template.html and web/ui.js produce FirstToken.html through build.js. The dashboard embeds the test portion with relative timestamps. Its prediction tabs let you change the model. The command-line benchmark fixes each model and always caps the two learned schedulers.
- bench.js verifies the trace checksum and compares the 12-run matrix with results/benchmark.json.
- train.py fits a median, regression tree and small neural network using chronological partitions of 5,291 / 1,764 / 1,764. Five inputs describe prompt length, interarrival gap and recent request history. The training median of 13 output tokens wins validation. Test mean absolute errors are 20.09, 20.16 and 20.38 tokens respectively. A constant estimate gives the same ranking as sorting by input length.
- To reproduce training use Python 3.13 in a virtual environment, install requirements.txt and run python3 train.py. This replaces models.json. Work on a copy and compare scores before accepting new weights. Preserve original CSV line endings.
- Cap sensitivity: `node cap-sweep.js` sweeps the bypass cap (0, 1, 2, 3, 4, 6, 8, 12, 16, 32, uncapped) on the 1,764 validation rows only, over the same 4 x 3 worker/speed grid, with the validation-selected median model. For each cap it prints on-time gain, long-prompt (4096+) p95, completion p95 and p99 as percent change against FIFO, plus the bench gate verdict and the best passing cap. Cap 0 equals FIFO. `--save` writes results/cap-sensitivity.json (separate from the baseline snapshot, which it never reads or writes). The test block is never read, so a cap chosen here has not been tuned on it. Deterministic; test/cap-sweep.test.js runs the CLI and checks the output matches.
- TONIGHT.md is the next implementation brief. ROADMAP.md separates the live demo from the longer portfolio build.

## Data credit

Microsoft Azure [original CSV](https://github.com/Azure/AzurePublicDataset/blob/master/data/AzureLLMInferenceTrace_code.csv) and [dataset description](https://github.com/Azure/AzurePublicDataset/blob/master/AzureLLMInferenceDataset2023.md). Pratyush Patel, Esha Choukse, Chaojie Zhang, Aashaka Shah, Íñigo Goiri, Saeed Maleki and Ricardo Bianchini. “Splitwise: Efficient generative LLM inference using phase splitting.” ISCA 2024. Data under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), provided as is. The original CSV was renamed code.csv. The dashboard embeds a transformed subset. Models and replay measurements are derived separately. No endorsement implied.
