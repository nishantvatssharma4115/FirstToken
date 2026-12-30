'use strict';
// OPT-IN adapter for an already-installed local Ollama model (streaming /api/generate, NDJSON).
// Never installs or pulls a model, only talks to a loopback host, never logs prompt or output text.
// Tests use synthetic (mock) chunks; live-model validation is PENDING (no model was contacted).
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

function err(code, msg) { return Object.assign(new Error(msg || code), {code}); }

function checkBase(baseUrl) {
  const u = new URL(baseUrl);
  if (u.protocol !== 'http:' || !LOOPBACK.has(u.hostname)) throw err('not_loopback', 'Ollama URL must be http on loopback');
  return u.origin;
}

// Availability check: GET /api/tags and look for the model. Read-only, no pull.
async function checkOllama({baseUrl = 'http://127.0.0.1:11434', model, fetchFn = fetch, timeoutMs = 2000} = {}) {
  let origin;
  try { origin = checkBase(baseUrl); } catch (e) { return {available: false, reason: e.code}; }
  if (!model || typeof model !== 'string') return {available: false, reason: 'no_model_name'};
  try {
    const r = await fetchFn(origin + '/api/tags', {signal: AbortSignal.timeout(timeoutMs)});
    if (!r.ok) return {available: false, reason: 'http_' + r.status};
    const names = ((await r.json()).models || []).map(m => m.name || m.model);
    const has = names.includes(model) || names.includes(model + ':latest');
    return has ? {available: true} : {available: false, reason: 'model_not_installed'};
  } catch { return {available: false, reason: 'unreachable'}; }
}

// Incremental NDJSON parser. Bytes may split inside a JSON line or a UTF-8 character.
function createNdjsonParser(onObject) {
  const dec = new TextDecoder('utf-8', {fatal: false}); // stream mode keeps partial code points
  let buf = '';
  const line = s => {
    if (!s.trim()) return;
    let o;
    try { o = JSON.parse(s); } catch { throw err('bad_upstream_json'); }
    onObject(o);
  };
  return {
    push(bytes) {
      buf += typeof bytes === 'string' ? bytes : dec.decode(bytes, {stream: true});
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); line(l); }
    },
    end() { buf += dec.decode(); const l = buf; buf = ''; line(l); },
  };
}

// opts: model, baseUrl, fetchFn, promptFor(job) (prompt is never stored), numPredict, deadlineMs.
// Extra ctx hooks used if present: ctx.upstream() marks first upstream packet; ctx.text(chunk) visible text.
function createOllamaWorker({model, baseUrl = 'http://127.0.0.1:11434', fetchFn = fetch, promptFor,
  numPredict = 64, deadlineMs = 0} = {}) {
  if (!model) throw new Error('model required');
  const origin = checkBase(baseUrl);
  if (typeof promptFor !== 'function') throw new Error('promptFor required');
  return {
    mock: false,
    async run(job, ctx) {
      const signals = [ctx.signal];
      if (deadlineMs > 0) signals.push(AbortSignal.timeout(deadlineMs));
      const signal = AbortSignal.any(signals);
      const abortErr = () => err(ctx.signal.aborted ? 'aborted' : 'deadline');
      if (signal.aborted) throw abortErr();
      let res;
      try {
        res = await fetchFn(origin + '/api/generate', {method: 'POST', signal,
          headers: {'content-type': 'application/json'},
          body: JSON.stringify({model, prompt: promptFor(job), stream: true, options: {num_predict: numPredict}})});
      } catch { throw signal.aborted ? abortErr() : err('upstream_unreachable'); }
      if (!res.ok) throw err('upstream_http_' + res.status);
      if (!res.body) throw err('upstream_no_body');
      let finished = false;
      const parser = createNdjsonParser(o => {
        if (o.error) throw err('upstream_error');
        if (typeof o.response === 'string') ctx.text(o.response);
        if (o.done === true) finished = true;
      });
      const reader = res.body.getReader();
      const onAbort = () => { reader.cancel().catch(() => {}); };
      signal.addEventListener('abort', onAbort, {once: true});
      try {
        for (;;) {
          let r;
          try { r = await reader.read(); } catch { throw signal.aborted ? abortErr() : err('upstream_read_failed'); }
          if (signal.aborted) throw abortErr();
          if (r.done) break;
          ctx.upstream?.(); // first upstream packet, before any visible text
          parser.push(r.value);
        }
        parser.end();
      } finally { signal.removeEventListener('abort', onAbort); reader.cancel().catch(() => {}); }
      if (!finished) throw err('truncated_stream');
    },
  };
}

module.exports = {createOllamaWorker, checkOllama, createNdjsonParser};
