'use strict';
// OPT-IN adapter for an already-installed local Ollama model (streaming /api/generate, NDJSON).
// Never installs or pulls a model, only talks to a loopback host, never logs or keeps prompt or output text.
// Validated only against testing/fake-ollama.mjs, a synthetic server. No real Ollama or model has been contacted.
//
// A SERVER WITH ITS OWN QUEUE CAN UNDO THE GATEWAY'S ORDERING. Ollama generates a limited number of requests at once
// (OLLAMA_NUM_PARALLEL) and holds the rest in a first-come-first-served queue nobody outside can see. If the gateway
// runs more workers than that, it hands over jobs that only move from its own queue, where the policy decides, to
// Ollama's, where arrival order does. Those jobs report almost no waiting and a slow first token. Keep the gateway's
// `workers` no higher than the server's parallel limit. test/ollama-stream.test.mjs shows the effect.
const http = require('node:http');
const net = require('node:net');

const DEFAULT_URL = 'http://127.0.0.1:11434';
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const MAX_LINE = 16 * 1024 * 1024, MAX_TAGS_BYTES = 4 * 1024 * 1024, MAX_REFUSAL = 4096;

// Failures that may go away by themselves. Everything else (400, 404, 500, bad JSON, no prompt...) would only repeat:
// Ollama answers 500 when a model does not fit in memory, for example, and trying again costs another load.
const TRANSIENT = new Set(['upstream_unreachable', 'connect_timeout', 'first_token_timeout', 'stall_timeout', 'upstream_read_failed',
  'truncated_stream', 'upstream_http_408', 'upstream_http_429', 'upstream_http_502', 'upstream_http_503', 'upstream_http_504']);

// error.retryable: the cause is transient AND the user has not been shown any text that a second attempt would repeat.
function err(code, msg, visible = false) {
  return Object.assign(new Error(msg || code), {code, retryable: TRANSIENT.has(code) && !visible});
}

function checkBase(baseUrl) {
  let u;
  try { u = new URL(baseUrl); } catch { throw err('invalid_url', 'Ollama URL is not a valid URL'); }
  if (u.protocol !== 'http:' || !LOOPBACK.has(u.hostname)) throw err('not_loopback', 'Ollama URL must be http on loopback');
  return u.origin;
}

// Ollama can list models that run on a remote service and forward prompts there. That would break the promise that a
// prompt never leaves this machine, so such models are neither offered nor run.
const remoteName = name => /[-:]cloud$/i.test(name);
const REMOTE_MESSAGE = 'this model runs on a remote service, not on this machine';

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

// ---- What is installed, and is it usable -------------------------------------------------------------------------

function getJson(origin, path, timeoutMs) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0, status = 0, ended = false;
    const x = httpExchange({origin, path}, {
      connected() {}, broken() {},
      status(code) { status = code; },
      data(bytes) { size += bytes.length; if (size > MAX_TAGS_BYTES) x.destroy(); else parts.push(bytes); },
      end() { ended = true; },
      closed() {
        clearTimeout(timer);
        if (!ended) return reject(err('upstream_unreachable'));
        let json = null;
        try { json = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { /* reported as bad_response */ }
        resolve({status, json});
      }});
    const timer = setTimeout(() => x.destroy(), timeoutMs);
  });
}

// GET /api/tags. Read-only, never pulls. -> {available: [{name, sizeBytes}], reason, remoteExcluded}
// reason: null when at least one local model can be used, else unreachable | no_models | http_<status> | bad_response | not_loopback.
async function listModels({baseUrl = DEFAULT_URL, fetchFn, timeoutMs = 2000} = {}) {
  const none = (reason, remoteExcluded = 0) => ({available: [], reason, remoteExcluded});
  let origin, status, json;
  try { origin = checkBase(baseUrl); } catch (e) { return none(e.code); }
  try {
    if (fetchFn) {
      const r = await fetchFn(origin + '/api/tags', {signal: AbortSignal.timeout(timeoutMs), redirect: 'manual'});
      status = r.status; json = r.ok ? await r.json() : null;
    } else ({status, json} = await getJson(origin, '/api/tags', timeoutMs));
  } catch { return none('unreachable'); }
  if (status !== 200) return none('http_' + status);
  if (!json || (json.models !== null && !Array.isArray(json.models))) return none('bad_response');
  const named = (json.models ?? []).map(m => ({name: m?.name || m?.model, sizeBytes: Number.isFinite(m?.size) ? m.size : null,
    remote: !!(m?.remote_host || m?.remote_model)})).filter(m => typeof m.name === 'string' && m.name.length <= 200);
  const local = named.filter(m => !m.remote && !remoteName(m.name));
  const remoteExcluded = named.length - local.length;
  return local.length ? {available: local.map(({name, sizeBytes}) => ({name, sizeBytes})), reason: null, remoteExcluded} : none('no_models', remoteExcluded);
}

const isInstalled = (available, model) => available.some(m => m.name === model || m.name === model + ':latest');

// Health with a short cache: a dashboard may ask on every refresh, and simultaneous callers share one probe.
function createHealth({ttlMs = 2000, ...opts} = {}) {
  let cached = null, at = 0, probing = null;
  const list = async ({fresh = false} = {}) => {
    if (!fresh && cached && performance.now() - at < ttlMs) return cached;
    probing ??= listModels(opts).then(r => { cached = r; at = performance.now(); return r; }).finally(() => { probing = null; });
    return probing;
  };
  return {
    list,
    // -> {ok, reason, model, ageMs}. reason: null | unreachable | no_models | model_not_installed | remote_model | no_model_name | ...
    async check(model, {fresh = false} = {}) {
      const {available, reason} = await list({fresh});
      const why = reason && reason !== 'no_models' ? reason
        : typeof model !== 'string' || !model ? 'no_model_name'
        : remoteName(model) ? 'remote_model'
        : reason ?? (isInstalled(available, model) ? null : 'model_not_installed');
      return {ok: why === null, reason: why, model: model ?? null, ageMs: Math.max(0, Math.round(performance.now() - at))};
    },
    forget() { cached = null; },
  };
}

// One-off availability check used at start-up.
async function checkOllama({baseUrl = DEFAULT_URL, model, fetchFn, timeoutMs = 2000} = {}) {
  try { checkBase(baseUrl); } catch (e) { return {available: false, reason: e.code}; }
  if (!model || typeof model !== 'string') return {available: false, reason: 'no_model_name'};
  const h = await createHealth({baseUrl, fetchFn, timeoutMs}).check(model);
  return h.ok ? {available: true} : {available: false, reason: h.reason};
}

// ---- Prompts -----------------------------------------------------------------------------------------------------

const INSTRUCTION = 'Ignore the words above. Reply with one short sentence.', INSTRUCTION_TOKENS = 14;
const WORDS = 'the and for you was one our out day get has him his how man new now old see two way who boy did its let put say she too use car'.split(' ');

// promptFor for size-only demo jobs: text of about job.inputTokens tokens, so ordering by size orders by real work.
// Common three-letter words are chosen because each is normally one token and, with its space, four characters, the
// gateway's own estimate. That is an assumption about tokenizers: compare with usage.promptTokens on a real model.
// The words differ from the very first one for every job, because Ollama can skip the work for a beginning it has just
// processed, which would make a long prompt as cheap as a short one. A prompt longer than the model's context window
// is cut by the server, so keep demo sizes below it.
function sizedPrompt(job) {
  let a = 0x811c9dc5;
  for (const c of String(job.id)) a = Math.imul(a ^ c.charCodeAt(0), 0x01000193);
  const n = Math.max(1, Math.floor(job.inputTokens) - INSTRUCTION_TOKENS), words = new Array(n);
  for (let i = 0; i < n; i++) {
    a = (a + 0x6D2B79F5) | 0; // mulberry32
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    words[i] = WORDS[((t ^ (t >>> 14)) >>> 0) % WORDS.length];
  }
  return words.join(' ') + '\n' + INSTRUCTION;
}

// ---- Streaming ---------------------------------------------------------------------------------------------------

// Incremental NDJSON parser. Bytes may split inside a JSON line or a UTF-8 character.
function createNdjsonParser(onObject) {
  const dec = new TextDecoder('utf-8', {fatal: false}); // stream mode keeps partial code points
  let buf = '';
  const line = s => {
    if (!s.trim()) return;
    let o;
    try { o = JSON.parse(s); } catch { throw err('bad_upstream_json'); }
    if (!o || typeof o !== 'object') throw err('bad_upstream_json');
    onObject(o);
  };
  return {
    push(bytes) {
      let from = buf.length; // the part before this holds no newline
      buf += typeof bytes === 'string' ? bytes : dec.decode(bytes, {stream: true});
      let start = 0;
      for (let i; (i = buf.indexOf('\n', from)) >= 0; from = start) { const l = buf.slice(start, i); start = i + 1; line(l); }
      buf = buf.slice(start);
      if (buf.length > MAX_LINE) throw err('bad_upstream_json', 'upstream line is too long');
    },
    end() { buf += dec.decode(); const l = buf; buf = ''; line(l); },
  };
}

const count = v => Number.isFinite(v) && v >= 0 ? v : null;
const nsToMs = v => count(v) === null ? null : v / 1e6; // Ollama reports durations in nanoseconds

// Options
//   model                 default model; a job may name another in job.model
//   promptFor(job)        only for jobs without job.prompt, e.g. sizedPrompt. Without it such jobs fail with no_prompt
//   numPredict            output limit when the job has no maxTokens
//   options               extra Ollama model options, e.g. {num_ctx: 8192, temperature: 0}. Keep num_ctx the same for
//                         every request: Ollama reloads the model when it changes
//   think                 passed through when set; false asks a reasoning model to answer directly
//   connectTimeoutMs      until the connection is open              -> connect_timeout
//   firstTokenTimeoutMs   from then until anything is generated     -> first_token_timeout (covers Ollama's own queue,
//                         loading the model and reading the prompt; the response header only arrives with the first token)
//   stallTimeoutMs        longest silence once generation started   -> stall_timeout
//   deadlineMs            the whole request                         -> deadline
//   healthTtlMs           how long health() and listModels() reuse an answer
// A limit of 0 switches that timeout off. fetchFn replaces the HTTP client in tests.
function createOllamaWorker({model, baseUrl = DEFAULT_URL, fetchFn, promptFor, numPredict = 256, options = {}, think, deadlineMs = 0,
  connectTimeoutMs = 5000, firstTokenTimeoutMs = 120000, stallTimeoutMs = 30000, healthTtlMs = 2000, connect} = {}) {
  if (!model || typeof model !== 'string') throw new Error('model required');
  if (remoteName(model)) throw err('remote_model', REMOTE_MESSAGE);
  if (promptFor !== undefined && typeof promptFor !== 'function') throw new Error('promptFor must be a function');
  const origin = checkBase(baseUrl);
  const health = createHealth({baseUrl, fetchFn, ttlMs: healthTtlMs});

  function requestBody(job) {
    const chosen = job.model ?? model;
    if (typeof chosen !== 'string' || !chosen || chosen.length > 200) throw err('invalid_model', 'model must be a name');
    if (remoteName(chosen)) throw err('remote_model', REMOTE_MESSAGE);
    let prompt = job.prompt;
    if (prompt === undefined || prompt === null) prompt = promptFor?.(job);
    if (typeof prompt !== 'string' || !prompt.trim())
      throw err('no_prompt', 'this job has no prompt text, and a real model cannot run a job that is only a size');
    const limit = Number.isInteger(job.maxTokens) && job.maxTokens > 0 ? job.maxTokens : numPredict; // never negative: Ollama reads -1 as endless
    return JSON.stringify({model: chosen, prompt, stream: true, ...(think === undefined ? {} : {think}), options: {...options, num_predict: limit}});
  }

  return {
    mock: false,
    modelId: model,
    listModels: opts => health.list(opts),
    health: ({model: name = model, fresh} = {}) => health.check(name, {fresh}),

    // Settles only once the connection is closed: resolved if the final line arrived, otherwise rejected with
    // {code, retryable}. Closing the connection is how a client tells Ollama to stop generating.
    async run(job, ctx) {
      const body = requestBody(job);
      if (ctx.signal.aborted) throw err('aborted');
      return new Promise((resolve, reject) => {
        let exchange = null, failure = null, complete = false, visible = false, status = 0, refusal = '', phase, deadline;

        const stop = code => {
          if (!failure && !complete) failure = err(code, null, visible);
          exchange?.destroy();
        };
        const limit = (ms, code) => { clearTimeout(phase); if (ms > 0) phase = setTimeout(stop, ms, code); };
        const onAbort = () => stop('aborted');

        const parser = createNdjsonParser(o => {
          if (failure || complete) return;
          if (o.error) throw err('upstream_error'); // the message may quote the request, so it goes no further
          // o.thinking is a reasoning model working towards its answer. It proves the server is alive (see data below)
          // but it is not answer text, so it must neither be shown nor count as the first visible token.
          if (typeof o.response === 'string' && o.response) {
            if (o.response.trim()) visible = true;
            ctx.text(o.response); // blank text is passed on too: it is the spacing of the answer
          }
          if (o.done !== true) return;
          complete = true;
          // outputTokens counts everything generated, thinking included. Only numbers are taken from the final line;
          // its `context` field encodes the conversation and is ignored.
          ctx.usage?.({promptTokens: count(o.prompt_eval_count), outputTokens: count(o.eval_count), loadMs: nsToMs(o.load_duration),
            promptEvalMs: nsToMs(o.prompt_eval_duration), evalMs: nsToMs(o.eval_duration)});
          limit(1000, 'done'); // the server should now close; do not hold the slot if it does not
        });
        const parse = fn => { try { fn(); } catch (e) { stop(typeof e.code === 'string' ? e.code : 'worker_error'); } };
        // A missing model answers 404 with a JSON error. Any other 404 means this is not an Ollama server.
        const refusedAs = () => {
          let known = false;
          if (status === 404) { try { known = typeof JSON.parse(refusal).error === 'string'; } catch { /* not Ollama's format */ } }
          return known ? 'model_not_found' : 'upstream_http_' + status;
        };

        const on = {
          connected() { if (!failure) limit(firstTokenTimeoutMs, 'first_token_timeout'); },
          status(code) {
            status = code;
            if (code === 404) limit(1000, 'upstream_http_404'); // wait briefly for the reason
            else if (code !== 200) stop(refusedAs());
          },
          data(bytes) {
            if (failure || complete) return;
            if (status !== 200) { refusal += Buffer.from(bytes).toString('latin1'); if (refusal.length > MAX_REFUSAL) stop('upstream_http_' + status); return; }
            limit(stallTimeoutMs, 'stall_timeout');
            ctx.upstream?.(); // upstream activity of any kind, before any visible text
            parse(() => parser.push(bytes));
          },
          end() {
            if (failure || complete) return;
            if (status !== 200) return stop(refusedAs());
            parse(() => parser.end());
            if (!complete) stop('truncated_stream');
          },
          broken: stop,
          closed() {
            clearTimeout(phase); clearTimeout(deadline);
            ctx.signal.removeEventListener('abort', onAbort);
            if (complete) return resolve();
            failure ??= err('upstream_read_failed', null, visible);
            if (failure.code === 'upstream_unreachable') health.forget(); // do not report a stale "healthy"
            reject(failure);
          },
        };
        ctx.signal.addEventListener('abort', onAbort, {once: true});
        if (deadlineMs > 0) deadline = setTimeout(stop, deadlineMs, 'deadline');
        limit(connectTimeoutMs, 'connect_timeout');
        const request = {origin, path: '/api/generate', method: 'POST', body};
        exchange = fetchFn ? fetchExchange({...request, fetchFn}, on) : httpExchange({...request, connect}, on);
      });
    },
  };
}

module.exports = {createOllamaWorker, checkOllama, listModels, createHealth, sizedPrompt, createNdjsonParser};
