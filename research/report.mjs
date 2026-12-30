#!/usr/bin/env node
// Builds research/REPORT.md from research/results/*.json, so no number in it is typed by hand. Each written conclusion is guarded by
// `must`: if new results stop supporting a sentence, this script fails instead of printing it. Usage: node research/report.mjs
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';

const load = name => { try { return JSON.parse(fs.readFileSync(new URL(`results/${name}.json`, import.meta.url), 'utf8')); } catch { return null; } };
const must = (ok, claim) => { if (!ok) throw new Error('The results no longer support: ' + claim); };
const n = (v, d = 1) => v.toFixed(d).replace(/^-/, '−'), one = (x, d = 1) => n(x.estimate, d), sign = (v, d) => (v > 0 ? '+' : '') + n(v, d);
const iv = (x, d = 1, k = 1) => `${sign(x.estimate / k, d)} [${n(x.low / k, d)}, ${n(x.high / k, d)}]`, range = (x, d = 1) => `${n(x.estimate, d)} [${n(x.low, d)}, ${n(x.high, d)}]`;
const row = cells => `| ${cells.join(' | ')} |`, table = (head, rows) => [row(head), row(head.map((_, i) => (i ? '---:' : '---'))), ...rows.map(row)].join('\n');

export function buildReport() {
  const pm = load('policy-matrix'), ls = load('load-sweep'), pv = load('prediction-value'), ba = load('batching'), of = load('overload-and-faults'), ff = load('fairness-frontier');
  const real = load('sim-vs-measured'), cap = load('capacity'), M = pm.results, L = ls.results, B = ba.results, O = of.results, F = ff.results, V = pv.curve;
  const v = (w, p, m) => M[w][p].vsBaseline[m], lv = (w, p, m = 'onTimePct') => L[w][p].vsBaseline[m], bv = (w, p, m) => B[w][p].vsBaseline[m];
  const level = (profile, name) => V[profile].find(x => x.level === name);

  must(['poisson@0.5', 'poisson@0.6'].every(w => ['short', 'sjf', 'aging'].every(p => lv(w, p).low <= 0 && lv(w, p).high >= 0)), 'no measurable on-time gain at steady load up to 0.6');
  must(lv('poisson@0.7', 'simple').high < 0 && lv('poisson@0.8', 'simple').high < 0, 'cap 3 is slightly worse than arrival order at 0.7 and 0.8');
  must(lv('poisson@0.9', 'short').low > 0 && lv('poisson@0.9', 'sjf').low > 0, 'order matters at 0.9');
  must(level('code', 'noise 1').sjfVsShort.totalMean.high < 0 && level('code', 'noise 1.5').sjfVsShort.totalMean.high > 0 && level('code', 'noise 3').sjfVsShort.totalMean.low > 0, 'code prediction threshold');
  must(level('chat', 'noise 3').sjfVsShort.totalMean.high < 0 && level('chat', 'random').sjfVsShort.totalMean.low > 0, 'chat prediction threshold');
  must(bv('inverse|slot', 'short', 'totalMean').low > 0 && bv('inverse|batch-kv48k', 'short', 'totalMean').high < 0, 'shortest prompt flips sign under batching');
  const fair = ba.sjfVsShort, wrong = ba.wrongCostSjfVsShort, inBatch = 'batch-kv48k', shapes = ['code', 'chat', 'inverse'], server = ba.config.servers[inBatch];
  const stepFull = server.stepBaseMs + server.stepPerSeqMs * server.maxBatch, share = stepFull / server.maxBatch;
  must(['chat', 'inverse'].every(p => fair[p + '|slot'].totalMean.high < 0 && Math.abs(fair[`${p}|${inBatch}`].totalMean.estimate) < 0.25 * Math.abs(fair[p + '|slot'].totalMean.estimate)), 'prediction loses most of its value under batching');
  must(fair['code|' + inBatch].totalMean.low > 0 && fair['inverse|' + inBatch].totalMean.low < 0 && fair['inverse|' + inBatch].totalMean.high > 0 && fair['inverse|' + inBatch].onTimePct.high < 0, 'under batching prediction does not help code-like or inverse work');
  must(wrong['code|' + inBatch].totalMean.low > 0 && fair['code|' + inBatch].totalMean.estimate < 0.2 * wrong['code|' + inBatch].totalMean.estimate, 'the wrong token cost makes sjf clearly worse');
  must(shapes.every(p => ['sjf', 'guarded', 'srpt'].every(id => bv(`${p}|${inBatch}`, id, 'totalMean').estimate < bv(`${p}|${inBatch}`, id + ', wrong token cost', 'totalMean').estimate) &&
    bv(`${p}|${inBatch}`, 'aging', 'onTimePct').estimate < bv(`${p}|${inBatch}`, 'aging, wrong token cost', 'onTimePct').estimate), 'direction of the correction for each predictive policy');
  must(shapes.every(p => Math.abs(fair[`${p}|${inBatch}`].onTimePct.estimate) < 3), 'short is within 3 points of sjf on time under batching');
  must(['code', 'chat', 'inverse'].every(p => Math.abs(bv(p + '|batch-kv48k', 'short', 'onTimePct').estimate - bv(p + '|batch-kv-unlimited', 'short', 'onTimePct').estimate) < 3), 'the KV limit hardly matters at these settings');
  must(bv('code|batch-kv48k', 'srpt', 'totalMean').high < 0 && ['chat', 'inverse'].every(p => bv(p + '|batch-kv48k', 'srpt', 'totalMean').low > 0), 'with the right cost srpt helps completion on code-like work and hurts it on the other two');
  must(O['overload, shed late'].fifo.mean.onTimePct.low > O['overload, unbounded'].short.mean.onTimePct.high, 'shedding beats reordering under overload');
  must(M.deadlines.edf.mean.deadlinePct.estimate > M.deadlines.fifo.mean.deadlinePct.estimate && v('deadlines', 'edf', 'deadlinePct').low > 0, 'edf meets more deadlines');
  must(v('tenants', 'wfq', 'steadyOnTimePct').low > 0 && M.tenants.wfq.mean.jain.estimate < M.tenants.fifo.mean.jain.estimate, 'wfq protects steady tenants while its Jain index is lower');

  const works = Object.keys(M), policies = Object.keys(M.poisson), sweep = Object.keys(L), k = 1000;
  const winner = w => { const b = pm.best[w].onTimePct; return `${b.order[0]}${b.resolved ? '' : ' (lead over ' + b.order[1] + ' not resolved)'}`; };
  return `# Which request should go first? Simulation report

**Everything here is simulated.** Service speeds are assumptions (${n(pm.config.server.inputRate, 0)} prompt tokens/s and ${pm.config.server.outputRate} answer tokens/s per worker), not measurements of real hardware.
This file is generated by \`node research/report.mjs\` from \`research/results/*.json\`. Reproduce with \`node research/run.mjs\`, then \`node research/report.mjs\`.

## What to choose

| Situation | Choose | Why (difference from arrival order, 95% interval) |
|---|---|---|
| Steady load up to about 60% of capacity | \`fifo\` | At 60% load, reordering changes the on-time rate by ${iv(lv('poisson@0.6', 'short'))} points (\`short\`), which is not distinguishable from zero |
| Bursts or load near capacity, long requests matter | \`aging\` | Bursts: ${iv(v('bursty', 'aging', 'onTimePct'))} points on time. Long-prompt p95 rises ${iv(v('bursty', 'aging', 'longTtftP95'), 1, k)} s, against ${iv(v('bursty', 'short', 'longTtftP95'), 1, k)} s for \`short\` |
| Same, and only the number of on-time requests matters | \`short\`, or \`sjf\` with a good predictor | Bursts: ${iv(v('bursty', 'short', 'onTimePct'))} and ${iv(v('bursty', 'sjf', 'onTimePct'))} points |
| More work than capacity | Shed late requests first, then think about order | \`fifo\` with shedding: ${range(O['overload, shed late'].fifo.mean.onTimePct)}% on time. \`short\` without: ${range(O['overload, unbounded'].short.mean.onTimePct)}% |
| Requests carry deadlines | \`edf\` | Deadlines met: ${iv(v('deadlines', 'edf', 'deadlinePct'))} points |
| One tenant can flood the queue | \`wfq\` | On-time rate of the other tenants: ${iv(v('tenants', 'wfq', 'steadyOnTimePct'))} points |
| The server uses continuous batching | \`short\`; a predictor adds little | On time within ${n(Math.max(...shapes.map(p => Math.abs(fair[`${p}|${inBatch}`].onTimePct.estimate))))} points of \`sjf\` on all three work profiles. On code-like work: ${iv(bv('code|' + inBatch, 'short', 'onTimePct'))} points against arrival order, while long-prompt p95 changes by ${iv(bv('code|' + inBatch, 'short', 'longTtftP95'), 1, k)} s |

All rows but the last come from the model with one request per worker. Findings 3 to 6 show that such advice does not carry over to a batching server unchecked.

## Main findings, including the uncomfortable ones

1. **The default cap of 3 does little.** At steady loads of 70% and 80% \`simple\` is slightly *worse* than arrival order on time (${iv(lv('poisson@0.7', 'simple'))} and ${iv(lv('poisson@0.8', 'simple'))} points). In bursts it gains ${iv(v('bursty', 'simple', 'onTimePct'))} points where uncapped \`short\` gains ${iv(v('bursty', 'short', 'onTimePct'))}. It does keep its promise to long prompts: ${iv(v('bursty', 'simple', 'longTtftP95'), 1, k)} s on their p95.
2. **Prediction must be fairly good before it beats prompt length.** With short, code-like answers, ordering by predicted work beats prompt length on mean completion time at rank correlation ${level('code', 'noise 1').rankCorrelationOutput} (${iv(level('code', 'noise 1').sjfVsShort.totalMean, 0)} ms), is not distinguishable at ${level('code', 'noise 1.5').rankCorrelationOutput} (${iv(level('code', 'noise 1.5').sjfVsShort.totalMean, 0)} ms) and is worse at ${level('code', 'noise 3').rankCorrelationOutput} (${iv(level('code', 'noise 3').sjfVsShort.totalMean, 0)} ms). With long, chat-like answers ${level('chat', 'noise 3').rankCorrelationOutput} is already enough. The project's own estimators reach about 0 on this trace (\`models.json\`, validation), so they should not order requests.
3. **Prediction loses most of its value under continuous batching.** Mean completion of \`sjf\` against \`short\`: on chat-like work ${iv(fair['chat|slot'].totalMean, 0)} ms with one request per worker but ${iv(fair['chat|' + inBatch].totalMean, 0)} ms with batching. On code-like work with batching it is no help (${iv(fair['code|' + inBatch].totalMean, 0)} ms). When prompt lengths mislead, the case prediction should win, the difference shrinks from ${iv(fair['inverse|slot'].totalMean, 0)} ms to ${iv(fair['inverse|' + inBatch].totalMean, 0)} ms, and \`sjf\` even puts fewer first tokens on time (${iv(fair['inverse|' + inBatch].onTimePct)} points).
4. **A scheduler must be told the right token cost.** In a full batch one request sees a token every ${n(stepFull, 0)} ms, but ${server.maxBatch} requests share that step, so a token costs the machine ${n(share)} ms. Told the first number, \`sjf\` is clearly worse than \`short\` on code-like work (${iv(wrong['code|' + inBatch].totalMean, 0)} ms). Told the second, almost nothing separates them (${iv(fair['code|' + inBatch].totalMean, 0)} ms). *Correction: earlier versions of this report and simulator told every policy the first number, which made \`sjf\`, \`guarded\` and \`srpt\` look slower under batching than they are and \`aging\` look better on time (chat: ${sign(bv('chat|' + inBatch, 'aging, wrong token cost', 'onTimePct').estimate, 1)} points then, ${sign(bv('chat|' + inBatch, 'aging', 'onTimePct').estimate, 1)} now, because its waiting credit weighs more once work is priced correctly). Every batching result here was re-run.*
5. **One result changes sign.** When long prompts have short answers, \`short\` lengthens mean completion with one request per worker (${iv(bv('inverse|slot', 'short', 'totalMean'), 0)} ms) and shortens it with batching (${iv(bv('inverse|batch-kv48k', 'short', 'totalMean'), 0)} ms). A single-slot replay cannot be used to argue about a batching server.
6. **Pausing usually does not pay under batching, even with the right token cost.** Change in mean completion from arrival order for \`srpt\`: ${shapes.map(p => `${p} ${iv(bv(`${p}|${inBatch}`, 'srpt', 'totalMean'), 0)} ms`).join(', ')}. Paused requests must be read again (chat: ${one(B['chat|' + inBatch].srpt.mean.recomputedTokensPerRequest, 0)} extra tokens per request, throughput ${one(B['chat|' + inBatch].fifo.mean.throughputRps, 2)} to ${one(B['chat|' + inBatch].srpt.mean.throughputRps, 2)} per second). On time it gains ${shapes.map(p => `${sign(bv(`${p}|${inBatch}`, 'srpt', 'onTimePct').estimate, 1)}`).join(' / ')} points, against ${shapes.map(p => `${sign(bv(`${p}|${inBatch}`, 'short', 'onTimePct').estimate, 1)}`).join(' / ')} for \`short\`, which never pauses anyone.
7. **Under overload, admission control beats ordering.** Dropping requests that can no longer be on time lifts \`fifo\` from ${range(O['overload, unbounded'].fifo.mean.onTimePct)}% to ${range(O['overload, shed late'].fifo.mean.onTimePct)}%. The price: ${n(100 - O['overload, shed late'].fifo.mean.donePct.estimate)}% of requests get no answer at all.

## Results

### Every policy on every workload: on-time first tokens, % (mean over ${pm.seeds.length} seeds; Azure: ${pm.config.azure.windows} trace windows)

${table(['policy', ...works], policies.map(p => [`\`${p}\``, ...works.map(w => one(M[w][p].mean.onTimePct))]))}

Highest on-time rate: ${works.map(w => `${w}: ${winner(w)}`).join('; ')}. \`srpt\` is simulation only: the live workers cannot pause a request.

### The price: p95 first-token time of long prompts (4,096+ tokens), change from arrival order in seconds

${table(['policy', ...works], policies.filter(p => p !== 'fifo').map(p => [`\`${p}\``, ...works.map(w => iv(v(w, p, 'longTtftP95'), 1, k))]))}

On the Azure windows every prediction is the training median, so \`sjf\` and \`short\` are the same rule. \`wfq\` and \`priority\` equal \`fifo\` wherever there is one tenant or one class. For \`tenants\`, Jain's index is ${one(M.tenants.wfq.mean.jain, 3)} for \`wfq\` and ${one(M.tenants.fifo.mean.jain, 3)} for \`fifo\`: slowing the flood on purpose makes speeds less equal, so read the steady tenants' on-time rate instead (${range(M.tenants.wfq.mean.steadyOnTimePct)}% against ${range(M.tenants.fifo.mean.steadyOnTimePct)}%).

### Load sweep: change in on-time rate from arrival order, points

${table(['workload @ load', '`fifo` %', '`short`', '`simple` cap 3', '`sjf`', '`aging`'], sweep.map(w => [w, one(L[w].fifo.mean.onTimePct), ...['short', 'simple', 'sjf', 'aging'].map(p => iv(lv(w, p)))]))}

### Prediction quality: \`sjf\` minus \`short\`

${table(['profile, error', 'rank correlation', 'mean completion, ms', 'on time, points'], Object.entries(V).flatMap(([p, list]) => list.map(x => [`${p}, ${x.level}`, x.rankCorrelationOutput, iv(x.sjfVsShort.totalMean, 0), iv(x.sjfVsShort.onTimePct)])))}

Rank correlation of prompt length with total work: ${Object.entries(pv.promptLengthRankCorrelationWithWork).map(([p, r]) => `${p} ${r}`).join(', ')}.

### Continuous batching at ${100 * ba.config.loadOfSaturationThroughput}% of each server's own saturation throughput, change from arrival order

${table(['profile, server', '`short` on time', '`srpt` on time', '`short` completion, ms', '`srpt` completion, ms', '`sjf` − `short`, ms', 'same, told the wrong token cost'], Object.keys(B).map(w => [w.replace('|', ', '), iv(bv(w, 'short', 'onTimePct')), iv(bv(w, 'srpt', 'onTimePct')), iv(bv(w, 'short', 'totalMean'), 0), iv(bv(w, 'srpt', 'totalMean'), 0), iv(fair[w].totalMean, 0), iv(wrong[w].totalMean, 0)]))}

The 48,000-token KV limit gives almost the same results as no limit, so a server that is really short of KV memory remains untested.

### Overload, faults and cancellations: on-time rate, % (share completed, %)

${table(['scenario', ...Object.keys(O['overload, unbounded']).map(p => `\`${p}\``)], Object.entries(O).map(([w, t]) => [w, ...Object.values(t).map(r => `${range(r.mean.onTimePct)} (${one(r.mean.donePct, 0)})`)]))}

### Bypass cap or aging credit: on time, % / long-prompt p95, s

${table(['setting', ...Object.keys(F)], Object.keys(F['mix@0.9']).map(p => [p, ...Object.keys(F).map(w => `${one(F[w][p].mean.onTimePct)} / ${n(F[w][p].mean.longTtftP95.estimate / k)}${ff.frontier[w].includes(p) ? ' *' : ''}`)]))}

\\* Not beaten by another setting on both means at once. Neither family dominates the other.
${real ? `
### Two related checks

\`validation/sim-vs-measured.mjs\` ran a live gateway with a *synthetic* worker. Ranking by mean first-token time: measured ${real.ranking.measured}, simulated ${real.ranking.simulated}. Mean absolute error after calibration on \`fifo\`: ${real.summary.map(s => `\`${s.policy}\` ${n(s.calibratedAbsError, 0)} ms of ${n(s.measuredMeanTtft, 0)} ms`).join(', ')}.
` : ''}${cap ? `
\`research/capacity.mjs\` asks how many workers each rule needs for 80 / 90 / 95% within one second:

${table(['trace window', ...Object.keys(Object.values(cap.windows)[0].needed)], Object.entries(cap.windows).map(([w, x]) => [w, ...Object.values(x.needed).map(y => Object.values(y).map(c => c ?? 'none').join(' / '))]))}
` : ''}
## Method

- Discrete-event simulator, \`sim/index.mjs\`. The one-request-per-worker model reproduces \`engine.replay\` bit for bit on training and validation rows. It also agrees with M/D/1 and M/M/1 waiting-time theory within 4% and with Cobham's priority formula within 5% (\`test/sim.test.mjs\`).
- Batching model: an iteration costs ${ba.config.servers['batch-kv48k'].stepBaseMs} ms + ${ba.config.servers['batch-kv48k'].stepPerSeqMs} ms per active request + prompt tokens / ${n(ba.config.servers['batch-kv48k'].prefillRate, 0)} per second, with at most ${ba.config.servers['batch-kv48k'].maxBatch} requests. When the KV cache overflows, the request admitted last is evicted and recomputed.
- Every policy sees identical workloads for each seed. Run order is shuffled. Intervals are 95% paired bootstrap intervals over seeds or trace windows. ${pm.runs + ls.runs + pv.runs + ba.runs + of.runs + ff.runs} simulations in total, ${pm.config.count} requests each (Azure windows: ${pm.config.azure.rowsPerWindow}).
- Policies ran with default parameters. Nothing was tuned, and the test split of the Azure trace was not read.

## Threats to validity

- **Speeds are assumed.** Absolute times mean nothing for a real device. Only comparisons between policies are of interest, and findings 3 to 5 show that even those depend on the server model.
- **Workloads are mostly synthetic.** Only the code-like sizes follow the training rows. Chat-like, mixed and inverse shapes are assumptions.
- **Many comparisons, no correction.** With this many intervals, some that exclude zero do so by chance. Small effects need a repeat before anyone relies on them.
- **Bursty runs contain few bursts**, so their nominal loads are rough and rows of different load should not be compared. Differences within a row are paired and remain valid.
- **Trace windows start with an empty queue** and neighbouring windows are related, so the Azure intervals are probably too narrow.
- **Token cost assumes a full batch.** With a half-empty batch a token costs the machine more than ${n(share)} ms. \`edf\` also uses it to estimate the first token, about ${n(stepFull - share, 0)} ms too early under batching; \`edf\` was not part of that experiment.
- **Prediction noise is idealised** (independent, unbiased in the logarithm). Real estimators fail in correlated ways.
- **Not modelled:** prefix caching, chunked prompt reading, network delay, streaming back-pressure, different models on one worker.

Code fingerprint (sha256 of scheduler, simulator and runner): \`${pm.fingerprint.sha256.slice(0, 16)}\`. All six experiments share it: ${[ls, pv, ba, of, ff].every(x => x.fingerprint.sha256 === pm.fingerprint.sha256) ? 'yes' : '**no, re-run them**'}.
`;
}
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  fs.writeFileSync(new URL('REPORT.md', import.meta.url), buildReport());
  console.log('research/REPORT.md written');
}
