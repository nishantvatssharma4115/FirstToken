// Real model: ask the model that runs on this computer, and watch who is served when. Only what the gateway has observed is shown.
import {h, clear, setText, reconcile, announce, source} from '../lib/dom.mjs';
import {ms, int} from '../lib/format.mjs';
import {api} from '../lib/api.mjs';
import {live, onState, onConn, serverNow, refresh} from '../lib/live.mjs';
import {isFleet, refreshFleet} from '../lib/fleet-live.mjs';
import {timeTicks, clock} from '../lib/charts.mjs';
import {createAnswers, streamOrder} from '../lib/answers.mjs';
import {MIXED_SET, wordCount} from '../lib/prompts.mjs';
import {isOver, phaseText, problem, notReady, ordinal, compareTries, compareTitle, ruleName, aboutTokens} from '../lib/requests.mjs';
import {breakdown} from '../components/breakdown.mjs';
import {pairFigure} from '../components/pairs.mjs';
import {openInspector, jobName} from '../components/inspector.mjs';

const STREAMS = 3, plural = (n, w) => `${int(n)} ${w}${n === 1 ? '' : 's'}`, cap1 = t => t.charAt(0).toUpperCase() + t.slice(1), ended = i => Boolean(i.refused || isOver(i.job));
// Kept while the visitor looks at another page. Prompts and answers stay in this tab and are gone after a reload.
const session = {runs: [], serial: 0, a: null, b: null, origin: null}; let sink = null, answers;
const newAnswers = () => { answers?.close(); answers = createAnswers({max: STREAMS, onText: (id, text) => sink?.text(id, text), onEnd: id => sink?.end(id)}); };
newAnswers();
// A gateway that was started again counts its requests from 1. Its clock starts again too, and that is how it is noticed: without this,
// a new request could be shown with the answer of an old one.
function sameGateway() { const origin = live.receivedAt - live.state.now, same = session.origin === null || Math.abs(origin - session.origin) < 3000; session.origin = origin; if (!same) { session.runs = []; newAnswers(); } return same; }

export default {mount(root) {
  let alive = true, models = null, ready = null, policies = [], defs = {}, places = new Map(), asking = false, sending = false, insp = null, preferred = null, shown, wasActive = false, compared = '', readyTimer = null;
  const off = [], current = () => session.runs.at(-1) || null, active = run => Boolean(run?.sending || run?.items.some(i => !ended(i)));

  /* ---------- skeleton ---------- */
  const lede = h('p', {class: 'lede'}), tag = h('span', {}), banner = h('div', {class: 'note', dataset: {kind: 'bad'}, role: 'alert', hidden: true}), facts = h('dl', {class: 'real-facts'}), body = h('div', {});
  root.append(h('section', {class: 'wrap live-head'}, h('div', {}, h('h1', {}, 'Real model'), tag), lede), h('div', {class: 'wrap'}, banner), body);

  // one prompt
  const text = h('textarea', {rows: '5', maxlength: '40000', placeholder: 'Explain why the sky is blue, in three sentences.'}), most = h('input', {type: 'number', min: '1', max: '4096', step: '1', value: '200', inputmode: 'numeric'}), hint = h('p', {class: 'small quiet'}), askMsg = h('p', {class: 'small live-msg', role: 'alert'}), sendBtn = h('button', {type: 'submit', class: 'btn btn-primary'}, 'Send this prompt');
  const prio = h('select', {}, ['Urgent', 'Normal', 'Can wait'].map((t, i) => h('option', {value: String(i), selected: i === 1}, t))), due = h('input', {type: 'number', min: '0.1', max: '600', step: '0.1', placeholder: 'none', inputmode: 'decimal'}), stops = h('textarea', {rows: '2', class: 'real-stops', placeholder: 'none'});
  const form = h('form', {class: 'stack', novalidate: true, onsubmit: sendOne}, h('label', {class: 'field'}, h('span', {}, 'Prompt'), text), hint, h('label', {class: 'field'}, h('span', {}, 'Answer limit, in tokens'), most),
    h('details', {class: 'real-more'}, h('summary', {}, 'Priority, deadline and stop texts'), h('div', {class: 'stack'}, h('div', {class: 'live-two'}, h('label', {class: 'field'}, h('span', {}, 'Priority'), prio), h('label', {class: 'field'}, h('span', {}, 'First word due in, seconds'), due)), h('label', {class: 'field'}, h('span', {}, 'End the answer at one of these texts, one per line'), stops), h('p', {class: 'small quiet'}, 'Only some rules look at priority or deadline. The others ignore them.'))), askMsg, sendBtn);
  text.addEventListener('input', paintHint); text.addEventListener('keydown', e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); form.requestSubmit(); } });

  // the mixed set
  const setBtn = h('button', {type: 'button', class: 'btn btn-primary', onclick: sendSet}, `Send all ${MIXED_SET.length} at once`), setMsg = h('p', {class: 'small live-msg', role: 'alert'});
  const setList = h('ol', {class: 'real-set'}, MIXED_SET.map(p => h('li', {}, h('details', {}, h('summary', {}, h('b', {}, p.title), h('span', {class: 'small quiet'}, `${int(wordCount(p.prompt))} words, answer up to ${int(p.maxTokens)} tokens`)), h('div', {class: 'real-prompt', tabindex: '0', role: 'region', 'aria-label': 'Prompt: ' + p.title}, p.prompt)))));

  // the rule, and how answers are written
  const sel = h('select', {onchange: () => { picked = sel.value; params = {}; applyRule(); }}), about = h('div', {class: 'live-about small'}), knobs = h('div', {class: 'live-two'}), atOnce = h('select', {onchange: () => applyRule()}), ruleNote = h('p', {class: 'small quiet', id: 'real-rule-note'}), ruleMsg = h('p', {class: 'small live-msg', role: 'alert'});
  const temp = h('input', {type: 'number', min: '0', max: '2', step: '0.1', value: '0', inputmode: 'decimal'}), seed = h('input', {type: 'number', min: '0', max: '2147483647', step: '1', value: '1', inputmode: 'numeric'}); let picked = null, params = {}, applying = false, configKey = '';
  sel.setAttribute('aria-describedby', 'real-rule-note');
  const controls = h('section', {class: 'wrap section live-controls real-controls'}, h('div', {class: 'stack'}, h('h2', {class: 'real-h'}, 'Ask one thing'), form),
    h('div', {class: 'stack'}, h('h2', {class: 'real-h'}, 'Or send a mixed set'), h('p', {class: 'small quiet'}, 'Eight real prompts, long and short, with long and short answers. Open one to read it before you send it.'), setList, setMsg, setBtn),
    h('div', {class: 'stack'}, h('h2', {class: 'real-h'}, 'Choose the rule'), h('label', {class: 'field'}, h('span', {}, 'Who goes next'), sel), about, knobs, ruleNote, ruleMsg, h('h3', {class: 'real-h'}, 'How answers are written'), h('div', {class: 'live-two'}, h('label', {class: 'field'}, h('span', {}, 'Temperature, 0 to 2'), temp), h('label', {class: 'field'}, h('span', {}, 'Seed'), seed)), h('p', {class: 'small quiet'}, 'At temperature 0 the model always takes the likeliest word. Higher values let it vary, and the seed picks the variation. Both apply to every request you send.')));

  // the run
  const runTitle = h('h2', {tabindex: '-1'}), runSay = h('p', {class: 'quiet'}), stopAll = h('button', {type: 'button', class: 'btn', onclick: cancelAll}, 'Cancel the ones that are left'), ticks = h('div', {class: 'pair-ticks'}), grid = h('div', {class: 'real-grid', 'aria-hidden': 'true'}), rows = h('ol', {class: 'real-rows', 'aria-label': 'Requests of this run, in the order they were sent'});
  const runBox = h('section', {class: 'wrap section', hidden: true}, h('div', {class: 'head'}, h('div', {class: 'row real-runhead'}, runTitle, stopAll), runSay), h('div', {class: 'real-row real-axis', 'aria-hidden': 'true'}, h('span', {}, 'Request'), ticks, h('span', {class: 'real-num'}, 'First word after')), h('div', {class: 'real-body'}, grid, rows),
    h('p', {class: 'fig-key'}, [['p-wait', 'waiting for a turn'], ['p-read', 'at the model, no word yet'], ['p-write', 'writing the answer']].map(([c, t]) => h('span', {class: 'key'}, h('i', {class: c}), t))));
  // the same set again
  const nextRule = h('select', {}), againBtn = h('button', {type: 'button', class: 'btn btn-primary', onclick: again}, 'Send the same set again'), againMsg = h('p', {class: 'small live-msg', role: 'alert'}), againNote = h('p', {class: 'small quiet'}), result = h('div', {class: 'stack'}), pickA = h('select', {onchange: () => { session.a = Number(pickA.value); paintCompare(); }}), pickB = h('select', {onchange: () => { session.b = Number(pickB.value); paintCompare(); }}), picks = h('div', {class: 'row', hidden: true}, h('label', {class: 'field'}, h('span', {}, 'Run A'), pickA), h('label', {class: 'field'}, h('span', {}, 'Run B'), pickB));
  const againBox = h('section', {class: 'wrap section', hidden: true}, h('div', {class: 'head'}, h('h2', {}, 'Same requests, another rule'), h('p', {class: 'quiet'}, 'The same prompts are sent again in the same order and with the same gaps. Then both runs are put side by side.')), h('div', {class: 'row'}, h('label', {class: 'field real-next'}, h('span', {}, 'Rule for the next run'), nextRule), againBtn), againNote, againMsg, picks, result);
  const bench = h('div', {}, controls, runBox, againBox);

  const mock = h('section', {class: 'wrap section real-mock'}, h('div', {class: 'stack'}, h('h2', {}, 'No model is running'), h('p', {class: 'lede'}, 'The gateway was started with its stand-in worker, which only writes filler text. That is not an answer, so this page does not show it.'),
    h('p', {}, 'To ask a real model, stop the gateway in its terminal and start it like this:'), h('p', {class: 'real-cmd'}, h('code', {}, 'node serve.js --real')), h('p', {}, 'It needs llama.cpp and one model file on this computer. Nothing is downloaded for you. The steps are in the project file ', h('code', {}, 'docs/REAL_MODEL.md'), '.'), h('p', {class: 'quiet'}, 'This page notices by itself when a model is there.')),
    h('div', {class: 'stack real-mock-side'}, h('h3', {class: 'real-h'}, 'What works without a model'), h('p', {}, h('a', {href: '#/live'}, 'Live queue'), ': the same queue and the same rules, with made up requests.'), h('p', {}, h('a', {href: '#/measured'}, 'Measured'), ': the stored results of the experiments with a real model.')));

  /* ---------- the model ---------- */
  async function loadModel() {
    try { models = await api.get('/v1/models'); } catch { return; } if (!alive) return;
    if (models.defaults && !session.runs.length) { temp.value = String(models.defaults.temperature ?? 0); seed.value = String(models.defaults.seed ?? 1); }
    clear(atOnce).append(...Array.from({length: Math.min(8, models.slots || 4)}, (_, i) => h('option', {value: String(i + 1)}, String(i + 1)))); configKey = '';
    checkReady(); decide(); paintHint(); render();
  }
  async function checkReady() {
    clearTimeout(readyTimer); if (!alive) return;
    try { ready = await api.get('/v1/ready'); } catch (e) { ready = e.status === 503 && e.data ? e.data : null; }
    if (!alive) return; paintFacts(); gate();
    if (mode() !== 'mock') readyTimer = setTimeout(() => { if (!models?.selected) loadModel(); else checkReady(); }, ready?.ready ? 15000 : 3000);
  }
  const mode = () => live.state?.mode ?? models?.mode ?? null;
  function decide() { // which of the two pages this is
    const m = mode(); if (m === shown) return; shown = m; clear(tag); clear(body);
    if (m === null) { setText(lede, live.conn === 'lost' ? 'There is nothing to show until the gateway answers.' : 'Asking the gateway which model is loaded.'); return; }
    if (m === 'mock') { setText(lede, 'Ask a language model on this computer, and see who is served first.'); body.append(mock); return; }
    tag.append(source('real')); setText(lede, 'Write a prompt, or send eight at once. The model runs on this computer. You see who waits, who is read, and every answer as it is written.'); body.append(h('div', {class: 'wrap'}, facts), bench); paintFacts(); render();
  }
  function paintFacts() {
    if (shown === 'mock' || !shown) return;
    const state = !ready ? 'Not known' : ready.ready ? 'Ready' : 'Not ready. ' + notReady(ready.reasons), m = models || {}, list = [['Model', m.selected || live.state?.modelId || 'not known'], ['State', state], ['At the same time', live.state ? `${plural(live.state.config.workers, 'request')}${m.slots ? `, the server allows ${int(m.slots)}` : ''}` : '–'], m.contextPerSlot && ['Room for one request', `${int(m.contextPerSlot)} tokens with its answer`], m.promptCache !== undefined && ['Remembers earlier prompts', m.promptCache ? 'yes, a repeated one is faster' : 'no, reads each in full'], m.build && ['Model server', `${m.mode === 'llama' ? 'llama.cpp ' : ''}${m.build}`]].filter(Boolean);
    reconcile(facts, list, x => x[0], ([k]) => h('div', {}, h('dt', {class: 'label'}, k), h('dd', {})), (n, [k, v]) => { setText(n.lastChild, v); if (k === 'State') n.dataset.ready = ready ? String(ready.ready) : ''; });
  }

  /* ---------- the rule ---------- */
  const queued = () => live.state ? live.state.queued.length + live.state.running.length : 0, defaults = id => Object.fromEntries(Object.entries(defs[id]?.params || {}).map(([k, d]) => [k, d.default])), nameOf = (id, p) => ruleName(defs[id]?.label || id, p, defs[id]?.params);
  async function loadPolicies() {
    try { policies = (await api.get('/v1/policies')).policies || []; } catch { return; } await refreshFleet(); if (!alive) return; defs = Object.fromEntries(policies.map(p => [p.id, p]));
    const options = () => policies.map(p => h('option', {value: p.id, disabled: p.live === false, title: p.liveReason || undefined}, p.label + (p.live === false ? ' (simulation only)' : '')));
    clear(sel).append(...options()); clear(nextRule).append(...options()); configKey = ''; followConfig(); suggest();
  }
  function followConfig() { // show the rule that is really in use, also when it was changed elsewhere
    const c = live.state?.config; if (!c || !policies.length || applying) return; const key = JSON.stringify([c.policy, c.params, c.workers]); if (key === configKey) return; configKey = key;
    picked = c.policy; params = {...defaults(picked), ...c.params}; sel.value = picked; atOnce.value = String(c.workers); const p = defs[picked]; if (!p) return;
    clear(about).append(h('p', {}, p.summary), h('p', {class: 'quiet'}, 'Works badly: ' + p.badWhen));
    const had = knobs.contains(document.activeElement) ? document.activeElement.dataset.k : null;
    clear(knobs).append(...(isFleet() ? [] : [h('label', {class: 'field'}, h('span', {}, 'At the same time'), atOnce)]), ...Object.entries(p.params || {}).map(([k, d]) => h('label', {class: 'field'}, h('span', {}, (d.label || k).replace(/ \(.*/, '')), h('input', {type: 'number', dataset: {k}, min: String(d.min), max: String(d.max), step: String(d.step || 1), value: String(params[k]), onchange: e => { params[k] = Number(e.target.value); applyRule(); }}))));
    if (had) knobs.querySelector(`[data-k="${had}"]`)?.focus(); paintFacts();
  }
  const configure = (policy, p) => api.post('/v1/config', {policy, params: p, ...(isFleet() ? {} : {workers: Number(atOnce.value) || live.state?.config.workers || 1})});
  async function applyRule() {
    if (applying) return; applying = true; setText(ruleMsg, ''); gate();
    try { await configure(picked, {...defaults(picked), ...params}); announce('The queue now uses ' + nameOf(picked, params) + '.'); } catch (e) { setText(ruleMsg, problem(e)); }
    await refresh(); applying = false; configKey = ''; if (!alive) return; followConfig(); suggest(); gate();
  }
  function suggest() { const r = current()?.rule.policy; if (policies.length && (!nextRule.dataset.touched || nextRule.value === '')) nextRule.value = r === 'fifo' ? 'short' : 'fifo'; }
  nextRule.addEventListener('change', () => { nextRule.dataset.touched = '1'; });

  /* ---------- sending ---------- */
  function settings(msg) {
    const t = Number(temp.value), s = Number(seed.value); if (temp.value === '' || !(t >= 0 && t <= 2)) { setText(msg, 'Temperature must be a number from 0 to 2.'); temp.focus(); return null; }
    if (seed.value === '' || !Number.isInteger(s) || s < 0 || s > 2147483647) { setText(msg, 'The seed must be a whole number from 0 to 2,147,483,647.'); seed.focus(); return null; } return {temperature: t, seed: s};
  }
  function newRun(rule, key = 'set-' + (session.serial + 1)) { const run = {no: ++session.serial, key, rule, workers: live.state?.config.workers || 1, began: performance.now(), others: queued(), items: [], sending: 0}; session.runs.push(run); if (session.runs.length > 12) session.runs.shift(); return run; }
  const ruleNow = () => { const c = live.state?.config || {policy: 'fifo', params: {}}; return {policy: c.policy, params: c.params, label: nameOf(c.policy, c.params)}; };
  async function submit(run, item) {
    run.items.push(item); run.sending++; item.offset = performance.now() - run.began; render();
    try { const j = await api.post('/v1/jobs', {prompt: item.prompt, ...item.options}); item.id = j.id; item.job = j; } catch (e) { item.refused = problem(e); if (e.status === 0) throw e; } finally { run.sending--; if (alive) render(); }
  }
  const joinable = () => active(current()) ? current() : newRun(ruleNow()); // more requests join a run while it is going on
  async function sendOne(e) {
    e.preventDefault(); setText(askMsg, ''); const n = Number(most.value), lines = stops.value.split('\n').filter(s => s.length), d = due.value.trim();
    if (!text.value.trim()) { setText(askMsg, 'Write a prompt first.'); return text.focus(); }
    if (!Number.isInteger(n) || n < 1 || n > 4096) { setText(askMsg, 'The answer limit must be a whole number from 1 to 4,096.'); return most.focus(); }
    if (d && !(Number(d) > 0 && Number(d) <= 600)) { setText(askMsg, 'The deadline must be between 0.1 and 600 seconds.'); return due.focus(); }
    if (lines.length > 4 || lines.some(s => s.length > 64)) { setText(askMsg, 'Up to four stop texts, each of up to 64 characters.'); return stops.focus(); }
    const s = settings(askMsg); if (!s) return; const run = joinable(), title = text.value.trim().replace(/\s+/g, ' ');
    const item = {title: title.length > 60 ? title.slice(0, 57) + '...' : title, prompt: text.value, options: {maxTokens: n, ...s, priority: Number(prio.value), ...(d ? {deadlineMs: Math.round(Number(d) * 1000)} : {}), ...(lines.length ? {stop: lines} : {})}};
    sending = true; gate(); try { await submit(run, item); if (!alive) return; if (item.refused) { setText(askMsg, item.refused); if (run.items.length === 1) { session.runs.pop(); render(); } } else { announce(jobName(item.id) + ' joined the queue.'); show(runBox); } } catch (x) { drop(run); setText(askMsg, problem(x)); } finally { sending = false; if (alive) gate(); }
  }
  const drop = run => { run.items = run.items.filter(i => i.id); if (!run.items.length) session.runs = session.runs.filter(r => r !== run); if (alive) render(); };
  const show = el => el.scrollIntoView({block: 'start'});
  async function sendSet() {
    setText(setMsg, ''); const s = settings(setMsg); if (!s) return; const run = joinable(); sending = true; gate();
    try { for (const p of MIXED_SET) { await submit(run, {title: p.title, prompt: p.prompt, options: {maxTokens: p.maxTokens, ...s}}); if (run.items.length === 1 && alive) show(runBox); if (!alive) break; } if (alive) announce('The set joined the queue.'); }
    catch (e) { drop(run); if (alive) setText(setMsg, problem(e)); } finally { sending = false; if (alive) { gate(); render(); } }
  }
  async function again() {
    const old = current(); if (!old || active(old)) return; setText(againMsg, ''); const policy = nextRule.value, p = policy === live.state?.config.policy ? {...params} : defaults(policy); sending = applying = true; gate();
    try {
      await configure(policy, p); await refresh(); applying = false; configKey = ''; followConfig();
      const run = newRun({policy, params: p, label: nameOf(policy, p)}, old.key), plan = old.items.map(i => ({title: i.title, prompt: i.prompt, options: i.options, at: i.offset - old.items[0].offset})); session.a = old.no; session.b = run.no; run.began = performance.now(); run.planned = plan.length; delete nextRule.dataset.touched;
      for (const {at, ...item} of plan) { const wait = at - (performance.now() - run.began); if (wait > 0) await new Promise(r => setTimeout(r, wait)); if (!alive) break; await submit(run, item); if (run.items.length === 1 && alive) show(runBox); }
    } catch (e) { if (alive) setText(againMsg, problem(e)); } finally { sending = applying = false; if (alive) { gate(); render(); suggest(); } }
  }
  async function cancel(id) { try { await api.del('/v1/jobs/' + encodeURIComponent(id)); announce(jobName(id) + ' was cancelled.'); } catch (e) { announce(e.status === 409 ? jobName(id) + ' had already finished.' : problem(e)); } await refresh(); if (alive && document.activeElement === document.body) ([...rows.children].find(li => refs.get(li).item.id === id)?.querySelector('.lb-name') || runTitle).focus({preventScroll: true}); }
  // The newest first, so that no cancelled turn lets the next one start for a moment.
  async function cancelAll() { stopAll.disabled = true; for (const i of current().items.filter(x => x.id && !isOver(x.job)).reverse()) await api.del('/v1/jobs/' + encodeURIComponent(i.id)).catch(() => {}); await refresh(); if (alive) { announce('The rest was cancelled.'); runTitle.focus({preventScroll: true}); render(); } }
  function inspect(id) { insp?.close(); answers.setLimit(STREAMS - 1); insp = openInspector({api, id, onCancel: cancel, onClose: () => { insp = null; answers.setLimit(STREAMS); if (alive) render(); }}); insp.update(live.state?.jobs.find(j => j.id === id)); streams(); } // the inspector reads one answer itself

  /* ---------- drawing ---------- */
  const refs = new WeakMap(), byJob = new Map();
  function makeRow(item) {
    const c = {item, node: document.createTextNode(''), num: h('span', {class: 'real-num'}), size: h('small', {}), turn: h('small', {}), phase: h('p', {class: 'real-phase'}), w: h('i', {class: 'p-wait'}), r: h('i', {class: 'p-read'}), o: h('i', {class: 'p-write'}), why: null};
    c.name = h('button', {type: 'button', class: 'lb-name', title: 'Show times and events', onclick: () => item.id && inspect(item.id)}, item.title); c.text = h('p', {}, c.node); c.answer = h('div', {class: 'real-answer', hidden: true}, c.text); c.note = h('p', {class: 'small quiet', hidden: true});
    c.all = h('button', {type: 'button', class: 'btn btn-quiet', hidden: true, 'aria-expanded': 'false', onclick: () => { const open = c.answer.classList.toggle('open'); c.all.setAttribute('aria-expanded', String(open)); setText(c.all, open ? 'Show less' : 'Show the whole answer'); }}, 'Show the whole answer');
    c.now = h('button', {type: 'button', class: 'btn btn-quiet', hidden: true, onclick: () => { preferred = item.id; streams(); }}, 'Show this answer now'); c.stop = h('button', {type: 'button', class: 'btn', 'aria-label': 'Cancel ' + item.title, onclick: () => cancel(item.id)}, 'Cancel');
    c.why = breakdown({heading: 'h3'}); c.why.el.hidden = true; c.ask = h('button', {type: 'button', class: 'btn btn-quiet', hidden: true, 'aria-expanded': 'false', onclick: () => { const open = c.why.el.hidden; c.why.el.hidden = !open; c.ask.setAttribute('aria-expanded', String(open)); if (open) c.why.update(item.job); }}, '');
    const li = h('li', {class: 'real-row'}, h('div', {class: 'real-name'}, c.name, c.size, c.turn), h('div', {class: 'real-strip', 'aria-hidden': 'true'}, c.w, c.r, c.o), c.num, h('div', {class: 'real-say'}, h('div', {class: 'real-line'}, c.phase, c.now, c.all, c.ask, c.stop), c.answer, c.note, c.why.el)); refs.set(li, c); return li;
  }
  function fillRow(li, item) {
    const c = refs.get(li), j = item.job; if (item.id && byJob.get(item.id) !== c) { byJob.set(item.id, c); c.node.data = answers.get(item.id).text; }
    li.dataset.state = item.refused ? 'refused' : j?.state || 'sending'; c.name.disabled = !item.id; setText(c.size, j ? `${j.sizeSource === 'tokenizer' ? '' : 'about '}${int(j.inputTokens)} tokens` : ''); c.stop.hidden = !j || isOver(j);
    setText(c.phase, item.refused ? 'Not accepted. ' + item.refused : phaseText(j, {place: j?.state === 'queued' ? places.get(j.id) ?? null : null}));
    const order = j?.startOrder != null ? turnOf(item) : null; setText(c.turn, order ? `${ordinal(order)} to be served${j.bypassed ? `, passed by ${int(j.bypassed)}` : ''}` : j?.bypassed ? `passed by ${int(j.bypassed)} so far` : '');
    c.ask.hidden = !j || !isOver(j) || j.error === 'gone'; if (!c.ask.hidden) { setText(c.ask, `Why did this take ${ms(j.totalMs)}?`); if (!c.why.el.hidden) c.why.update(j); }
    paintAnswer(c);
  }
  const turnOf = item => { const run = current(); return run.items.filter(i => i.job?.startOrder != null).sort((a, b) => a.job.startOrder - b.job.startOrder).indexOf(item) + 1; };
  function paintAnswer(c) {
    const {id, job: j} = c.item; if (!id) return; const a = answers.get(id), has = a.text.trim() !== ''; c.answer.hidden = !has;
    const cut = has && !c.answer.classList.contains('open') && c.answer.scrollHeight > c.answer.clientHeight + 4; if (cut) c.answer.scrollTop = j.state === 'streaming' ? c.answer.scrollHeight : 0; c.all.hidden = !(cut || c.answer.classList.contains('open'));
    c.now.hidden = !(j.state === 'streaming' && !answers.isOpen(id) && !a.end); const note = a.end?.truncated ? 'Part of this answer is no longer in memory.' : a.end && !has && j.state === 'done' ? 'The model wrote nothing.' : has && j.state === 'cancelled' ? 'This is as far as it came.' : has && j.state === 'failed' ? 'This is what arrived before it broke off.' : a.failed >= 5 ? 'The text of this answer could not be read.' : ''; setText(c.note, note); c.note.hidden = !note;
  }
  sink = {text(id, t) { const c = byJob.get(id); if (c) { c.node.appendData(t); paintAnswer(c); } }, end(id) { const c = byJob.get(id); if (c) paintAnswer(c); streams(); }};
  function streams() { const run = current(); if (run) answers.want(streamOrder(run.items.map(i => i.job).filter(Boolean), {preferred, hasAll: id => Boolean(answers.get(id).end)})); }

  function render() {
    if (!alive || shown === 'mock' || !shown) return; const s = live.state, run = current(); followConfig(); runBox.hidden = !run; againBox.hidden = !run || !run.items.length; if (!run) return gate();
    if (s) for (const r of session.runs) for (const i of r.items) if (i.job && !isOver(i.job)) { const j = s.jobs.find(x => x.id === i.id); if (j) i.job = j; else if (s.now > i.job.arrivedAt) i.job = {...i.job, state: 'failed', error: 'gone', totalMs: s.now - i.job.arrivedAt}; }
    gate(); suggest(); // after the states above, or the buttons would stay off when the last request ends
    if (rows.dataset.run !== String(run.no)) { clear(rows); rows.dataset.run = run.no; }
    const n = run.items.length, count = f => run.items.filter(f).length, at = st => count(i => i.job?.state === st), going = active(run);
    setText(runTitle, `${plural(Math.max(n, run.planned || 0), 'request')}, ${run.rule.label.charAt(0).toLowerCase() + run.rule.label.slice(1)}`);
    setText(runSay, [at('queued') && `${int(at('queued'))} waiting`, at('running') + at('streaming') && `${int(at('running') + at('streaming'))} at the model`, at('done') && `${int(at('done'))} finished`, at('cancelled') && `${int(at('cancelled'))} cancelled`, at('failed') && `${int(at('failed'))} failed`, count(i => i.refused) && `${int(count(i => i.refused))} not accepted`].filter(Boolean).join(', ') + `. ${run.workers === 1 ? 'One request' : int(run.workers) + ' requests'} at the model at the same time.` + (run.others ? ` ${plural(run.others, 'other request')} ${run.others === 1 ? 'was' : 'were'} already in the queue.` : ''));
    reconcile(rows, run.items, i => run.items.indexOf(i), makeRow, fillRow); stopAll.hidden = !going; stopAll.disabled = live.conn !== 'open';
    if (wasActive && !going) announce(`The run is over. ${plural(at('done'), 'answer')} finished.`); wasActive = going;
    if (insp) insp.update(s?.jobs.find(j => j.id === insp.id)); if (s?.queued.length) askPlaces(); streams(); tick(); if (!going) paintCompare(); else if (!result.childElementCount) result.hidden = true;
  }
  async function askPlaces() { if (asking) return; asking = true; try { const w = await api.get('/v1/explain'); places = new Map((w.order || []).map((o, i) => [o.id, i])); } catch { places = new Map(); } asking = false; if (alive) for (const li of rows.children) fillRow(li, refs.get(li).item); }
  function tick() {
    const run = current(); if (!run || runBox.hidden) return; const now = live.conn === 'open' ? serverNow() : live.state?.now ?? 0, jobs = run.items.map(i => i.job).filter(Boolean); if (!jobs.length) return;
    const from = Math.min(...jobs.map(j => j.arrivedAt)), till = j => j.arrivedAt + (j.totalMs ?? Math.max(0, now - j.arrivedAt)), end = Math.max(from + 4000, ...jobs.map(till)), span = active(run) ? Math.ceil((end - from) / 4000) * 4000 : end - from, x = v => (100 * v / span).toFixed(2) + '%'; // steps of 4 s, so that the axis does not crawl
    if (ticks.dataset.span !== String(span)) { ticks.dataset.span = span; const t = timeTicks(0, span, 5); clear(ticks).append(...t.map(v => h('span', {class: v > span * .94 ? 'at-end' : v ? null : 'at-start', style: {left: x(v)}}, clock(v, span)))); clear(grid).append(...t.map(v => h('i', {style: {left: x(v)}}))); }
    for (const li of rows.children) {
      const c = refs.get(li), j = c.item.job; if (!j) continue; const a = j.arrivedAt - from, z = till(j) - from, d = j.dispatchedAt != null ? j.dispatchedAt - from : z, f = j.firstTextMs != null ? a + j.firstTextMs : z;
      for (const [el, p, q] of [[c.w, a, d], [c.r, d, f], [c.o, f, z]]) { el.style.left = x(p); el.style.width = x(Math.max(0, q - p)); }
      setText(c.num, j.firstTextMs != null ? ms(j.firstTextMs) : isOver(j) ? '–' : ms(Math.floor(Math.max(0, now - j.arrivedAt) / 100) * 100)); c.num.classList.toggle('open', j.firstTextMs == null);
    }
    insp?.tick();
  }

  /* ---------- two runs side by side ---------- */
  function paintCompare() {
    const last = current(), same = session.runs.filter(r => r.key === last?.key && !active(r)); setText(againNote, live.state && queued() ? 'The queue must be empty before a rule can change.' : ''); if (same.length < 2) { compared = ''; clear(result); result.hidden = true; picks.hidden = true; return; }
    if (!same.some(r => r.no === session.b)) session.b = same.at(-1).no; if (!same.some(r => r.no === session.a) || session.a === session.b) session.a = same.filter(r => r.no !== session.b).at(-1).no;
    const A = same.find(r => r.no === session.a), B = same.find(r => r.no === session.b), key = [A.no, B.no, same.length, ...[A, B].flatMap(r => r.items.map(i => i.id + (i.job?.state || '') + Boolean(answers.get(i.id).end)))].join(); if (key === compared) return; compared = key; result.hidden = false;
    picks.hidden = same.length < 3; for (const [el, v] of [[pickA, A.no], [pickB, B.no]]) { clear(el).append(...same.map(r => h('option', {value: String(r.no)}, `Run ${r.no}, ${r.rule.label}`))); el.value = String(v); }
    const c = compareTries(A.items.map(i => i.job), B.items.map(i => i.job)), strip = (run, item) => { const j = item?.job; return j ? {at: j.arrivedAt - Math.min(...run.items.filter(i => i.job).map(i => i.job.arrivedAt)), wait: j.timing?.dispatched ?? null, first: j.firstTextMs, end: j.totalMs, state: j.state} : null; };
    const label = A.rule.label === B.rule.label ? r => `${r.rule.label}, run ${r.no}` : r => r.rule.label, low = t => t.charAt(0).toLowerCase() + t.slice(1), full = A.items.map((x, i) => [x, B.items[i]]).filter(([x, y]) => y && x.job?.state === 'done' && y.job?.state === 'done' && answers.get(x.id).end && answers.get(y.id).end), alike = full.filter(([x, y]) => answers.get(x.id).text === answers.get(y.id).text).length;
    const caution = [models?.promptCache && 'The model server remembers prompts, so the second run may have been faster for that reason alone.', (A.others || B.others) && 'Other requests were in the queue during one of the runs.', A.workers !== B.workers && 'The runs did not serve the same number of requests at the same time.'].filter(Boolean);
    clear(result).append(h('div', {class: 'real-verdict'}, h('p', {class: 'real-once'}, 'One try, not a measurement'), h('h3', {class: 'verdict'}, compareTitle(c, low(label(B)))),
      h('p', {}, c.meanA === null ? 'No request got a first word in both runs.' : `On average the first word came after ${ms(c.meanA)} with ${low(label(A))} and after ${ms(c.meanB)} with ${low(label(B))}. ${cap1(low(label(A)))} is run A, ${low(label(B))} is run B.`),
      h('p', {class: 'small quiet'}, 'Each request ran once under each rule, so luck is part of every number here. The page Measured repeats this many times. ', full.length ? `${int(alike)} of ${int(full.length)} finished answers were the same word for word in both runs. ` : '', caution.join(' '))),
      pairFigure({rows: A.items.map((item, i) => ({name: item.title, size: item.job?.inputTokens ?? B.items[i]?.job?.inputTokens, a: strip(A, item), b: strip(B, B.items[i])})), a: {letter: 'A', label: label(A)}, b: {letter: 'B', label: label(B)}, caption: 'Times are from the gateway clock. Both runs start at zero.'}));
  }

  /* ---------- the rest ---------- */
  function paintHint() { const n = aboutTokens(text.value), room = models?.contextPerSlot; setText(hint, text.value.trim() ? `About ${int(n)} tokens, guessed from the length. ${models?.mode === 'llama' ? 'The model\'s own tokenizer counts them exactly when you send it.' : ''}${room && n + Number(most.value || 0) > room ? ` That may be too long: prompt and answer share ${int(room)} tokens.` : ''}` : '100 tokens are about 75 words.'); } most.addEventListener('input', paintHint);
  function gate() {
    const offline = live.conn !== 'open', n = queued(), down = ready?.ready === false && !ready.reasons?.every(r => r === 'queue_full'), again = Boolean(current() && active(current()));
    sendBtn.disabled = setBtn.disabled = offline || sending || down; sel.disabled = atOnce.disabled = offline || applying || sending || n > 0; for (const i of knobs.querySelectorAll('input')) i.disabled = sel.disabled; againBtn.disabled = nextRule.disabled = offline || sending || down || again || n > 0;
    setText(ruleNote, offline ? 'Not available until the gateway answers.' : n ? `The rule can only change when the queue is empty. ${plural(n, 'request')} still in it.` : 'The queue is empty, so a change takes effect at once.');
    setText(setBtn, active(current()) ? `Add all ${MIXED_SET.length} to this run` : `Send all ${MIXED_SET.length} at once`);
  }
  off.push(onConn(c => {
    if (c === 'lost') { clear(banner).append(h('p', {}, h('b', {}, 'The gateway is not answering.')), h('p', {}, 'Start it in the project folder with ', h('code', {}, 'node serve.js --real'), '. This page connects again by itself.')); banner.hidden = false; if (!live.state) decide(); }
    else if (c === 'open') { banner.hidden = true; loadModel(); if (!policies.length) loadPolicies(); } gate();
  }), onState(() => { if (!sameGateway()) { byJob.clear(); setText(askMsg, 'The gateway was started again, so the earlier runs are gone.'); } if (mode() !== models?.mode && models) loadModel(); decide(); render(); }));
  answers.reopen(); decide(); paintHint(); gate(); const timer = setInterval(tick, 100), slow = setInterval(streams, 1000);
  return () => { alive = false; sink = null; clearInterval(timer); clearInterval(slow); clearTimeout(readyTimer); off.forEach(f => f()); insp?.close(); answers.close(); };
}};
