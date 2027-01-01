// The pages Worker fleet and Failure lab: what they say about events, lanes, waiting requests and experiments. Only pure functions and the
// fixture's invented coordinator on a made up clock. No browser, no process and no network, so the drawing itself is not tested here.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {describeEvent, attemptNo, attemptJob, lossText, isLoss} from '../web/app/lib/events.mjs';
import {createLog, lanes, pieces, outcome, tripText, troubled, waiting, waitingGroups, capacity, capacityText, groups, placesOf, choiceText, workerMark, workerTone,
  judgeLoss, judgeRestart, promise, verdict, expectation, judgeAction, reading, READINGS, readingSize, STRATEGIES, TONES, WAITS} from '../web/app/lib/fleet.mjs';
import {errorText} from '../web/app/lib/requests.mjs';
import {createAnswers} from '../web/app/lib/answers.mjs';
import {createFixture} from '../testing/fleet-fixture.mjs';

const TIMES = {heartbeatMs: 1000, suspectMs: 2500, selfStopMs: 5000, leaseMs: 6000}, source = name => readFile(new URL('../' + name, import.meta.url), 'utf8');
// Everything a visitor reads: plain words, no codes, no long dashes, no shouting.
const plain = text => { assert.equal(typeof text, 'string'); assert.doesNotMatch(text, /undefined|null|NaN|Infinity|\[object|_|\u2014|!|\bw\d/, text); return text; };
const worker = (id, more = {}) => ({workerId: id, state: 'ready', kind: 'synthetic', places: 1, active: 0, models: ['m'], backend: {id: 'own-' + id, places: 1}, lost: 0, done: 0, failed: 0, speed: {inputRate: 4000, outputRate: 30}, ...more});
const fleetOf = (workers, more = {}) => ({mode: 'fleet', workers, backends: [], ...more});

// A record whose page clock runs 1000 ms ahead of the coordinator's.
function record() {
  const log = createLog(); let seq = 0; log.setTimes(TIMES); log.see({now: 0, lastSeq: 0, jobs: []}, 1000);
  return {log, ev: (type, t, data = {}) => log.fold({seq: ++seq, type, t, ...data}), job: id => log.job(id)};
}
const WHY = {strategy: 'least_work', considered: 2, excluded: {}, values: {w1: 900, w2: 1400}};
const assigned = (x, t, id, n, worker) => x.ev('assigned', t, {id, attempt: `${id}.1.${n}`, worker, why: WHY});
const lost = (x, t, id, n, worker, why, next = 'requeued', because = 'no_output_yet') => x.ev('attempt_lost', t, {id, attempt: `${id}.1.${n}`, worker, why, next, because});
function lossBeforeText(x = record()) {
  x.ev('arrival', 0, {id: 'job-000001', inputTokens: 9000}); assigned(x, 100, 'job-000001', 1, 'w1');
  x.ev('fleet_worker', 3000, {worker: 'w1', from: 'ready', to: 'suspect', reason: 'no_contact'}); x.ev('fleet_worker', 6500, {worker: 'w1', from: 'suspect', to: 'unreachable', reason: 'lease_expired'});
  lost(x, 6500, 'job-000001', 1, 'w1', 'lease_expired'); x.ev('retry', 6500, {id: 'job-000001', attempt: 1, delayMs: 200, error: 'lease_expired'});
  return x;
}
function takeover(x = lossBeforeText()) { assigned(x, 6800, 'job-000001', 2, 'w2'); x.ev('first_text', 8000, {id: 'job-000001'}); x.ev('completion', 9000, {id: 'job-000001'}); return x; }
function lossAfterText(x = record()) {
  x.ev('arrival', 0, {id: 'job-000002', inputTokens: 300}); assigned(x, 50, 'job-000002', 1, 'w2'); x.ev('first_text', 500, {id: 'job-000002'});
  x.ev('fleet_worker', 6900, {worker: 'w2', from: 'suspect', to: 'unreachable', reason: 'lease_expired'});
  lost(x, 6900, 'job-000002', 1, 'w2', 'lease_expired', 'failed', 'interrupted_after_output'); x.ev('job_error', 6900, {id: 'job-000002', error: 'interrupted_after_output'});
  return x;
}

/* ---------- events in words ---------- */

const LOSSES = ['lease_expired', 'worker_replaced', 'worker_left', 'not_held', 'start_unconfirmed', 'worker_stopped', 'coordinator_restarted'], REFUSALS = ['rejected_full', 'rejected_draining', 'rejected_not_ready', 'rejected_model'];
test('the names of attempts are read', () => {
  assert.equal(attemptNo('job-000001.3.2'), 2); assert.equal(attemptNo(4), 4); assert.equal(attemptNo(null), null); assert.equal(attemptNo('odd'), null); assert.equal(attemptNo(undefined), null);
  assert.equal(attemptJob('job-000001.3.2'), 'job-000001'); assert.equal(attemptJob(4), null);
});
test('every event of a fleet is told in plain words', () => {
  const states = ['ready', 'busy', 'draining', 'unhealthy', 'suspect', 'unreachable', 'left'], events = [];
  for (const from of [null, ...states]) for (const to of states) for (const reason of [null, 'lease_expired', 'no_contact', 'not_ready', 'no_command_stream', 'breaker_open', 'registered', 'left']) events.push({type: 'fleet_worker', worker: 'w2', from, to, reason});
  for (const why of [...LOSSES, ...REFUSALS, 'rejected_other', 'worker_crash', 'upstream_unreachable', 'new_code']) for (const [next, because] of [['requeued', 'no_output_yet'], ['failed', 'interrupted_after_output'], ['failed', 'attempts_exhausted'], ['failed', null]]) events.push({type: 'attempt_lost', id: 'job-000001', attempt: 'job-000001.1.1', worker: 'w2', why, next, because});
  for (const as of ['queued', 'resubmit_required', 'interrupted_after_output', 'attempts_exhausted']) events.push({type: 'recovered', id: 'job-000001', as});
  events.push({type: 'assigned', id: 'job-000001', attempt: 'job-000001.1.1', worker: 'w2', why: WHY}, {type: 'stale', attempt: 'job-000001.1.1', worker: 'w2', message: 'text'}, {type: 'coordinator_paused', ms: 3100}, {type: 'attempt_lost', id: 'job-000001', attempt: null, worker: null, why: 'lease_expired', next: 'requeued', because: 'no_output_yet'});
  for (const times of [null, TIMES]) for (const e of events) plain(describeEvent(e, {times, name: () => 'No. 1'}).text);
});
test('the reasons the server gives are the ones the page knows', async () => {
  const server = (await Promise.all(['fleet/registry.js', 'fleet/fleet.js', 'fleet/store.js'].map(source))).join('\n');
  for (const code of LOSSES) { assert(server.includes(`'${code}'`), `${code} is not in the server any more`); assert(isLoss(code), code); assert.doesNotMatch(lossText(code, 'w2', TIMES), /reason given/, code); }
  for (const code of REFUSALS) { assert(!isLoss(code), code); assert.match(lossText(code, 'w2', TIMES), /^Worker 2 did not accept the request, because /); }
  assert.equal(lossText('lease_expired', 'w2', TIMES), 'Worker 2 has been silent for 6 seconds.'); for (const code of LOSSES.slice(1)) assert.doesNotMatch(lossText(code, 'w2', TIMES), /silent/, code);
});
test('a loss says what follows, and why a request is not started again', () => {
  const say = (next, because) => describeEvent({type: 'attempt_lost', id: 'x', attempt: 'x.1.1', worker: 'w2', why: 'lease_expired', next, because}, {name: () => 'No. 1', times: TIMES});
  const again = say('requeued', 'no_output_yet'), shown = say('failed', 'interrupted_after_output'), used = say('failed', 'attempts_exhausted');
  assert.equal(again.text, 'Worker 2 has been silent for 6 seconds. Request No. 1 had shown no text, so it may run again.'); assert.equal(again.bad, false);
  assert.match(shown.text, /already shown text, so it is not started again/); assert.equal(shown.bad, true); assert.match(used.text, /used all its attempts/);
});
test('a worker that failed or refused but is still there is not called lost', () => {
  const x = record(); assigned(x, 0, 'a', 1, 'w1'); lost(x, 100, 'a', 1, 'w1', 'worker_crash'); assigned(x, 200, 'a', 2, 'w2'); lost(x, 210, 'a', 2, 'w2', 'rejected_full');
  assert.deepEqual(x.job('a').attempts.map(a => a.end), ['failed', 'failed']); const text = plain(tripText(x.job('a'), 1300, TIMES)); assert.doesNotMatch(text, /lost/); assert.match(text, /Worker 2 did not accept the request, because it has no free place/);
});
test('one loss is told once, not again as a retry or an error', () => {
  for (const x of [lossBeforeText(), lossAfterText()]) { assert.equal(x.log.story[0].type, 'attempt_lost'); assert.equal(x.log.story.filter(e => ['retry', 'job_error'].includes(e.type)).length, 0); }
});
test('a text stream that ends because the coordinator stops is opened again', () => {
  const made = [], ended = [], a = createAnswers({onEnd: id => ended.push(id), open: id => { const on = {}; made.push({id, send: (t, d) => on[t]({data: JSON.stringify(d)})}); return {addEventListener(t, f) { on[t] = f; }, close() {}}; }});
  a.want(['a']); made[0].send('end', {state: 'open', error: 'coordinator_stopped'}); assert.equal(a.get('a').end, null); assert.deepEqual(ended, []); assert(!a.isOpen('a')); assert(a.get('a').retryAt > 0);
  a.get('a').retryAt = 0; a.want(['a']); assert.equal(made.length, 2); made[1].send('end', {state: 'done'}); assert.deepEqual(ended, ['a']);
  for (const code of ['coordinator_stopped', 'store_unavailable']) assert.doesNotMatch(plain(errorText(code)), /with the error/);
});

/* ---------- lanes ---------- */

test('a lost attempt breaks off and the next one goes on with another worker', () => {
  const r = takeover().job('job-000001'), parts = pieces(r, 12000);
  assert.deepEqual(r.attempts.map(a => [a.worker, a.n, a.end]), [['w1', 1, 'lost'], ['w2', 2, 'done']]);
  assert.deepEqual(parts.map(p => [p.kind, p.worker ?? null, p.cut ?? null, p.from, p.to]), [['wait', null, null, 1000, 1100], ['run', 'w1', 'lost', 1100, 7500], ['wait', null, null, 7500, 7800], ['run', 'w2', null, 7800, 9000], ['write', 'w2', null, 9000, 10000]]);
  assert.equal(outcome(r), 'finished'); assert(troubled(r)); assert.match(plain(tripText(r, 12000, TIMES)), /^Worker 1 had it for .* lost before it had shown any text\. .*Worker 2 took over and finished in /);
});
test('a request that had shown text ends there, and the row says why', () => {
  const r = lossAfterText().job('job-000002'), last = pieces(r, 12000).at(-1);
  assert.equal(r.attempts.length, 1); assert.deepEqual([last.kind, last.cut], ['write', 'lost']); assert.equal(r.error, 'interrupted_after_output'); assert(plain(tripText(r, 12000, TIMES)).endsWith(errorText('interrupted_after_output')));
});
test('pieces follow each other and never overlap', () => {
  for (const r of [takeover().job('job-000001'), lossAfterText().job('job-000002'), lossBeforeText().job('job-000001')]) { const p = pieces(r, 9000); p.forEach((x, i) => { assert(x.to >= x.from); if (i) assert(x.from >= p[i - 1].to); }); assert.equal(new Set(p.map(x => x.key)).size, p.length); }
});
test('the filters keep the right rows, and the lists are bounded', () => {
  const x = takeover(); lossAfterText(x); const ids = f => lanes(x.log, 12000, f).rows.map(r => r.rec.id);
  assert.deepEqual(ids({}).sort(), ['job-000001', 'job-000002']); assert.deepEqual(ids({worker: 'w1'}), ['job-000001']); assert.deepEqual(ids({id: 'job-000002'}), ['job-000002']); assert.deepEqual(ids({worker: 'w9'}), []);
  for (let i = 10; i < 400; i++) { x.ev('arrival', 10000 + i, {id: 'job-' + i, inputTokens: 1}); x.ev('completion', 10000 + i, {id: 'job-' + i}); }
  assert(x.log.jobs.size <= 150); assert(x.log.story.length <= 400); const v = lanes(x.log, 12000, {limit: 16}); assert.equal(v.rows.length, 16); assert(v.more > 0);
});
test('after a restart of the coordinator nothing is invented', () => {
  const x = record(); x.ev('arrival', 0, {id: 'a', inputTokens: 10}); assigned(x, 10, 'a', 1, 'w1'); x.ev('arrival', 20, {id: 'b', inputTokens: 10}); x.ev('arrival', 5000, {id: 'c', inputTokens: 10});
  x.log.away(6100); x.log.see({now: 50, lastSeq: 1, jobs: [{id: 'a', state: 'queued', inputTokens: 10, arrivedAt: -6000, attempts: 1, assignment: null}]}, 7000);
  const a = x.job('a'), b = x.job('b'); assert.deepEqual([a.attempts[0].end, a.attempts[0].to, a.state], ['lost', 6100, 'queued']); assert.equal(outcome(b), 'not known');
  assert.deepEqual(x.log.gaps.map(g => [g.kind, g.from, g.to]), [['restart', 6100, 7000]]); assert(x.log.unknown().includes('b')); plain(tripText(a, 8000, TIMES)); plain(tripText(b, 8000, TIMES));
  x.log.answer('b', {id: 'b', state: 'failed', error: 'resubmit_required'}, 7100); assert.match(tripText(b, 8000), /Send it again/);
  for (let i = 0; i < 3; i++) x.log.answer('c', null, 7200); assert.equal(x.job('c').state, 'unknown'); assert(!x.log.unknown().includes('c'), 'nobody is asked for ever');
});
test('a snapshot repairs missed events, and the page admits that it missed them', () => {
  const x = record(); x.ev('arrival', 0, {id: 'a', inputTokens: 10}); assigned(x, 10, 'a', 1, 'w1');
  x.log.see({now: 4000, lastSeq: 9, jobs: [{id: 'a', state: 'running', inputTokens: 10, arrivedAt: 0, dispatchedAt: 3000, attempts: 2, assignment: {worker: 'w2', attempt: 'a.1.2', why: WHY}}]}, 5000);
  const r = x.job('a'); assert.deepEqual(r.attempts.map(a => [a.worker, a.end]), [['w1', 'gone'], ['w2', null]]); assert(r.partial); assert.match(plain(tripText(r, 5000, TIMES)), /did not see why/);
});
test('a snapshot older than the last event changes nothing', () => {
  const x = takeover(); x.log.see({now: 8900, lastSeq: 1, jobs: [{id: 'job-000001', state: 'queued', arrivedAt: 0, attempts: 1}]}, 9900); assert.equal(x.job('job-000001').state, 'done');
});

/* ---------- who has room, why a request waits ---------- */

test('free places respect a shared model server and count only processes that are ready', () => {
  const s = {id: 's', places: 2}, shared = {...s, active: 1, held: 1}, f = fleetOf([worker('w1', {places: 2, active: 1, backend: s}), worker('w2', {places: 2, backend: s}), worker('w3', {state: 'suspect'}), worker('w4', {state: 'unreachable'})], {backends: [shared]}), c = capacity(f);
  assert.deepEqual([c.connected, c.ready, c.free, c.lost], [3, 2, 0, 1]); assert.match(capacityText(c), /model server behind them is full/); assert.equal(placesOf(f).length, 5);
  assert.equal(capacity({...f, backends: [{...shared, held: 0}]}).free, 1); assert.equal(capacity(fleetOf([worker('w1', {places: 3})], {backends: [{id: 'own-w1', places: null}]})).free, 3); assert.equal(capacity({...f, free: 2}).free, 2, 'the coordinator counts itself');
  const g = groups(f).find(x => x.shared); assert.equal(g.title, '2 processes, 1 shared stand-in, no model'); assert.match(g.note, /do not make it faster/);
  assert.equal(groups(fleetOf([worker('w1', {kind: 'llama', backend: s}), worker('w2', {kind: 'llama', backend: s})]))[0].title, '2 processes, 1 model server'); Object.values(WAITS).flat().forEach(plain);
});
test('the reason for waiting comes from the coordinator first, then from the state', () => {
  const room = fleetOf([worker('w1')]), full = fleetOf([worker('w1', {state: 'busy', active: 1})]), code = (waitingFor, f, ...more) => waiting({waitingFor}, f, ...more).code;
  for (const r of ['no_worker', 'no_worker_for_model', 'workers_for_model_busy', 'backend_full', 'retry', 'previous_attempt']) assert.equal(code(r, room), r);
  assert.equal(code('workers_for_model_busy', full), 'all_busy'); assert.equal(code(null, full), 'all_busy'); assert.equal(code(null, room), 'next'); assert.equal(code(null, fleetOf([])), 'no_worker'); assert.equal(code(null, room, {retryAt: 50}, 10), 'retry'); assert.equal(code('constructor', null), 'unknown');
  assert.deepEqual(waitingGroups([{id: 'a', waitingFor: 'retry'}, {id: 'b', waitingFor: null}, {id: 'c', waitingFor: null}], full).map(g => [g.code, g.ids.length]), [['all_busy', 2], ['retry', 1]]);
});
test('the choice of a worker is explained from the values the router used', () => {
  const excluded = {busy: 1, suspect: 1, model: 2, backend_full: 1, avoided: 1}, t = choiceText({...WHY, excluded}, 'w1'); assert.equal(t.lead, 'Worker 1 was expected to finish this request first.'); assert.match(t.more.join(' '), /worker 1 900 ms, worker 2 1\.40 s/);
  assert.match(choiceText({...WHY, considered: 1}, 'w1').lead, /nothing to choose/); assert.match(choiceText(null, 'w1').lead, /gave no reason/);
  for (const strategy of [...Object.keys(STRATEGIES), 'something_new']) { const c = choiceText({...WHY, strategy, excluded, values: {w1: .5, w2: 1}}, 'w1'); [c.lead, ...c.more].forEach(plain); }
});

/* ---------- experiments: expected against seen ---------- */

const results = rows => rows.map(r => r.ok), readable = rows => rows.forEach(r => [r.what, r.expected, r.got].forEach(plain));
test('a loss before text is judged by what happened, also when it differs', () => {
  const opts = {shown: false, leaseMs: 6000, killedAt: 2000}, good = judgeLoss(takeover().job('job-000001'), 'w1', opts), open = judgeLoss(lossBeforeText().job('job-000001'), 'w1', opts), other = judgeLoss(lossAfterText().job('job-000002'), 'w2', opts), none = judgeLoss(null, 'w1', opts);
  assert.deepEqual(results(good), [true, true, true, true]); assert.deepEqual(results(open), [true, true, null, null]); assert.deepEqual(results(none), [null, null, null, null]); assert(!results(judgeLoss(null, 'w1', {...opts, over: true})).includes(true));
  assert.deepEqual(results(other), [true, false, false, false]); assert.match(verdict(other).text, /^3 of 4 results differ/); assert.equal(verdict(good).ok, true); assert.equal(verdict(open).ok, null); [good, open, other, none].forEach(readable);
});
test('a loss after text must not lead to another attempt', () => {
  const opts = {shown: true, leaseMs: 6000, killedAt: 1600}, rows = judgeLoss(lossAfterText().job('job-000002'), 'w2', opts); assert.deepEqual(results(rows), [true, true, true, true]); readable(rows);
  assert.equal(judgeLoss(takeover().job('job-000001'), 'w1', opts)[2].ok, false);
});
test('a restart is judged request by request', () => {
  const before = new Map([['a', {state: 'queued', text: false, secret: false}], ['b', {state: 'queued', text: false, secret: true}], ['c', {state: 'streaming', text: true, secret: false}], ['d', {state: 'done', text: true, secret: false}]]);
  assert.deepEqual([...before.values()].map(b => promise(b).kind), ['back', 'resend', 'broken', 'over']);
  const good = new Map([['a', {state: 'done'}], ['b', {state: 'failed', error: 'resubmit_required'}], ['c', {state: 'failed', error: 'interrupted_after_output'}], ['d', {state: 'done'}]]);
  assert.equal(verdict(judgeRestart(before, good, {epochs: [1, 2], awayMs: 900, over: true})).ok, true); assert.equal(verdict(judgeRestart(before, new Map(), {epochs: [1, 1]})).ok, null);
  const bad = judgeRestart(before, new Map([...good, ['a', null], ['c', {state: 'done'}]]), {epochs: [1, 2], over: true}); assert.equal(verdict(bad).ok, false); assert.match(bad.map(r => r.got).join(' '), /is not known any more/); readable(bad);
  assert.equal(judgeRestart(before, new Map(), {epochs: [1, 1], over: true})[0].got, 'it did not come back');
});
test('every control says what to expect, and the answer compares it with what was reported', () => {
  const exp = (a, holdMs = {isolate: 8000, freeze: 10000}[a] ?? 0) => expectation(a, {workerId: a === 'add' ? null : 'w2', times: TIMES, holdMs}), ok = (e, seen, t) => judgeAction(e, seen, t).ok;
  for (const a of ['add', 'drain', 'resume', 'slow', 'fast', 'isolate', 'freeze', 'kill', 'restart']) { plain(exp(a).words); assert(exp(a).withinMs > 0); assert.equal(ok(exp(a), [], 0), null, a); } assert.equal(expectation('unknown'), null);
  const gone = [{from: 'ready', to: 'suspect', ms: 2500}, {from: 'suspect', to: 'unreachable', ms: 6000}], back = [...gone, {from: 'unreachable', to: 'ready', ms: 8100}], short = exp('isolate', 3800);
  assert.equal(ok(exp('kill'), gone, 6000), true); assert.equal(ok(exp('kill'), [], 60000), false); assert.equal(ok(exp('isolate'), gone, 7000), null); assert.equal(ok(exp('isolate'), back, 8200), true); assert.equal(ok(exp('isolate'), gone, 60000), false);
  assert.equal(ok(short, gone, 6100), false); assert.equal(ok(short, gone.slice(0, 1), 9000), true); assert.equal(ok(exp('slow'), [], 3100), true); assert.equal(ok(exp('restart'), [{from: null, to: 'ready', ms: 700, fresh: true}], 800), true);
  for (const [seen, t] of [[gone, 6000], [[], 60000], [[], 10]]) plain(judgeAction(exp('kill'), seen, t).text);
});
test('readings are real numbers, and no answer is not a zero', () => {
  const none = reading(null, null); for (const [k, label] of READINGS) { assert.equal(none[k], null, k); plain(label); }
  const r = reading(fleetOf([worker('w1', {lost: 2})], {epoch: 4}), {queued: [1, 2], running: [1], totals: {done: 5, failed: 1}}); assert.deepEqual([r.connected, r.waiting, r.running, r.done, r.failed, r.lost, r.epoch], [1, 2, 1, 5, 1, 2, 4]);
});
test('the long request of an experiment fits the time limit on the slowest worker', () => {
  const f = fleetOf([worker('w1'), worker('w2', {speed: {inputRate: 1000, outputRate: 9}})]), n = readingSize(f, 12000, {timeoutMs: 30000}); assert(n >= 100 && n <= 24000); assert.equal(readingSize(f, 1e9, {timeoutMs: 1e9, max: 5000}), 5000); assert(readingSize(null, 8000) > 0);
});

/* ---------- colours, and the whole way with the fixture ---------- */

test('the colours of the workers can be read in both themes', async () => {
  const css = await source('web/app/styles.css'), values = name => [...css.matchAll(new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, 'g'))].map(m => m[1]), paper = values('paper'); assert(paper.length >= 2);
  const light = hex => { const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4); return .2126 * r + .7152 * g + .0722 * b; }, contrast = (a, b) => { const [x, y] = [light(a), light(b)].sort((p, q) => q - p); return (x + .05) / (y + .05); };
  for (let i = 1; i <= TONES; i++) { const c = values('who-' + i); assert.equal(c.length, paper.length, `--who-${i} in every theme`); c.forEach((v, k) => assert(contrast(v, paper[k]) >= 4.5, `--who-${i}: ${contrast(v, paper[k]).toFixed(2)}`)); }
  assert.equal(workerMark('w12'), '12'); assert.equal(workerMark('gpu-box-3'), 'G3'); for (const id of ['w1', 'w7', 'w0', 'odd name', '']) assert(workerTone(id) >= 0 && workerTone(id) < TONES);
});
test('the scripted sequence of the fixture can be followed from beginning to end', () => {
  let t = 0, leave = null, lives = 0, rescued = 0; const fix = createFixture({mode: 'script', now: () => t}), log = createLog(), errors = new Set();
  const join = () => { lives++; log.see(fix.state(), t); leave = fix.join((type, e) => { if (type === null) { leave = null; log.away(t); } else log.fold(e); }); };
  log.setTimes(fix.fleet().times); join();
  for (; t < 60000; t += 50) {
    fix.step(); if (!leave && !fix.away) join(); if (!fix.away && t % 500 === 0) log.see(fix.state(), t); for (const id of log.unknown()) log.answer(id, fix.job(id), t);
    for (const r of log.jobs.values()) { if (r.attempts.some(a => a.end === 'lost') && r.attempts.at(-1).end === 'done') rescued++; if (r.error) errors.add(r.error); for (const p of pieces(r, t)) assert(p.to >= p.from); plain(tripText(r, t, TIMES)); }
  }
  assert.equal(lives, 2); assert(rescued > 0); assert(errors.has('interrupted_after_output')); assert(errors.has('resubmit_required')); assert(log.gaps.some(g => g.kind === 'restart'));
  for (const e of log.story) plain(e.text); assert([...log.jobs.values()].every(r => r.end !== null));
});

test('the slowest worker can read and write the request of an experiment within the time limit, also as the one that takes over', () => {
  const speeds = [[2000, 16], [1000, 8.2], [1220, 8.2], [400, 3.3]];
  for (const [inputRate, outputRate] of speeds) {
    const f = fleetOf([worker('w1', {speed: {inputRate: 2000, outputRate: 16}}), worker('w2', {speed: {inputRate, outputRate}})]), n = readingSize(f, 12000, {timeoutMs: 30000});
    assert(n / inputRate + 60 / outputRate < 30, `${n} tokens at ${inputRate} and ${outputRate} per second`);
  }
});

test('reconcile gives every row its own node when the key is the position', async () => {
  const {reconcile} = await import('../web/app/lib/dom.mjs'), had = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', {value: {activeElement: null}, configurable: true});
  try {
    const parent = {children: [], get firstChild() { return this.children[0] ?? null; }, contains: () => false,
      insertBefore(n, at) { this.children = this.children.filter(x => x !== n); this.children.splice(at ? this.children.indexOf(at) : this.children.length, 0, n); n.parentNode = this; }};
    const make = () => ({dataset: {}, text: '', get nextSibling() { return parent.children[parent.children.indexOf(this) + 1] ?? null; }, remove() { parent.children = parent.children.filter(x => x !== this); }});
    const paint = list => { reconcile(parent, list, (x, i) => i, make, (n, x) => { n.text = x; }); return parent.children.map(n => n.text); };
    assert.deepEqual(paint(['a', 'b', 'c']), ['a', 'b', 'c']); assert.deepEqual(paint(['a', 'x', 'c']), ['a', 'x', 'c']); assert.deepEqual(paint(['z']), ['z']);
  } finally { if (had) Object.defineProperty(globalThis, 'document', had); else delete globalThis.document; }
});
