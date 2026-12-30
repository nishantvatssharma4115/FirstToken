// Hindsight panel for the live queue: replays the requests that just finished under every rule, in the page.
import {h, clear, setText, source, announce} from '../lib/dom.mjs';
import {ms, int} from '../lib/format.mjs';
import {advise, calibrate, fromJobs, MIN_REQUESTS} from '/lib/advisor/index.mjs';

export function advicePanel(labelOf = id => id) {
  let state = null;
  const hint = h('p', {class: 'quiet small'}), verdict = h('p', {class: 'lede'}), out = h('div', {class: 'stack', hidden: true});
  const button = h('button', {class: 'btn', type: 'button', disabled: true, onclick: run}, 'Replay under every rule');
  const name = o => labelOf(o.policy) + (o.params?.cap !== undefined ? `, limit ${o.params.cap}` : '');

  function run() {
    const speed = calibrate(state.jobs), requests = fromJobs(state.jobs), {config} = state;
    const a = advise(requests, {server: {workers: config.workers, inputRate: speed.inputRate, outputRate: speed.outputRate}, current: {id: config.policy, params: config.params || {}}});
    const r = a.recommendation;
    setText(verdict, (r.change ? `${name(r)} would have served these requests better. ` : '') + r.sentence);
    clear(out).append(verdict, h('div', {class: 'table-scroll'}, h('table', {class: 'tt'},
      h('caption', {}, `The same ${int(requests.length)} requests, replayed by the simulator with speeds learned from this run `, source('simulated')),
      h('thead', {}, h('tr', {}, h('th', {scope: 'col'}, 'Rule'), h('th', {scope: 'col', class: 'n'}, 'First word within 1 s'), h('th', {scope: 'col', class: 'n'}, 'Average first word'), h('th', {scope: 'col', class: 'n'}, 'Slowest large requests'), h('th', {scope: 'col'}, 'What it costs'))),
      h('tbody', {}, a.outcomes.map((o, i) => h('tr', {}, h('th', {scope: 'row'}, name(o)), h('td', {class: 'n'}, `${int(o.onTime)} of ${int(requests.length)}`), h('td', {class: 'n'}, ms(o.meanTtft)), h('td', {class: 'n'}, ms(o.longP95)),
        h('td', {}, i === 0 ? 'This is the current rule' : o.costs.length ? o.costs.join(', ') : 'Nobody pays more than 5 percent')))))));
    out.hidden = false; announce(verdict.textContent);
  }
  const el = h('section', {class: 'section', 'aria-labelledby': 'advice-h'}, h('div', {class: 'head'}, h('h2', {id: 'advice-h'}, 'Would another rule have done better?'),
    h('p', {class: 'quiet'}, 'Once requests have finished, their true sizes are known. That makes it possible to replay them under every rule and see who would have gained and who would have paid.')),
    h('div', {class: 'stack'}, h('div', {class: 'row'}, button, hint), out));
  return {el, update(s) {
    state = s; const n = s.jobs.filter(j => j.state === 'done' && j.firstTextMs !== null).length;
    button.disabled = n < MIN_REQUESTS;
    setText(hint, n < MIN_REQUESTS ? `${int(n)} of ${MIN_REQUESTS} finished requests needed.` : `${int(n)} finished requests are ready to replay.`);
  }};
}
