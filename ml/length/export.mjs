// What ml/length/study.py learns from and is judged by, as JSON on stdout. No prompt text leaves this file.
//   node ml/length/export.mjs train                     sizes, measured lengths, limits, features of every feature version
//   node ml/length/export.mjs test --model FILE         the same, and what the gateway's own code predicts for each of the three kinds of limit
import fs from 'node:fs';
import {readWorkload} from '../../real/client.mjs';
import {readLengths, LIMIT} from '../../real/length-collect.mjs';
import {PROMPT_FEATURES, promptFeatures} from '../prompt-features.mjs';
import {loadModel} from '../runtime.mjs';

const split = process.argv[2], at = process.argv.indexOf('--model'), model = at > 0 ? loadModel(JSON.parse(fs.readFileSync(process.argv[at + 1], 'utf8'))) : null;
const answers = new Map(readLengths(split).map(r => [r.id, r]));
const rows = readWorkload('length/' + split).filter(p => answers.has(p.id)).map(p => {
  const a = answers.get(p.id), limits = {equal: LIMIT, app: p.appLimit, lot: p.lotLimit}, ask = maxTokens => ({prompt: p.prompt, inputTokens: a.promptTokens, maxTokens});
  return {id: p.id, family: p.family, doc: p.doc, input: a.promptTokens, full: a.answerTokens, cut: a.finish === 'length', limits,
    features: Object.fromEntries(Object.keys(PROMPT_FEATURES).map(v => [v, promptFeatures(v, ask(LIMIT))])), // the limit is in place 1 and is replaced by the caller
    ...(model ? {predicted: Object.fromEntries(Object.entries(limits).map(([k, l]) => [k, model.predict(promptFeatures(model.featureVersion, ask(l)))]))} : {})};
});
const {rates} = JSON.parse(fs.readFileSync(new URL('../../research/results/real-calibration.json', import.meta.url), 'utf8'));
process.stdout.write(JSON.stringify({split, limit: LIMIT, rates, names: Object.fromEntries(Object.entries(PROMPT_FEATURES).map(([k, v]) => [k, v.names])), rows}));
