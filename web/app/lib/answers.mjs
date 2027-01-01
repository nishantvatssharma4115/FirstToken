// Reads answers while they are written. A browser allows about six connections to one host and the page already holds one, so at most
// `max` streams are open. The rest is not lost: a stream that is opened late first repeats everything it has missed.
export function createAnswers({max = 3, onText, onEnd, open = id => new EventSource('/v1/jobs/' + encodeURIComponent(id) + '/stream')}) {
  const seen = new Map(), live = new Map(); let limit = max, closed = false; // id -> {text, next, end} | EventSource
  const of = id => { if (!seen.has(id)) seen.set(id, {text: '', next: 0, end: null, failed: 0, retryAt: 0}); return seen.get(id); };
  function stop(id) { live.get(id)?.close(); live.delete(id); }
  function start(id) {
    const a = of(id), es = open(id); live.set(id, es);
    es.addEventListener('text', e => { const d = JSON.parse(e.data); if (d.i < a.next) return; a.next = d.i + 1; a.text += d.text; a.failed = 0; onText?.(id, d.text, a); }); // a reopened stream starts from the beginning
    const later = () => { a.failed++; a.retryAt = Date.now() + Math.min(8000, 500 * 2 ** a.failed); stop(id); };
    es.addEventListener('end', e => { const end = JSON.parse(e.data); if (end.state === 'open') return later(); a.end = end; stop(id); onEnd?.(id, a); }); // open: the coordinator stops, and the request goes on after its next start
    es.addEventListener('error', () => { if (!a.end) later(); });
  }
  return {
    get: id => of(id), isOpen: id => live.has(id), get openCount() { return live.size; },
    setLimit(n) { limit = n; },
    // ids in order of importance. Streams that are no longer among the first `limit` are closed and can be opened again later.
    want(ids) {
      if (closed) return;
      const now = ids.filter(id => { const a = of(id); return !a.end && a.failed < 5 && Date.now() >= a.retryAt; }).slice(0, limit);
      for (const id of [...live.keys()]) if (!now.includes(id)) stop(id);
      for (const id of now) if (!live.has(id)) start(id);
    },
    close() { closed = true; for (const id of [...live.keys()]) stop(id); }, reopen() { closed = false; },
  };
}
// Who needs a stream first: the one the reader asked for, then those being answered, then finished ones whose text is not complete.
export function streamOrder(jobs, {preferred = null, hasAll = () => false} = {}) {
  const rank = j => j.id === preferred ? 0 : j.state === 'streaming' ? 1 : j.state === 'running' ? 2 : j.dispatchedAt != null ? 3 : 9;
  return jobs.filter(j => rank(j) < 9 && !hasAll(j.id)).sort((a, b) => rank(a) - rank(b) || (a.startOrder ?? 0) - (b.startOrder ?? 0)).map(j => j.id);
}
