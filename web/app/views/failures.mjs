// Failure lab: break something on purpose and watch it recover. Two parts: the queue in one process (faults of the synthetic worker), and
// the worker processes of a fleet (components/fleet-lab.mjs).
import {h, clear, setText, reconcile, segmented, source, announce} from '../lib/dom.mjs';
import {api} from '../lib/api.mjs';
import {live, onState, onEvent, onConn, serverNow, refresh} from '../lib/live.mjs';
import {ms, int} from '../lib/format.mjs';
import {describeEvent, workerName, WORKER_STATES} from '../lib/events.mjs';
import {fleet, isFleet, onFleet, refreshFleet} from '../lib/fleet-live.mjs';
import {placesOf} from '../lib/fleet.mjs';
import {fleetLab} from '../components/fleet-lab.mjs';

const capital = s => s[0].toUpperCase() + s.slice(1);
const FAULTS = [
  {id: 'crash', title: 'Crash a worker', does: 'The next request fails before it has written any text.', protects: 'It is sent again, but only because nobody has seen any text yet. Once text has been shown it is never repeated, so nobody reads the same answer twice.'},
  {id: 'slow', title: 'Slow a worker down', does: 'The next request takes much longer than normal.', protects: 'The other workers carry on. If the slow one passes the time limit, it is stopped and its request is closed with an error instead of waiting forever.'},
  {id: 'hang', title: 'Hang a worker', does: 'The next request stops responding.', protects: 'The time limit ends it. The worker stays reserved until the work has really stopped, so two requests never share one worker.'},
];

// Which part is shown is in the address (#/failures/fleet). Without that, the part that fits the running gateway is chosen.
const PARTS = [{value: 'queue', label: 'The queue'}, {value: 'fleet', label: 'Worker processes'}];
export default {mount(root, {arg}) {
  const src = h('span', {}), lede = h('p', {class: 'lede'}, 'Break something on purpose, then watch it recover.'), stage = h('div', {}); let stop = null, part = null, alive = true;
  const tabs = segmented(PARTS, null, v => show(v, true), 'What to break');
  root.append(h('div', {class: 'wrap section'}, h('div', {class: 'head'}, h('div', {class: 'row'}, h('h2', {}, 'Failure lab'), src), lede, h('div', {}, tabs)), stage));
  function show(id, chosen) {
    if (id === part) return; try { stop?.(); } catch (e) { console.error(e); } part = id; clear(stage); clear(src); tabs.setValue(id);
    if (chosen) history.replaceState(null, '', '#/failures/' + id);
    stop = (id === 'fleet' ? fleetLab : queueLab)(stage, {src, lede});
  }
  tabs.firstChild.tabIndex = 0; // reachable while nothing is chosen yet
  if (PARTS.some(p => p.value === arg)) show(arg); else refreshFleet().then(() => { if (alive && !part) show(isFleet() ? 'fleet' : 'queue'); });
  return () => { alive = false; stop?.(); };
}};

function queueLab(root, {src, lede}) {
  setText(lede, 'Break something on purpose, then watch the queue recover in the event log.');
  let filter = false, seq = 0, alive = true; const log = [];
  const note = h('p', {class: 'small', role: 'status'}), workers = h('ul', {class: 'fail-workers'}), logBox = h('ol', {class: 'fail-log', tabindex: 0, 'aria-label': 'Event log, newest first'}), banner = h('div', {}), counts = h('dl', {class: 'fail-counts'}), buttons = [];
  const act = (label, fn, cls = '') => { const b = h('button', {class: 'btn ' + cls, type: 'button', onclick: async () => { b.disabled = true; b.dataset.busy = '1'; try { setText(note, await fn()); note.classList.remove('exp-bad'); } catch (x) { setText(note, x.message); note.classList.add('exp-bad'); } finally { delete b.dataset.busy; refresh(); gate(); } }}, label); buttons.push(b); return b; };
  const burst = () => api.post('/v1/demo/burst', {scenario: 'mixed'});
  // A fault needs a request to hit, so one burst follows when the queue is empty.
  const inject = f => async () => { await api.post('/v1/faults', {kind: f.id, count: 1}); const s = live.state; if (!s || !(s.queued?.length + s.running?.length)) await burst(); return `${f.title}: done. ${f.does} Watch the event log.`; };
  const overload = async () => {
    const max = live.state?.config?.maxQueue ?? 200, tries = Math.min(max + 20, 400); let taken = 0, refused = 0, said = '';
    for (let i = 0; i < tries; i += 20) { const r = await Promise.allSettled(Array.from({length: Math.min(20, tries - i)}, () => api.post('/v1/jobs', {inputTokens: 2000}))); for (const x of r) if (x.status === 'fulfilled') taken++; else if (x.reason.status === 0) throw x.reason; else { refused++; said = x.reason.message; } if (refused) break; }
    return refused ? `${int(taken)} requests were accepted and ${int(refused)} refused at the door. The gateway said: ${said}` : `${int(taken)} requests were accepted. The queue holds up to ${int(max)}, so none had to be refused yet. Press it again.`;
  };
  const cancel = async () => {
    let j = live.state?.running?.[0]; if (!j) { await burst(); for (let i = 0; i < 20 && !j; i++) { await new Promise(r => setTimeout(r, 60)); j = (await api.get('/v1/state')).running?.[0]; } }
    if (!j) return 'Nothing was running long enough to cancel. Try again.'; await api.del('/v1/jobs/' + j.id); return `Asked request ${j.id} to stop. Its worker is free again only when the work has really ended.`;
  };
  const card = (title, does, protects, button) => h('div', {class: 'fail-row'}, h('div', {}, h('h3', {}, title), h('p', {class: 'small quiet'}, does)), h('p', {class: 'small'}, h('b', {}, 'What protects the queue: '), protects), button);
  root.append(banner,
    h('div', {class: 'fail'}, h('div', {}, FAULTS.map(f => { const b = act(f.title, inject(f)); b.dataset.mock = '1'; return card(f.title, f.does, f.protects, b); }),
      card('Overload the queue', 'More requests arrive than the queue can hold.', 'The queue has a fixed size. When it is full, new requests are refused at once with a clear message, so the ones already waiting keep their place.', act('Send too many', overload)),
      card('Cancel a running request', 'Someone closes the page while their answer is being written.', 'The request ends at once, but its worker is only reused after the work has really stopped.', act('Cancel one', cancel)),
      h('div', {class: 'row fail-foot'}, act('Reset the queue', async () => { await api.post('/v1/reset'); log.length = 0; paintLog(); return 'The queue is empty again.'; }, 'btn-quiet')), note),
    h('div', {class: 'fail-side'}, h('h3', {}, 'Workers'), workers, counts, h('div', {class: 'row fail-log-head'}, h('h3', {}, 'Event log'), h('label', {class: 'fail-only'}, h('input', {type: 'checkbox', onchange: e => { filter = e.target.checked; paintLog(); }}), 'Only problems and recoveries')), logBox)));

  function gate() { const down = live.conn === 'lost' || !live.state; for (const b of buttons) if (!b.dataset.busy) b.disabled = down || (b.dataset.mock && live.state && (!live.state.mock || isFleet())); }
  function paintLog() {
    const shown = (filter ? log.filter(e => e.loud) : log).slice(0, 120);
    if (!shown.length) return void clear(logBox).append(h('li', {class: 'quiet'}, filter ? 'No problems so far.' : 'Nothing has happened yet. Press one of the buttons.'));
    if (!logBox.firstElementChild?.dataset.key) clear(logBox);
    reconcile(logBox, shown, e => e.key, e => h('li', {class: e.bad ? 'bad' : e.loud ? 'loud' : ''}, h('span', {class: 'mono'}, e.clock), h('span', {}, e.text)));
  }
  const told = ev => {
    const at = ev.t ?? serverNow();
    return {key: ++seq, type: ev.type, ...describeEvent(ev), clock: `${Math.floor(at / 60000)}:${(at % 60000 / 1000).toFixed(2).padStart(5, '0')}`};
  };
  const offEvent = onEvent(ev => { if (isFleet() && ev.type === 'worker') return; /* the slots of a fleet are only bookkeeping */ const e = told(ev); log.unshift(e); if (log.length > 400) log.length = 400; paintLog(); if (e.type === 'retry' || e.type === 'job_error') announce(e.text); });
  const offState = onState(s => {
    clear(src).append(source(s.mock ? 'synthetic' : 'real'));
    reconcile(workers, isFleet() ? placesOf(fleet.state) : s.workers || [], w => w.id, () => h('li', {}, h('b', {}), h('span', {class: 'st'}), h('span', {class: 'small quiet'})), (n, w) => { n.dataset.state = w.state; setText(n.children[0], w.name ?? workerName(w.id)); setText(n.children[1], capital(w.note ?? WORKER_STATES[w.state] ?? w.state) + (w.jobId !== null && w.jobId !== undefined ? `, request ${w.jobId}` : '')); setText(n.children[2], w.completed === undefined ? '' : `${int(w.completed)} finished, ${int(w.failed)} failed`); });
    const q = s.queued?.length ?? 0, c = [['Waiting', `${int(q)} of ${int(s.config?.maxQueue)}`], ['Time limit', ms(s.config?.timeoutMs)], ['Finished', int((s.totals ?? s.summary)?.done)], ['Failed', int((s.totals ?? s.summary)?.failed)]]; clear(counts).append(...c.map(([k, v]) => h('div', {}, h('dt', {class: 'label'}, k), h('dd', {}, v))));
    if (isFleet()) paintFleetNote(); else if (!s.mock) clear(banner).append(h('p', {class: 'note'}, 'A real model is connected. Crashing, slowing and hanging are only possible with the synthetic worker. Overload and cancel work with both.')); else if (live.conn !== 'lost') clear(banner); gate();
  });
  // Faults are built into the worker of the single process. In a fleet the processes themselves are broken, in the other part.
  function paintFleetNote() { if (live.conn === 'lost' || banner.firstChild?.dataset?.kind === 'fleet') return; clear(banner).append(h('p', {class: 'note', dataset: {kind: 'fleet'}}, 'The requests run in separate worker processes now. Crashing, slowing and hanging them is in the other part, "Worker processes". Overload and cancel work here too.')); }
  const offFleet = onFleet(() => { if (isFleet() && live.state) paintFleetNote(); gate(); });
  const offConn = onConn(c => { if (c === 'lost') { clear(banner).append(h('div', {class: 'note', dataset: {kind: 'bad'}}, h('b', {}, 'The gateway is not answering.'), h('p', {}, 'This page needs the live queue. Start it in a terminal with "node serve.js". The page reconnects by itself.'))); if (!live.state) clear(workers).append(h('li', {class: 'quiet'}, 'No worker to show until the gateway answers.')); } else if (live.state?.mock) clear(banner); gate(); });
  paintLog(); gate();
  return () => { alive = false; offEvent(); offState(); offFleet(); offConn(); };
}
