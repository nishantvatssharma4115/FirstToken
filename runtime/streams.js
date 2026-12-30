'use strict';
// Generated text on its way to whoever is watching a job. Held in memory only, bounded, and dropped with the job.
// Nothing here is logged, stored, or included in any snapshot or event.
function createStreams({maxCharsPerJob = 200000, maxChars = 4e6} = {}) {
  const jobs = new Map(); let total = 0;
  const entry = id => { if (!jobs.has(id)) jobs.set(id, {text: [], chars: 0, usage: null, end: null, truncated: false, subs: new Set()}); return jobs.get(id); };
  const dropText = e => { total -= e.chars; e.truncated = e.truncated || e.chars > 0; e.text = []; e.chars = 0; };
  return {
    output(type, id, data) {
      if (type === 'forget') { const e = jobs.get(id); if (e) { dropText(e); jobs.delete(id); } return; }
      const e = entry(id);
      if (type === 'text') {
        if (e.chars + data.text.length <= maxCharsPerJob) { e.text.push(data); e.chars += data.text.length; total += data.text.length; } else e.truncated = true;
        for (const old of jobs.values()) { if (total <= maxChars) break; if (old.end) dropText(old); } // finished jobs give way first
      } else if (type === 'usage') e.usage = data;
      else if (type === 'end') e.end = data;
      for (const fn of [...e.subs]) fn(type, data);
    },
    // Replays what is still held, then follows. Returns the function that stops following.
    follow(id, fn) {
      const e = entry(id);
      for (const t of e.text) fn('text', t);
      if (e.usage) fn('usage', e.usage);
      if (e.end) { fn('end', {...e.end, truncated: e.truncated}); return () => {}; }
      e.subs.add(fn);
      return () => e.subs.delete(fn);
    },
  };
}
module.exports = {createStreams};
