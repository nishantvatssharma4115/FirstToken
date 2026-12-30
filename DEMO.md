# FirstToken local demo

FirstToken is a small queue that decides which waiting request a coding assistant serves next. This demo runs everything on your Mac, on loopback only. Every output is a labelled MOCK. No real model is contacted.

## 1. Before you start

You need Node 22 (the project was written against Node 22.18.0). No npm packages are required.

Run these from the project folder:

```sh
node --version
node build.js
```

`node build.js` creates `FirstToken.html`, the offline replay page. Skip it and `/` returns 404 `not_built`. The live page does not need it.

## 2. Start the demo

```sh
node serve.js
```

Leave this terminal open. Then open:

- Live view: http://127.0.0.1:8787/live
- Offline replay: http://127.0.0.1:8787/ (needs `node build.js` first)

Use `127.0.0.1` or `localhost`. A LAN name or proxy returns 403 `bad_host`.

## 3. Ninety-second walkthrough

1. **Pick a rule (about 15 s).** On /live, the three rule buttons are Arrival order, Shortest prompt and Capped shortest. Press Tab until a rule button has focus, then use the arrow keys or press Enter to choose one. Start with Arrival order.
2. **Run a burst (about 20 s).** Click **Run 10-job burst**. Ten mock jobs join the queue.
3. **Watch the columns (about 30 s).** In the table, `Passed` counts how many later arrivals were served ahead of a job. `Waited` shows how long a job has been queued. Watch the State column move from waiting to running to done.
4. **Cancel one row (about 15 s).** Click **Cancel** on a job that is still waiting. Its State changes and it is no longer served.
5. **Compare (about 10 s).** Switch to Shortest prompt, run another burst, and see small prompts jump ahead. Then try Capped shortest with the pass cap (default 3). A job that has been passed the cap number of times goes next.
6. **Reset (about 0 s).** Click **Reset** to clear the queue and start again.

## 4. Print-shop analogy

Think of a print shop with a few presses (the workers) and a counter where orders wait.

- **Arrival order:** Serve the next ticket in the line. Fair, but a quick business card can sit behind a big poster order.
- **Shortest prompt:** Print the quickest jobs first. Cards zip through, but a poster may never reach the front while small jobs keep arriving.
- **Capped shortest:** Quick jobs still go first, but any order skipped three times goes next. This limits how often a job can be passed. It does not promise a time limit.

## 5. How the queue decides

When a worker becomes free, the queue looks at the jobs still waiting and applies the chosen rule. Arrival order takes the oldest job, while Shortest prompt takes the job with the smallest input prompt. Capped shortest works like Shortest prompt, except that a job already passed the cap number of times is taken first.

## 6. Checks

Run these from the project directory, with `node serve.js` stopped or in another terminal:

```sh
node --test
node bench.js --check
```

Expected: `node --test` reports 106 passing tests, and `node bench.js --check` matches the reference snapshot. These are automated checks. A passing run does not mean a browser layout was checked.

## 7. Teardown

In the `node serve.js` terminal, press **Ctrl-C**.

## 8. Troubleshooting

| Symptom | What to do |
|---|---|
| `EADDRINUSE` on start | Another process holds port 8787. Stop it, or use another port: `FIRSTTOKEN_PORT=8788 node serve.js`, then open http://127.0.0.1:8788/live. |
| `FIRSTTOKEN_PORT must be 0..65535` | Set the variable to a number in range, or unset it. |
| Health check | In a second terminal, run `node serve.js --health`. It prints `{"ok":true,...}` and exits 0 when the server is running. It prints `{"ok":false,"reason":...}` and exits 1 otherwise. It honours `FIRSTTOKEN_PORT`. |
| `/` returns 404 `not_built` | Run `node build.js`. |
| 403 `bad_host` | Open the page via `127.0.0.1` or `localhost`. |
| 403 `bad_origin` | A write came from another origin. Use the page served by the gateway. |
| 429 `queue_full` | The waiting queue is full (default 64). Wait, cancel a job, or raise `FIRSTTOKEN_MAX_QUEUE`. |
| 409 `busy` on settings change | Settings change only when idle. Cancel jobs or press Reset. |
| `Ollama not usable (...)` | Only if you set `FIRSTTOKEN_WORKER=ollama`. Install a model in local Ollama, or unset `FIRSTTOKEN_WORKER` to use the mock. |
| Live page shows "connecting" | Check the server terminal is still running and that `--health` reports ok. |

## 9. Honest limits

- All output is a labelled MOCK. The timings are simulated.
- No live model was contacted. The Ollama adapter is untested against a real model.
- Real browser layout was not verified. Checks used automated DOM-stub tests only.
- The optional Containerfile has never been built or run. The server binds loopback only, so a published container port will not reach it.
- The speeds (workers, tokens per second) are assumptions, not measurements of your Mac or of Azure.
