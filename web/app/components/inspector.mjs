// One request, up close: what happened to it, when, and the text it produced.
import {h, clear, setText, source} from '../lib/dom.mjs';
import {ms, int} from '../lib/format.mjs';
import {serverNow} from '../lib/live.mjs';
import {errorText, sizeText} from '../lib/requests.mjs';
import {breakdown} from './breakdown.mjs';

export const jobName = id => { const m = /(\d+)$/.exec(id || ''); return m ? 'No. ' + Number(m[1]) : String(id); };
export const STATE = {queued: 'waiting', running: 'at the worker, no word yet', streaming: 'writing the answer', done: 'finished', failed: 'failed', cancelled: 'cancelled'};
const STEP = {queued: 'Joined the queue', running: 'Handed to a worker', streaming: 'First word appeared', done: 'Finished', failed: 'Failed', cancelled: 'Cancelled'};
// A worker that reports its progress on the prompt is reading. One that has only been handed the request may be doing anything.
export const stateText = j => j.state === 'running' && j.phase === 'reading' ? 'reading the prompt' : STATE[j.state];
const over = j => ['done', 'failed', 'cancelled'].includes(j.state);

export function openInspector({api, id, onCancel, onClose}) {
  const back = document.activeElement; let job = null, es = null, closed = false, got = false;
  const title = h('h2', {id: 'insp-title', tabindex: '-1'}, 'Request ' + jobName(id)), state = h('p', {class: 'insp-state'}, 'Looking it up.'), facts = h('dl', {class: 'kv'}), steps = h('ol', {class: 'insp-steps'}), out = h('div', {class: 'insp-out', tabindex: '0', role: 'log', 'aria-label': 'Output'}), outHead = h('h3', {}, 'Output'), outNote = h('p', {class: 'small quiet'}), why = breakdown(); why.el.hidden = true;
  const stop = h('button', {type: 'button', class: 'btn btn-danger', hidden: true, onclick: () => onCancel(id)}, 'Cancel this request');
  const el = h('aside', {class: 'sheet insp', role: 'dialog', 'aria-labelledby': 'insp-title'},
    h('div', {class: 'insp-top'}, title, h('button', {type: 'button', class: 'btn', onclick: () => close()}, 'Close')), state, facts, why.el, h('h3', {}, 'What happened'), steps, h('div', {class: 'insp-outhead'}, outHead), out, outNote, stop);
  const esc = e => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', esc); document.body.append(el); title.focus({preventScroll: true});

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
    why.el.hidden = !over(job) && now - t < 100; if (!why.el.hidden) why.update(job, now);
    stop.hidden = over(job);
    setText(outNote, !got ? (over(job) ? 'No text is available. Output is only kept in memory while a request is recent.' : 'Waiting for the first word.') : job.mock === false ? 'Written by ' + (job.model || 'the local model') + ' on this computer.' : 'Filler text from the synthetic worker. No model wrote this.');
  }
  function listen() {
    es = new EventSource('/v1/jobs/' + encodeURIComponent(id) + '/stream');
    es.addEventListener('text', e => { const d = JSON.parse(e.data); got = true; out.append(d.text); out.scrollTop = out.scrollHeight; paint(); });
    es.addEventListener('end', () => es.close()); es.addEventListener('error', () => es.close());
  }
  function close() { if (closed) return; closed = true; es?.close(); document.removeEventListener('keydown', esc); el.remove(); if (back?.isConnected) back.focus({preventScroll: true}); onClose?.(); }
  api.get('/v1/jobs/' + encodeURIComponent(id)).then(j => { if (closed) return; job = j; paint(); listen(); }, e => setText(state, e.status === 404 ? 'This request is no longer remembered. The queue keeps only recent ones.' : e.message));
  return {id, close, tick: paint, update(j) { if (j) { job = {...job, ...j}; paint(); } }};
}
