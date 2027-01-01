'use strict';
// Adapter for a local llama.cpp server (llama-server, streaming POST /v1/chat/completions).
// Never downloads a model, only talks to a loopback host, never logs or keeps prompt or answer text.
//
// llama-server has a fixed number of slots. A request beyond that number waits inside the server, first come first served,
// where no scheduling rule of ours can see it. So this adapter reads the number of slots, and the gateway refuses to run
// more workers than that (maxParallel).
const {err, checkBase, requestJson, createLineParser, parseObject, streamRequest} = require('./runtime/upstream');

const count = v => Number.isFinite(v) && v >= 0 ? v : null;
const LEFTOVER = 8; // tokens kept free, because the chat template can add a few that a count of the prompt alone cannot see

// llama-server answers errors as {"error": {"code", "message", "type"}}. The message may quote the request, so only the type is used.
function refusedAs(status, text) {
  let type = null, message = '';
  try { const e = JSON.parse(text).error; type = e?.type; message = String(e?.message ?? ''); } catch { /* not llama.cpp's format */ }
  if (status === 503 && /loading model/i.test(message)) return 'model_loading';
  if (type === 'exceed_context_size_error') return 'context_exceeded';
  return 'upstream_http_' + status;
}

// Server-sent events: only `data:` lines matter. A line starting with a colon is a keep-alive.
const createEventParser = (onObject, onDone) => createLineParser(line => {
  if (!line.startsWith('data:')) { if (/^error:/.test(line)) throw err('upstream_error'); return; }
  const text = line.slice(5).trim();
  if (text === '[DONE]') onDone(); else if (text) onObject(parseObject(text));
});

// Options
//   baseUrl               where llama-server listens
//   defaults              {maxTokens, temperature, seed}, used when a request does not say
//   cachePrompt           false: every prompt is read in full, so that a request costs the same whatever ran before it
//   promptFor(job)        text for a job that only declares a size; without it such jobs fail with no_prompt
//   rates                 {inputRate, outputRate} in tokens per second, measured on this machine, for rules that weigh reading against writing
//   releaseTimeoutMs      after a stopped request: how long to wait at most until the server has really let go of it (see letGo)
//   connectTimeoutMs, firstTokenTimeoutMs (until the first packet), stallTimeoutMs (longest silence after that), deadlineMs (everything)
function createLlamaWorker({baseUrl, fetchFn, connect, promptFor, defaults = {}, cachePrompt = false, rates, deadlineMs = 0,
  connectTimeoutMs = 5000, firstTokenTimeoutMs = 120000, stallTimeoutMs = 30000, releaseTimeoutMs = 30000, healthTtlMs = 1000} = {}) {
  const origin = checkBase(baseUrl), base = {maxTokens: 256, temperature: 0, seed: 1, ...defaults};
  // `slots` outlives `info`: the limit on workers must not vanish while the server is away.
  let info = null, slots = null, overhead = null, health = null, healthAt = -Infinity;

  // What is loaded. Kept until a request fails to reach the server; every health check asks again, because a server may have
  // been replaced without any check seeing it down.
  async function describe({fresh = false} = {}) {
    if (info && !fresh) return info;
    const {status, json: p} = await requestJson(origin, '/props');
    if (status !== 200 || !p) throw err(status === 503 ? 'model_loading' : 'bad_response');
    const file = typeof p.model_path === 'string' ? p.model_path.split(/[\\/]/).pop() : null;
    const next = {id: typeof p.model_alias === 'string' && p.model_alias && !/[\\/]/.test(p.model_alias) ? p.model_alias : file ?? 'local model', file,
      slots: count(p.total_slots), contextPerSlot: count(p.default_generation_settings?.n_ctx), build: typeof p.build_info === 'string' ? p.build_info : null};
    if (info?.id !== next.id) overhead = null; // another model may have another chat template
    slots = next.slots;
    return info = next;
  }
  async function probe() {
    try {
      const {status, json} = await requestJson(origin, '/health');
      if (status === 503) { info = null; return {ok: false, reason: 'model_loading'}; }
      if (status !== 200 || json?.status !== 'ok') return {ok: false, reason: 'bad_response'};
      await describe({fresh: true});
      return {ok: true, reason: null};
    } catch (e) { info = null; return {ok: false, reason: e.code === 'upstream_unreachable' ? 'unreachable' : e.code ?? 'bad_response'}; }
  }
  const tokens = async content => {
    const {status, json} = await requestJson(origin, '/tokenize', {body: {content, add_special: false}});
    if (status !== 200 || !Array.isArray(json?.tokens)) throw err('bad_response');
    return json.tokens.length;
  };

  // Closing the connection does not stop the server at once. While it writes, it notices after one token. While it reads a prompt, it reads
  // to the end first: up to 3.7 s were measured for a prompt of about 3,300 tokens. Until then its slot is taken, and a request sent now
  // would wait inside the server. So a stopped run ends here only when the server works on no more requests than those that are being
  // answered. A server that does not tell (no /metrics) cannot be waited for.
  const answering = new Set();
  async function working() {
    try { const {status, text} = await requestJson(origin, '/metrics'), m = /^llamacpp:requests_processing (\d+)/m.exec(text); return status === 200 && m ? Number(m[1]) : null; } catch { return null; }
  }
  async function letGo() {
    for (const end = performance.now() + releaseTimeoutMs; performance.now() < end; await new Promise(r => setTimeout(r, 20))) {
      const n = await working(); if (n === null || n <= answering.size) return;
    }
  }

  const worker = {
    mock: false, kind: 'llama', rates, defaults: base, cachePrompt,
    get modelId() { return info?.id ?? null; },
    get info() { return info; },
    get maxParallel() { return slots; },
    async health({fresh = false} = {}) {
      if (fresh || !health || performance.now() - healthAt > healthTtlMs) { healthAt = performance.now(); health = probe(); }
      return {...await health, model: worker.modelId};
    },
    async listModels() {
      const h = await worker.health();
      return {available: h.ok ? [{name: info.id, sizeBytes: null}] : [], reason: h.reason};
    },
    // How many tokens the model will read for this prompt, chat template included. Runs in the server's request thread, not in a slot.
    async countTokens(prompt) {
      await describe(); // roomFor() needs the context size, also just after the server has been away
      if (overhead === null) {
        const {status, json} = await requestJson(origin, '/apply-template', {body: {messages: [{role: 'user', content: 'x'}]}});
        if (status !== 200 || typeof json?.prompt !== 'string') throw err('bad_response');
        overhead = await tokens(json.prompt) - await tokens('x');
      }
      return overhead + await tokens(prompt);
    },
    // Longest prompt that leaves room for the answer, or null when unknown.
    roomFor: maxTokens => info?.contextPerSlot ? info.contextPerSlot - (maxTokens ?? base.maxTokens) - LEFTOVER : null,

    async run(job, ctx) {
      const prompt = job.prompt ?? promptFor?.(job);
      if (typeof prompt !== 'string' || !prompt.trim()) throw err('no_prompt', 'this job has no prompt text, and a real model cannot run a job that is only a size');
      // The name can only be checked against what is loaded, so ask if that is not known (the server may have been away).
      if (job.model && job.model !== (await describe()).id) throw err('model_not_found', 'this model is not loaded');
      if (ctx.signal.aborted) throw err('aborted');
      const g = job.generation ?? {};
      const body = JSON.stringify({messages: [{role: 'user', content: prompt}], stream: true, stream_options: {include_usage: true},
        max_tokens: job.maxTokens ?? base.maxTokens, temperature: g.temperature ?? base.temperature, seed: g.seed ?? base.seed, ...(g.stop ? {stop: g.stop} : {}), ...(g.ignoreEos ? {ignore_eos: true} : {}),
        cache_prompt: cachePrompt, return_progress: true, timings_per_token: true});
      const me = {}, mine = {...ctx, headers() { answering.add(me); ctx.headers?.(); }};
      try { return await streamRequest({request: {origin, path: '/v1/chat/completions', body}, fetchFn, connect, ctx: mine, refusedAs,
        limits: {connect: connectTimeoutMs, first: firstTokenTimeoutMs, stall: stallTimeoutMs, deadline: deadlineMs},
        onUnreachable() { health = null; info = null; },
        parser(emit) {
          let finishReason = null, usage = null;
          const over = () => {
            if (emit.over) return;
            if (!finishReason) throw err('truncated_stream');
            emit.finish();
            ctx.usage?.({...usage, finishReason});
          };
          return createEventParser(o => {
            if (emit.over) return;
            if (o.error) throw err(o.error?.type === 'exceed_context_size_error' ? 'context_exceeded' : 'upstream_error');
            const p = o.prompt_progress, t = o.timings, c = o.choices?.[0];
            if (p) ctx.progress?.({processed: count(p.processed), total: count(p.total), cached: count(p.cache)});
            if (t) {
              // The model server's own clock and count. prompt_n leaves out what came from its cache.
              const read = count(t.prompt_n), cached = count(t.cache_n) ?? 0;
              usage = {promptTokens: read === null ? null : read + cached, cachedTokens: cached, outputTokens: count(t.predicted_n), promptEvalMs: count(t.prompt_ms), evalMs: count(t.predicted_ms)};
              ctx.tokens?.(usage.outputTokens);
            }
            if (c?.finish_reason) finishReason = c.finish_reason === 'length' ? 'length' : 'stop';
            emit.text(c?.delta?.content);
          }, over);
        }}); }
      catch (e) { answering.delete(me); if (e.code !== 'upstream_unreachable') await letGo(); throw e; }
      finally { answering.delete(me); }
    },
  };
  return worker;
}
module.exports = {createLlamaWorker, refusedAs};
