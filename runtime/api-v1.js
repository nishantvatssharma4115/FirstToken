'use strict';
// The v1 HTTP API: docs/INTERFACES.md section 5.
const fs = require('node:fs');
const path = require('node:path');
const {HttpError} = require('./errors');
const {send, readJson, sizeFrom, openSse} = require('./http');
const {listPolicies} = require('../scheduler/index.mjs');

function only(body, allowed) {
  for (const k of Object.keys(body)) if (!allowed.includes(k)) throw new HttpError(400, 'unknown_field', `unknown field; allowed: ${allowed.join(', ')}`);
  return body;
}
const missing = what => new HttpError(404, 'not_found', 'unknown ' + what);

function createApi({queue, worker, streams, metrics, experiments, burst, liveReason, champion, traceChampion = champion, idempotency, fleet = null, local = true, root, modelRoot = root, version, startedAt}) {
  const state = () => ({...queue.state(), estimator: champion.info});
  // A fleet's store still knows jobs that memory has forgotten or that an earlier coordinator finished.
  const job = id => queue.inspect(id) ?? fleet?.store.job(id) ?? (() => { throw missing('job'); })();
  const needFleet = () => fleet ?? (() => { throw new HttpError(409, 'not_in_fleet_mode', 'this needs worker processes: node fleet/launcher.mjs'); })();
  // A comparison ends when the person who asked for it goes away; otherwise live jobs would wait for nobody.
  const whileConnected = res => { const ac = new AbortController(); res.on?.('close', () => { if (!res.writableEnded) ac.abort(); }); return {signal: ac.signal}; };
  // The size a rule goes by. A worker that has the model's own tokenizer is asked; otherwise, or if that fails, characters / 4.
  async function measured(b) {
    const size = sizeFrom(b);
    if (typeof b.prompt !== 'string' || !worker.countTokens) return size;
    const n = await worker.countTokens(b.prompt).catch(() => null);
    if (!n) return size;
    const room = worker.roomFor?.(b.maxTokens);
    if (Number.isFinite(room) && n > room) throw new HttpError(400, 'prompt_too_long', `the prompt has ${n} tokens; with this answer limit the model has room for ${Math.max(0, room)}`);
    return {inputTokens: n, sizeSource: 'tokenizer'};
  }
  const reports = path.join(root, 'research', 'results');
  const readReport = file => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };

  const routes = [
    ['GET', '/v1/health', ({res}) => send(res, 200, {ok: true, uptimeMs: Date.now() - startedAt, version})],
    ['GET', '/v1/ready', async ({res}) => {
      const r = queue.readiness();
      if (worker.health) { // a real model server can be down while the queue is fine
        const h = await worker.health().catch(() => null);
        if (!h?.ok) { r.ready = false; r.reasons.push(h?.reason ?? 'model_unavailable'); }
      }
      send(res, r.ready ? 200 : 503, r);
    }],
    ['GET', '/v1/policies', ({res}) => send(res, 200, {policies: listPolicies().map(p => ({...p, live: !liveReason(p.id), liveReason: liveReason(p.id)}))})],
    ['GET', '/v1/state', ({res}) => send(res, 200, state())],
    ['GET', '/v1/explain', ({res}) => send(res, 200, queue.explain())],
    ['GET', '/v1/events', ({res}) => {
      const out = openSse(res), snap = state();
      out.write('snapshot', snap, snap.lastSeq);
      out.onClose(queue.subscribe(ev => out.write(ev.type, ev.id ? {...ev, job: queue.inspect(ev.id)} : ev, ev.seq)));
    }],
    ['POST', '/v1/jobs', async ({req, res}) => {
      const receivedAt = queue.clock();
      const b = only(await readJson(req), ['prompt', 'inputTokens', 'priority', 'tenant', 'deadlineMs', 'maxTokens', 'model', 'temperature', 'seed', 'stop']);
      const size = await measured(b);
      const create = stored => queue.inspect(queue.submit({...b, ...size, receivedAt}, {key: stored ?? null}).id); // a prompt is kept only for a real model, only until the job ends
      const key = req.headers['idempotency-key'], r = key === undefined ? {job: create()} : idempotency.once(key, b, create);
      send(res, 202, queue.inspect(r.job.id) ?? r.job, {location: '/v1/jobs/' + r.job.id, ...(r.replayed ? {'idempotency-replayed': 'true'} : {})});
    }],
    ['GET', '/v1/jobs/:id', ({res, id}) => send(res, 200, job(id))],
    ['DELETE', '/v1/jobs/:id', ({res, id}) => {
      if (!queue.inspect(id) && fleet?.store.job(id)) throw new HttpError(409, 'already_finished', 'job is ' + fleet.store.job(id).state);
      queue.cancel(id); send(res, 200, job(id));
    }],
    ['GET', '/v1/jobs/:id/stream', ({res, id}) => {
      const known = job(id), out = openSse(res); let done = false;
      if (known.stored) { out.write('end', {state: known.state, error: known.error, truncated: known.startedOutput}); return out.end(); } // its text was never stored
      const off = streams.follow(id, (type, data) => { out.write(type, data, type === 'text' ? data.i : undefined); if (type === 'end') { done = true; out.end(); } });
      if (!done) out.onClose(off);
    }],
    ['POST', '/v1/config', async ({req, res}) => send(res, 200, queue.configure(only(await readJson(req), ['policy', 'params', 'workers', 'maxQueue', 'timeoutMs', 'dropLate', 'maxQueuePerTenant'])))],
    ['POST', '/v1/reset', ({res}) => { worker.clearFaults?.(); queue.reset(); send(res, 200, state()); }],
    ['POST', '/v1/demo/burst', async ({req, res}) => send(res, 202, burst(only(await readJson(req), ['policy', 'params', 'scenario', 'dropLate'])))],
    ['POST', '/v1/faults', async ({req, res}) => {
      const b = only(await readJson(req), ['kind', 'count', 'factor', 'afterChunks', 'stopMs']);
      if (fleet) throw new HttpError(409, 'not_in_fleet_mode', 'in a fleet, use the failure lab: POST /v1/fleet/lab');
      if (!worker.injectFault) throw new HttpError(409, 'not_mock', 'faults can only be injected into the mock worker');
      if (queue.state().held) throw new HttpError(409, 'compare_running', 'a comparison is running; faults would distort it');
      let state;
      try { state = worker.injectFault(b); } catch (e) { if (e.code === 'invalid_fault') throw new HttpError(400, e.code, e.message); throw e; }
      queue.emit('fault', {kind: b.kind, count: b.count ?? 1, applied: false});
      send(res, 200, state);
    }],
    ['GET', '/v1/fleet', ({res}) => send(res, 200, fleet ? fleet.snapshot() : {mode: 'single'})],
    ['POST', '/v1/fleet/routing', async ({req, res}) => {
      const {strategy} = only(await readJson(req), ['strategy']), f = needFleet();
      if (!f.snapshot().strategies.includes(strategy)) throw new HttpError(400, 'invalid_strategy', 'strategy must be one of ' + f.snapshot().strategies.join(', '));
      send(res, 200, {routing: f.setRouting(strategy)});
    }],
    ['GET', '/v1/fleet/dead', ({res}) => send(res, 200, {jobs: needFleet().store.dead(50)})],
    ['GET', '/v1/fleet/history', ({res, query}) => {
      const after = Number(query.get('after') ?? 0);
      if (!Number.isSafeInteger(after) || after < 0) throw new HttpError(400, 'invalid_request', 'after must be a whole number');
      send(res, 200, {events: needFleet().store.history(after, 200)});
    }],
    ['POST', '/v1/fleet/lab', async ({req, res}) => {
      needFleet();
      // These controls end processes, and there is no sign-in.
      if (!local) throw new HttpError(403, 'local_only', 'the failure lab works only while the server listens on this computer alone');
      send(res, 200, await fleet.lab(await readJson(req)));
    }],
    ['GET', '/v1/experiments', ({res}) => send(res, 200, {experiments: experiments.list(), storage: {kind: experiments.store.kind, reason: experiments.store.reason}})],
    ['POST', '/v1/experiments', async ({req, res}) => {
      const b = only(await readJson(req), ['policies', 'seed', 'count', 'params', 'metric', 'label']);
      send(res, 201, await experiments.run(b, whileConnected(res)));
    }],
    ['GET', '/v1/experiments/:id', ({res, id}) => send(res, 200, experiments.get(id))],
    ['DELETE', '/v1/experiments/:id', ({res, id}) => { experiments.remove(id); send(res, 200, {deleted: id}); }],
    ['POST', '/v1/experiments/:id/replay', async ({res, id}) => send(res, 201, await experiments.replay(id, whileConnected(res)))],
    ['GET', '/v1/experiments/:id/export', ({res, id, query}) => {
      const format = query.get('format') ?? 'json', e = experiments.get(id);
      if (!['json', 'csv'].includes(format)) throw new HttpError(400, 'invalid_format', 'format must be json or csv');
      send(res, 200, format === 'csv' ? experiments.csv(e) : JSON.stringify(e, null, 2),
        {'content-type': (format === 'csv' ? 'text/csv' : 'application/json') + '; charset=utf-8', 'content-disposition': `attachment; filename="${e.id}.${format}"`});
    }],
    ['GET', '/v1/models', async ({res}) => {
      if (queue.state().mock) return send(res, 200, {mode: 'mock', selected: 'mock-worker', available: [], reason: 'Mock worker. Start with node serve.js --real to use llama.cpp and a downloaded model, or with FIRSTTOKEN_WORKER=ollama for an installed Ollama model.'});
      const {available = [], reason = 'unreachable'} = await worker.listModels?.().catch(() => ({})) ?? {};
      send(res, 200, {mode: worker.kind ?? 'ollama', selected: worker.modelId ?? null, available, reason,
        ...(worker.info ? {...worker.info, id: undefined, defaults: worker.defaults, promptCache: worker.cachePrompt, rates: worker.rates ?? null} : {})});
    }],
    ['GET', '/v1/registry', ({res}) => {
      let reg = null; try { reg = JSON.parse(readReport(path.join(modelRoot, 'mlops', 'registry.json'))); } catch { /* the estimator says why */ }
      send(res, 200, {...(reg && typeof reg === 'object' ? reg : {available: false}), estimator: traceChampion.info});
    }],
    // The line of models that read the prompt: its registry, which one is used now, and how it does. Counts only.
    ['GET', '/v1/prediction', ({res}) => {
      const read = (...p) => { try { return JSON.parse(readReport(path.join(modelRoot, ...p))); } catch { return null; } };
      send(res, 200, {registry: read('mlops', 'length', 'registry.json'), estimator: champion.info.task === 'answer_tokens' ? champion.info : null, live: queue.estimatorStatus()});
    }],
    ['GET', '/v1/research', ({res}) => {
      let names = []; try { names = fs.readdirSync(reports).filter(f => /^[\w-][\w.-]*\.json$/.test(f)).map(f => f.slice(0, -5)).sort(); } catch { /* none yet */ }
      send(res, 200, {reports: names});
    }],
    ['GET', '/v1/research/:id', ({res, id}) => { const s = /^[\w-][\w.-]*$/.test(id) ? readReport(path.join(reports, id + '.json')) : null; if (s === null) throw missing('report'); send(res, 200, s); }],
    ['GET', '/metrics', ({res}) => send(res, 200, metrics.render(queue, fleet?.snapshot()), {'content-type': 'text/plain; version=0.0.4; charset=utf-8'})],
  ].map(([method, pattern, run]) => ({method, run, re: new RegExp('^' + pattern.replace(':id', '([^/]+)') + '$')}));

  return {
    owns: p => p.startsWith('/v1/') || p === '/metrics',
    async handle(req, res, urlPath, query) {
      const here = routes.filter(r => r.re.test(urlPath)), method = req.method === 'HEAD' ? 'GET' : req.method;
      if (!here.length) throw new HttpError(404, 'not_found', 'no such route');
      const r = here.find(x => x.method === method);
      if (!r) throw new HttpError(405, 'method_not_allowed', 'method not allowed here', {allow: here.map(x => x.method).join(', ')});
      await r.run({req, res, query, id: r.re.exec(urlPath)[1]});
    },
  };
}
module.exports = {createApi};
