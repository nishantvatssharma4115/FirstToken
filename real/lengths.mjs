// Can the length of an answer be predicted from the prompt, and would it help? Real answers, real prompts, small data.
//
//   node real/lengths.mjs --collect          every prompt of the calibration, development and validation split once, alone
//   node real/lengths.mjs --plan P [--save]  fit on those 92, test on the evaluation prompts measured by plan P
//
// Stored per prompt: its id, sizes, simple facts about its text, and the length of the answer. Never the answer.
// Everything a predictor uses is known when the request arrives. `maxTokens` is one of those facts, but in THIS corpus it was chosen by
// hand to fit the expected answer, which real users do not do. So every result is shown with and without it.
import {parseArgs} from 'node:util';
import {fileURLToPath} from 'node:url';
import fs from 'node:fs';
import {startSystem, makeTrial, runOnce} from './run.mjs';
import {leastSquares, mean, median, round, readWorkload, save} from './client.mjs';
import {readRuns, readJson} from './analyze.mjs';
import {serverFrom} from './simulate.mjs';
import {simulate} from '../sim/index.mjs';

const FILE = new URL('data/lengths.jsonl', import.meta.url), TRAIN = ['calibration', 'development', 'validation'];
export function facts(prompt) {
  const ask = (prompt.slice(0, 500) + ' ' + prompt.slice(-200)).toLowerCase(), words = prompt.split(/\s+/).length;
  const target = Math.max(0, ...[...ask.matchAll(/(\d{2,4})(?:\s|-)(?:to \d+ )?words?/g)].map(m => Number(m[1])).filter(n => n >= 30 && n <= 1000));
  return {words, lines: prompt.split('\n').length, code: /```|function |=>|const |return /.test(prompt) ? 1 : 0, targetWords: target,
    brief: /\b(one|single|1) (short )?(word|number|sentence|line|name|label)\b|number only|word only|(name|date|label|title|number|value|amount|code) only|only the |with the number|yes or no|just the/.test(ask) ? 1 : 0,
    create: /\b(write|explain|describe|list|compare|draft|plan|rewrite|step|walk|outline|develop|go through|build)\b/.test(ask) ? 1 : 0, json: /json/.test(ask) ? 1 : 0};
}
const SETS = {
  'prompt length only': f => [Math.log(f.promptTokens)],
  'words of the request': f => [Math.log(f.promptTokens), f.brief, f.create, f.json, f.code, f.targetWords ? 1 : 0, f.targetWords ? Math.log(f.targetWords) : 0],
  'words and answer limit': f => [Math.log(f.promptTokens), f.brief, f.create, f.json, f.code, f.targetWords ? 1 : 0, f.targetWords ? Math.log(f.targetWords) : 0, Math.log(f.maxTokens)],
};
const spearman = (a, b) => { const r = x => { const s = x.map((v, i) => [v, i]).sort((p, q) => p[0] - q[0]), o = []; for (let i = 0; i < s.length;) { let j = i; while (j < s.length && s[j][0] === s[i][0]) j++; for (let k = i; k < j; k++) o[s[k][1]] = (i + j - 1) / 2; i = j; } return o; }, x = r(a), y = r(b), mx = mean(x), my = mean(y); return x.reduce((s, v, i) => s + (v - mx) * (y[i] - my), 0) / Math.sqrt(x.reduce((s, v) => s + (v - mx) ** 2, 0) * y.reduce((s, v) => s + (v - my) ** 2, 0) || 1); };

async function collect() {
  const have = fs.existsSync(FILE) ? fs.readFileSync(FILE, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [], sys = await startSystem({slots: 1, workers: 1});
  try {
    for (const split of TRAIN) {
      if (have.some(h => h.split === split)) continue;
      const trial = makeTrial({workload: split, seed: 7, pattern: 'burst'}), {rows} = await runOnce({port: sys.port, trial, policy: 'fifo', workers: 1});
      fs.appendFileSync(FILE, rows.map((r, i) => { const p = trial[i].row; return JSON.stringify({split, id: r.id, category: p.category, shape: p.shape, maxTokens: p.maxTokens, promptTokens: r.promptTokens, answerTokens: r.answerTokens, finish: r.finish, state: r.state, ...facts(p.prompt)}) + '\n'; }).join(''));
      console.log(split, rows.length, 'mean answer', round(mean(rows.map(r => r.answerTokens)), 0), 'cut off', rows.filter(r => r.finish === 'length').length);
    }
  } finally { await sys.stop(); }
}

function study(plan) {
  const train = fs.readFileSync(FILE, 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(r => r.state === 'done');
  const runs = readRuns(plan.name), byId = Object.fromEntries(readWorkload(plan.workload).map(r => [r.id, r])), seen = {};
  for (const run of runs) for (const r of run.requests) if (r.state === 'done') seen[r.id] ??= {id: r.id, category: byId[r.id].category, shape: byId[r.id].shape, maxTokens: byId[r.id].maxTokens, promptTokens: r.promptTokens, answerTokens: r.answerTokens, ...facts(byId[r.id].prompt)};
  const test = Object.values(seen), actual = test.map(r => r.answerTokens), cal = readJson('../research/results/real-calibration.json'), a = cal.alone, work = (r, n) => a.readMsPerToken * r.promptTokens + a.writeMsPerToken * n;
  const predictors = {constant: () => median(train.map(r => r.answerTokens))};
  for (const [name, x] of Object.entries(SETS)) { const w = leastSquares(train.map(x).map(v => v.map((z, i) => z + 1e-9 * i)), train.map(r => Math.log(r.answerTokens))); predictors[name] = r => Math.min(r.maxTokens, Math.max(1, Math.exp(w[0] + x(r).reduce((s, v, i) => s + v * w[i + 1], 0)))); }
  const order = p => { let right = 0, n = 0; for (let i = 0; i < test.length; i++) for (let j = i + 1; j < test.length; j++) { const t = work(test[i], actual[i]) - work(test[j], actual[j]); if (Math.abs(t) < 200) continue; n++; const g = work(test[i], p(test[i])) - work(test[j], p(test[j])); right += g * t > 0 ? 1 : g === 0 ? 0.5 : 0; } return right / n; };
  const accuracy = Object.fromEntries(Object.entries(predictors).map(([name, p]) => { const g = test.map(p); return [name, {meanAbsoluteTokens: round(mean(g.map((v, i) => Math.abs(v - actual[i]))), 1), rankCorrelation: round(spearman(g, actual), 3), pairsInRightOrder: round(order(p), 3)}]; }));
  // What would it be worth? The trials that were measured, replayed in the calibrated simulator with predicted and with true lengths.
  const machine = serverFrom(cal, plan.workers), rules = {fifo: ['fifo'], 'shortest prompt': ['short'], ...Object.fromEntries(Object.keys(SETS).slice(1).map(k => [`predicted work (${k})`, ['sjf', r => predictors[k](seen[r.id])]])), 'true work (nobody can know this)': ['sjf', r => r.answerTokens]};
  const value = plan.conditions.map(c => { const mine = runs.filter(r => r.condition === c.id && r.policy === 'fifo' && r.requests.every(q => q.state === 'done')); return {id: c.id, label: c.label, simulatedFirstMs: Object.fromEntries(Object.entries(rules).map(([name, [id, guess]]) => [name, round(mean(mine.map(run => mean(simulate({requests: run.requests.map((r, i) => ({id: i, arrival: Math.max(0, r.at), input: Math.max(1, Math.round(r.promptTokens + machine.extra)), output: r.answerTokens, ...(guess ? {predicted: Math.max(1, guess(r))} : {})})), policy: {id, params: {}}, server: {...machine.server, target: 1000}, seed: 1}).results.map(x => x.ttft)))), 0)]))}; });
  const result = {kind: 'real model', what: 'Predicting the length of real answers from the prompt', train: {prompts: train.length, splits: TRAIN}, test: {prompts: test.length, split: plan.workload}, promptLengthVersusAnswerLength: round(spearman(test.map(r => r.promptTokens), actual), 3), promptLengthVersusWork: round(spearman(test.map(r => r.promptTokens), test.map(r => work(r, r.answerTokens))), 3),
    meanAnswerByShape: Object.fromEntries(['SS', 'SL', 'LS', 'LL'].map(s => [s, round(mean(test.filter(r => r.shape === s).map(r => r.answerTokens)), 0)])), accuracy, value, caution: 'One small corpus written for this project. Its short and long answers are deliberately clear cut, so real traffic will be harder to predict.'};
  console.table(accuracy); for (const v of value) { console.log(v.label); console.table(v.simulatedFirstMs); } console.log(result.promptLengthVersusAnswerLength, result.promptLengthVersusWork, result.meanAnswerByShape);
  return result;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const {values: args} = parseArgs({options: {collect: {type: 'boolean', default: false}, plan: {type: 'string'}, save: {type: 'boolean', default: false}}});
  if (args.collect) { await collect(); process.exit(0); }
  const r = study(JSON.parse(fs.readFileSync(args.plan, 'utf8'))); if (args.save) save('real-lengths', r);
}
