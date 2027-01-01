import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);
const {VERSION, LIMITS, TIMES, CODES, FINAL, checkTimes, attemptId, parseAttempt, check, refuse, authorized} = require('../fleet/protocol.js');

const A = 'a'.repeat(32), B = 'b'.repeat(32), ID = 'job-000001.1.1';
const registration = more => ({workerId: 'w1', incarnation: A, places: 2, models: ['m'], kind: 'synthetic', backend: {id: 'w1', places: 2}, ready: true, holding: [], ...more});
const heartbeat = more => ({session: A, n: 1, ready: true, places: 2, holding: [], draining: false, seen: 0, stats: {active: 0, done: 0, failed: 0, inputRate: null, outputRate: null, rssMB: 50}, ...more});
const event = more => ({session: A, events: [{attempt: ID, seq: 1, type: 'accepted', ...more}]});
const start = more => ({c: 1, type: 'start', attempt: ID, job: {id: 'job-000001', inputTokens: 10, ...more}});
const refused = (fn, body, where) => assert.throws(() => fn(body), e => {
  assert.equal(e.status, 400, where); assert.equal(e.code, 'invalid_message', where); assert.ok(e.message, where);
  return true;
}, where);
const without = (o, k) => { const {[k]: _, ...rest} = o; return rest; };

test('the default times are the ones of the contract and pass their own check', () => {
  assert.equal(VERSION, 1);
  assert.deepEqual([TIMES.heartbeatMs, TIMES.suspectMs, TIMES.selfStopMs, TIMES.leaseMs, TIMES.startMs, TIMES.marginMs], [1000, 2500, 5000, 6000, 3000, 2000]);
  assert.deepEqual({...checkTimes()}, {...TIMES});
  assert.deepEqual({...checkTimes({leaseMs: 9000, pingMs: undefined})}, {...TIMES, leaseMs: 9000}, 'what is not mentioned keeps its default');
});

test('times are refused unless heartbeat * 2 < suspect < self-stop < lease', () => {
  const bad = t => assert.throws(() => checkTimes(t), e => e.code === 'invalid_times' && e.status === 400, JSON.stringify(t));
  bad({heartbeatMs: 1250}); // exactly half of suspect is not enough
  bad({suspectMs: 5000});
  bad({selfStopMs: 6000});
  bad({leaseMs: 5000});
  for (const v of [0, -1, 1.5, '1000', NaN, Infinity, null, 3600001]) bad({heartbeatMs: v});
  bad({leaseMS: 9000}); // a misspelt name is not ignored
  checkTimes({heartbeatMs: 20, suspectMs: 50, selfStopMs: 100, leaseMs: 120, marginMs: 0});
});

test('an attempt id is made and read in exactly one way', () => {
  assert.equal(attemptId('job-000001', 3, 2), 'job-000001.3.2');
  assert.deepEqual(parseAttempt('job-000001.3.2'), {job: 'job-000001', epoch: 3, n: 2});
  for (const s of ['', 'job', 'job.1', 'job.1.0', 'job.01.1', 'job.1.01', 'job.1.1.1', '.1.1', 'job.1.1 ', 'job.-1.1', 'j b.1.1', 'job.1.1\n', null, 5, {}]) assert.equal(parseAttempt(s), null, String(s));
  assert.throws(() => attemptId('a.b', 1, 1), TypeError);
  assert.throws(() => attemptId('a', 1, 0), TypeError);
});

test('register: a good message is copied, repeated names are merged, null means absent', () => {
  const body = registration({models: ['m', 'm', 'my model (q4).gguf'], holding: [ID, ID], rates: null, replaces: B}), m = check.register(body);
  assert.deepEqual(m, {workerId: 'w1', incarnation: A, places: 2, models: ['m', 'my model (q4).gguf'], kind: 'synthetic', backend: {id: 'w1', places: 2}, ready: true, holding: [ID], replaces: B});
  assert.notEqual(m.backend, body.backend);
  assert.deepEqual(check.register(registration({rates: {inputRate: 5, outputRate: 2.5}})).rates, {inputRate: 5, outputRate: 2.5});
});

test('register: missing and unknown fields, wrong types, lengths and counts are refused', () => {
  for (const k of Object.keys(registration())) refused(check.register, without(registration(), k), 'without ' + k);
  const wrong = {workerId: ['', 'W1', 'a b', 'a'.repeat(33), 5, null], incarnation: ['a'.repeat(31), 'A'.repeat(32), 'g'.repeat(32), null], replaces: ['x', 7, A],
    places: [-1, 1.5, '2', LIMITS.places + 1, null], models: ['m', [''], [5], ['a\nb'], ['a'.repeat(201)], Array.from({length: LIMITS.models + 1}, (_, i) => 'm' + i)],
    kind: ['gpu', null, 'toString'], backend: [null, 'x', [], {id: 'x'}, {places: 1}, {id: 'x', places: 0}, {id: 'x', places: 1, more: 1}], ready: [1, 'true', null],
    rates: [5, [], {inputRate: 0}, {inputRate: '5'}, {inputRate: NaN}, {speed: 1}], holding: [null, 'x', ['x'], [5], Array.from({length: LIMITS.holding + 1}, (_, i) => `j.1.${i + 1}`)]};
  for (const [k, values] of Object.entries(wrong)) for (const v of values) refused(check.register, registration({[k]: v}), `${k}: ${JSON.stringify(v)?.slice(0, 60)}`);
  refused(check.register, registration({extra: 1}), 'unknown field');
  refused(check.register, JSON.parse(JSON.stringify(registration()).replace('{', '{"__proto__":{},')), '__proto__');
  for (const body of [null, undefined, [], 'x', 5]) refused(check.register, body, String(body));
});

test('heartbeat: a speed that was never measured may be missing or null, everything else is strict', () => {
  const m = check.heartbeat(heartbeat());
  assert.deepEqual(m.stats, {active: 0, done: 0, failed: 0, rssMB: 50});
  assert.equal(check.heartbeat(heartbeat({places: 0})).places, 0, 'a worker may have no room at all');
  for (const k of Object.keys(heartbeat())) refused(check.heartbeat, without(heartbeat(), k), 'without ' + k);
  const wrong = {session: ['', null, 5], n: [0, -1, 1.5, '1'], ready: ['yes'], places: [-1, 65], holding: [['?'], {}], draining: [0], seen: [-1, null, 0.5],
    stats: [null, {}, {active: 0, done: 0}, {active: -1, done: 0, failed: 0}, {active: 0, done: 0, failed: 0, inputRate: -1}, {active: 0, done: 0, failed: 0, cpu: 1}]};
  for (const [k, values] of Object.entries(wrong)) for (const v of values) refused(check.heartbeat, heartbeat({[k]: v}), `${k}: ${JSON.stringify(v)}`);
});

test('events: every type of the contract is accepted with its own fields and no others', () => {
  const good = [{type: 'accepted'}, {type: 'rejected', reason: 'full'}, {type: 'headers'}, {type: 'progress', processed: 5, total: 10}, {type: 'text', text: 'hi'}, {type: 'text', text: ' ', tokens: 3},
    {type: 'usage', promptTokens: 5, outputTokens: 2, evalMs: 1.5, finishReason: 'stop'}, {type: 'usage'}, {type: 'done'}, {type: 'failed', code: 'upstream_http_500', retryable: true}, {type: 'cancelled'}];
  const events = good.map((e, i) => ({attempt: ID, seq: i + 1, ...e}));
  assert.deepEqual(check.events({session: A, events}), {session: A, events});
  assert.deepEqual(new Set(good.map(e => e.type).filter(t => FINAL.includes(t))), new Set(FINAL));
  for (const more of [{type: 'finished'}, {type: 'constructor'}, {type: undefined}, {seq: 0}, {seq: '1'}, {attempt: 'x'}, {reason: 'full'}, {type: 'rejected'}, {type: 'rejected', reason: 'tired'},
    {type: 'progress', processed: 1}, {type: 'progress', processed: -1, total: 1}, {type: 'text'}, {type: 'text', text: 5}, {type: 'text', text: 'x', tokens: 1.5}, {type: 'usage', cost: 1},
    {type: 'failed', code: 'x'}, {type: 'failed', retryable: true}, {type: 'failed', code: 'two words', retryable: true}, {type: 'failed', code: 'x', retryable: 1}, {type: 'done', text: 'x'}])
    refused(check.events, event(more), JSON.stringify(more));
});

test('events: at most 64 in one message, and a text counts in bytes', () => {
  const many = n => ({session: A, events: Array.from({length: n}, (_, i) => ({attempt: ID, seq: i + 1, type: 'headers'}))});
  assert.equal(check.events(many(64)).events.length, 64);
  refused(check.events, many(65), '65 events');
  check.events(event({type: 'text', text: 'x'.repeat(LIMITS.textBytes)}));
  refused(check.events, event({type: 'text', text: 'x'.repeat(LIMITS.textBytes + 1)}), 'too long');
  refused(check.events, event({type: 'text', text: '\u20ac'.repeat(LIMITS.textBytes / 2)}), 'three bytes each');
});

test('leave and commands', () => {
  assert.deepEqual(check.leave({session: A}), {session: A});
  refused(check.leave, {}, 'no session'); refused(check.leave, {session: A, why: 'x'}, 'unknown field');
  const job = {prompt: 'hello', model: 'm', maxTokens: 5, planKey: 'p1', generation: {temperature: 0, seed: 1, stop: ['x']}, predictedOutput: 12.5, timeoutMs: 30000};
  assert.deepEqual(check.command(start(job)), start(job));
  assert.deepEqual(check.command(start({model: null, maxTokens: null, generation: {temperature: null, seed: null, stop: null}})).job, {id: 'job-000001', inputTokens: 10, generation: {}});
  for (const m of [{c: 2, type: 'cancel', attempt: ID}, {c: 3, type: 'drain'}, {c: 4, type: 'resume'}, {type: 'ping'}]) assert.deepEqual(check.command(m), m);
  for (const m of [{type: 'drain'}, {c: 0, type: 'drain'}, {c: 1, type: 'cancel'}, {c: 1, type: 'ping'}, {c: 1, type: 'stop'}, {c: 1, type: 'start', attempt: ID}, start({id: 'job-000002'}), start({inputTokens: -1}), start({tenant: 'x'})])
    refused(check.command, m, JSON.stringify(m));
});

test('an error names the field and never repeats what was in it', () => {
  const secret = 'my private prompt';
  for (const fn of [() => check.register(registration({workerId: secret})), () => check.events(event({type: 'failed', code: secret, retryable: true})), () => check.register(registration({[secret]: 1})),
    () => check.command(start({inputTokens: secret}))]) assert.throws(fn, e => !e.message.includes('private'));
  assert.throws(() => check.events(event({type: 'text', text: 5})), /events\[0\]\.text/);
});

test('each code has its HTTP status', () => {
  assert.equal(refuse('session_ended', 'x').status, 410);
  assert.equal(refuse('id_in_use', 'x').status, 409);
  assert.equal(refuse('wrong_version', 'x').status, 426);
  for (const s of Object.values(CODES)) assert.ok(s >= 400 && s < 600);
});

test('the token must be there and must be the whole token', () => {
  assert.equal(authorized('Bearer secret-token', 'secret-token'), true);
  for (const h of [undefined, null, '', 'Bearer', 'Bearer ', 'secret-token', 'bearer secret-token', 'Bearer secret-toke', 'Bearer secret-token2', 'Bearer  secret-token', ['Bearer secret-token']]) assert.equal(authorized(h, 'secret-token'), false, String(h));
  assert.equal(authorized('Bearer ', ''), false, 'an empty token opens nothing');
  assert.equal(authorized('Bearer undefined', undefined), false);
});
