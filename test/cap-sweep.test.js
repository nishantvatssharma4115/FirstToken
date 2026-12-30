'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const E = require('../engine');
const M = require('../models.json');
const S = require('../cap-sweep');

const all = E.parse(fs.readFileSync(path.join(__dirname, '..', 'data/code.csv'), 'utf8'));
const val = S.validationRows();
const small = {workers: [2, 4], speeds: [1]};

test('sweep uses exactly the validation block and never the held-out test block', () => {
  assert.equal(val.length, M.split[1]);
  assert.deepEqual(val, all.slice(M.split[0], M.split[0] + M.split[1]));
  const test_ = all.slice(-M.split[2]);
  assert.notDeepEqual(val[0], test_[0]);
  assert.ok(val.at(-1)[0] <= test_[0][0], 'validation precedes test in time');
  const src = fs.readFileSync(path.join(__dirname, '..', 'cap-sweep.js'), 'utf8');
  assert.ok(!/slice\(\s*-/.test(src), 'no tail slice (test block) in cap-sweep.js');
});

test('cap 0 reproduces FIFO and each cap bounds bypasses', () => {
  const out = S.sweep(val, small);
  for (const r of out.runs) {
    const zero = r.caps.find(e => e.cap === 0);
    assert.equal(zero.on, r.fifo.on);
    assert.equal(zero.long95, r.fifo.long95);
    assert.equal(zero.total95, r.fifo.total95);
    assert.equal(zero.maxPassed, 0);
    assert.equal(zero.vsFifo.onGain, 0);
    for (const e of r.caps) assert.ok(e.maxPassed <= e.cap + 0, `cap ${e.cap}`);
    assert.ok(r.uncapped.maxPassed >= r.caps.at(-1).maxPassed);
  }
});

test('report carries long-prompt tail, completion and gate tradeoffs against FIFO', () => {
  const out = S.sweep(val, {workers: [4], speeds: [1]});
  const r = out.runs[0];
  for (const e of r.caps) {
    assert.ok('long95Pct' in e.vsFifo && 'total95Pct' in e.vsFifo && 'p99Pct' in e.vsFifo);
    const base = r.fifo.long95;
    assert.ok(Math.abs(e.vsFifo.long95Pct - 100 * (e.long95 - base) / base) < 1e-9);
  }
  if (r.bestPassingCap !== null) {
    const chosen = r.caps.find(e => e.cap === r.bestPassingCap);
    assert.deepEqual(chosen.vsFifo.gate, []);
    for (const e of r.caps.filter(x => !x.vsFifo.gate.length)) assert.ok(e.on <= chosen.on);
  }
  const text = S.render(out);
  assert.match(text, /validation rows only/);
  assert.match(text, /long95/);
  assert.match(text, /total95/);
});

test('deterministic, and the CLI prints the same report (reproducibility)', () => {
  assert.deepEqual(S.sweep(val, small), S.sweep(val, small));
  const cli = execFileSync(process.execPath, [path.join(__dirname, '..', 'cap-sweep.js')], {encoding: 'utf8'});
  assert.equal(cli.trimEnd(), S.render(S.sweep(val)).trimEnd());
});

test('baseline benchmark snapshot and trace are untouched by the sweep', () => {
  const ref = require('../results/benchmark.json');
  assert.equal(ref.trace, M.traceSHA256);
  assert.equal(ref.runs.length, 12);
  const code = fs.readFileSync(path.join(__dirname, '..', 'cap-sweep.js'), 'utf8')
    .split('\n').filter(l => !l.trim().startsWith('//')).join('\n');
  assert.ok(!code.includes('benchmark.json'), 'sweep never reads or writes the baseline snapshot');
});
