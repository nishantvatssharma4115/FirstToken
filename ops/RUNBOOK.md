# Operating FirstToken

| Task | Command |
| --- | --- |
| Start | `node serve.js`, then open http://127.0.0.1:8787/live |
| Is it alive? | `node serve.js --health` (exit code 0 means yes) or `GET /v1/health` |
| Can it take work? | `GET /v1/ready`: 200 when ready, 503 with the reasons when not |
| Metrics | `GET /metrics`. Import `ops/grafana/firsttoken.json` into Grafana by hand |
| Check everything | `node ops/verify.mjs`. Exit code 0 passed, 1 failed, 2 something did not run |
| Stop | Ctrl-C or SIGTERM |

## Common failures

| Sign | Do this |
| --- | --- |
| `EADDRINUSE` | Another process has the port. Set `FIRSTTOKEN_PORT=8788` |
| 403 `bad_host` | Use 127.0.0.1 or localhost. In a container, add the name to `FIRSTTOKEN_ALLOWED_HOSTS` |
| 429 `queue_full` | Wait, cancel work or raise `FIRSTTOKEN_MAX_QUEUE` |
| Alert `CircuitOpen` | Look at the worker errors in `GET /v1/state`. It closes by itself once a trial request succeeds |
| `mlops/cli.mjs verify` fails | Do not serve that model. Restore the artifact from a backup; never edit its hashes |

## Back up the experiment database

Stop the server, then copy the file named by `FIRSTTOKEN_HISTORY_FILE` together with any `-wal` and `-shm` file beside it.

## Go back to the previous model

`node mlops/cli.mjs rollback --reason "..."`, then `node mlops/cli.mjs verify`, then restart the server. Every promotion, override and rollback stays in `node mlops/cli.mjs log`.

## Containers

GitHub builds and starts the image for every change. `ops/compose.yaml`, with Prometheus and Grafana, has never been started. Publish ports on 127.0.0.1 only, because the gateway has no login.

## Metric names the alerts and the dashboard expect

`firsttoken_queue_depth`, `firsttoken_running_jobs`, `firsttoken_jobs_total` (label `state`: done, failed, cancelled), `firsttoken_first_token_seconds` (histogram), `firsttoken_circuit_open` (1 while a worker is refused work).
