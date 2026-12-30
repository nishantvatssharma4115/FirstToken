import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createLifecycle} from '../mlops/lifecycle.mjs';
import {checkArtifact, loadTrace, ROOT, sha256} from '../mlops/artifacts.mjs';
import {championStack, checkRegistry, updateRegistry} from '../mlops/registry.mjs';
import {drift, psi, shift} from '../mlops/drift.mjs';
import {evaluationReport} from '../mlops/report.mjs';
import {run} from '../mlops/cli.mjs';

const policy = JSON.parse(fs.readFileSync(path.join(ROOT, 'mlops/policy.json')));
const fast = {...policy, uncertainty: {...policy.uncertainty, iterations: 200, sensitivityBlockRows: [50]}};
const model = id => JSON.parse(fs.readFileSync(path.join(ROOT, 'ml/artifacts', id, 'model.json')));

function project(t) {                                    // a throwaway project with the three original artifacts
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'firsttoken-mlops-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  for (const f of ['data/code.csv', 'models.json', 'mlops/policy.json', ...['constant-v1', 'tree-v1', 'mlp-v1'].flatMap(id => [`ml/artifacts/${id}/model.json`, `ml/artifacts/${id}/manifest.json`])]) {
    fs.mkdirSync(path.dirname(path.join(root, f)), {recursive: true});
    fs.copyFileSync(path.join(ROOT, f), path.join(root, f));
  }
  const life = createLifecycle({root});
  const edit = (f, change) => { const p = path.join(root, f), v = JSON.parse(fs.readFileSync(p)); change(v); fs.writeFileSync(p, JSON.stringify(v, null, 2)); };
  // Marks the stored evaluation as passed, consistently. Only for testing what promotion does with a passing one.
  const pretendPassed = id => edit('mlops/registry.json', reg => {
    const e = reg.models.find(m => m.id === id).evaluation, p = path.join(root, e.file), v = JSON.parse(fs.readFileSync(p));
    v.verdict = e.verdict = 'pass'; v.reasons = e.reasons = [];
    const text = JSON.stringify(v); fs.writeFileSync(p, text); e.sha256 = sha256(text);
  });
  return {root, life, edit, pretendPassed};
}
const start = p => { p.life.register('constant-v1', {champion: true}); p.life.register('tree-v1'); p.life.register('mlp-v1'); };

test('promotion needs a passing, current evaluation; an override is possible and stays on record', t => {
  const p = project(t);
  start(p);
  assert.throws(() => p.life.register('tree-v1'), /already registered/);
  assert.throws(() => p.life.register('mlp-v1', {champion: true}), /already registered|is the champion/);
  assert.throws(() => p.life.promote('tree-v1'), /has not been evaluated/);
  const e = p.life.evaluate('tree-v1', {policy: fast});
  assert.notEqual(e.verdict, 'pass');
  assert.throws(() => p.life.promote('tree-v1'), /did not pass/);
  assert.throws(() => p.life.promote('tree-v1', {override: true}), /needs a reason/);
  assert.equal(p.life.registry().champion, 'constant-v1');
  p.life.promote('tree-v1', {override: true, reason: 'Testing the override.'});
  const reg = p.life.registry(), last = reg.events.at(-1);
  assert.deepEqual([reg.champion, reg.previous, last.type, last.override], ['tree-v1', 'constant-v1', 'promoted', true]);
  assert.match(last.note, /Override: Testing the override\. Not met: its evaluation did not pass/);
  assert.equal(reg.models.find(m => m.id === 'constant-v1').status, 'retired');
});

test('a passing evaluation allows promotion, and goes stale when the champion or the policy changes', t => {
  const p = project(t);
  start(p);
  for (const id of ['tree-v1', 'mlp-v1']) { p.life.evaluate(id, {policy: fast}); p.pretendPassed(id); }
  assert.throws(() => p.life.reject('tree-v1'), /passed its evaluation/);
  p.life.promote('tree-v1');
  assert.equal(p.life.registry().models.find(m => m.id === 'tree-v1').decision.override, undefined);
  assert.throws(() => p.life.promote('mlp-v1'), /compared with constant-v1, but the champion is now tree-v1/);
  p.life.rollback({reason: 'Testing.'});
  p.edit('mlops/policy.json', v => { v.scheduling.maxLongP95Increase.value = .5; });
  assert.throws(() => p.life.promote('mlp-v1'), /policy\.json has changed/);
});

test('rollback restores each earlier champion in turn and the log only grows', t => {
  const p = project(t);
  start(p);
  assert.throws(() => p.life.rollback(), /no previous champion/);
  p.life.promote('tree-v1', {override: true, reason: 'one'});
  p.life.promote('mlp-v1', {override: true, reason: 'two'});
  const before = p.life.registry().events;
  p.life.rollback();
  assert.deepEqual([p.life.registry().champion, p.life.registry().previous], ['tree-v1', 'constant-v1']);
  p.life.rollback();
  const reg = p.life.registry();
  assert.deepEqual([reg.champion, reg.previous], ['constant-v1', null]);
  assert.deepEqual(reg.events.slice(0, before.length), before);
  assert.deepEqual(championStack(reg.events), ['constant-v1']);
  assert.deepEqual(checkRegistry(reg), []);
});

test('verify names every kind of damage', t => {
  const p = project(t);
  start(p);
  p.life.evaluate('mlp-v1', {policy: fast});
  assert.equal(p.life.verify().ok, true);
  const breaks = (file, change, pattern) => {
    const full = path.join(p.root, file), saved = fs.readFileSync(full);
    change(full);
    const r = p.life.verify();
    assert.equal(r.ok, false, file);
    assert.match(r.rows.flatMap(x => x.problems).join(' | '), pattern);
    fs.writeFileSync(full, saved);
  };
  const json = change => f => { const v = JSON.parse(fs.readFileSync(f)); change(v); fs.writeFileSync(f, JSON.stringify(v)); };
  breaks('ml/artifacts/tree-v1/model.json', json(v => { v.params.value[0]++; }), /model\.json does not match its recorded hash/);
  breaks('ml/artifacts/tree-v1/manifest.json', json(v => { v.metrics.val.mae = 1; }), /manifest\.json has changed since the model was registered/);
  breaks('mlops/registry.json', json(v => { v.events[1].note = 'edited'; }), /event 2 was edited/);
  breaks('mlops/registry.json', json(v => { v.events.shift(); }), /event 1 was edited, removed or reordered/);
  breaks('mlops/registry.json', json(v => { v.champion = 'mlp-v1'; }), /not the one the event log leads to/);
  breaks(p.life.registry().models[2].evaluation.file, json(v => { v.verdict = 'pass'; }), /has changed since it was written/);
  assert.equal(p.life.verify().ok, true);
});

test('an artifact from another dataset, split or feature version is refused, even with an override', t => {
  const p = project(t), trace = loadTrace(p.root), manifest = 'ml/artifacts/tree-v1/manifest.json';
  const refused = (change, pattern) => {
    const f = path.join(p.root, manifest), saved = fs.readFileSync(f);
    p.edit(manifest, change);
    assert.match(checkArtifact('tree-v1', {root: p.root, trace}).problems.join('; '), pattern);
    assert.throws(() => p.life.register('tree-v1'), /was refused/);
    fs.writeFileSync(f, saved);
  };
  refused(m => { m.dataset.sha256 = '0'.repeat(64); }, /trained on a different file/);
  refused(m => { m.dataset.split.val = [0, 5]; }, /val rows differ/);
  refused(m => { m.featureVersion = 'f9'; }, /feature version "f9" is not one this project can compute/);
  refused(m => { m.sha256 = {'../../../models.json': 'x'}; }, /points outside the artifact folder/);
  start(p);
  fs.appendFileSync(path.join(p.root, 'ml/artifacts/tree-v1/model.json'), ' ');
  assert.throws(() => p.life.promote('tree-v1', {override: true, reason: 'x'}), /was refused/);
  assert.match(checkArtifact('../x', {root: p.root}).problems[0], /plain lower-case name/);
});

test('a write is all or nothing, and two writers cannot run at once', t => {
  const p = project(t);
  start(p);
  const before = fs.readFileSync(p.life.file, 'utf8');
  assert.throws(() => updateRegistry(p.life.file, reg => { reg.events.length = 1; }), /can only grow/);
  assert.throws(() => updateRegistry(p.life.file, () => { throw new Error('crash'); }), /crash/);
  fs.writeFileSync(p.life.file + '.lock', String(process.pid));
  assert.throws(() => p.life.promote('tree-v1', {override: true, reason: 'x'}), /Another command is changing the registry/);
  assert.equal(fs.readFileSync(p.life.file, 'utf8'), before);
  fs.writeFileSync(p.life.file + '.lock', '99999999');   // a process that cannot exist: the lock is stale and is cleared
  p.life.reject('tree-v1', {reason: 'Testing the stale lock.'});
  assert.deepEqual(fs.readdirSync(path.join(p.root, 'mlops')).sort(), ['policy.json', 'registry.json']);
});

test('drift: two halves of the same traffic are stable, altered traffic is not', () => {
  const {train} = loadTrace(), blocks = keep => {        // alternate blocks of 100 rows, closed up so that no gaps appear
    let t = 0;
    return train.flatMap((r, i) => { if (Math.floor(i / 100) % 2 !== keep) return []; t += i % 100 ? r[0] - train[i - 1][0] : 200; return [[t, r[1], r[2]]]; });
  };
  const go = (recent, id = 'tree-v1') => drift({model: model(id), reference: blocks(0), recent, policy});
  const level = (r, name) => r.signals.find(s => s.name === name).level;
  const same = go(blocks(1));
  assert.equal(level(same, 'log_size'), 'stable');
  assert.equal(level(same, 'prediction'), 'stable');
  assert.notEqual(same.level, 'act');
  const bigger = go(shift(blocks(1), {input: 4}));
  assert.equal(level(bigger, 'log_size'), 'act');
  assert.match(bigger.summary, /Do not trust this model/);
  const faster = go(shift(blocks(1), {rate: 6}));
  assert.equal(level(faster, 'log_size'), 'stable', 'faster arrivals do not change prompt sizes');
  assert.notEqual(level(faster, 'log_gap'), 'stable');
  assert.equal(level(go(shift(blocks(1), {output: 5})), 'output'), 'act');
  assert.throws(() => go(blocks(1).slice(0, 50)), /at least 200 rows/);
});

test('drift: the index is zero for equal data and small windows are not blamed for chance', () => {
  const a = Array.from({length: 1000}, (_, i) => i % 97), moved = psi(a, a.map(v => v + 500));
  assert(psi(a, a).index < 1e-12);
  assert(moved.index > 1 && moved.outside === 1);
  assert(psi(a, a.slice(0, 100)).chance > psi(a, a).chance);
  assert.equal(psi(a.map(() => 13), a.map(() => 13)).index, 0);
  assert(psi(a.map(() => 13), a.map(() => 40)).index > 1, 'a constant that moved is a shift');
});

test('the command line runs the whole cycle and the report states the verdict', t => {
  const p = project(t), lines = [], cli = (...a) => run([...a, '--root', p.root], {out: x => lines.push(x)});
  assert.equal(cli('verify'), 1, 'a missing registry is not a pass');
  cli('register', 'constant-v1', '--champion'); cli('register', 'tree-v1');
  p.life.evaluate('tree-v1', {policy: fast});
  cli('reject', 'tree-v1'); cli('report', 'tree-v1'); cli('list'); cli('log');
  assert.equal(cli('verify'), 0);
  assert.equal(cli('drift', 'tree-v1', '--shift-input', '4', '--strict'), 1);
  assert.match(lines.at(-1), /ALTERED ON PURPOSE/);
  const text = fs.readFileSync(path.join(p.root, 'mlops/reports/tree-v1.md'), 'utf8'), m = p.life.registry().models[1];
  assert.match(text, /# tree-v1 against constant-v1/);
  assert.match(text, /The test rows were not read/);
  assert.equal(text, evaluationReport(p.life.readEvaluation(m.evaluation), policy, m.decision));
  assert.equal(run(['nonsense'], {out() {}}), 2);
});
