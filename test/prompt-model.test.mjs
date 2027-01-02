// The optional model that predicts the answer length from the prompt: features, limits, fallback, drift, the way through queue and gateway,
// and the steps of its registry. Models here are made up; the trained one is checked in test/prompt-study.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {promptFeatures, PROMPT_FEATURES, wishedWords, askOf} from '../ml/prompt-features.mjs';
import {loadModel, FEATURE_COUNT} from '../ml/runtime.mjs';
import {psiCounts, psi} from '../mlops/drift.mjs';
import {sha256} from '../mlops/artifacts.mjs';
import {checkRegistry} from '../mlops/registry.mjs';
import {createLengthLifecycle, judge} from '../mlops/length.mjs';
import {startFakeLlama} from '../testing/fake-llama.mjs';
const require = createRequire(import.meta.url);
const {loadLengthModel, createLengthEstimator, REASONS} = require('../runtime/length-model.js'), {createGateway} = require('../gateway.js'), {createQueue} = require('../queue.js'), {createLlamaWorker} = require('../llama-worker.js');

const N = PROMPT_FEATURES.p1.names.length, WRITE = PROMPT_FEATURES.p1.names.indexOf('write');
// "write" in a request means long, everything else short: log(1 + tokens) = 2.5 + 3 * write.
const made = (id = 'made-v1', {base = 2.5, gain = 3} = {}) => {
  const line = d => ({coef: Array.from({length: N}, (_, i) => i === WRITE ? gain : 0), intercept: base + d});
  return {format: 1, id, kind: 'linear', featureVersion: 'p1', space: 'log1p', params: {mean: Array(N).fill(0), scale: Array(N).fill(1), low: line(-0.5), p50: line(0), high: line(0.5)}, interval: null};
};
const manifestOf = (json, extra = {}) => ({id: json.id, kind: json.kind, task: 'answer_tokens', featureVersion: json.featureVersion, madeFor: {model: 'fake-model'}, metrics: {crossValidation: {}},
  serving: {fallbackTokens: 80, inputTokens: [1, 2000], maxDistance: 1000}, reference: {rows: 100, bins: Array.from({length: N}, () => ({edges: [0], counts: [50, 50]}))}, sha256: {'model.json': sha256(JSON.stringify(json))}, ...extra});
const estimator = (options = {}, json = made(), extra = {}) => createLengthEstimator({json, manifest: manifestOf(json, extra), loadModel, promptFeatures, psiCounts, now: () => performance.now(), limits: {...require('../runtime/length-model.js').LIMITS, ...options}, ...options.hooks});
function project(t, models = [made()], {register = true, policy = true} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'firsttoken-length-')); t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  for (const json of models) { const dir = path.join(root, 'ml/length/artifacts', json.id); fs.mkdirSync(dir, {recursive: true}); fs.writeFileSync(path.join(dir, 'model.json'), JSON.stringify(json)); fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifestOf(json))); }
  fs.mkdirSync(path.join(root, 'mlops/length'), {recursive: true}); if (policy) fs.copyFileSync(new URL('../mlops/length/policy.json', import.meta.url), path.join(root, 'mlops/length/policy.json'));
  const life = createLengthLifecycle({root}); if (register) models.forEach((m, i) => life.register(m.id, {champion: i === 0}));
  return {root, life};
}
const ask = (prompt, more = {}) => ({id: 'j', prompt, inputTokens: 20, maxTokens: 1000, ...more});

test('features: as many as the runtime expects, finite for odd input, and bounded in cost', () => {
  for (const v of Object.keys(PROMPT_FEATURES)) {
    assert.equal(PROMPT_FEATURES[v].names.length, FEATURE_COUNT[v]);
    for (const prompt of ['x', ' \n\t', '🙂'.repeat(900), 'a '.repeat(5e5), '(((((', '1'.repeat(5000), 'write '.repeat(3000)]) { const f = promptFeatures(v, {prompt, inputTokens: 1, maxTokens: null}); assert.equal(f.length, FEATURE_COUNT[v]); assert.ok(f.every(Number.isFinite), prompt.slice(0, 9)); }
  }
  // Only the beginning and the end are read, so twenty times the text must not take much longer.
  const time = n => { const prompt = 'please explain '.repeat(n); let best = Infinity; for (let i = 0; i < 30; i++) { const t0 = performance.now(); promptFeatures('p1', {prompt, inputTokens: n}); best = Math.min(best, performance.now() - t0); } return best; };
  assert.ok(time(100000) < 5, 'a prompt of 1.5 MB is read in a few milliseconds at most'); assert.ok(askOf('x'.repeat(1e6)).length < 1000);
  assert.throws(() => promptFeatures('p1', {prompt: '', inputTokens: 5}), /no prompt/); assert.throws(() => promptFeatures('p1', {prompt: 'a', inputTokens: NaN}), /inputTokens/); assert.throws(() => promptFeatures('p9', {prompt: 'a', inputTokens: 5}), /Unknown/);
});

test('a wished length is understood in several wordings', () => {
  for (const [text, n] of [['in about 150 words', 150], ['a 200-word note', 200], ['in two sentences', 36], ['give me 3 short paragraphs', 240], ['auf 2 seiten', 800], ['en 50 palabras', 50], ['room 200 is free', 0], ['what happened in 1999?', 0]]) assert.equal(wishedWords(text), n, text);
});

test('no knowledge of the future: an answer, a shape or a hidden limit cannot reach a prediction', () => {
  const e = estimator(), plain = e.predict(ask('write a story'));
  for (const extra of [{outputTokens: 7}, {answerTokens: 7}, {shape: 'SS'}, {full: 3}, {family: 'x'}]) assert.deepEqual(e.predict(ask('write a story', extra)), plain);
  const reads = new Set(), spy = new Proxy({prompt: 'write a story', inputTokens: 20, maxTokens: 9}, {get(o, k) { reads.add(k); return o[k]; }}); promptFeatures('p1', spy);
  assert.deepEqual([...reads].sort(), ['inputTokens', 'maxTokens', 'prompt']);
  e.finish('j', 0, 4000); assert.deepEqual(e.predict(ask('write a story')), plain, 'a finished answer changes the watch on drift, never a later prediction');
});

test('every way of going wrong gives the same fixed length, with its reason', () => {
  const at = (options, request = ask('hello'), json, extra) => estimator(options, json, extra).predict(request);
  assert.equal(at({}).source, 'model');
  assert.deepEqual([at({}, ask(null)).reason, at({}, ask('')).reason], ['no_prompt', 'no_prompt']);
  assert.equal(at({}, ask('hello', {inputTokens: 5000})).reason, 'unusual_prompt', 'far longer than anything in training');
  const strict = {serving: {fallbackTokens: 80, inputTokens: [1, 2000], maxDistance: 0.01}}; assert.equal(at({}, ask('write'), made(), strict).reason, 'unusual_prompt');
  assert.equal(at({}, ask('hello', {maxTokens: 9}), made(), strict).source, 'model', 'signs that the model does not look at, such as the limit, do not make a prompt unusual');
  assert.equal(at({maxTokens: 5}).reason, 'bad_value');
  assert.equal(at({hooks: {promptFeatures() { throw new Error('broken'); }}}).reason, 'error');
  assert.equal(at({hooks: {promptFeatures: () => Array(N).fill(NaN)}}).reason, 'error');
  for (const p of [{low: 5, p50: 1, high: 9}, {low: 0, p50: 1, high: 2}, {low: 1, p50: NaN, high: 2}, {low: 1, p50: 2, high: Infinity}]) assert.equal(at({hooks: {loadModel: () => ({predict: () => p})}}).reason, 'bad_value');
  const f = at({}, ask(null)); assert.deepEqual([f.p50, f.source], [80, 'fallback']); assert.ok(f.low <= f.p50 && f.p50 <= f.high);
});

test('a slow model is left out, rests after three times in a row, and is tried again later', () => {
  let t = 0, cost = 50; const e = estimator({budgetMs: 5, slowInARow: 3, restMs: 1000, hooks: {now: () => t, promptFeatures: (...a) => { t += cost; return promptFeatures(...a); }}});
  const reasons = () => e.predict(ask('hello')).reason ?? 'model';
  assert.deepEqual([reasons(), reasons(), reasons()], ['too_slow', 'too_slow', 'too_slow']); const before = t; assert.equal(reasons(), 'resting'); assert.equal(t, before, 'while it rests nothing is calculated');
  assert.equal(e.status().pausedBecause, 'too_slow'); t += 1000; cost = 1; assert.equal(reasons(), 'model'); assert.equal(e.status().pausedBecause, null);
  cost = 50; reasons(); reasons(); cost = 1; assert.equal(reasons(), 'model'); cost = 50; reasons(); cost = 1; assert.equal(reasons(), 'model', 'only three in a row count');
});

test('drift: wrong intervals pause the model until somebody resumes it; a cut answer counts only when it says something', () => {
  const e = estimator({judgeFrom: 20}); let n = 0; const one = (tokens, cut = false) => { const id = 'j' + n++, p = e.predict(ask('hello', {id})); e[cut ? 'cut' : 'finish'](id, 0, tokens); return p; };
  for (let i = 0; i < 30; i++) assert.equal(one(11).source, 'model'); assert.equal(e.status().watched.insideInterval, 1);
  for (let i = 0; i < 10; i++) one(10, true); assert.equal(e.status().watched.finished, 30, 'cut inside the interval: nobody knows');
  for (let i = 0; i < 200 && !e.status().pausedBecause; i++) one(900); assert.equal(e.status().pausedBecause, 'drift');
  assert.equal(one(11).reason, 'drift'); e.reset(); assert.equal(one(11).reason, 'drift', 'a reset of the queue does not bring it back'); e.resume(); assert.equal(one(11).source, 'model');
  const s = estimator({judgeFrom: 20}); for (let i = 0; i < 100; i++) s.predict(ask('write write, a report')); assert.ok(['watch', 'act'].includes(s.status().drift.level)); assert.ok(s.status().drift.moved >= 1);
  assert.deepEqual(Object.keys(s.status().fallbacks), REASONS);
  const a = Array.from({length: 500}, (_, i) => i % 5), b = a.map(v => Math.min(4, v + 1)), count = v => [0, 1, 2, 3, 4].map(k => v.filter(x => x === k).length);
  assert.ok(psiCounts(count(a), count(a)).index < 1e-9 && Math.abs(psiCounts(count(a), count(b)).index - psi(a, b).index) < 0.05, 'the index from counts is the index from values');
});

test('drift: a good model is not paused because answer limits are tight', () => {
  // True lengths come from the model's own interval, so about 80% are inside. With a limit just above the lower end only short misses can be seen.
  let s = 7; const r = () => (s = (s * 16807) % 2147483647) / 2147483647;
  for (const room of [1.2, 2, 4, null]) {
    const e = estimator(); let seen = null;
    for (let i = 0; i < 1500; i++) { const id = 'j' + i, probe = e.predict(ask('hello', {id: 'x' + i})); e.drop('x' + i); const limit = room === null ? null : Math.round(probe.low * room); e.predict(ask('hello', {id, maxTokens: limit}));
      const q = r(), full = Math.max(1, Math.round(q < 0.1 ? probe.low * 0.6 : q > 0.9 ? probe.high * 1.5 : probe.low + (probe.high - probe.low) * r())); limit !== null && full >= limit ? e.cut(id, 0, limit) : e.finish(id, 0, full); }
    seen = e.status(); assert.equal(seen.pausedBecause, null, 'room ' + room); if (seen.watched.insideInterval !== null) assert.ok(seen.watched.insideInterval > 0.7, `${room}: ${seen.watched.insideInterval}`);
  }
});

test('a model is only used for the language model it learned from, also when that changes while the gateway runs', () => {
  let runs = null; const e = estimator({hooks: {running: () => runs}}), by = o => { const p = e.predict(ask('hello', o)); return p.reason ?? p.source; };
  assert.equal(by(), 'model', 'nobody has said what runs'); runs = 'fake-model'; assert.equal(by(), 'model'); runs = 'other'; assert.equal(by(), 'other_model'); runs = 'fake-model, other'; assert.equal(by(), 'other_model');
  assert.equal(by({model: 'fake-model'}), 'model'); runs = 'fake-model'; assert.equal(by({model: 'other'}), 'other_model');
});

test('loading: a missing, changed, foreign or incompatible model is refused and says why', t => {
  const {root} = project(t), load = (id = 'made-v1', o) => loadLengthModel(root, id, o).info, file = path.join(root, 'ml/length/artifacts/made-v1/manifest.json');
  assert.deepEqual([load().source, load().status, load('champion').id], ['registry', 'champion', 'made-v1']);
  assert.match(load('nobody').reason, /not registered/); assert.match(load('../made-v1').reason, /not registered/); assert.match(load('made-v1', {servedModel: () => 'other'}).reason, /made for fake-model, and other is running/); assert.equal(load('made-v1', {servedModel: () => 'fake-model'}).source, 'registry');
  const good = fs.readFileSync(file); fs.writeFileSync(file, good.toString().replace('"fallbackTokens":80', '"fallbackTokens":9')); assert.match(load().reason, /changed since/); fs.rmSync(file); assert.match(load().reason, /manifest\.json is missing/);
  assert.equal(loadLengthModel(root, 'made-v1').create(), null); assert.match(loadLengthModel(path.join(root, 'none'), 'x').info.reason, /cannot be read/);
  const other = {...made('wrong-v1'), featureVersion: 'f2'}; const p = project(t, [made()]); const dir = path.join(p.root, 'ml/length/artifacts/wrong-v1'); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'model.json'), JSON.stringify(other)); fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifestOf(other)));
  assert.throws(() => p.life.register('wrong-v1'), /refused/);
});

test('the queue: only an estimator that asks for it sees the prompt, predicted work orders the queue, and the overtaking limit holds', async () => {
  let go; const gate = new Promise(r => { go = r; }), order = [], worker = {mock: true, async run(job, ctx) { await gate; order.push(job.id); ctx.text('a'); ctx.usage({outputTokens: 5}); }};
  const q = createQueue({worker, estimator: estimator(), policy: 'guarded', params: {cap: 2}, workers: 1}), put = prompt => q.submit({inputTokens: 20, prompt}).id;
  const first = put('hello'), long = put('write a report'), shorts = [put('a'), put('b'), put('c')]; assert.equal(q.inspect(long).predictedBy, 'model'); assert.ok(q.inspect(long).predictedOutput > q.inspect(first).predictedOutput);
  const none = q.submit({inputTokens: 20}).id; assert.equal(q.inspect(none).predictedBy, 'fallback:no_prompt'); assert.equal(q.inspect(none).predictedOutput, 80);
  go(); for (let i = 0; i < 200 && !q.idle(); i++) await new Promise(r => setTimeout(r, 5));
  assert.deepEqual(order.slice(0, 4), [first, shorts[0], shorts[1], long], 'two may overtake, then it is its turn'); assert.ok(!JSON.stringify(q.state()).includes('report')); q.close();
});

test('with nothing predicted the order is exactly that of the shortest prompt with the same limit, whatever the answer limits are', async () => {
  const run = async (policy, e) => { const order = [], q = createQueue({worker: {mock: true, async run(job, ctx) { await new Promise(r => setTimeout(r, 1)); order.push(job.id); ctx.text('a'); }}, estimator: e, policy, params: {cap: 3}, workers: 1}); [50, 900, 20, 400, 7, 30, 800, 10, 60, 5].forEach((n, i) => q.submit({inputTokens: n, prompt: null, maxTokens: [1000, 5, 300, 40][i % 4]})); for (let i = 0; i < 300 && !q.idle(); i++) await new Promise(r => setTimeout(r, 5)); q.close(); return order; };
  assert.deepEqual(await run('guarded', estimator()), await run('simple', null));
});

test('through the gateway with a (synthetic) model server: opt-in only, counted, and no prompt in state, metrics or events', async t => {
  const {root} = project(t), llama = await startFakeLlama({slots: 2, tokenMs: 0, answer: 11}); t.after(() => llama.close());
  const up = async lengthModel => { const worker = createLlamaWorker({baseUrl: llama.url}); await worker.health(); const gw = createGateway({port: 0, worker, modelRoot: root, lengthModel, policy: 'guarded', workers: 2}), base = 'http://127.0.0.1:' + await gw.listen(); t.after(() => gw.close()); return {gw, get: p => fetch(base + p).then(r => p === '/metrics' ? r.text() : r.json()), post: b => fetch(base + '/v1/jobs', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(b)}).then(r => r.json())}; };
  const off = await up(null); assert.equal((await off.get('/v1/prediction')).estimator, null); const j0 = await off.post({prompt: 'write MARKER'}); assert.ok(!('predictedBy' in j0)); assert.ok(!(await off.get('/metrics')).includes('predictions_total'));
  const on = await up('made-v1'), j = await on.post({prompt: 'write a MARKER report', maxTokens: 60}); assert.deepEqual([j.predictedBy, j.predictedOutput], ['model', 60], 'never longer than allowed');
  await on.post({prompt: 'MARKER'}); for (let i = 0; i < 200 && !on.gw.queue.idle(); i++) await new Promise(r => setTimeout(r, 10));
  const p = await on.get('/v1/prediction'), m = await on.get('/metrics'), s = JSON.stringify(await on.get('/v1/state')); assert.deepEqual([p.estimator.id, p.live.predictions, p.registry.champion], ['made-v1', 2, 'made-v1']);
  assert.match(m, /firsttoken_predictions_total\{source="model"\} 2/); assert.match(m, /reason="no_prompt"\} 0/); for (const text of [m, s, JSON.stringify(p), JSON.stringify(on.gw.queue.eventsSince(0))]) assert.ok(!text.includes('MARKER'));
  const wrong = await up('nobody'), w = await wrong.post({prompt: 'hello'}); assert.equal(w.state === 'failed', false); assert.match((await wrong.get('/v1/prediction')).estimator.reason, /not registered/);
});

/* ---------- registry and gates ---------- */
const P = {minPairOrderGain: 0.05, coverage80: [0.7, 0.9], maxLatencyP99Ms: 2}, policy = {predictor: P, scheduling: {minGain: 0.05, maxHarm: 0.1, maxHarmUpper: 0.25, maxTotalTime: 0.05}};
const good = (id, manifestSha256) => ({predictor: {frozen: {model: id, manifestSha256}, gates: {P1: {value: 0.12, ci: [0.06, 0.2]}, P2: {value: 0.8}}},
  value: {model: id, manifestSha256, plan: {split: 'test'}, mainCondition: 'equal', problems: ['app: 7 of 8 planned trials'], gates: {trials: 8, plannedTrials: 8, P3: {p99Ms: 0.1}, S1: {mean: -0.1, ci: [-0.2, -0.02]}, S2: {mean: -0.3, ci: [-0.4, -0.1]}, H1: {mean: 0.02, ci: [-0.1, 0.1]}, H2: {mean: 0.05, ci: [-0.1, 0.2]}, C1: {finished: 192, finishedReference: 192, totalTime: 0.01}}}});
test('the gates: each one alone can stop a model, and "not shown" is not a yes', () => {
  const say = (change = () => {}) => { const e = good('m', 'h'); change(e); return judge({id: 'm', manifestSha256: 'h', policy, ...e}); };
  assert.equal(say().verdict, 'pass'); assert.equal(say().checks.length, 8);
  for (const [change, verdict, gate] of [[e => { e.predictor.gates.P1 = {value: 0.03, ci: [0.01, 0.045]}; }, 'fail', 'P1'], [e => { e.predictor.gates.P1 = {value: 0.06, ci: [-0.01, 0.1]}; }, 'inconclusive', 'P1'], [e => { e.predictor.gates.P2.value = 0.95; }, 'fail', 'P2'], [e => { e.value.gates.P3.p99Ms = 3; }, 'fail', 'P3'],
    [e => { e.value.gates.S1 = {mean: -0.1, ci: [-0.2, 0.01]}; }, 'inconclusive', 'S1'], [e => { e.value.gates.S1 = {mean: -0.03, ci: [-0.05, -0.01]}; }, 'inconclusive', 'S1'], [e => { e.value.gates.S1 = {mean: 0.1, ci: [0.01, 0.2]}; }, 'fail', 'S1'], [e => { e.value.gates.H1 = {mean: 0.05, ci: [-0.1, 0.3]}; }, 'inconclusive', 'H1'], [e => { e.value.gates.H2 = {mean: 0.3, ci: [0.2, 0.4]}; }, 'fail', 'H2'],
    [e => { e.value.gates.C1.finished = 190; }, 'fail', 'C1'], [e => { e.value.gates = null; }, 'inconclusive', 'evidence'], [e => { delete e.value.gates.H1; }, 'inconclusive', 'evidence'], [e => { e.value.plan.split = 'train'; }, 'inconclusive', 'evidence'], [e => { e.value.problems.push('equal/1: the predictor was paused (drift)'); }, 'inconclusive', 'complete'], [e => { e.value = null; }, 'inconclusive', 'evidence'], [e => { e.predictor.frozen.manifestSha256 = 'other'; }, 'inconclusive', 'evidence']]) { const r = say(change); assert.equal(r.verdict, verdict, change.toString()); assert.ok(r.checks.some(c => c.id === gate && c.result !== 'pass')); }
});

test('a candidate never takes over by itself: refused without evidence, promoted by hand with it, and rolled back', t => {
  const {root, life} = project(t, [made('base-v1'), made('next-v1', {gain: 2})]), put = (f, v) => { const p = path.join(root, f); fs.mkdirSync(path.dirname(p), {recursive: true}); fs.writeFileSync(p, JSON.stringify(v)); };
  assert.throws(() => life.promote('next-v1'), /has not been evaluated/); assert.equal(life.evaluate('next-v1').verdict, 'inconclusive'); assert.throws(() => life.promote('next-v1'), /did not pass/);
  const e = good('next-v1', life.registry().models[1].manifestSha256); put('ml/length/results/test.json', e.predictor); put('research/results/length-value.json', e.value);
  assert.equal(life.evaluate('next-v1').verdict, 'pass'); assert.equal(life.registry().champion, 'base-v1', 'passing is not promoting'); assert.equal(loadLengthModel(root, 'champion').info.id, 'base-v1');
  put('research/results/length-value.json', {...e.value, runs: 1}); assert.throws(() => life.promote('next-v1'), /length-value\.json is not what it was/); assert.equal(life.verify().ok, false, 'changed evidence is noticed'); assert.equal(life.evaluate('next-v1').verdict, 'pass');
  life.promote('next-v1'); assert.equal(loadLengthModel(root, 'champion').info.id, 'next-v1'); life.rollback({reason: 'Practice.'}); assert.equal(loadLengthModel(root, 'champion').info.id, 'base-v1');
  life.reject('next-v1', {reason: 'Practice.'}); assert.deepEqual(checkRegistry(life.registry()), []); assert.ok(life.verify().ok, JSON.stringify(life.verify().rows)); assert.equal(loadLengthModel(root, 'next-v1').info.status, 'rejected', 'it can still be named for an experiment, and says what it is');
  put('ml/length/artifacts/next-v1/model.json', made('next-v1', {gain: 9})); assert.equal(life.verify().ok, false);
});
