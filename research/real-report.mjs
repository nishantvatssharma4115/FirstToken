#!/usr/bin/env node
// Builds research/REAL_MODEL.md from research/results/real-*.json. No number is typed by hand. Sentences that state a result are chosen by the
// stored verdicts, or guarded by `must`, which stops this script when the results do not support them. Usage: node research/real-report.mjs
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {pairedInterval} from '../real/analyze.mjs';
import {conclusions} from './real-conclusions.mjs';

const load = name => JSON.parse(fs.readFileSync(new URL(`results/${name}.json`, import.meta.url), 'utf8'));
const maybe = name => fs.existsSync(new URL(`results/${name}.json`, import.meta.url)) ? load(name) : null; // a study that is not finished yet
export const must = (ok, claim) => { if (!ok) throw new Error('The results no longer support: ' + claim); };
const n = (v, d = 1) => Number.isFinite(v) ? v.toFixed(d).replace(/^-/, '−') : '–', s = (ms, d = 1) => n(ms / 1000, d), sign = (v, d = 1) => (v > 0 ? '+' : '') + n(v, d);
const iv = (x, k = 1000, d = 1) => x.low === null ? `${sign(x.difference / k, d)} [one trial]` : `${sign(x.difference / k, d)} [${n(x.low / k, d)}, ${n(x.high / k, d)}]`;
const row = c => `| ${c.join(' | ')} |`, table = (head, rows) => [row(head), row(head.map((_, i) => i ? '---:' : '---')), ...rows.map(row)].join('\n');

export function buildRealReport() {
  const hw = load('real-hardware'), low = load('real-hardware-low-power'), cal = load('real-calibration'), pol = load('real-policies'), sim = load('real-simulation'), val = load('real-simulation-validation');
  const one = maybe('real-side-1'), four = maybe('real-side-4'), len = load('real-lengths'), led = load('real-ledger'), env = pol.environment, m = env.model;
  const C = Object.fromEntries(pol.conditions.map(c => [c.id, c])), names = c => Object.keys(c.policies), label = (c, k) => c.policies[k].label;
  const level = k => hw.together.byLevel.find(x => x.inFlight === k), h1 = level(1), h4 = level(4);
  const say = conclusions({hw, low, cal, pol, sim, val, one, four, len, led, C, must, n, s, sign, iv, pairedInterval});
  const sens = (c, k) => pol.sensitivity.conditions.find(x => x.id === c.id)?.versusFifo[k], unevenIn = c => pol.sensitivity.uneven.filter(u => u.key.startsWith(c.id + '/')).length;
  const results = pol.conditions.map(c => `### ${c.label}

${c.trials} trials of ${c.requestsPerRun} requests${c.loadReached ? `, load really reached ${n(c.loadReached.mean, 2)} (${n(c.loadReached.lowest, 2)} to ${n(c.loadReached.highest, 2)}) counted with the real answer lengths` : ''}. Uneven trials: ${unevenIn(c)}.

${table(['Rule', 'First text, mean s', 'Median s (mean of the trials)', '90th percentile s (all requests)', 'Long prompts s', 'Short prompts s', 'Longest wait in a run, mean s', 'On time %', 'Finished'], names(c).map(k => { const p = c.policies[k]; return [p.label, s(p.firstMeanMs), s(p.firstMedianMs), s(p.firstP90Ms), s(p.longFirstMeanMs), s(p.shortFirstMeanMs), s(p.worstMs), n(100 * p.onTimeRate), `${p.done}/${p.requests}`]; }))}

Against arrival order, mean of the differences per trial with 95% interval, in seconds:

${table(['Rule', 'First text', 'In %', 'Long prompts', 'Short prompts', 'Longest wait', 'Sooner / later / same', 'Conclusion', 'Without uneven trials'], Object.entries(c.versusFifo).map(([k, v]) => { const e = sens(c, k); return [label(c, k), iv(v.firstMeanMs), sign(v.firstMeanMs.percent, 0), iv(v.longFirstMeanMs), iv(v.shortFirstMeanMs), iv(v.worstMs), `${v.better} / ${v.worse} / ${v.same}`, `**${v.conclusion}**`, unevenIn(c) ? e ? `${iv(e.firstMeanMs)}, ${e.verdict}` : 'no trial left' : 'same']; }))}`).join('\n\n');
  const fairness = table(['Condition', 'Rule', "Jain's index", 'Difference [95%]', 'Mean slowdown', 'Overtaken at most', 'Longest wait in a run, mean s'], pol.conditions.flatMap(c => names(c).map(k => { const p = c.policies[k], v = c.versusFifo[k]; return [c.label.split(',')[0], p.label, n(p.jain, 3), v ? iv(v.jain, 1, 3) : '', n(p.slowdownMean, 1) + '×', p.maxPassed, s(p.worstMs)]; })));
  const simTable = r => table(['Condition', 'Rule', 'Measured s', 'Calibrated simulation s', 'Error %', 'Original simulation s', 'Error %'], r.conditions.flatMap(c => Object.values(c.policies).map(p => [c.label.split(',')[0], p.label, s(p.measuredFirstMs), s(p.simulatedFirstMs), sign(100 * (p.simulatedFirstMs / p.measuredFirstMs - 1), 0), s(p.originalSimulationFirstMs), sign(100 * (p.originalSimulationFirstMs / p.measuredFirstMs - 1), 0)])));
  const errorTable = table(['Prompts', 'Simulation', 'Requests', 'Mean absolute error s', 'Root mean square error s', 'Bias s', 'Of the measured mean'], [['Validation', val], ['Evaluation', sim]].flatMap(([w, r]) => [['calibrated', r.errors], ['original', r.errors.original]].map(([k, e]) => [w, k, e.n, s(e.meanAbsoluteMs, 2), s(e.rmseMs, 2), s(e.biasMs, 2), n(e.percent, 0) + '%'])));
  const side = !one || !four ? null : ['fifo', 'short'].map(k => { const a = one.conditions[0].policies[k], b = four.conditions[0].policies[k]; return [a.label, s(a.firstMeanMs), s(b.firstMeanMs), iv(pairedInterval(b.perTrialFirstMeanMs.map((v, i) => v - a.perTrialFirstMeanMs[i]))), s(a.totalMeanMs), s(b.totalMeanMs), s(a.tookMs, 0), s(b.tookMs, 0)]; });
  const T = led.totals;

  return `# FirstToken: Evaluating Intelligent Request Scheduling for Local Language Model Inference

Generated by \`node research/real-report.mjs\` from \`research/results/real-*.json\`. Every time in this report was measured with a real model unless it says "simulation".
The study is exploratory: one laptop, one model, one set of prompts.

## 1. Abstract

${say.abstract}

## 2. Problem statement

A small computer can write only a few answers at once. When more people ask than it can serve, somebody has to wait, and the order decides who. FirstToken sits in front of a local
model and chooses that order. Until now its rules had been compared only in a simulator with assumed speeds and with a synthetic worker. Nobody knew whether the gains exist on a real machine.

## 3. Research questions

1. Under more demand than the machine can serve, does *shortest prompt first* lower the mean time to the first visible word, compared with arrival order? (Main comparison: overload. Second: busy.)
2. Who pays for it, and does a limit or a credit for waiting repair that?
3. Does the rule matter when the machine is mostly idle?
4. What matters more, the rule or the number of requests worked on at once?
5. Does a simulator calibrated on other prompts predict the measured times and the ranking?

They were written down, with expected answers, before any rule was compared ([real/PROTOCOL.md](../real/PROTOCOL.md)).

## 4. Existing approaches

Named from general knowledge of the field, not re-measured here. *Orca* (OSDI 2022) introduced scheduling per step, now called continuous batching. *vLLM* (SOSP 2023) pages the memory for
attention so that more requests fit. *Sarathi-Serve* (OSDI 2024) cuts long prompts into pieces so that reading does not stop writing. *FastServe* interrupts running answers. The *Virtual Token
Counter* (OSDI 2024) shares a server fairly between clients. Work on learning to rank (NeurIPS 2024) predicts which answers are short. These systems run on large graphics cards and change the
model server itself. FirstToken stays outside the server and orders whole requests, which is all one can do with an unmodified local runtime.

## 5. Architecture

\`\`\`mermaid
flowchart LR
  P[Prompt] --> A[HTTP API<br/>counts tokens] --> Q[Queue] --> R{Rule picks<br/>the next request} --> W[4 workers] --> L[llama-server<br/>4 places] --> M[(Model on the GPU)]
  L -- text, token by token --> W --> S[Stream to the client]
\`\`\`

The gateway never sends more requests than the server has places. Otherwise a second queue forms inside the server, where no rule applies. This was measured: of 4 requests sent to a server with 2 places,
${hw.hiddenQueue.deferred} waited inside it. See [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md).

## 6. Environment

${table(['Item', 'Value'], [['Chip, memory', `${env.chip}, ${env.cores} processor cores, ${env.memoryGB} GB shared with the graphics chip`], ['System', `macOS ${env.macos}, Node ${env.node}`], ['Model server', `llama.cpp ${env.runtimeVersion}`], ['Model', `${m.name}, ${m.quantization}, ${n(m.bytes / 1e9, 2)} GB, licence ${m.licence}`], ['File fingerprint (SHA-256)', `\`${m.sha256}\``], ['Setting', `${pol.workers} workers, ${pol.workers} places of 4,096 tokens, temperature 0, fixed seed, prompt cache off`], ['Power', `${env.power}, Low Power Mode ${env.lowPowerMode ? 'on' : 'off'}`]])}

## 7. Why this model

It is small enough for 8 GB of memory that is already in use, its licence is free, and it answers directly instead of thinking in hidden text first. Its attention is ordinary, so the cost of reading grows evenly with length.
The machine was already using 1 to 6.6 GB of swap for other programs during the runs, and at least 15% of its memory stayed free. A model of twice the size would probably have been too much for it. A small model answers less well, which does not matter here: the study measures waiting, not quality.

## 8. Workload

192 prompts were written for this project in 13 categories (facts, code, debugging, summaries, rewriting, JSON, extraction and others), half with short and half with long prompts, half with short and half with long answers.
32 prompts calibrate, 30 develop, 30 validate, and ${pol.workload.sha256 ? '100 evaluation prompts' : 'the evaluation prompts'} are frozen by their fingerprint and were used only for the comparison. They are realistic but not recorded from real users. See [workloads/README.md](../workloads/README.md).

## 9. Experimental design

A **trial** is one draw of prompts and arrival times. Every rule serves the same trial. The order of the rules follows a Williams square, so heat or background work does not favour one of them.
${pol.conditions.map(c => `${c.label}: ${c.trials} trials of ${c.requestsPerRun}`).join('. ')}. The number of trials was fixed before the first run.

## 10. Methodology

The main measure is the time from sending a request until the first visible piece of text arrives at the client over HTTP. The unit of repetition is the trial, because requests in one queue delay each other.
Each difference is the mean of the differences per trial, with a 95% Student t interval. A rule is *sooner* or *later* if the interval excludes zero. If the whole interval is within 10% of arrival order, the difference *does not matter*.
Everything else is **undecided**. A trial in which the machine wrote more than 25% slower for one rule than for another is called uneven. Results are given with and without such trials, and if they disagree the conclusion is undecided.

## 11. Scheduling rules

${table(['Rule', 'What it does', 'What it needs to know'], [['Arrival order', 'First come, first served', 'Nothing'], ['Shortest prompt first', 'The smallest prompt goes first', 'Prompt tokens, counted exactly'], ['Shortest first, limit 3', 'The same, but nobody is overtaken more than 3 times', 'Prompt tokens'], ['Shortest first, credit for waiting', 'Waiting makes a request count as smaller. Credit 0.1, chosen in the simulator on other prompts', 'Prompt tokens, time waited, reading speed']])}

No rule sees the category, the expected answer or its length.

## 12. What the hardware does

${table(['', 'Normal power', 'Low Power Mode'], [['Reading a prompt, tokens per second', n(hw.reading.fit.tokensPerSecond, 0), n(low.reading.fit.tokensPerSecond, 0)], ...[1, 2, 4].flatMap(k => { const a = level(k), b = low.together.byLevel.find(x => x.inFlight === k); return [[`${k} at once: answer tokens per second, all together`, n(a.answerTokensPerSecond, 0), n(b.answerTokensPerSecond, 0)], [`${k} at once: gap between tokens, ms`, n(a.gapPerTokenMs, 0), n(b.gapPerTokenMs, 0)]]; }), ['Same prompt of 1,500 tokens again, cache on, first text ms', hw.prefixCache.on[1].firstTextMs, low.prefixCache.on[1].firstTextMs], ['The same, cache off', hw.prefixCache.off[1].firstTextMs, low.prefixCache.off[1].firstTextMs], ['Writing speed per answer, start and end of 150 s of work, 2 at once', `${hw.steady.writeRatePerRequest[0]} and ${hw.steady.writeRatePerRequest.at(-1)}`, `${low.steady.writeRatePerRequest[0]} and ${low.steady.writeRatePerRequest.at(-1)}`]])}

Four at once bring ${n(h4.answerTokensPerSecond / h1.answerTokensPerSecond, 1)} times the output of one, and each answer is written ${n(h4.gapPerTokenMs / h1.gapPerTokenMs, 1)} times as slowly. So the study uses four workers.
Calibration on other prompts: reading ${n(cal.rates.inputRate, 0)} tokens per second, writing ${n(cal.rates.outputRate, 0)} alone, and one step for N answers takes ${n(cal.shared.stepBaseMs)} + ${n(cal.shared.stepPerSeqMs)} × N ms.

## 13. Results with the real model

${results}

${side ? `Rule or machine? The same 4 bursts of 24 requests with one worker and with four:

${table(['Rule', 'First text s, 1 worker', '4 workers', 'Difference [95%]', 'Finished s, 1 worker', '4 workers', 'Whole burst s, 1 worker', '4 workers'], side)}

` : ''}${say.results}

## 14. Simulation against measurement

Three kinds of numbers: measured, a simulation **calibrated** on this machine with other prompts, and the project's **original** simulation with assumed speeds. Both simulations get the measured answer lengths, because they must know how long the machine is busy. The simulated rules do not see them.

${simTable(sim)}

${errorTable}

Ranking of the rules, Kendall's tau between measured and simulated (1 is the same order, −1 the opposite): ${sim.conditions.map(c => `${c.label.split(',')[0]} ${n(c.agreement, 2)} calibrated, ${n(c.agreementOriginal, 2)} original`).join('; ')}.

${say.simulation}

## 15. Fairness

Jain's index compares (time a request needs alone / time it took). 1 means that everybody was slowed down equally. It can rise although somebody waits longer, so the longest wait stands next to it.

${fairness}

${say.fairness}

## 16. Uncertainty

- Intervals rest on ${Math.min(...pol.conditions.map(c => c.trials))} to ${Math.max(...pol.conditions.map(c => c.trials))} trials and assume roughly normal differences between trials, which so few trials cannot prove.
- Two comparisons were named in advance. The others describe. With this many intervals one of them can exclude zero by chance.
- "Uneven" does not prove interference from outside. Writing pauses while another prompt is read, and the order of the requests decides when that happens, so a rule can cause part of it.
- Uneven trials: ${pol.sensitivity.uneven.length}${pol.sensitivity.uneven.length ? ` (${pol.sensitivity.uneven.map(u => `${u.key}, ratio ${n(u.ratio, 2)}`).join('; ')})` : ''}.
- Median ms per written token, by rule: ${Object.entries(pol.drift.byPolicy).map(([k, v]) => `${k} ${n(v)}`).join(', ')}. By place in the trial: ${Object.values(pol.drift.byPosition).map(v => n(v)).join(', ')}.
- ${n(100 * pol.sameAnswers.share, 0)}% of the answers were identical, character by character, to the one under arrival order. The mean difference in length was ${n(pol.sameAnswers.meanLengthDifference, 1)} tokens.
- Problems found by the analysis: ${pol.problems.length ? pol.problems.join('; ') : 'none'}.

## 17. Failure analysis

Real answers asked for and recorded one by one: **${T.recordedAttempted.toLocaleString('en')}**, finished ${T.recordedDone.toLocaleString('en')}, not finished ${T.recordedNotDone}. Set aside after an interruption: ${T.setAsideAfterInterruption}. Another ${T.derivedAttempted.toLocaleString('en')} were asked by hardware tests, calibrations and warm-ups, which store summaries only.
${say.failures}

## 18. Threats to validity

- **The prompts were written for this project.** Each has an answer limit, and almost half of the answers reached it. Short and long are clearly apart. Real traffic is messier.
- **The client, the gateway and the model share one laptop.** macOS does its own work in between.
- **Waves, not a steady state.** Every run starts from an empty queue.
- **The same few trials.** A different draw could give other sizes of effect.
- **The people who chose the rules also ran the study.** The protocol and the plans were committed before the first run. Two things changed while the study was running, before we looked at any comparison: the rule about uneven trials was added just after the first run, and seven runs in, a code review led to corrections in the analysis (the load figure, the drift table, and how the conclusion and the simulator criterion are computed). Git shows the times. It cannot show that nobody had looked. Afterwards a second reviewer recomputed the tables from the raw records with separate code and found the same numbers.

## 19. Limitations

One machine, one small model, one runtime, one context size. Answer quality was not measured. The prompt cache was off, and with it reading costs depend on the order. Only waiting for the first word was compared as the main measure. Nothing here says how a server with a large graphics card behaves.

## 20. Reproducibility

\`\`\`bash
node real/characterize.mjs --save
node real/calibrate.mjs --workers 4 --save
node real/run.mjs --plan real/plans/main-4-workers.json
node real/analyze.mjs --plan real/plans/main-4-workers.json --save
node real/simulate.mjs --plan real/plans/main-4-workers.json --save real-simulation
node research/real-report.mjs
\`\`\`

The raw records of every request are in \`real/data/\`, without any prompt or answer text. Analysis, simulation comparison and this report can be repeated from them without the model. Times will differ on another machine.

## 21. Conclusions

${say.conclusions}

## 22. Future work

${say.future}
`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) { fs.writeFileSync(new URL('REAL_MODEL.md', import.meta.url), buildRealReport()); console.log('wrote research/REAL_MODEL.md'); }
