// One shared connection to the live queue. Events say that something changed; the snapshot says what is true now.
// Reading the snapshot after a burst of events (at most once per 90 ms) means a missed event can never leave the page wrong.
import {api} from './api.mjs';
const EVENTS = ['arrival', 'dispatch', 'first_text', 'completion', 'cancellation', 'job_error', 'retry', 'worker', 'fault', 'config', 'reset',
  'assigned', 'attempt_lost', 'fleet_worker', 'stale', 'recovered', 'coordinator_paused']; // these six only with worker processes (docs/FLEET.md)
export const live = {state: null, conn: 'connecting', receivedAt: 0};
const stateFns = new Set(), eventFns = new Set(), connFns = new Set();
let es, timer, busy = false, again = false;
export const onState = fn => { stateFns.add(fn); if (live.state) fn(live.state); return () => stateFns.delete(fn); };
export const onEvent = fn => { eventFns.add(fn); return () => eventFns.delete(fn); };
export const onConn = fn => { connFns.add(fn); fn(live.conn); return () => connFns.delete(fn); };
// Server clock now, extrapolated between snapshots, for smoothly counting waits.
export const serverNow = () => live.state ? live.state.now + (performance.now() - live.receivedAt) : 0;
const setConn = c => { if (live.conn !== c) { live.conn = c; for (const f of connFns) f(c); } };
const setState = s => { live.state = s; live.receivedAt = performance.now(); for (const f of stateFns) f(s); };
export async function refresh() {
  if (busy) { again = true; return; }
  busy = true;
  try { setState(await api.get('/v1/state')); } catch { /* the event stream reports the lost connection */ } finally { busy = false; if (again) { again = false; schedule(); } }
}
function schedule() { if (!timer) timer = setTimeout(() => { timer = null; refresh(); }, 90); }
export function connect() {
  if (es) return;
  es = new EventSource('/v1/events');
  es.addEventListener('open', () => setConn('open'));
  es.addEventListener('error', () => {
    setConn('lost'); // a dropped connection is retried by the browser; the next snapshot repairs the page
    if (es.readyState === 2) { es.close(); es = null; setTimeout(connect, 3000); } // a refused one is not, so ask again
  });
  es.addEventListener('snapshot', e => { setConn('open'); setState(JSON.parse(e.data)); });
  es.addEventListener('progress', schedule); // how far a real model has read a prompt: a new snapshot, but not news for an event log
  for (const t of EVENTS) es.addEventListener(t, e => { const ev = JSON.parse(e.data); for (const f of eventFns) f(ev); schedule(); });
}
