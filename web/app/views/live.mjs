import {workerName} from '../lib/events.mjs';
import {h, clear, setText, reconcile, segmented, announce, source} from '../lib/dom.mjs';
import {ms, int} from '../lib/format.mjs';
import {api} from '../lib/api.mjs';
import {live, onState, onConn, serverNow, refresh} from '../lib/live.mjs';
import {openInspector, jobName, stateText} from '../components/inspector.mjs';
import {fleet, isFleet, onFleet} from '../lib/fleet-live.mjs';
import {placesOf} from '../lib/fleet.mjs';

const BURSTS = [['mixed', 'Mixed sizes', 'Two big requests, then eight small ones'], ['long-first', 'Big one first', 'One huge request, everybody else behind it'], ['tenants', 'Two teams', 'One team sends far more than the other'], ['deadlines', 'Deadlines', 'Some requests are due sooner than others']];
const PRIORITY = ['urgent', 'normal', 'can wait'];
const cap1 = t => t.charAt(0).toUpperCase() + t.slice(1), plural = (n, w) => int(n) + ' ' + w + (n === 1 ? '' : 's');

export default {mount(root, {arg}) {
  const off = []; let why = null, asking = false, policies = [], picked = null, params = {}, insp = null, hold = false, sending = false, wasIdle = true, everOpen = false;

  // ---- skeleton of the page, built once ----
  const truth = h('p', {class: 'lede'}), tag = h('span', {}), banner = h('div', {class: 'note live-banner', dataset: {kind: 'bad'}, role: 'alert', hidden: true});
  const next = h('p', {class: 'lb-next'}), because = h('p', {class: 'lb-why'}), rule = h('span', {}), nWait = h('b', {class: 'big'}, '0'), nBusy = h('b', {class: 'big'}, '0');
  const lanes = h('ul', {class: 'lb-lanes', 'aria-label': 'Workers'}), rows = h('ol', {class: 'lb-rows', 'aria-label': 'Waiting requests, next one first'}), waitHead = h('h3', {tabindex: '-1'}, 'Waiting');
  const nobody = h('div', {class: 'lb-empty'}, h('p', {}, h('b', {}, 'Nobody is waiting.')), h('p', {class: 'quiet'}, 'Send a request below, or start a burst of ten and watch who goes first.'), h('button', {type: 'button', class: 'btn lb-btn', onclick: () => burst('mixed')}, 'Start a burst'));
  const board = h('section', {class: 'board live-board', 'aria-label': 'Departure board'}, h('div', {class: 'wrap'},
    h('div', {class: 'lb-top'}, h('div', {class: 'lb-say'}, h('p', {class: 'label'}, 'Next to be served'), next, because), h('div', {class: 'lb-count'}, h('p', {}, nWait), h('p', {class: 'label'}, 'waiting')), h('div', {class: 'lb-count'}, h('p', {}, nBusy), h('p', {class: 'label'}, 'being served'))),
    lanes, h('div', {class: 'lb-wait'}, waitHead, h('p', {class: 'label'}, 'Rule: ', rule)),
    h('div', {class: 'lb-row lb-head', 'aria-hidden': 'true'}, ['', 'Request', 'Size', 'Waiting for', 'Passed by', 'Sent by', ''].map(t => h('span', {}, t))), rows, nobody));

  // composer
  const text = h('textarea', {rows: '3', maxlength: '20000', placeholder: 'Explain why the sky is blue'}), size = h('input', {type: 'number', min: '1', max: '1000000', step: '1', value: '400', inputmode: 'numeric'}), hint = h('p', {class: 'small quiet'});
  const prio = h('select', {}, PRIORITY.map((p, i) => h('option', {value: String(i), selected: i === 1}, cap1(p)))), team = h('input', {type: 'text', value: 'default', maxlength: '40', autocomplete: 'off'}), sendBtn = h('button', {type: 'submit', class: 'btn btn-primary'}, 'Join the queue'), formMsg = h('p', {class: 'small live-msg', role: 'alert'});
  const fText = h('label', {class: 'field'}, h('span', {}, 'Prompt'), text), fSize = h('label', {class: 'field', hidden: true}, h('span', {}, 'Tokens to read'), size); let kind = 'prompt';
  const form = h('form', {class: 'stack', novalidate: true, onsubmit: send}, segmented([{value: 'prompt', label: 'Write a prompt'}, {value: 'size', label: 'Only a size'}], 'prompt', v => { kind = v; fText.hidden = v !== 'prompt'; fSize.hidden = v === 'prompt'; paintHint(); }, 'What to send'), fText, fSize, hint,
    h('div', {class: 'live-two'}, h('label', {class: 'field'}, h('span', {}, 'Priority'), prio), h('label', {class: 'field'}, h('span', {}, 'Team'), team)), formMsg, sendBtn);
  text.addEventListener('input', paintHint);

  // rule and bursts
  const sel = h('select', {onchange: () => pick(sel.value)}), about = h('div', {class: 'live-about small'}), knobs = h('div', {class: 'live-two'}), nw = h('select', {}, [1, 2, 3, 4].map(n => h('option', {value: String(n)}, String(n)))), late = h('input', {type: 'checkbox'}), whyNot = h('p', {class: 'small quiet', id: 'why-not'}), ruleMsg = h('p', {class: 'small live-msg', role: 'alert'});
  const useBtn = h('button', {type: 'button', class: 'btn', 'aria-describedby': 'why-not', onclick: apply}, 'Use this rule'), clearBtn = h('button', {type: 'button', class: 'btn btn-quiet', onclick: () => act(() => api.post('/v1/reset'), 'The queue is empty.')}, 'Empty the queue');
  const bursts = h('div', {class: 'live-bursts'}, BURSTS.map(([id, label, what]) => h('button', {type: 'button', class: 'live-burst', onclick: () => burst(id)}, h('b', {}, label), h('span', {}, what))));
  const burstNote = h('p', {class: 'small', hidden: true}); let room = null, askedRoom = false; // made up sizes can be larger than what a real model holds
  const recent = h('ol', {class: 'fig-list', 'aria-label': 'Recent requests in the order they arrived'}), recentBox = h('section', {class: 'wrap section', hidden: true}, h('div', {class: 'head'}, h('h2', {}, 'Recent requests'), h('p', {class: 'quiet'}, 'Each strip starts when the request arrived. Choose one to see its times and its output. The number is the time to its first word.')), h('div', {class: 'fig live-fig'}, recent),
    h('p', {class: 'fig-key'}, [['p-wait', 'waiting'], ['p-read', 'reading the prompt'], ['p-write', 'writing the answer']].map(([c, t]) => h('span', {class: 'key'}, h('i', {class: c}), t))));
  // Loaded separately: if the advisor files are missing, the queue itself must still work.
  const fleetNote = h('p', {class: 'small quiet', hidden: true}, 'The requests run in separate worker processes, and each row above is one place in one of them. See ', h('a', {href: '#/fleet'}, 'Worker fleet'), '.');
  let advice = null; const adviceBox = h('div', {class: 'wrap live-advice'});
  import('../components/advice.mjs').then(m => { advice = m.advicePanel(id => policies.find(p => p.id === id)?.label || id); adviceBox.append(advice.el); if (live.state) advice.update(live.state); }).catch(e => console.warn('The advice panel is not available.', e.message));
  root.append(h('section', {class: 'wrap live-head'}, h('div', {}, h('h1', {}, 'Live queue'), tag), truth), h('div', {class: 'wrap'}, banner), board,
    h('section', {class: 'wrap section live-controls'}, h('div', {class: 'stack'}, h('h3', {}, 'Send a request'), form), h('div', {class: 'stack'}, h('h3', {}, 'Send ten at once'), h('p', {class: 'small quiet'}, 'A burst empties the queue first and uses the rule you picked.'), burstNote, bursts), h('div', {class: 'stack'}, h('h3', {}, 'Choose the rule'), fleetNote, h('label', {class: 'field'}, h('span', {}, 'Rule'), sel), about, knobs, h('label', {class: 'live-check'}, late, h('span', {}, h('b', {}, 'Refuse requests that are already too late'), h('span', {class: 'small quiet'}, 'Only for requests with a deadline, such as the burst with deadlines. Their turn goes to somebody who can still be on time.'))), whyNot, ruleMsg, h('div', {class: 'row'}, useBtn, clearBtn))), recentBox, adviceBox);

  // ---- actions ----
  async function act(fn, done, msg = ruleMsg) { if (sending) return; sending = true; setText(msg, ''); gate(); try { const r = await fn(); if (done) announce(done); return r; } catch (e) { setText(msg, e.message); } finally { sending = false; gate(); refresh(); } }
  function burst(scenario) { act(() => api.post('/v1/demo/burst', {scenario, dropLate: late.checked, ...(picked ? {policy: picked, params} : {})}), 'Ten requests joined the queue.').then(r => { if (r) board.scrollIntoView({block: 'nearest'}); }); }
  function apply() { act(() => api.post('/v1/config', {policy: picked, params, ...(isFleet() ? {} : {workers: Number(nw.value)}), dropLate: late.checked}), 'The queue now uses the new rule.'); }
  async function cancel(id) { try { await api.del('/v1/jobs/' + encodeURIComponent(id)); announce(jobName(id) + ' was cancelled.'); } catch (e) { announce(e.status === 409 ? jobName(id) + ' had already finished.' : e.message); } await refresh(); if (document.activeElement === document.body) (rows.querySelector('button') || waitHead).focus({preventScroll: true}); }
  function send(e) {
    e.preventDefault(); const body = {priority: Number(prio.value), tenant: team.value.trim() || 'default'}, n = Number(size.value);
    if (kind === 'prompt' && !text.value.trim()) { setText(formMsg, 'Write a prompt first, or choose "Only a size".'); return text.focus(); }
    if (kind === 'size' && !(Number.isInteger(n) && n >= 1 && n <= 1e6)) { setText(formMsg, 'Enter a whole number from 1 to 1,000,000.'); return size.focus(); }
    if (kind === 'prompt') body.prompt = text.value; else body.inputTokens = n;
    act(() => api.post('/v1/jobs', body), '', formMsg).then(j => { if (!j) return; announce(jobName(j.id) + ' joined the queue.'); if (kind === 'prompt') inspect(j.id); });
  }
  function inspect(id) { insp?.close(); insp = openInspector({api, id, onCancel: cancel, onClose: () => { insp = null; }}); }
  function pick(id, keep) {
    const p = policies.find(q => q.id === id); if (!p) return; picked = id; sel.value = id;
    if (!keep) params = Object.fromEntries(Object.entries(p.params || {}).map(([k, d]) => [k, d.default]));
    clear(about).append(h('p', {}, p.summary), h('p', {class: 'quiet'}, 'Works well: ' + p.goodWhen), h('p', {class: 'quiet'}, 'Works badly: ' + p.badWhen));
    clear(knobs).append(...(isFleet() ? [] : [h('label', {class: 'field'}, h('span', {}, 'Workers'), nw)]), ...Object.entries(p.params || {}).map(([k, d]) => h('label', {class: 'field'}, h('span', {}, d.label || k), h('input', {type: 'number', min: String(d.min), max: String(d.max), step: String(d.step || 1), value: String(params[k] ?? d.default), onchange: e => { params[k] = Number(e.target.value); }}))));
    gate();
  }
  function paintHint() { const real = live.state?.mock === false; setText(hint, kind === 'size' ? (real ? `The gateway fills a prompt of about this size with made up words, and the model answers it.${room ? ` Prompt and answer together must fit in ${int(room)} tokens.` : ''}` : 'A made up request of this size. 100 tokens are about 75 words.') : `About ${plural(Math.max(1, Math.ceil(text.value.length / 4)), 'token')}. ` + (real ? 'The local model will answer it.' : 'The synthetic worker uses only its length and answers with filler text.')); }
  async function paintBursts(real) {
    burstNote.hidden = !real; if (!real) return;
    clear(burstNote).append('These are made up sizes, filled with made up words. ', room ? `The model holds ${int(room)} tokens for each request, and larger ones will fail. ` : 'Some are larger than a small model can hold, and those will fail. ', 'For real prompts, use the page ', h('a', {href: '#/real'}, 'Real model'), '.');
    if (!askedRoom) { askedRoom = true; try { room = (await api.get('/v1/models')).contextPerSlot || null; } catch { return; } if (room) { paintBursts(live.state?.mock === false); paintHint(); } }
  }
  function gate() {
    const s = live.state, n = s ? s.queued.length + s.running.length : 0, offline = live.conn !== 'open';
    useBtn.disabled = offline || sending || n > 0 || !picked; clearBtn.disabled = offline || sending || !n; sendBtn.disabled = offline || sending;
    for (const b of [...bursts.children, nobody.querySelector('button')]) b.disabled = offline || sending;
    setText(whyNot, offline ? 'Not available until the gateway answers.' : n ? `The rule can only change when the queue is empty. ${plural(n, 'request')} still in it.` : 'The queue is empty, so you can change the rule now.');
  }

  // ---- drawing. Rows are kept and moved, never rebuilt ----
  const refs = new WeakMap(), nameBtn = id => h('button', {type: 'button', class: 'lb-name', title: 'Show times and output', onclick: () => inspect(id)}, jobName(id)), goal = () => live.state?.summary?.goalMs || 1000;
  function makeRow(j) { const c = {place: h('span', {class: 'lb-place'}), size: h('span', {class: 'lb-size'}), wait: h('span', {class: 'lb-time'}), passed: h('span', {class: 'lb-passed'}), who: h('span', {class: 'lb-who'})}; const li = h('li', {class: 'lb-row'}, c.place, nameBtn(j.id), c.size, c.wait, c.passed, c.who, h('button', {type: 'button', class: 'btn lb-btn', 'aria-label': 'Cancel ' + jobName(j.id), onclick: () => cancel(j.id)}, 'Cancel')); refs.set(li, c); return li; }
  function fillRow(li, j, i) { const c = refs.get(li); c.job = j; setText(c.place, i + 1); setText(c.size, plural(j.inputTokens, 'token')); setText(c.passed, j.bypassed ? int(j.bypassed) + ' newer' : 'nobody'); setText(c.who, [j.tenant && j.tenant !== 'default' ? j.tenant : '', j.priority != null && j.priority !== 1 ? PRIORITY[j.priority] || 'priority ' + j.priority : ''].filter(Boolean).join(', ')); li.classList.toggle('is-next', i === 0); }
  function makeLane(w) { const c = {what: h('span', {class: 'lb-what'}), size: h('span', {class: 'lb-size'}), time: h('span', {class: 'lb-time'}), slot: h('span', {}), btn: h('button', {type: 'button', class: 'btn lb-btn', onclick: () => c.job && cancel(c.job.id)}, 'Cancel')}; const li = h('li', {class: 'lb-lane'}, h('b', {}, w.name ?? workerName(w.id)), c.slot, c.what, c.size, c.time, c.btn); refs.set(li, c); return li; }
  function fillLane(li, w) {
    const c = refs.get(li), s = live.state, j = w.jobId ? s.running.find(q => q.id === w.jobId) || s.jobs.find(q => q.id === w.jobId) : null; li.dataset.state = j ? j.state : w.state;
    if (c.job?.id !== j?.id) { clear(c.slot); if (j) c.slot.append(nameBtn(j.id)); } c.job = j || null;
    setText(c.what, w.note ? w.note : w.state === 'open' ? 'resting after repeated failures' : w.state === 'stopping' ? 'stopping its last job' : j ? stateText(j) : 'free'); setText(c.size, j ? plural(j.inputTokens, 'token') : ''); c.btn.hidden = !j || w.state === 'stopping'; if (j) c.btn.setAttribute('aria-label', 'Cancel ' + jobName(j.id));
  }
  function makeRecent(j) { const c = {job: j, w: h('i', {class: 'p-wait'}), r: h('i', {class: 'p-read'}), o: h('i', {class: 'p-write'}), num: h('span', {class: 'fig-num'}), size: h('small', {})}; const li = h('li', {class: 'fig-row'}, h('span', {class: 'fig-name'}, nameBtn(j.id), c.size), h('div', {class: 'fig-strip', 'aria-hidden': 'true'}, c.w, c.r, c.o), c.num); refs.set(li, c); return li; }

  function order(s) { const at = new Map((why?.order || []).map((o, i) => [o.id, i])); return s.queued.slice().sort((a, b) => (at.get(a.id) ?? 1e6) - (at.get(b.id) ?? 1e6) || (b.id === s.nextId) - (a.id === s.nextId) || a.arrivedAt - b.arrivedAt); }
  async function askWhy() { if (asking) return; asking = true; try { why = await api.get('/v1/explain'); } catch { why = null; } asking = false; render(); }
  function render() {
    const s = live.state; if (!s || hold) return;
    const places = isFleet() ? placesOf(fleet.state) : null, q = order(s), n = places ? places.length : s.config.workers || 1, first = q[0], reason = first && why?.order?.find(o => o.id === first.id)?.reason;
    const ws = places ?? (Array.isArray(s.workers) ? s.workers : Array.from({length: n}, (_, i) => ({id: i, state: s.running[i] ? 'busy' : 'idle', jobId: s.running[i]?.id})));
    setText(next, first ? jobName(first.id) : 'Nobody'); setText(because, !first ? (s.running.length ? 'Everyone who asked is already being served.' : 'The queue is empty.') : reason ? cap1(reason.replace(/^Goes next: /, '')) : `It is ${plural(first.inputTokens, 'token')} long.`);
    setText(rule, s.config.policyLabel || s.config.policy); setText(nWait, q.length); setText(nBusy, `${s.running.length} of ${n}`);
    reconcile(lanes, ws, w => w.id, makeLane, fillLane); reconcile(rows, q, j => j.id, makeRow, fillRow, {move: true}); nobody.hidden = q.length > 0; board.classList.toggle('is-empty', !q.length);
    const last = s.jobs.slice().sort((a, b) => a.arrivedAt - b.arrivedAt).slice(-14); recentBox.hidden = !last.length; reconcile(recent, last, j => j.id, makeRecent, (li, j) => { refs.get(li).job = j; });
    const real = s.mock === false; if (tag.dataset.k !== String(real)) { tag.dataset.k = String(real); clear(tag).append(source(real ? 'real' : 'synthetic')); paintHint(); paintBursts(real); }
    setText(truth, real ? `The queue, its timing and the answers are real. They are written by ${s.modelId || 'a local model'} on this computer.` : 'The queue and its timing are real. The answers are not: a synthetic worker stands in for the model and writes filler text.');
    const idle = !q.length && !s.running.length; if (idle && !wasIdle) announce(`The queue is empty. ${plural((s.totals ?? s.summary)?.done ?? 0, 'request')} finished.`); wasIdle = idle;
    if (insp) insp.update(s.jobs.find(j => j.id === insp.id)); gate(); tick();
  }
  function tick() {
    const s = live.state; if (!s) return; const now = live.conn === 'open' ? serverNow() : s.now, tenth = v => ms(Math.max(0, Math.floor(v / 100) * 100));
    for (const li of rows.children) { const c = refs.get(li), v = now - c.job.arrivedAt; setText(c.wait, tenth(v)); c.wait.classList.toggle('late', v > goal()); }
    for (const li of lanes.children) { const c = refs.get(li); setText(c.time, c.job?.dispatchedAt != null ? tenth(now - c.job.dispatchedAt) : ''); }
    const js = [...recent.children].map(li => refs.get(li)); if (js.length) {
      const till = j => j.totalMs != null ? j.arrivedAt + j.totalMs : now, from = Math.min(...js.map(c => c.job.arrivedAt)), end = Math.max(from + 2000, ...js.map(c => till(c.job))), x = v => (100 * v / (end - from)).toFixed(2) + '%';
      for (const c of js) {
        const j = c.job, a = j.arrivedAt, z = till(j), d = j.dispatchedAt ?? z, f = j.firstTextMs != null ? a + j.firstTextMs : z;
        for (const [el, p, q] of [[c.w, a, d], [c.r, d, f], [c.o, f, z]]) { el.style.left = x(p - from); el.style.width = x(Math.max(0, q - p)); }
        setText(c.size, int(j.inputTokens)); setText(c.num, j.error === 'too_late' ? 'refused' : j.state === 'failed' ? 'failed' : j.state === 'cancelled' ? 'cancelled' : j.firstTextMs != null ? ms(j.firstTextMs) : ''); c.num.classList.toggle('late', j.state === 'failed' || j.firstTextMs > goal());
      }
    }
    insp?.tick();
  }
  // While a finger or mouse button is down on the board, rows stand still, so a press always lands where it was aimed.
  board.addEventListener('pointerdown', () => { hold = true; for (const a of rows.getAnimations({subtree: true})) { const t = a.currentTime; a.pause(); a.currentTime = t; } }); // setting the time pins it now, not one frame later
  const release = () => { if (hold) setTimeout(() => { hold = false; for (const a of rows.getAnimations({subtree: true})) a.play(); render(); }, 0); };
  for (const t of ['pointerup', 'pointercancel', 'blur']) { addEventListener(t, release); off.push(() => removeEventListener(t, release)); }

  function paintConn(c) {
    if (c === 'open') { if (everOpen && !banner.hidden) announce('Connected again.'); everOpen = true; banner.hidden = true; if (!policies.length) loadPolicies(); }
    else if (c === 'lost') { clear(banner).append(h('p', {}, h('b', {}, live.state ? 'The gateway stopped answering.' : 'The gateway is not running.')), h('p', {}, live.state ? 'You are looking at the last known state. ' : '', 'Start it in the project folder with ', h('code', {}, 'node serve.js'), '. This page connects again by itself.')); banner.hidden = false; }
    board.classList.toggle('stale', c !== 'open'); nobody.hidden = !live.state || live.state.queued.length > 0;
    if (!live.state) { setText(next, c === 'lost' ? 'No connection' : 'Connecting'); setText(because, c === 'lost' ? 'The board fills in as soon as the gateway answers.' : 'Asking the gateway who is waiting.'); setText(truth, 'Requests wait here and leave in the order the rule decides.'); }
    gate();
  }
  async function loadPolicies() {
    try { policies = (await api.get('/v1/policies')).policies || []; } catch { return; }
    clear(sel).append(...policies.map(p => h('option', {value: p.id, disabled: p.live === false, title: p.liveReason || undefined}, p.label + (p.live === false ? ' (simulation only)' : ''))));
    const c = live.state?.config; if (c?.workers) nw.value = String(c.workers); late.checked = c?.dropLate === true; params = {...(c?.params || {})}; pick(c?.policy || policies[0]?.id, true); if (live.state) advice?.update(live.state);
  }
  paintHint(); gate(); off.push(onConn(paintConn), onState(s => { render(); advice?.update(s); if (s.queued.length) askWhy(); else why = null; }), onFleet(f => { if (f?.mode !== 'fleet') return; if (!fleetNote.hidden) return render(); fleetNote.hidden = false; if (picked) pick(picked, true); render(); }));
  const timer = setInterval(tick, 100); if (arg) inspect(arg);
  return () => { clearInterval(timer); off.forEach(f => f()); insp?.close(); };
}};
