// Structural checks on the browser application. They catch what a page would only reveal when a visitor opens it:
// a missing module, a policy violation, a colour pair nobody can read.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import * as f from '../web/app/lib/format.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), app = path.join(root, 'web/app');
const walk = d => fs.readdirSync(d, {withFileTypes: true}).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
const files = walk(app), text = p => fs.readFileSync(p, 'utf8'), rel = p => path.relative(root, p);
const scripts = files.filter(p => p.endsWith('.mjs')), sheets = files.filter(p => p.endsWith('.css'));
const MOUNTS = {'/lib/scheduler/': 'scheduler/', '/lib/sim/': 'sim/', '/lib/advisor/': 'advisor/', '/lib/ml/': 'ml/', '/app/': 'web/app/'};

test('every module the app imports exists', () => {
  for (const p of scripts) for (const m of text(p).matchAll(/(?:from\s*|import\s*\(?\s*)['"]([^'"`$]+)['"]/g)) {
    const mount = Object.keys(MOUNTS).find(k => m[1].startsWith(k));
    const target = mount ? path.join(root, MOUNTS[mount], m[1].slice(mount.length)) : path.resolve(path.dirname(p), m[1]);
    assert.ok(fs.existsSync(target), `${rel(p)} imports ${m[1]}, which does not exist`);
  }
});
test('every page in the navigation has a view that can be mounted', () => {
  for (const [, id] of text(path.join(app, 'main.mjs')).matchAll(/\['(\w+)', '[^']+'\]/g)) {
    assert.match(text(path.join(app, 'views', id + '.mjs')), /export default\s*\{[^]*mount\s*[(:]/, id);
    assert.ok(fs.existsSync(path.join(app, 'views', id + '.css')), id + '.css');
    assert.doesNotMatch(text(path.join(app, 'views', id + '.mjs')), /Under construction/, id + ' is still a placeholder');
  }
});
test('the page works under a strict content security policy and loads nothing from elsewhere', () => {
  const html = text(path.join(app, 'index.html'));
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, 'inline script'); assert.doesNotMatch(html, /<style|\sstyle=|\son\w+=/i, 'inline style or handler');
  for (const p of files) assert.doesNotMatch(text(p).replaceAll('http://www.w3.org/', '').replaceAll('http://127.0.0.1', '').replaceAll('http://localhost', ''), /(?:src|href|url|from|import|fetch)\s*[=(]?\s*['"(]?\s*https?:\/\//i, rel(p) + ' loads something external');
});
test('text from a request can never become markup', () => {
  for (const p of scripts) assert.doesNotMatch(text(p), /\.innerHTML|\.outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function\(/, rel(p));
});
test('every colour variable that is used is defined, in both themes where it matters', () => {
  const base = text(path.join(app, 'styles.css')), defined = new Set([...sheets.map(text).join('\n').matchAll(/(--[\w-]+)\s*:/g)].map(m => m[1]));
  for (const p of [...sheets, ...scripts]) for (const [, name] of text(p).matchAll(/var\((--[\w-]+)\s*\)/g)) assert.ok(defined.has(name) || scripts.some(s => text(s).includes(`'${name}'`)), `${rel(p)} uses undefined ${name}`);
  assert.match(base, /\[data-theme="dark"\]/); assert.match(base, /prefers-reduced-motion/);
});
const luminance = hex => { const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4); return .2126 * r + .7152 * g + .0722 * b; };
const contrast = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + .05) / (y + .05); };
test('text colours reach WCAG AA contrast in both themes', () => {
  const css = text(path.join(app, 'styles.css')), read = block => Object.fromEntries([...block.matchAll(/(--[\w-]+):\s*(#[0-9a-f]{6})\b/gi)].map(m => [m[1], m[2]]));
  const light = read(css.slice(css.indexOf(':root {'), css.indexOf(':root[data-theme="dark"]'))), dark = {...light, ...read(css.slice(css.indexOf(':root[data-theme="dark"]'), css.indexOf('*, *::before')))};
  for (const [name, t] of [['light', light], ['dark', dark]]) for (const [fg, bg] of [['--ink', '--paper'], ['--ink-2', '--paper'], ['--ink-3', '--paper'], ['--ink-2', '--paper-2'], ['--ink-3', '--paper-2'], ['--blue', '--paper'], ['--now', '--paper'], ['--good', '--paper'], ['--board-ink', '--board'], ['--board-ink-2', '--board'], ['--board-ink-2', '--board-2'], ['--lamp', '--board'], ['--on-blue', '--blue']])
    assert.ok(contrast(t[fg], t[bg]) >= 4.5, `${name}: ${fg} on ${bg} is ${contrast(t[fg], t[bg]).toFixed(2)}`);
});
test('numbers are formatted the way a person would say them', () => {
  assert.equal(f.ms(840.4), '840 ms'); assert.equal(f.ms(2400), '2.40 s'); assert.equal(f.ms(72000), '1 min 12 s'); assert.equal(f.ms(null), '–'); assert.equal(f.ms(0), '0 ms');
  assert.equal(f.pct(.525), '53%'); assert.equal(f.tokens(1), '1 token'); assert.equal(f.tokens(9000), '9,000 tokens'); assert.equal(f.signed(-3), '−3'); assert.equal(f.signed(0), '0');
});

/* ---------- the real model pages ---------- */

const req = await import('../web/app/lib/requests.mjs'), {createAnswers, streamOrder} = await import('../web/app/lib/answers.mjs'), found = await import('../web/app/lib/measured.mjs');
const finished = {state: 'done', mock: false, arrivedAt: 1000, dispatchedAt: 6100, waitMs: 5100, bypassed: 3, attempts: 1, inputTokens: 1034, sizeSource: 'tokenizer', maxTokens: 96, firstTextMs: 6300, totalMs: 8203, timing: {received: -4, decided: 5099, dispatched: 5100, headers: 5110, reading: 5111, generated: 8200, released: 8204},
  engine: {promptTokens: 1034, cachedTokens: 0, outputTokens: 65, promptEvalMs: 1100, evalMs: 1860, finishReason: 'stop'}};
test('the time of a request is split into parts that add up, and every number names its clock', () => {
  const x = req.explainTime(finished), sum = x.parts.reduce((s, p) => s + p.ms, 0);
  assert.deepEqual(x.parts.map(p => [p.id, p.ms]), [['wait', 5100], ['read', 1200], ['write', 1900], ['close', 3]]); assert.equal(sum, finished.totalMs);
  assert.equal(x.title, 'Why did this take 8.20 s?'); assert.equal(x.lead, 'Most of it was waiting for a turn: 5.10 s of 8.20 s.'); assert.match(x.parts[0].note, /3 later requests went first/);
  assert.match(x.parts[1].note, /Gateway clock.*model server counted 1\.10 s/); assert.match(x.parts[2].note, /65 tokens in 1\.86 s, or 34\.4 per second/);
  assert.ok(Math.abs(x.parts.reduce((s, p) => s + p.share, 0) - 1) < 1e-9);
});
test('requests that ended early are explained without inventing a phase', () => {
  const waiting = {state: 'cancelled', mock: false, arrivedAt: 0, dispatchedAt: null, bypassed: 0, firstTextMs: null, totalMs: 400, timing: {}}, silent = {...finished, state: 'failed', error: 'first_token_timeout', firstTextMs: null, engine: null, timing: {dispatched: 5100}, totalMs: 9000};
  assert.deepEqual(req.timeParts(waiting).parts, [{id: 'wait', ms: 400}]); assert.deepEqual(req.timeParts(silent).parts, [{id: 'wait', ms: 5100}, {id: 'read', ms: 3900}]);
  assert.equal(req.explainTime(silent).parts[1].name, 'At the model, without an answer'); assert.equal(req.phaseText(waiting), 'Cancelled before its turn came');
  assert.equal(req.phaseText({state: 'running', phase: 'sent'}), 'Handed to the model, nothing has come back yet'); assert.equal(req.phaseText({state: 'running', phase: 'reading', progress: {processed: 512, total: 1024}}), 'Reading the prompt, 512 of 1,024 tokens so far');
  const open = req.timeParts({state: 'running', arrivedAt: 100, dispatchedAt: 300, firstTextMs: null, totalMs: null, timing: {dispatched: 200}}, 900); assert.deepEqual(open, {total: 800, parts: [{id: 'wait', ms: 200}, {id: 'read', ms: 600}]});
});
test('every error a request can end with is put into plain words', () => {
  for (const code of ['timeout', 'first_token_timeout', 'stall_timeout', 'upstream_unreachable', 'model_loading', 'context_exceeded', 'prompt_too_long', 'queue_full', 'too_late', 'truncated_stream', 'upstream_read_failed', 'too_many_workers', 'busy', 'upstream_http_500', 'something_new']) { const s = req.errorText(code); assert.match(s, /^[A-Z].*\.$/, code); assert.doesNotMatch(s, /_/, code); }
  assert.match(req.problem({code: 'prompt_too_long', message: 'the prompt has 5012 tokens; with this answer limit the model has room for 3888'}), /5,012 tokens.*room for 3,888/);
  assert.equal(req.shortModel('qwen2.5-1.5b-instruct-q4_k_m'), 'qwen2.5-1.5b');
});
test('answers never use more than three streams, and a stream that is opened again repeats nothing', () => {
  const made = []; let peak = 0; const open = id => { const h = {}, es = {id, open: true, addEventListener(t, f) { h[t] = f; }, close() { es.open = false; }, send(t, d) { h[t]({data: JSON.stringify(d)}); }}; made.push(es); peak = Math.max(peak, made.filter(m => m.open).length); return es; };
  const a = createAnswers({max: 3, open}), jobs = ['a', 'b', 'c', 'd', 'e'].map((id, i) => ({id, state: i < 4 ? 'streaming' : 'queued', dispatchedAt: i < 4 ? 1 : null, startOrder: i})), all = id => Boolean(a.get(id).end);
  a.want(streamOrder(jobs)); assert.deepEqual(made.map(m => m.id), ['a', 'b', 'c'], 'a waiting request needs no stream');
  made[0].send('text', {i: 0, text: 'Hello '}); a.want(streamOrder(jobs, {preferred: 'd'})); assert.ok(a.isOpen('d') && !a.isOpen('c'), 'the one the reader asked for goes first');
  made.find(m => m.id === 'b').send('end', {state: 'done'}); jobs[0].state = 'done'; a.want(streamOrder(jobs, {hasAll: all})); a.want([]); a.want(['a']);
  const last = made.at(-1); last.send('text', {i: 0, text: 'Hello '}); last.send('text', {i: 1, text: 'there'}); last.send('end', {state: 'done'});
  assert.equal(a.get('a').text, 'Hello there'); assert.ok(peak <= 3, 'at most three, was ' + peak);
});
// A report with chosen numbers. `d` is the difference to arrival order as [difference, low, high].
const condition = (means, versus, more = {}) => ({id: 'c', label: 'Busy', load: .9, trials: 6, requestsPerRun: 30, policies: Object.fromEntries(Object.entries(means).map(([n, m], i) => [n, {label: {fifo: 'Arrival order', short: 'Shortest prompt', simple: 'Limit 3'}[n], requests: 180, done: 180, firstMeanMs: m, worstMs: 9000 + 1000 * i, jain: .9 - .1 * i, maxPassed: i * 5, tookMs: 60000}])),
  versusFifo: Object.fromEntries(Object.entries(versus).map(([n, [difference, low, high]]) => [n, {firstMeanMs: {difference, low, high}, longFirstMeanMs: {difference: -difference, low: -high, high: -low}, shortFirstMeanMs: {difference, low, high}, jain: {difference: -.1, low: -.15, high: -.05}, better: 70, worse: 20, same: 90}])), ...more});
test('findings say what the numbers say, also when no rule beats arrival order', () => {
  const good = condition({fifo: 5000, short: 3000}, {short: [-2000, -2500, -1500]}), unsure = condition({fifo: 5000, short: 4800}, {short: [-200, -900, 500]}), bad = condition({fifo: 3000, short: 5000, simple: 4000}, {short: [2000, 1500, 2500], simple: [1000, 500, 1500]}), once = condition({fifo: 5000, short: 3000}, {short: [-2000, null, null]});
  assert.match(found.fastest(good).title, /^Shortest prompt was fastest: the first word came 2\.00 s sooner than in arrival order$/); assert.match(found.chance(good).title, /Shortest prompt was faster than arrival order by more than chance/);
  assert.equal(found.fastest(unsure).title, 'No rule was clearly faster than arrival order'); assert.match(found.chance(unsure).title, /^No\./); assert.match(found.chance(unsure).text[0], /no clear difference/); assert.match(found.gains(unsure, 'short').text[1], /no clear difference/);
  assert.match(found.effect({conditions: [unsure]}, unsure).title, /no clear difference/);
  assert.equal(found.fastest(bad).title, 'Arrival order was the fastest. Every other rule was clearly slower'); assert.match(found.chance(bad).title, /slower by more than chance/); assert.equal(found.fastest(bad).best, 'fifo');
  assert.doesNotMatch(found.fastest(once).title, /was fastest/); assert.match(found.chance(once).title, /cannot tell/);
  assert.equal(found.fairest(good).title, 'Arrival order was the fairest, clearly more even than shortest prompt'); assert.equal(found.sure({low: 0, high: 5}), 'none');
  for (const c of [good, unsure, bad, once]) for (const f of [found.fastest(c), found.fairest(c), found.gains(c, 'short'), found.effect({conditions: [c]}, c), found.machineLimit(c), found.chance(c)]) assert.doesNotMatch([f.title, ...f.text].join(' '), /undefined|NaN|null|\[object|Infinity/);
});
test('the simulator is judged by its order and its error, and the CSV has one row for every rule in every condition', () => {
  const p = {fifo: {measuredFirstMs: 3000, simulatedFirstMs: 2700}, short: {measuredFirstMs: 2000, simulatedFirstMs: 2800}}, sim = (a, b) => found.simulator({conditions: [{id: 'c', policies: p, rankMeasured: a, rankSimulated: b}], errors: {meanAbsoluteMs: 550}});
  assert.match(sim(['short', 'fifo'], ['short', 'fifo']).title, /^Yes/); assert.match(sim(['short', 'fifo'], ['fifo', 'short']).title, /^No\. It named the wrong winner/); assert.equal(found.simulator(null), null);
  const lines = found.policiesCsv({conditions: [condition({fifo: 5000, short: 3000}, {short: [-2000, -2500, -1500]}, {label: 'Busy, "very"'})]}).trim().split('\r\n'); assert.equal(lines.length, 3); assert.match(lines[1], /^c,"Busy, ""very""",0\.9,6,fifo/); assert.match(lines[2], /,-2000,-2500,-1500,/);
});
test('conditions with different rules, a burst without a load and a difference that does not matter are all worded', () => {
  const light = condition({fifo: 5000, short: 4900}, {short: [-100, -200, 50]}, {id: 'light'}), burst = condition({fifo: 5000, short: 3000, simple: 4000}, {short: [-2000, -2500, -1500], simple: [-1000, -1500, -500]}, {id: 'burst', load: null, pattern: 'burst'}), both = {conditions: [light, burst]};
  light.versusFifo.short.verdict = 'no difference that matters'; assert.match(found.chance(light).text.join(' '), /whole interval is within 10 percent/); assert.doesNotMatch(found.chance(burst).text.join(' '), /within 10 percent/);
  for (const c of both.conditions) for (const f of [found.fastest(c), found.effect(both, c), found.machineLimit(c), found.chance(c)]) assert.doesNotMatch([f.title, ...f.text].join(' '), /undefined|NaN|null|\[object|Infinity/);
  assert.equal(found.policiesCsv(both).trim().split('\r\n').length, 1 + 2 + 3, 'a rule that did not run has no row');
});
