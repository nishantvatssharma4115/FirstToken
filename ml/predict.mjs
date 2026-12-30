// Runs estimators over the recorded trace with the code that serves them. Called by ml/train.py.
//   stdin  {jobs: [{model, from, to}]}      stdout  [[p50, low, high][] per job]
// An adaptive model starts at row `from` and learns from a request only once it has finished.
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {traceFeatures} from './features.mjs';
import {loadModel} from './runtime.mjs';

const engine = createRequire(import.meta.url)('../engine.js');
const rows = engine.parse(readFileSync(new URL('../data/code.csv', import.meta.url), 'utf8'));
const finishAt = engine.replay(rows, engine.defaults, 'fifo', {type: 'constant', value: 1}).map(j => j.finish + rows[0][0]);
const cache = {}, features = v => (cache[v] ??= traceFeatures(rows, finishAt, v));

const {jobs} = JSON.parse(readFileSync(0, 'utf8'));
process.stdout.write(JSON.stringify(jobs.map(({model: json, from, to}) => {
  const model = loadModel(json), X = features(json.featureVersion), out = [];
  let running = [];
  for (let i = from; i < to; i++) {
    if (model.adaptive) {
      const now = rows[i][0], ready = running.filter(k => finishAt[k] <= now).sort((a, b) => finishAt[a] - finishAt[b]);
      running = running.filter(k => finishAt[k] > now);
      for (const k of ready) model.observe(X[k], rows[k][2]);
      running.push(i);
    }
    const p = model.predict(X[i]);
    out.push([p.p50, p.low, p.high]);
  }
  return out;
})));
