// Trials for the study of predicted work: which prompts, when, and with which answer limit. Same seed, same trial, whatever the rule.
//   node real/length-trials.mjs --design      choose size, load and number of trials by simulation on TRAINING prompts (needs ml/length/results/cv-train.json)
// The measured full lengths are used here only to space the arrivals, by the client. They are never sent.
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {rng, shuffle, readWorkload, mean, round} from './client.mjs';
import {readLengths, LIMIT} from './length-collect.mjs';
import {readJson, pairedInterval, isLong, aloneFrom} from './analyze.mjs';

// All trials of one condition at once, so that no prompt is used twice. Each trial has at most one prompt of a family, and half have a document.
export function deal({split, count, trials, seed}) {
  const r = rng(seed), left = new Map(); // family -> its prompts, shuffled
  for (const row of readWorkload('length/' + split)) left.set(row.family, [...(left.get(row.family) ?? []), row]);
  for (const [f, rows] of left) left.set(f, shuffle(rows, r));
  return Array.from({length: trials}, () => {
    const rows = [];
    for (const doc of [false, true]) {
      // The families with the most prompts left first, or the last trials would run out of them.
      const able = shuffle([...left].filter(([, p]) => p.length && !!p[0].doc === doc), r).sort((a, b) => b[1].length - a[1].length).slice(0, count / 2);
      if (able.length < count / 2) throw new Error('there are not enough prompts for so many trials');
      for (const [, p] of able) rows.push(p.pop());
    }
    return shuffle(rows, r);
  });
}
export const limitOf = (row, kind) => kind === 'equal' ? LIMIT : kind === 'app' ? row.appLimit : row.lotLimit;
export function lengthTrial({split, count, trials, seed, trial, limit, load, pattern = 'poisson', cal}) {
  const rows = deal({split, count, trials, seed})[trial], answers = new Map(readLengths(split).map(a => [a.id, a])), r = rng(seed + 7919 * (trial + 1)), shared = cal.shared.meanServiceMs / cal.alone.meanServiceMs, alone = aloneFrom(cal.alone);
  const gaps = rows.map(() => -Math.log(1 - r())), total = gaps.slice(0, -1).reduce((a, b) => a + b, 0);
  const work = row => { const a = answers.get(row.id); if (!a) throw new Error(`${row.id} has no measured length`); return shared * alone({promptTokens: a.promptTokens, answerTokens: Math.min(a.answerTokens, limitOf(row, limit))}); };
  const span = pattern === 'burst' ? 500 : rows.reduce((s, x) => s + work(x), 0) / cal.workers / load; let t = 0;
  return rows.map((row, k) => { const at = t; t += pattern === 'burst' ? span / rows.length : span * gaps[k] / total; return {at, row: {id: row.id, prompt: row.prompt, maxTokens: limitOf(row, limit)}}; });
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes('--design')) {
  const {serverFrom} = await import('./simulate.mjs'), {simulate} = await import('../sim/index.mjs');
  const cal = readJson('../research/results/real-calibration.json'), machine = serverFrom(cal, 4), guess = readJson('../ml/length/results/cv-train.json').predicted, answers = new Map(readLengths('train').map(a => [a.id, a])), out = [];
  const run = (trial, policy, predicted) => { const {results} = simulate({requests: trial.map(({at, row}, i) => { const a = answers.get(row.id); return {id: i, arrival: at, input: Math.round(a.promptTokens + machine.extra), output: Math.min(a.answerTokens, row.maxTokens), ...(predicted ? {predicted: Math.max(1, predicted(a, row))} : {})}; }), policy: {id: policy, params: policy === 'fifo' || policy === 'short' || policy === 'sjf' ? {} : {cap: 3}}, server: {...machine.server, target: 1000}, seed: 1});
    const first = trial.map((_, i) => results.find(x => x.id === i).ttft), long = first.filter((_, i) => isLong(answers.get(trial[i].row.id))); return {first: mean(first), long: mean(long), worst: Math.max(...first), end: Math.max(...results.map(x => x.total + x.arrival))}; };
  const STUDIES = 40, rules = {capped: ['simple'], predicted: ['guarded', (a, row) => Math.min(guess[a.id], row.maxTokens)], oracle: ['guarded', a => a.answerTokens], 'predicted, no cap': ['sjf', (a, row) => Math.min(guess[a.id], row.maxTokens)]};
  for (const limit of ['equal', 'app']) for (const [count, trials, load, pattern] of [[24, 8, 1.3], [24, 8, 1.6], [24, 8, 2], [32, 6, 1.6], [16, 12, 1.6], [16, 12, 2], [24, 8, 0, 'burst'], [32, 6, 0, 'burst']]) {
    const all = [], width = []; let found = 0, perfect = 0, harmless = 0;
    for (let s = 1; s <= STUDIES; s++) {
      const rows = Array.from({length: trials}, (_, trial) => { const t = lengthTrial({split: 'train', count, trials, seed: 1000 + s, trial, limit, load, pattern, cal}); return {fifo: run(t, 'fifo'), ...Object.fromEntries(Object.entries(rules).map(([k, v]) => [k, run(t, ...v)]))}; });
      const base = mean(rows.map(x => x.capped.first)), i = pairedInterval(rows.map(x => x.predicted.first - x.capped.first)); if (i.high < 0 && i.difference <= -0.05 * base) found++; width.push((i.high - i.low) / 2 / base);
      const o = pairedInterval(rows.map(x => x.oracle.first - x.capped.first)); if (o.high < 0 && o.difference <= -0.05 * base) perfect++;
      const fl = mean(rows.map(x => x.fifo.long)), h = pairedInterval(rows.map(x => x.predicted.long - x.fifo.long)); if (h.difference <= 0.1 * fl && h.high <= 0.25 * fl) harmless++; all.push(...rows);
    }
    const m = (k, v) => mean(all.map(x => x[k][v])), change = (k, v, b = 'fifo') => round(100 * (m(k, v) / m(b, v) - 1), 1);
    out.push({limit, count, trials, load: pattern ?? load, 'fifo s': round(m('fifo', 'first') / 1000, 1), 'run s': round(m('fifo', 'end') / 1000, 0), 'capped %': change('capped', 'first'), 'predicted %': change('predicted', 'first'), 'oracle %': change('oracle', 'first'), 'no cap %': change('predicted, no cap', 'first'), 'pred/capped %': change('predicted', 'first', 'capped'), 'oracle/capped %': change('oracle', 'first', 'capped'), 'interval ±%': round(100 * mean(width), 1), 'S1 found %': Math.round(100 * found / STUDIES), 'S1 by oracle %': Math.round(100 * perfect / STUDIES), 'H1 ok %': Math.round(100 * harmless / STUDIES), 'long %': change('predicted', 'long'), 'worst %': change('predicted', 'worst')});
  }
  console.table(out); fs.writeFileSync(new URL('../ml/length/results/design.json', import.meta.url), JSON.stringify({kind: 'simulated', what: 'Design of the scheduling trials, simulated with training prompts and cross-validated predictions', studies: STUDIES, rows: out}, null, 1) + '\n');
}
// The planned trials, calculated instead of measured. Same prompts, same arrivals, real lengths, and the predictions the gateway would make.
//   node real/length-trials.mjs --forecast      writes ml/length/results/forecast.json. Decides nothing.
if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes('--forecast')) {
  const {serverFrom} = await import('./simulate.mjs'), {simulate} = await import('../sim/index.mjs'), {createRequire} = await import('node:module'), require = createRequire(import.meta.url);
  const {loadLengthModel} = require('../runtime/length-model.js'), plan = readJson('plans/length-value.json'), cal = readJson('../research/results/real-calibration.json'), machine = serverFrom(cal, 4), answers = new Map(readLengths(plan.split).map(a => [a.id, a]));
  const model = loadLengthModel(fileURLToPath(new URL('..', import.meta.url)), plan.lengthModel).create(), guess = (row, a) => { const p = model.predict({id: row.id, prompt: row.prompt, inputTokens: a.promptTokens, maxTokens: row.maxTokens}); model.drop(row.id); return p.source === 'model' ? Math.min(p.p50, row.maxTokens) : p.p50; };
  const rules = {fifo: ['fifo'], short: ['short'], capped: ['simple'], predicted: ['guarded', guess], 'answer limit as the guess': ['guarded', row => row.maxTokens], 'perfect guess': ['guarded', (row, a) => Math.min(a.answerTokens, row.maxTokens)]}, conditions = {};
  for (const c of plan.conditions) {
    const rows = Array.from({length: c.trials}, (_, trial) => { const t = lengthTrial({...c, split: plan.split, count: plan.count, seed: plan.seed, trial, cal}); return Object.fromEntries(Object.entries(rules).map(([name, [policy, f]]) => {
      const {results} = simulate({requests: t.map(({at, row}, i) => { const a = answers.get(row.id); return {id: i, arrival: at, input: Math.round(a.promptTokens + machine.extra), output: Math.min(a.answerTokens, row.maxTokens), ...(f ? {predicted: Math.max(1, f(row, a))} : {})}; }), policy: {id: policy, params: f || name === 'capped' ? {cap: 3} : {}}, server: {...machine.server, target: 1000}, seed: 1}), first = t.map((_, i) => results.find(x => x.id === i).ttft);
      return [name, {first: mean(first), long: mean(first.filter((_, i) => isLong(answers.get(t[i].row.id)))), worst: Math.max(...first)}]; })); });
    const versus = (a, b, k) => { const base = mean(rows.map(r => r[b][k])), i = pairedInterval(rows.map(r => r[a][k] - r[b][k])); return {percent: round(100 * i.difference / base, 1), low: round(100 * i.low / base, 1), high: round(100 * i.high / base, 1)}; };
    conditions[c.id] = Object.fromEntries(Object.keys(rules).map(n => [n, {firstMs: round(mean(rows.map(r => r[n].first)), 0), longFirstMs: round(mean(rows.map(r => r[n].long)), 0), worstMs: round(mean(rows.map(r => r[n].worst)), 0), ...(n === 'capped' ? {} : {firstAgainstCapped: versus(n, 'capped', 'first')}), ...(n === 'fifo' ? {} : {firstAgainstFifo: versus(n, 'fifo', 'first'), longAgainstFifo: versus(n, 'fifo', 'long'), worstAgainstFifo: versus(n, 'fifo', 'worst')})}]));
    console.log('\nSIMULATED, ' + c.label); console.table(Object.fromEntries(Object.entries(conditions[c.id]).map(([n, v]) => [n, {'first s': round(v.firstMs / 1000, 1), 'long s': round(v.longFirstMs / 1000, 1), 'worst s': round(v.worstMs / 1000, 1), ...Object.fromEntries([['against capped', v.firstAgainstCapped], ['against fifo', v.firstAgainstFifo], ['long, fifo', v.longAgainstFifo], ['worst, fifo', v.worstAgainstFifo]].map(([k, x]) => [k, x ? `${x.percent}% [${x.low}, ${x.high}]` : '-']))}])));
  }
  fs.writeFileSync(new URL('../ml/length/results/forecast.json', import.meta.url), JSON.stringify({kind: 'simulated', what: 'The planned trials, calculated with measured lengths and calibrated speeds. The simulator missed its own 15% criterion in Session 1, so this decides nothing', plan: plan.name, conditions}, null, 1) + '\n');
}
