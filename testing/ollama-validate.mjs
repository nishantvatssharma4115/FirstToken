// Bounded check of a local Ollama model: 6 short prompts one at a time, then 4 at once.
//   node testing/ollama-validate.mjs --model NAME [--url http://127.0.0.1:11434]
//   node testing/ollama-validate.mjs --fake [--fake-parallel N]    synthetic server, only to test this script
// Prints timings and counts. Prompts are built in, answers are counted and dropped, nothing is written to disk, and no
// model is ever pulled. At most 48 tokens per answer and 5 minutes in all. Exit code: 0 ok, 1 a request failed, 2 cannot run.
import {createRequire} from 'node:module';
import {parseArgs} from 'node:util';
import {startFakeOllama} from './fake-ollama.mjs';
const {createOllamaWorker} = createRequire(import.meta.url)('../ollama-worker.js');

const PROMPTS = ['Name a colour and say why you like it.', 'What is rain?', 'Describe a chair in one sentence.',
  'Why do cats sleep so much?', 'Give one tip for learning to cook.', 'What does a bridge do?'];
const AT_ONCE = 4, MAX_TOKENS = 48;

const {values: args} = parseArgs({options: {model: {type: 'string'}, url: {type: 'string'}, fake: {type: 'boolean', default: false}, 'fake-parallel': {type: 'string', default: '4'}}});
if (args.fake === Boolean(args.model)) {
  console.error('Use either --model NAME (an installed Ollama model) or --fake (synthetic server).');
  process.exit(2);
}

const median = a => a.slice().sort((x, y) => x - y)[Math.floor((a.length - 1) / 2)];
const ms = v => v === null || v === undefined ? 'unknown' : v.toFixed(0) + ' ms';
// Most streams that were between their first and last token at the same moment.
const peakOverlap = rs => Math.max(0, ...rs.map(a => rs.filter(b => b.first !== null && b.first <= a.first && b.last > a.first).length));

const fake = args.fake ? await startFakeOllama({parallel: Number(args['fake-parallel']), loadMs: 200, msPerPromptToken: 2, tokenMs: 8, count: 20}) : null;
try {
  const worker = createOllamaWorker({model: args.model ?? 'fake', baseUrl: fake?.url ?? args.url, deadlineMs: 120000});
  const signal = AbortSignal.timeout(300000);
  const ask = async i => {
    const t0 = performance.now(), r = {first: null, last: null, usage: null, error: null};
    await worker.run({id: 'check-' + i, inputTokens: 10, prompt: PROMPTS[i], maxTokens: MAX_TOKENS}, {signal,
      text(chunk) { if (chunk.trim()) { r.last = performance.now(); r.first ??= r.last; } }, usage(u) { r.usage = u; }}).catch(e => { r.error = e.code; });
    r.ttft = r.first === null ? null : r.first - t0;
    const speed = r.usage?.evalMs ? (r.usage.outputTokens / r.usage.evalMs * 1000).toFixed(1) + ' tokens/s' : 'speed unknown';
    r.line = r.error ? `FAILED ${r.error}` : `first token ${ms(r.ttft)}, model load ${ms(r.usage?.loadMs)}, ${r.usage?.promptTokens ?? '?'} prompt + ${r.usage?.outputTokens ?? '?'} output tokens, ${speed}`;
    return r;
  };

  console.log(fake ? 'SYNTHETIC SERVER: no model was run, so these numbers say nothing about real speed.' : `Ollama model ${args.model}`);
  const health = await worker.health();
  if (!health.ok) {
    console.error(`Cannot run: ${health.reason}`);
    const {available} = await worker.listModels();
    if (available.length) console.error('Installed: ' + available.map(m => m.name).join(', '));
    process.exitCode = 2;
  } else {
    const single = [];
    console.log('\nOne at a time');
    for (let i = 0; i < PROMPTS.length; i++) { single.push(await ask(i)); console.log(`  ${i + 1}  ${single[i].line}`); }
    console.log(`\n${AT_ONCE} at once`);
    const together = await Promise.all(Array.from({length: AT_ONCE}, (_, i) => ask(i)));
    together.forEach((r, i) => console.log(`  ${i + 1}  ${r.line}`));

    const failed = [...single, ...together].filter(r => r.error).length;
    const warm = single.slice(1).filter(r => r.ttft !== null).map(r => r.ttft), busy = together.filter(r => r.ttft !== null).map(r => r.ttft);
    if (warm.length && busy.length) console.log(`\nMedian first token: ${ms(median(warm))} alone (first request left out: it may load the model), ${ms(median(busy))} with ${AT_ONCE} at once; slowest ${ms(Math.max(...busy))}`);
    const peak = peakOverlap(together);
    console.log('Concurrency: ' + (peak === 0 ? 'cannot tell, the answers were too short'
      : peak === 1 ? 'NOT real. The server answered one request at a time behind its own queue, so run the gateway with 1 worker or raise OLLAMA_NUM_PARALLEL.'
      : peak < AT_ONCE ? `partial. At most ${peak} of ${AT_ONCE} were generating together, so run the gateway with ${peak} workers.`
      : `real. All ${AT_ONCE} were generating at the same time.`));
    if (failed) { console.log(`${failed} request(s) failed.`); process.exitCode = 1; }
  }
} finally { await fake?.close(); }
