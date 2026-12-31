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
const {err, checkBase, requestJson, createLineParser, parseObject, streamRequest} = require('./runtime/upstream');

const DEFAULT_URL = 'http://127.0.0.1:11434';

// Ollama can list models that run on a remote service and forward prompts there. That would break the promise that a
// prompt never leaves this machine, so such models are neither offered nor run.
const remoteName = name => /[-:]cloud$/i.test(name);
const REMOTE_MESSAGE = 'this model runs on a remote service, not on this machine';

// ---- What is installed, and is it usable -------------------------------------------------------------------------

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
    } else ({status, json} = await requestJson(origin, '/api/tags', {timeoutMs}));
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

// Incremental NDJSON parser: one JSON object per line.
const createNdjsonParser = onObject => createLineParser(line => { if (line.trim()) onObject(parseObject(line)); });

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

    async run(job, ctx) {
      const body = requestBody(job);
      if (ctx.signal.aborted) throw err('aborted');
      return streamRequest({request: {origin, path: '/api/generate', body}, fetchFn, connect, ctx,
        limits: {connect: connectTimeoutMs, first: firstTokenTimeoutMs, stall: stallTimeoutMs, deadline: deadlineMs},
        onUnreachable: () => health.forget(), // do not report a stale "healthy"
        // A missing model answers 404 with a JSON error. Any other 404 means this is not an Ollama server.
        refusedAs(status, text) {
          let known = false;
          if (status === 404) { try { known = typeof JSON.parse(text).error === 'string'; } catch { /* not Ollama's format */ } }
          return known ? 'model_not_found' : 'upstream_http_' + status;
        },
        parser: emit => createNdjsonParser(o => {
          if (emit.over) return;
          if (o.error) throw err('upstream_error'); // the message may quote the request, so it goes no further
          // o.thinking is a reasoning model working towards its answer. It proves the server is alive, but it is not answer
          // text, so it must neither be shown nor count as the first visible token.
          emit.text(o.response);
          if (o.done !== true) return;
          emit.finish();
          // outputTokens counts everything generated, thinking included. Only numbers are taken from the final line;
          // its `context` field encodes the conversation and is ignored.
          ctx.usage?.({promptTokens: count(o.prompt_eval_count), outputTokens: count(o.eval_count), loadMs: nsToMs(o.load_duration),
            promptEvalMs: nsToMs(o.prompt_eval_duration), evalMs: nsToMs(o.eval_duration)});
        })});
    },
  };
}

module.exports = {createOllamaWorker, checkOllama, listModels, createHealth, sizedPrompt, createNdjsonParser};
