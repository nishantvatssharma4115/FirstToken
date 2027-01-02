// One file for the pages: how good the guess is, prompt by prompt, and what the simulator expects from it.   node ml/length/report.mjs
// Reads stored results only. Ids, kinds of request and counts, never a prompt or an answer.
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const at = p => fileURLToPath(new URL(p, import.meta.url)), read = p => JSON.parse(fs.readFileSync(at(p), 'utf8'));
const test = read('results/test.json'), cv = read('results/selection-within-folds.json'), cost = read('results/cost.json'), forecast = read('results/forecast.json');
const {rows} = JSON.parse(execFileSync(process.execPath, [at('export.mjs'), 'test', '--model', at(`artifacts/${test.frozen.model}/model.json`)], {maxBuffer: 1e8}));
const r0 = v => Math.round(v), name = {'answer limit only': 'Answer limit only', 'words, length and limit, ridge': 'Words, length and limit', 'prompt length': 'Prompt length, fitted'}, limits = {};
for (const [k, v] of Object.entries(test.byLimit)) limits[k] = {coverage80: v.coverage80, byPromptLength: v.table['order by prompt length (no prediction)'].pairOrder, models: Object.entries(v.table).filter(([n]) => n.startsWith('FROZEN') || name[n]).map(([n, t]) => ({name: n.startsWith('FROZEN') ? 'Words and length (the candidate)' : name[n], pairOrder: t.pairOrder, above: t.aboveLength, ci: t.aboveLengthCi}))};
const out = {kind: 'real model', what: 'The guessed and the real length of 200 answers the model had never been fitted to', model: test.frozen.model, manifestSha256: test.frozen.manifestSha256, prompts: test.data.prompts, families: test.data.families, cutAt1024: test.data.cutAt1024, gates: test.gates, cost, limits, crossValidationInsideFolds: cv.models, gatewayWouldNotUseTheModel: test.gatewayWouldNotUseTheModel,
  requests: rows.map(x => ({id: x.id, family: x.family, input: x.input, written: x.full, cut: x.cut, predicted: r0(x.predicted.equal.p50), low: r0(x.predicted.equal.low), high: r0(x.predicted.equal.high)})), simulated: forecast,
  caution: 'The prompts were written for this study by language models. One laptop, one language model. The kinds of request count as independent, not the prompts.'};
fs.writeFileSync(at('../../research/results/length-prediction.json'), JSON.stringify(out, null, 1) + '\n'); console.log(out.prompts, 'prompts', JSON.stringify(out.gatewayWouldNotUseTheModel), JSON.stringify(limits.app.models));
