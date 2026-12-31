// How does this machine really run the model? Talks to llama-server directly, without the gateway, so that nothing of ours is in the way.
//
//   node real/characterize.mjs [--save] [--only cold,read,write,together,queue,cache,steady]     about 10 minutes, needs the model file
//
// Prompts here are generated words of a chosen size and answers are forced to a chosen length: this measures the machine, not a
// workload. Order within each part is shuffled, so that a slow drift of the machine does not look like an effect of size.
import {createRequire} from 'node:module';
import {parseArgs} from 'node:util';
import {fileURLToPath} from 'node:url';
import {createSampler, environment, powerState} from './system.mjs';
import {sleep, mean, median, sd, rng, shuffle, leastSquares, round, save} from './client.mjs';
const require = createRequire(import.meta.url);
const {startLlamaServer, findModel} = require('../runtime/llama-server.js'), {createLlamaWorker} = require('../llama-worker.js'), {sizedPrompt} = require('../ollama-worker.js');

const {values: args} = parseArgs({options: {save: {type: 'boolean', default: false}, only: {type: 'string'}}});
const only = args.only?.split(','), wanted = k => !only || only.includes(k), out = {}, r = rng(20261231);
const model = findModel(fileURLToPath(new URL('../.firsttoken/models', import.meta.url)), process.env.FIRSTTOKEN_LLAMA_MODEL);
let server, worker, sampler, serial = 0;
async function open(options) {
  server = await startLlamaServer({model, context: 4096, ...options});
  worker = createLlamaWorker({baseUrl: server.url, cachePrompt: Boolean(options?.cache)});
  await worker.health(); sampler = createSampler({pid: server.pid}).start();
}
async function close() { sampler.stop(); await server.stop(); await sleep(500); }

// One request, seen from the client side of the socket. Times in ms from the moment it was sent.
async function ask({input = 64, output = 32, prompt} = {}) {
  const sent = performance.now(), t = {sent, headers: null, packet: null, first: null, marks: []}, now = () => performance.now() - sent; let tokens = 0, usage;
  await worker.run({id: 'c' + (++serial), inputTokens: Math.max(1, input - 30), prompt: prompt ?? sizedPrompt({id: 'c' + serial, inputTokens: Math.max(1, input - 30)}), maxTokens: output, generation: {ignoreEos: true}},
    {signal: AbortSignal.timeout(180000), headers() { t.headers ??= now(); }, upstream() { t.packet ??= now(); }, tokens(n) { tokens = n; },
      text(s) { if (s.trim()) t.first ??= now(); t.marks.push([now(), tokens]); }, usage(u) { usage = u; }});
  t.done = now(); return {...t, ...usage};
}
const speeds = q => ({readRate: q.promptTokens / q.promptEvalMs * 1000, writeRate: (q.outputTokens - 1) / q.evalMs * 1000});
const tell = (...a) => console.log(...a);

if (wanted('cold')) {
  const runs = [];
  for (let i = 0; i < 3; i++) { await open({parallel: 1}); const first = await ask({input: 200, output: 8}), second = await ask({input: 200, output: 8}); runs.push({loadMs: server.loadMs, firstMs: first.first, secondMs: second.first}); await close(); }
  out.coldStart = {note: 'Time from starting the process until it is ready, then the first and the second request. The model file was probably still in the operating system\'s file cache.', runs: runs.map(x => ({loadMs: round(x.loadMs, 0), firstRequestMs: round(x.firstMs, 1), secondRequestMs: round(x.secondMs, 1)}))};
  tell('cold', out.coldStart.runs);
}

if (['read', 'write'].some(wanted)) {
  await open({parallel: 1}); await ask();
  if (wanted('read')) {
    const sizes = [64, 128, 256, 512, 1024, 2048, 3500], rows = [];
    for (const input of shuffle(sizes.flatMap(s => Array(5).fill(s)), r)) { const q = await ask({input, output: 2}); rows.push({size: input, tokens: q.promptTokens, promptMs: q.promptEvalMs, firstMs: q.first ?? q.marks[0]?.[0]}); }
    const [a, b] = leastSquares(rows.map(x => [x.tokens]), rows.map(x => x.firstMs));
    out.reading = {fit: {overheadMs: round(a), msPerToken: round(b, 4), tokensPerSecond: round(1000 / b, 0)}, bySize: sizes.map(s => { const g = rows.filter(x => x.size === s); return {tokens: round(mean(g.map(x => x.tokens)), 0), firstTextMs: round(median(g.map(x => x.firstMs)), 1), spreadMs: round(sd(g.map(x => x.firstMs)), 1), serverPromptMs: round(median(g.map(x => x.promptMs)), 1), tokensPerSecond: round(median(g.map(x => x.tokens / x.promptMs * 1000)), 0)}; })};
    tell('reading', out.reading.fit); console.table(out.reading.bySize);
  }
  if (wanted('write')) {
    const cells = [[64, 32], [64, 128], [64, 384], [1500, 128], [3400, 128]], rows = [];
    for (const [input, output] of shuffle(cells.flatMap(c => Array(4).fill(c)), r)) { const q = await ask({input, output}); rows.push({input, output, rate: speeds(q).writeRate, onePerChunk: q.marks.filter(([, n], i, m) => i > 0 && n - m[i - 1][1] === 1).length / Math.max(1, q.marks.length - 1), chunkGap: median(q.marks.slice(1).map(([t], i) => t - q.marks[i][0]))}); }
    out.writing = {bySize: cells.map(([input, output]) => { const g = rows.filter(x => x.input === input && x.output === output); return {promptTokens: input, answerTokens: output, tokensPerSecond: round(median(g.map(x => x.rate)), 1), lowest: round(Math.min(...g.map(x => x.rate)), 1), highest: round(Math.max(...g.map(x => x.rate)), 1), medianGapMs: round(median(g.map(x => x.chunkGap)), 2)}; }),
      chunksCarryingOneToken: round(mean(rows.map(x => x.onePerChunk)), 4)};
    tell('writing', out.writing.chunksCarryingOneToken); console.table(out.writing.bySize);
  }
  await close();
}

if (wanted('together')) {
  await open({parallel: 4}); await ask(); const rows = [];
  for (const k of shuffle([1, 2, 4, 1, 2, 4, 1, 2, 4], r)) { // a fixed amount of work, k requests in flight at any time
    const jobs = Array.from({length: 8}, () => ({input: 400, output: 96})), begin = performance.now(), results = [];
    await Promise.all(Array.from({length: k}, async () => { while (jobs.length) results.push(await ask(jobs.shift())); }));
    const took = performance.now() - begin, spans = results.map(q => [q.sent + q.first, q.sent + q.marks.at(-1)[0]]), sys = sampler.between(begin, performance.now());
    rows.push({k, tokensPerSecond: 8 * 96 / took * 1000, firstMs: median(results.map(q => q.first)), gapMs: median(results.map(q => (q.marks.at(-1)[0] - q.first) / 95)), worstGapMs: Math.max(...results.flatMap(q => q.marks.slice(1).map(([t], i) => t - q.marks[i][0]))), doneMs: median(results.map(q => q.done)), tookMs: took,
      writingTogether: Math.max(...spans.map(([s]) => spans.filter(([a, b]) => a <= s && b > s).length)), gpu: sys.gpu, cpu: sys.cpu});
  }
  out.together = {note: '8 requests of about 400 prompt and exactly 96 answer tokens, k at a time, 3 repeats, 4 server slots', byLevel: [1, 2, 4].map(k => { const g = rows.filter(x => x.k === k), m = f => median(g.map(x => x[f])); return {inFlight: k, writingTogether: Math.min(...g.map(x => x.writingTogether)), answerTokensPerSecond: round(m('tokensPerSecond'), 1), wholeWorkloadMs: round(m('tookMs'), 0), firstTextMs: round(m('firstMs'), 0), gapPerTokenMs: round(m('gapMs'), 1), longestGapMs: round(m('worstGapMs'), 0), finishedMs: round(m('doneMs'), 0), gpuPercent: round(m('gpu'), 0), cpuCores: round(m('cpu'), 2)}; })};
  console.table(out.together.byLevel);
  await close();
}

if (wanted('queue')) { // is there a second queue behind ours?
  await open({parallel: 2}); await ask(); const begin = performance.now();
  const four = await Promise.all([0, 1, 2, 3].map(async i => { await sleep(i * 5); return ask({input: 100, output: 96}); }));
  const metric = async name => { const m = new RegExp(`^${name} (\\S+)`, 'm').exec(await fetch(server.url + '/metrics').then(x => x.text())); return m ? Number(m[1]) : null; };
  const crowd = Promise.all([0, 1, 2, 3].map(() => ask({input: 100, output: 96}))); await sleep(500);
  out.hiddenQueue = {note: '4 requests sent to a server with 2 slots', firstTextMs: four.map(q => round(q.first, 0)), headersMs: four.map(q => round(q.headers, 0)), processing: await metric('llamacpp:requests_processing'), deferred: await metric('llamacpp:requests_deferred')};
  await crowd; tell('queue', out.hiddenQueue, round(performance.now() - begin, 0)); await close();
}

if (wanted('cache')) {
  const same = sizedPrompt({id: 'same', inputTokens: 1500}), rows = {};
  for (const cache of [true, false]) { await open({parallel: 1, cache}); await ask(); rows[cache ? 'on' : 'off'] = []; for (let i = 0; i < 3; i++) { const q = await ask({prompt: same, output: 4}); rows[cache ? 'on' : 'off'].push({firstTextMs: round(q.first ?? q.marks[0][0], 0), promptTokens: q.promptTokens, fromCache: q.cachedTokens}); } await close(); }
  out.prefixCache = {note: 'The same prompt three times in a row', ...rows}; tell('cache', JSON.stringify(rows));
}

if (wanted('steady')) { // the same work again and again: does it slow down?
  await open({parallel: 2}); await ask(); const begin = performance.now(), rows = [];
  await Promise.all([0, 1].map(async () => { while (performance.now() - begin < 150000) { const q = await ask({input: 400, output: 128}); rows.push({at: performance.now() - begin, rate: speeds(q).writeRate, read: speeds(q).readRate}); } }));
  const part = (a, b, k) => round(median(rows.filter(x => x.at >= a && x.at < b).map(x => x[k])), 1), sys = sampler.between(begin, performance.now());
  out.steady = {seconds: 150, requests: rows.length, writeRatePerRequest: [0, 1, 2, 3, 4].map(i => part(i * 30000, (i + 1) * 30000, 'rate')), readRate: [0, 1, 2, 3, 4].map(i => part(i * 30000, (i + 1) * 30000, 'read')), system: Object.fromEntries(Object.entries(sys).map(([k, v]) => [k, Array.isArray(v) ? v : round(v, 2)]))};
  tell('steady', JSON.stringify(out.steady)); await close();
}

if (args.save) { await open({parallel: 1}); const environmentNow = await environment({server, model}); await close(); save((await powerState()).lowPowerMode ? 'real-hardware-low-power' : 'real-hardware', {kind: 'real model', what: 'Speed of one local language model on one machine, measured without the gateway', environment: environmentNow, ...out}); }
