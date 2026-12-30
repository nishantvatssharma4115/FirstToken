// What is a scheduling rule worth in hardware? For each rule, the smallest number of workers that gives a chosen share
// of requests their first token within one second. Simulated, on four windows of the Azure trace. The test rows are not used.
//
//   node research/capacity.mjs [--save]
import fs from 'node:fs';
import crypto from 'node:crypto';
import {createRequire} from 'node:module';
import {simulate} from '../sim/index.mjs';
const require = createRequire(import.meta.url), E = require('../engine.js');
const at = p => new URL('../' + p, import.meta.url), file = fs.readFileSync(at('data/code.csv')), rows = E.parse(file.toString());
const WINDOWS = {'train 1': [0, 1764], 'train 2': [1764, 3528], 'train 3': [3528, 5291], validation: [5291, 7055]};
const POLICIES = [['fifo', {}], ['short', {}], ['simple', {cap: 3}], ['simple', {cap: 8}], ['simple', {cap: 32}]];
const GOALS = [0.8, 0.9, 0.95], MAX_WORKERS = 24, name = ([id, p]) => id + (p.cap === undefined ? '' : ' cap ' + p.cap);
const pct = (a, q) => a.slice().sort((x, y) => x - y)[Math.ceil(q * a.length) - 1];

const out = {name: 'capacity', kind: 'simulated', assumptions: {inputRate: 12000, outputRate: 100, targetMs: 1000}, traceSHA256: crypto.createHash('sha256').update(file).digest('hex'), goals: GOALS, windows: {}};
for (const [label, [a, b]] of Object.entries(WINDOWS)) {
  const slice = rows.slice(a, b), requests = slice.map(([t, input, output], id) => ({id, arrival: t - slice[0][0], input, output}));
  const work = slice.reduce((s, r) => s + r[1] / 12 + r[2] * 10, 0), span = slice.at(-1)[0] - slice[0][0];
  const curves = Object.fromEntries(POLICIES.map(p => [name(p), []]));
  for (let workers = 2; workers <= MAX_WORKERS; workers++) for (const p of POLICIES) {
    const {results} = simulate({requests, policy: {id: p[0], params: p[1]}, server: {model: 'slot', workers}, record: false});
    curves[name(p)].push({workers, onTime: results.filter(r => r.ttft <= 1000).length / results.length, longP95: pct(results.filter(r => r.input >= 4096).map(r => r.ttft), .95), load: work / (span * workers)});
  }
  const needed = Object.fromEntries(Object.entries(curves).map(([k, c]) => [k, Object.fromEntries(GOALS.map(g => [g, c.find(x => x.onTime >= g)?.workers ?? null]))]));
  out.windows[label] = {requests: requests.length, needed, curves};
}
for (const g of GOALS) { console.log(`\nWorkers needed for ${g * 100}% of first tokens within 1 s`); console.table(Object.fromEntries(Object.entries(out.windows).map(([w, v]) => [w, Object.fromEntries(Object.entries(v.needed).map(([k, n]) => [k, n[g] ?? '>' + MAX_WORKERS]))]))); }
const c = out.windows.validation.curves; console.log('\nValidation window, share within 1 s and long-request p95 (ms) at 4 and 8 workers');
for (const k of Object.keys(c)) console.log(k.padEnd(14), [4, 8].map(n => { const x = c[k].find(v => v.workers === n); return `${(100 * x.onTime).toFixed(1)}% / ${Math.round(x.longP95)}`; }).join('   '), ' average load at 4:', c[k][2].load.toFixed(2));
if (process.argv.includes('--save')) fs.writeFileSync(at('research/results/capacity.json'), JSON.stringify(out) + '\n');
