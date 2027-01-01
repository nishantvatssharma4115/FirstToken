// What happened, newest first, from the record of this page (lib/fleet.mjs). Used by the pages Worker fleet and Failure lab.
import {h, clear, reconcile} from '../lib/dom.mjs';
import {fleet} from '../lib/fleet-live.mjs';

const MOST = 120;
export function fleetLog({cls = '', empty = 'Nothing has been reported since this page began to listen.'} = {}) {
  const el = h('ol', {class: 'fail-log ' + cls, tabindex: '0', 'aria-label': 'What happened, newest first'}); let last = null;
  const clock = t => `${Math.floor(Math.max(0, t) / 60000)}:${(Math.max(0, t) % 60000 / 1000).toFixed(1).padStart(4, '0')}`;
  // `key` names the filter, so that an unchanged list is not touched and the reader keeps the place.
  return {el, update(filter = () => true, key = '') {
    const list = []; for (const e of fleet.log.story) { if (filter(e)) list.push(e); if (list.length >= MOST) break; }
    const now = [list[0]?.key, list.length, key].join(); if (now === last) return; last = now;
    if (!list.length) return void clear(el).append(h('li', {class: 'quiet'}, empty));
    if (!el.firstElementChild?.dataset.key) clear(el);
    reconcile(el, list, e => e.key, e => h('li', {class: e.bad ? 'bad' : e.loud ? 'loud' : ''}, h('span', {class: 'mono'}, clock(e.at - fleet.log.began)), h('span', {}, e.text)));
  }};
}
