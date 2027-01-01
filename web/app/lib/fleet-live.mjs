// The worker processes as the coordinator reports them, and the record of what this page has seen (lib/fleet.mjs). The record starts when
// the app starts, so that the page Worker fleet can show a request that was sent from another page.
import {api} from './api.mjs';
import {live, onState, onEvent, onConn} from './live.mjs';
import {createLog} from './fleet.mjs';

export const fleet = {state: null, receivedAt: 0, error: null, log: createLog()};
const fns = new Set(); let busy = null, again = false, timer = null, beat = null;

const single = () => fleet.state && fleet.state.mode !== 'fleet' && !fleet.error; // nothing changes there until the gateway is started again
onConn(c => { if (c === 'lost') fleet.log.away(performance.now()); else if (c === 'open' && fns.size) soon(); });
onState(s => { fleet.log.see(s, live.receivedAt); if (live.conn === 'open') fleet.log.back(live.receivedAt); });
onEvent(ev => { fleet.log.fold(ev); if (fns.size && !single()) soon(); });

// -> the state, or null when nobody answers. A gateway without /v1/fleet has one process and says so in its own way.
// Somebody who asks while an answer is on its way waits for that one, and a fresh one follows.
export function refreshFleet() { if (busy) { again = true; return busy; } return busy = load(); }
async function load() {
  try {
    let s; try { s = await api.get('/v1/fleet'); } catch (e) { if (e.status !== 404) throw e; s = {mode: 'single'}; }
    fleet.state = {...s, workers: s.workers ?? [], backends: s.backends ?? []}; fleet.receivedAt = performance.now(); fleet.error = null;
    fleet.log.setTimes(s.times); fleet.log.epoch(s.epoch, fleet.receivedAt);
  } catch (e) { fleet.error = e; } finally { busy = null; }
  for (const fn of [...fns]) fn(fleet.state, fleet.error);
  if (!fleet.error) lookUp();
  if (again) { again = false; soon(); }
  return fleet.error ? null : fleet.state;
}
// After a restart the coordinator lists only what goes on. Requests that ended with the restart are in its store, and it tells when asked.
let looking = false;
async function lookUp() {
  if (looking || live.conn !== 'open') return; looking = true;
  try { for (const id of fleet.log.unknown()) { let job; try { job = await api.get('/v1/jobs/' + encodeURIComponent(id)); } catch (e) { if (e.status !== 404) break; job = null; } fleet.log.answer(id, job, performance.now()); } } finally { looking = false; }
}
const soon = () => { timer ??= setTimeout(() => { timer = null; refreshFleet(); }, 120); };
// Asked once a second while a page shows it: silence is not an event, and the time since the last contact has to go on counting.
export function onFleet(fn) {
  fns.add(fn); if (fleet.state) fn(fleet.state, fleet.error); refreshFleet();
  beat ??= setInterval(() => { if (!document.hidden && !single()) refreshFleet(); }, 1000);
  return () => { fns.delete(fn); if (!fns.size) { clearInterval(beat); beat = null; } };
}
export const isFleet = () => fleet.state?.mode === 'fleet';
// The moment up to which something is known: now, or the last contact while the coordinator does not answer.
export const knownNow = () => live.conn === 'open' ? performance.now() : fleet.log.lostAt ?? fleet.log.life?.heard ?? performance.now();
