// A SYNTHETIC llama-server for tests: the same routes and the same stream as llama.cpp 0.7.0 (build 11669), no model. Its format was
// copied from a recording of the real server. Requests beyond `slots` wait inside it, first come first served, as in the real one.
// A prompt that contains FAULT:<name> makes that request go wrong; see the names in `respond`.
import http from 'node:http';
import {once} from 'node:events';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const words = s => s.split(/\s+/).filter(Boolean).length;
const OVERHEAD = 30; // tokens the chat template adds

export async function startFakeLlama({slots = 2, context = 4096, readMsPerToken = 0.05, tokenMs = 2, answer = 12, port = 0} = {}) {
  const state = {loading: false, active: 0, peak: 0, waiting: [], served: 0, closedEarly: 0, bodies: [], hang: false, waitPeak: 0, flaked: new Set()};
  const free = () => { state.active--; state.waiting.shift()?.(); };
  async function slot() { if (state.active >= slots) await new Promise(r => { state.waiting.push(r); state.waitPeak = Math.max(state.waitPeak, state.waiting.length); }); state.active++; state.peak = Math.max(state.peak, state.active); }
  const json = (res, status, o) => { res.writeHead(status, {'content-type': 'application/json'}); res.end(JSON.stringify(o)); };
  const refuse = (res, code, message, type) => json(res, code, {error: {code, message, type}});

  async function respond(b, res) {
    const prompt = b.messages[0].content, fault = /FAULT:([\w-]+)/.exec(prompt)?.[1], total = words(prompt) + OVERHEAD;
    if (total > context) return refuse(res, 400, 'request exceeds the available context size', 'exceed_context_size_error');
    if (fault === 'http-500') return refuse(res, 500, 'something broke', 'server_error');
    if (fault === 'not-json') { res.writeHead(200, {'content-type': 'text/event-stream'}); return res.end('data: {"choices": [\n\n'); }
    let gone = false; res.on('close', () => { if (!res.writableEnded) { gone = true; state.closedEarly++; } });
    await slot();
    try {
      if (gone) return;
      const t0 = performance.now(), send = o => res.write('data: ' + JSON.stringify({object: 'chat.completion.chunk', model: 'fake', ...o}) + '\n\n');
      const delta = (d, rest = {}) => send({choices: [{finish_reason: null, index: 0, delta: d}], ...rest});
      if (fault === 'silent') { while (!gone) await sleep(5); return; }
      res.writeHead(200, {'content-type': 'text/event-stream'});
      delta({role: 'assistant', content: null}, {prompt_progress: {total, cache: 0, processed: 0, time_ms: 0}});
      if (fault === 'stall') { while (!gone) await sleep(5); return; }
      // cut-early: the connection drops after progress and before any text. flaky: the same, but only the first time for a prompt.
      if (fault === 'cut-early' || (fault === 'flaky' && !state.flaked.has(prompt))) { state.flaked.add(prompt); await sleep(2); return res.destroy(); }
      await sleep(total * readMsPerToken);
      const promptMs = performance.now() - t0, timings = n => ({cache_n: 0, prompt_n: total, prompt_ms: promptMs, predicted_n: n, predicted_ms: performance.now() - t0 - promptMs});
      delta({role: 'assistant', content: null}, {timings: timings(0), prompt_progress: {total, cache: 0, processed: total, time_ms: promptMs}});
      if (fault === 'refused-midway') { send({error: {code: 500, message: prompt, type: 'server_error'}}); return res.end(); }
      const wanted = Number(/ANSWER:(\d+)/.exec(prompt)?.[1] ?? answer), n = fault === 'empty' ? 0 : Math.min(wanted, b.max_tokens ?? wanted);
      for (let i = 1; i <= n && !gone; i++) {
        await sleep(tokenMs);
        if (fault === 'crash' && i === 4) return res.destroy();
        if (fault === 'split-utf8' && i === 2) { // one emoji, cut in the middle of its bytes
          const bytes = Buffer.from('data: ' + JSON.stringify({choices: [{finish_reason: null, index: 0, delta: {content: '🌍 '}}], timings: timings(i)}) + '\n\n'), at = bytes.indexOf(0xF0) + 2;
          res.write(bytes.subarray(0, at)); await sleep(5); res.write(bytes.subarray(at)); continue;
        }
        if (fault === 'big') { delta({content: 'x'.repeat(20000)}, {timings: timings(i)}); continue; } // more than a slow reader can buffer
        delta({content: fault === 'blank' ? ' ' : i === 1 ? 'word1' : ' word' + i}, {timings: timings(i)});
      }
      if (gone) return;
      if (fault === 'cut') return res.end(); // ends without saying that it is finished
      send({choices: [{finish_reason: wanted > n && n > 0 ? 'length' : 'stop', index: 0, delta: {}}]});
      send({choices: [], usage: {completion_tokens: n, prompt_tokens: total}, timings: timings(n)});
      res.end('data: [DONE]\n\n'); state.served++;
    } finally { free(); }
  }

  const server = http.createServer(async (req, res) => {
    let s = ''; for await (const d of req) s += d;
    if (state.hang) return;
    if (state.loading) return refuse(res, 503, 'Loading model', 'unavailable_error');
    if (req.url === '/health') return json(res, 200, {status: 'ok'});
    if (req.url === '/props') return json(res, 200, {total_slots: slots, model_alias: 'fake-model', model_path: '/somewhere/fake-model.gguf', build_info: 'fake', default_generation_settings: {n_ctx: context}});
    if (req.url === '/metrics' && !state.noMetrics) { res.writeHead(200); return res.end(`llamacpp:requests_processing ${state.active}\nllamacpp:requests_deferred ${state.waiting.length}\n`); }
    let b; try { b = JSON.parse(s); } catch { return refuse(res, 400, 'parse error', 'invalid_request_error'); }
    if (req.url === '/tokenize') return json(res, 200, {tokens: Array(words(b.content)).fill(1)});
    if (req.url === '/apply-template') return json(res, 200, {prompt: 'template '.repeat(OVERHEAD) + b.messages[0].content});
    if (req.url === '/v1/chat/completions') { state.bodies.push({...b, messages: undefined}); return respond(b, res).catch(() => res.destroy()); }
    refuse(res, 404, 'File Not Found', 'not_found_error');
  });
  server.listen(port, '127.0.0.1'); await once(server, 'listening');
  return {url: `http://127.0.0.1:${server.address().port}`, port: server.address().port, state, async close() { server.closeAllConnections(); await new Promise(r => server.close(r)); }};
}

// node testing/fake-llama.mjs [port]     to look at the web application in its real-model mode without a model
if (process.argv[1]?.endsWith('fake-llama.mjs')) {
  const f = await startFakeLlama({port: Number(process.argv[2] ?? 8099), readMsPerToken: 1, tokenMs: 20, answer: 80}); console.log(`SYNTHETIC llama-server on ${f.url}`);
}
