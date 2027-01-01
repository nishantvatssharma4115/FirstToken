// One request, up close: what happened to it, when, and the text it produced.
import {h, clear, setText, source} from '../lib/dom.mjs';
import {ms, int} from '../lib/format.mjs';
import {serverNow} from '../lib/live.mjs';
import {errorText, sizeText, jobName} from '../lib/requests.mjs';
import {breakdown} from './breakdown.mjs';
import {fleet} from '../lib/fleet-live.mjs';
import {choiceText, tripText, stateText as workerState} from '../lib/fleet.mjs';
import {workerName, attemptNo} from '../lib/events.mjs';

export {jobName};
export const STATE = {queued: 'waiting', running: 'at the worker, no word yet', streaming: 'writing the answer', done: 'finished', failed: 'failed', cancelled: 'cancelled'};
const STEP = {queued: 'Joined the queue', running: 'Handed to a worker', streaming: 'First word appeared', done: 'Finished', failed: 'Failed', cancelled: 'Cancelled'};
// A worker that reports its progress on the prompt is reading. One that has only been handed the request may be doing anything.
export const stateText = j => j.state === 'running' && j.phase === 'reading' ? 'reading the prompt' : STATE[j.state];
const over = j => ['done', 'failed', 'cancelled'].includes(j.state);

export function openInspector({api, id, onCancel, onClose}) {
  const back = document.activeElement; let job = null, es = null, closed = false, got = false, next = 0, broke = null, tries = 0;
  const title = h('h2', {id: 'insp-title', tabindex: '-1'}, 'Request ' + jobName(id)), state = h('p', {class: 'insp-state'}, 'Looking it up.'), facts = h('dl', {class: 'kv'}), steps = h('ol', {class: 'insp-steps'}), out = h('div', {class: 'insp-out', tabindex: '0', role: 'log', 'aria-label': 'Output'}), outHead = h('h3', {}, 'Output'), outNote = h('p', {class: 'small quiet'}), why = breakdown(); why.el.hidden = true;
  const placed = h('section', {class: 'insp-fleet', hidden: true}), placedTitle = h('h3', {}), placedList = h('div', {class: 'stack'}); placed.append(placedTitle, placedList); // only with worker processes
  const stop = h('button', {type: 'button', class: 'btn btn-danger', hidden: true, onclick: () => onCancel(id)}, 'Cancel this request');
  const el = h('aside', {class: 'sheet insp', role: 'dialog', 'aria-labelledby': 'insp-title'},
    h('div', {class: 'insp-top'}, title, h('button', {type: 'button', class: 'btn', onclick: () => close()}, 'Close')), state, facts, placed, why.el, h('h3', {}, 'What happened'), steps, h('div', {class: 'insp-outhead'}, outHead), out, outNote, stop);
  const esc = e => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', esc); document.body.append(el); title.focus({preventScroll: true});

  // Which worker process has it or had it, and why that one. The reason comes from the coordinator, earlier attempts from this page's own record.
  function paintWorker(now) {
    const a = job.assignment, rec = fleet.log.job(id), before = rec?.attempts.some(x => x.worker !== null); placed.hidden = !a && !before; if (placed.hidden) return;
    if (!a) { setText(placedTitle, 'Earlier attempts'); while (placedList.children.length > 1) placedList.lastChild.remove(); if (!placedList.firstChild) placedList.append(h('p', {})); return void setText(placedList.firstChild, tripText(rec, now, fleet.state?.times)); }
    const n = attemptNo(a.attempt), w = fleet.state?.workers?.find(x => x.workerId === a.worker), c = choiceText(a.why, a.worker), earlier = rec && rec.attempts.length > 1;
    const lines = [`${over(job) || job.state === 'queued' ? 'Last given to' : 'Given to'} ${workerName(a.worker).toLowerCase()}${n > 1 ? ` as attempt ${n}` : ''}${a.incarnation ? `, process ${String(a.incarnation).slice(0, 8)}` : ''}.`, [c.lead, ...c.more].join(' '),
      w && !over(job) ? `This worker is now: ${workerState(w).toLowerCase()}.` : '', earlier ? tripText(rec, now, fleet.state?.times) : ''].filter(Boolean);
    setText(placedTitle, `Why ${workerName(a.worker).toLowerCase()}`); while (placedList.children.length > lines.length) placedList.lastChild.remove();
    lines.forEach((t, i) => { if (!placedList.children[i]) placedList.append(h('p', {})); setText(placedList.children[i], t); });
  }
  function paint() {
    if (!job) return;
    const now = serverNow(), t = job.arrivedAt, wait = job.waitMs ?? (over(job) ? job.totalMs : now - t);
    setText(state, job.state === 'failed' ? 'Failed. ' + errorText(job.error) : 'It is ' + stateText(job) + '.');
    const list = [['Size', sizeText(job)], ['Waited', ms(wait)], ['First word after', job.firstTextMs == null ? 'not yet' : ms(job.firstTextMs)], ['Finished after', job.totalMs == null ? 'not yet' : ms(job.totalMs)], ['Passed by', int(job.bypassed) + (job.bypassed === 1 ? ' newer request' : ' newer requests')]];
    if (job.outputTokens != null) list.push(['Tokens written', int(job.outputTokens)]);
    if (job.tenant && job.tenant !== 'default') list.push(['Team', job.tenant]);
    if (job.attempts > 1) list.push(['Attempts', int(job.attempts)]);
    if (facts.children.length !== list.length * 2) clear(facts).append(...list.flatMap(([k]) => [h('dt', {}, k), h('dd', {})]));
    list.forEach(([, v], i) => setText(facts.children[i * 2 + 1], v));
    const life = job.lifecycle || [{state: 'queued', t}, job.dispatchedAt != null && {state: 'running', t: job.dispatchedAt}, job.firstTextMs != null && {state: 'streaming', t: t + job.firstTextMs}, over(job) && {state: job.state, t: t + job.totalMs}].filter(Boolean);
    if (steps.children.length !== life.length) clear(steps).append(...life.map((s, i) => h('li', {}, h('span', {class: 'insp-t'}, i ? '+' + ms(s.t - t) : 'start'), i && s.state === 'queued' ? 'Went back to the queue to try again' : STEP[s.state] || s.state)));
    if (!outHead.nextSibling) outHead.after(source(job.mock === false ? 'real' : 'synthetic'));
    paintWorker(performance.now());
    why.el.hidden = !over(job) && now - t < 100; if (!why.el.hidden) why.update(job, now);
    stop.hidden = over(job);
    setText(outNote, broke && !over(job) ? broke.error ? errorText(broke.error) : 'The connection broke. The text goes on here as soon as the gateway answers.' : !got ? (over(job) ? 'No text is available. Output is only kept in memory while a request is recent.' : 'Waiting for the first word.') : job.mock === false ? 'Written by ' + (job.model || 'the local model') + ' on this computer.' : 'Filler text from the synthetic worker. No model wrote this.');
  }
  function listen() {
    es = new EventSource('/v1/jobs/' + encodeURIComponent(id) + '/stream');
    es.addEventListener('text', e => { const d = JSON.parse(e.data); if (d.i < next) return; next = d.i + 1; tries = 0; broke = null; got = true; out.append(d.text); out.scrollTop = out.scrollHeight; paint(); });
    const pause = error => { es.close(); broke = {error, at: performance.now()}; paint(); }; // opened again by the next report about this request, a few times
    es.addEventListener('end', e => { const end = JSON.parse(e.data); if (end.state === 'open') pause(end.error); else { es.close(); broke = null; } }); es.addEventListener('error', () => pause(null));
  }
  function close() { if (closed) return; closed = true; es?.close(); document.removeEventListener('keydown', esc); el.remove(); if (back?.isConnected) back.focus({preventScroll: true}); onClose?.(); }
  api.get('/v1/jobs/' + encodeURIComponent(id)).then(j => { if (closed) return; job = j; paint(); listen(); }, e => setText(state, e.status === 404 ? 'This request is no longer remembered. The queue keeps only recent ones.' : e.message));
  return {id, close, tick: paint, update(j) { if (!j) return; job = {...job, ...j}; if (broke && !over(job) && tries < 6 && performance.now() - broke.at > 1000) { tries++; broke = null; listen(); } paint(); }};
}
