// What one prediction costs in the gateway's own language: features and model, for every test prompt, 30 rounds.   node ml/length/cost.mjs
import fs from 'node:fs';
import {readWorkload} from '../../real/client.mjs';
import {promptFeatures} from '../prompt-features.mjs';
import {loadModel} from '../runtime.mjs';
const frozen = JSON.parse(fs.readFileSync(new URL('frozen.json', import.meta.url))), model = loadModel(JSON.parse(fs.readFileSync(new URL(`artifacts/${frozen.model}/model.json`, import.meta.url)))), rows = readWorkload('length/test'), ms = [];
const one = r => model.predict(promptFeatures(model.featureVersion, {prompt: r.prompt, inputTokens: Math.ceil(r.prompt.length / 4), maxTokens: 1024}));
let t = performance.now(); one(rows[0]); const firstMs = performance.now() - t;
for (let k = 0; k < 30; k++) for (const r of rows) { t = performance.now(); one(r); ms.push(performance.now() - t); }
ms.sort((a, b) => a - b); const at = q => Number(ms[Math.floor(q * (ms.length - 1))].toFixed(4)), out = {kind: 'measured on this computer', model: frozen.model, manifestSha256: frozen.manifestSha256, predictions: ms.length, firstCallMs: Number(firstMs.toFixed(3)), medianMs: at(.5), p99Ms: at(.99), worstMs: at(1), node: process.version};
fs.writeFileSync(new URL('results/cost.json', import.meta.url), JSON.stringify(out, null, 1) + '\n'); console.log(out);
