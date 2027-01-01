'use strict';
// What every adapter for a local model server needs: one connection per request, streamed lines, timeouts, and a single rule for
// when a request is over. Only talks to a loopback host. Never logs or keeps prompt or answer text.
const http = require('node:http');
const net = require('node:net');

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const MAX_LINE = 16 * 1024 * 1024, MAX_JSON_BYTES = 4 * 1024 * 1024, MAX_REFUSAL = 4096;

// Failures that may go away by themselves. Everything else (400, 404, 500, bad JSON, no prompt...) would only repeat:
// Ollama, for example, answers 500 when a model does not fit in memory, and trying again costs another load.
const TRANSIENT = new Set(['upstream_unreachable', 'connect_timeout', 'first_token_timeout', 'stall_timeout', 'upstream_read_failed',
  'truncated_stream', 'model_loading', 'upstream_http_408', 'upstream_http_429', 'upstream_http_502', 'upstream_http_503', 'upstream_http_504']);

// error.retryable: the cause is transient AND the user has not been shown any text that a second attempt would repeat.
function err(code, msg, visible = false) {
  return Object.assign(new Error(msg || code), {code, retryable: TRANSIENT.has(code) && !visible});
}

function checkBase(baseUrl) {
  let u;
  try { u = new URL(baseUrl); } catch { throw err('invalid_url', 'the model server URL is not a valid URL'); }
  if (u.protocol !== 'http:' || !LOOPBACK.has(u.hostname)) throw err('not_loopback', 'the model server URL must be http on loopback');
  return u.origin;
}

// One request on its own connection, so closing it can only affect this job and `closed` really means closed.
// on: connected(), status(code), data(bytes), end() after a complete body, broken(code), closed() exactly once, last.
// `connect` exists so tests can supply a socket that never connects. Redirects are not followed.
function httpExchange({origin, path, method = 'GET', body, connect = net.connect}, on) {
  const u = new URL(origin), host = u.hostname.replace(/^\[|\]$/g, ''), port = Number(u.port || 80);
  let reached = false;
  const socket = connect({host, port});
  socket.setNoDelay(true);
  socket.once('connect', () => { reached = true; on.connected(); });
  socket.once('close', () => setImmediate(on.closed)); // after the response's own last events
  const lost = () => on.broken(reached ? 'upstream_read_failed' : 'upstream_unreachable');
  const req = http.request({host, port, path, method, createConnection: () => socket,
    headers: body === undefined ? {} : {'content-type': 'application/json', 'content-length': Buffer.byteLength(body)}});
  req.on('error', lost);
  req.on('response', res => { on.status(res.statusCode); res.on('data', on.data); res.on('end', on.end); res.on('error', lost); });
  req.end(body);
  return {destroy() { req.destroy(); socket.destroy(); }};
}

// The same events from an injected fetch. fetch cannot show when a connection opened, so there is no connect phase.
function fetchExchange({origin, path, method = 'GET', body, fetchFn}, on) {
  const ac = new AbortController();
  let reader = null;
  (async () => {
    on.connected();
    let res;
    try {
      res = await fetchFn(origin + path, {method, body, signal: ac.signal, redirect: 'manual', headers: {'content-type': 'application/json'}});
    } catch { return on.broken('upstream_unreachable'); }
    on.status(res.status);
    if (!res.body) return on.broken('upstream_no_body');
    if (ac.signal.aborted) return;
    reader = res.body.getReader();
    try {
      for (let r = await reader.read(); !r.done; r = await reader.read()) on.data(r.value);
    } catch { return on.broken('upstream_read_failed'); }
    on.end();
  })().finally(() => on.closed());
  return {destroy() { ac.abort(); reader?.cancel().catch(() => {}); }};
}

// One small request. -> {status, json, text}; json is null when the body is not JSON.
function requestJson(origin, path, {timeoutMs = 2000, body} = {}) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0, status = 0, ended = false;
    const x = httpExchange({origin, path, ...(body === undefined ? {} : {method: 'POST', body: JSON.stringify(body)})}, {
      connected() {}, broken() {},
      status(code) { status = code; },
      data(bytes) { size += bytes.length; if (size > MAX_JSON_BYTES) x.destroy(); else parts.push(bytes); },
      end() { ended = true; },
      closed() {
        clearTimeout(timer);
        if (!ended) return reject(err('upstream_unreachable'));
        const text = Buffer.concat(parts).toString('utf8'); let json = null;
        try { json = JSON.parse(text); } catch { /* reported as bad_response */ }
        resolve({status, json, text});
      }});
    const timer = setTimeout(() => x.destroy(), timeoutMs);
  });
}

// Bytes in, whole lines out. Bytes may split inside a line or inside a UTF-8 character.
function createLineParser(onLine) {
  const dec = new TextDecoder('utf-8', {fatal: false}); // stream mode keeps partial code points
  let buf = '';
  return {
    push(bytes) {
      let from = buf.length; // the part before this holds no newline
      buf += typeof bytes === 'string' ? bytes : dec.decode(bytes, {stream: true});
      let start = 0;
      for (let i; (i = buf.indexOf('\n', from)) >= 0; from = start) { const l = buf.slice(start, i); start = i + 1; onLine(l); }
      buf = buf.slice(start);
      if (buf.length > MAX_LINE) throw err('bad_upstream_json', 'upstream line is too long');
    },
    end() { buf += dec.decode(); const l = buf; buf = ''; onLine(l); },
  };
}
function parseObject(text) {
  let o;
  try { o = JSON.parse(text); } catch { throw err('bad_upstream_json'); }
  if (!o || typeof o !== 'object') throw err('bad_upstream_json');
  return o;
}

// Run one streaming request. Settles only once the connection is closed: resolved if `finish()` was called, otherwise rejected
// with {code, retryable}. Closing the connection is how a client tells a model server to stop generating.
//   request      {origin, path, body}
//   parser(emit) -> {push(bytes), end()}, calls emit.text(string) for answer text and emit.finish() once the answer is complete.
//                Throwing err(code) ends the request with that code
//   refusedAs(status, body) -> error code for an answer other than 200
//   limits       {connect, first, stall, deadline} in ms; 0 switches one off
function streamRequest({request, fetchFn, connect, ctx, limits, parser: makeParser, refusedAs, onUnreachable}) {
  return new Promise((resolve, reject) => {
    let exchange = null, failure = null, complete = false, visible = false, status = 0, refusal = '', phase, deadline;

    const stop = code => {
      if (!failure && !complete) failure = err(code, null, visible);
      exchange?.destroy();
    };
    const limit = (ms, code) => { clearTimeout(phase); if (ms > 0) phase = setTimeout(stop, ms, code); };
    const onAbort = () => stop('aborted');
    const parser = makeParser({
      get over() { return failure !== null || complete; },
      text(s) {
        if (typeof s !== 'string' || !s) return;
        if (s.trim()) visible = true;
        ctx.text(s); // blank text is passed on too: it is the spacing of the answer
      },
      finish() { complete = true; limit(1000, 'done'); }, // the server should now close; do not hold the slot if it does not
    });
    const parse = fn => { try { fn(); } catch (e) { stop(typeof e.code === 'string' ? e.code : 'worker_error'); } };

    const on = {
      connected() { if (!failure) limit(limits.first, 'first_token_timeout'); },
      status(code) {
        status = code;
        if (code === 200) ctx.headers?.();
        else limit(1000, 'upstream_http_' + code); // wait briefly for the reason
      },
      data(bytes) {
        if (failure || complete) return;
        if (status !== 200) { refusal += Buffer.from(bytes).toString('latin1'); if (refusal.length > MAX_REFUSAL) stop('upstream_http_' + status); return; }
        limit(limits.stall, 'stall_timeout');
        ctx.upstream?.(); // upstream activity of any kind, before any visible text
        parse(() => parser.push(bytes));
      },
      end() {
        if (failure || complete) return;
        if (status !== 200) return stop(refusedAs(status, refusal));
        parse(() => parser.end());
        if (!complete) stop('truncated_stream');
      },
      broken: code => stop(status && status !== 200 ? refusedAs(status, refusal) : code),
      closed() {
        clearTimeout(phase); clearTimeout(deadline);
        ctx.signal.removeEventListener('abort', onAbort);
        if (complete) return resolve();
        failure ??= err('upstream_read_failed', null, visible);
        if (failure.code === 'upstream_unreachable') onUnreachable?.();
        reject(failure);
      },
    };
    ctx.signal.addEventListener('abort', onAbort, {once: true});
    if (limits.deadline > 0) deadline = setTimeout(stop, limits.deadline, 'deadline');
    limit(limits.connect, 'connect_timeout');
    exchange = fetchFn ? fetchExchange({method: 'POST', ...request, fetchFn}, on) : httpExchange({method: 'POST', ...request, connect}, on);
  });
}

module.exports = {err, checkBase, httpExchange, requestJson, createLineParser, parseObject, streamRequest};
