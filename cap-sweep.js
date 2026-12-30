'use strict';
// Sensitivity of the bypass cap, VALIDATION rows only (the test rows are never read).
// Usage: node cap-sweep.js [--save]   (--save writes results/cap-sensitivity.json)
// Does not touch bench.js, results/benchmark.json, models.json or the trace.
const fs = require('node:fs'), crypto = require('node:crypto');
const E = require('./engine'), M = require('./models.json');

const CAPS = [0, 1, 2, 3, 4, 6, 8, 12, 16, 32];
const WORKERS = [2, 4, 6, 8], SPEEDS = [0.5, 1, 2];

function validationRows() {
  const file = fs.readFileSync(__dirname + '/data/code.csv');
  if (crypto.createHash('sha256').update(file).digest('hex') !== M.traceSHA256)
    throw Error('Training data has changed. Verify provenance and retrain.');
  const all = E.parse(file.toString());
  const [a, b, c] = M.split;
  if (a + b + c !== all.length) throw Error('Split does not match trace length');
  return all.slice(a, a + b); // middle block = validation; test block is never sliced
}

const pick = s => ({on: s.on, rate: s.rate, median: s.median, p95: s.p95, p99: s.p99,
  long95: s.long95, total95: s.total95, maxPassed: s.maxPassed, maxWait: s.maxWait});

// Same gate thresholds as engine.gate, but without the "net gain" requirement being hidden:
// reported separately so tradeoffs are visible.
function tradeoff(base, s) {
  const pct = (v, w) => (w ? 100 * (v - w) / w : null);
  return {onGain: s.on - base.on, long95Pct: pct(s.long95, base.long95),
    p99Pct: pct(s.p99, base.p99), total95Pct: pct(s.total95, base.total95),
    gate: E.gate(base, s)};
}

function sweep(rows, {caps = CAPS, workers = WORKERS, speeds = SPEEDS} = {}) {
  const model = M.models.constant; // the validation-selected model (median)
  const runs = [];
  for (const w of workers) for (const speed of speeds) {
    const c = {...E.defaults, workers: w, speed};
    const fifo = E.summary(E.replay(rows, c, 'fifo', model), c);
    const entries = caps.map(cap => {
      const cc = {...c, cap};
      const s = E.summary(E.replay(rows, cc, 'simple', model), cc);
      return {cap, ...pick(s), vsFifo: tradeoff(fifo, s)};
    });
    const uncappedS = E.summary(E.replay(rows, c, 'short', model), c);
    const uncapped = {...pick(uncappedS), vsFifo: tradeoff(fifo, uncappedS)};
    // Validation-only choice: most on-time requests among caps that pass every gate check.
    const ok = entries.filter(e => !e.vsFifo.gate.length);
    const best = ok.length ? ok.reduce((m, e) => (e.on > m.on ? e : m)).cap : null;
    runs.push({workers: w, speed, fifo: pick(fifo), caps: entries, uncapped, bestPassingCap: best});
  }
  return {split: 'validation', rows: rows.length, trace: M.traceSHA256, policy: 'simple (prompt-size, capped)',
    fifoNote: 'cap 0 must equal FIFO', runs};
}

function render(out) {
  const f = v => (v === null || v === undefined ? '-' : Math.round(v));
  const p = v => (v === null ? '-' : (v >= 0 ? '+' : '') + v.toFixed(1) + '%');
  const lines = [`Cap sensitivity, ${out.split} rows only (${out.rows}); policy ${out.policy}`];
  for (const r of out.runs) {
    lines.push('', `workers ${r.workers}, speed ${r.speed}x  FIFO on-time ${r.fifo.on}, long p95 ${f(r.fifo.long95)} ms, total p95 ${f(r.fifo.total95)} ms  best passing cap: ${r.bestPassingCap ?? 'none'}`);
    lines.push('cap    on  onGain  long95   total95  p99     maxPassed  gate');
    for (const e of [...r.caps, {cap: 'inf', ...r.uncapped}]) {
      const t = e.vsFifo;
      lines.push([String(e.cap).padEnd(5), String(e.on).padEnd(5), String(t.onGain).padEnd(7), p(t.long95Pct).padEnd(8),
        p(t.total95Pct).padEnd(9), p(t.p99Pct).padEnd(7), String(e.maxPassed).padEnd(10), t.gate.length ? 'HOLD' : 'PASS'].join(' '));
    }
  }
  return lines.join('\n');
}

if (require.main === module) {
  const out = sweep(validationRows());
  console.log(render(out));
  if (process.argv.includes('--save'))
    fs.writeFileSync(__dirname + '/results/cap-sensitivity.json', JSON.stringify(out, null, 2) + '\n');
}
module.exports = {sweep, render, validationRows, CAPS};
