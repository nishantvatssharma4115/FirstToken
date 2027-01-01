// Three demonstrations. Each one states what should happen BEFORE it acts, does one thing to a real process, reads the result from
// the public API like any client would, and compares. A difference is printed as a difference and ends with exit code 1.
const wait = ms => new Promise(r => setTimeout(r, ms));
async function call(base, method, path, body, headers = {}) {
  const r = await fetch(base + path, {method, headers: {...(body ? {'content-type': 'application/json'} : {}), ...headers}, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(5000)});
  const j = await r.json().catch(() => ({}));
  return {status: r.status, body: j};
}
// The coordinator may be away for a moment in the third demonstration, so "no answer" means "ask again" until the time is up.
async function until(what, ms, ask) {
  const end = performance.now() + ms; let last;
  while (performance.now() < end) { try { last = await ask(); if (last) return last; } catch (e) { last = e.message; } await wait(50); }
  throw new Error(`waited ${ms / 1000} s for: ${what}`);
}
// Follows one answer the way the app does: every piece has a number, known numbers are dropped.
function follow(base, id) {
  const seen = {pieces: [], repeated: 0, end: null, broken: false}, ac = new AbortController();
  const done = (async () => {
    const r = await fetch(`${base}/v1/jobs/${id}/stream`, {signal: ac.signal}), text = new TextDecoder(); let buffer = '';
    for await (const chunk of r.body) {
      buffer += text.decode(chunk, {stream: true});
      for (let cut; (cut = buffer.indexOf('\n\n')) >= 0; buffer = buffer.slice(cut + 2)) {
        const block = buffer.slice(0, cut), type = /^event: (.*)$/m.exec(block)?.[1], data = /^data: (.*)$/m.exec(block)?.[1];
        if (type === 'text') { const t = JSON.parse(data); if (seen.pieces[t.i] !== undefined) seen.repeated++; else seen.pieces[t.i] = t.text; }
        if (type === 'end') seen.end = JSON.parse(data);
      }
    }
  })().catch(() => { seen.broken = true; });
  return {seen, done, stop: () => ac.abort()};
}
const job = async (base, id) => (await call(base, 'GET', '/v1/jobs/' + id)).body;
const fleet = async base => (await call(base, 'GET', '/v1/fleet')).body;
const ready = (base, n) => until(`${n} ready workers`, 15000, async () => (await fleet(base)).workers?.filter(w => w.state === 'ready').length >= n);
const submit = async (base, body, headers) => { const r = await call(base, 'POST', '/v1/jobs', body, headers); if (r.status !== 202) throw new Error(`the request was refused: ${r.status} ${r.body.error}`); return r.body.id; };
const ended = j => ['done', 'failed', 'cancelled'].includes(j.state) && j;
const words = n => `${n} attempt${n === 1 ? '' : 's'}`;

export const DEMOS = {
  worker: {
    title: 'A worker dies before any text was shown',
    system: {workers: 3, speeds: [0.5, 0.5, 0.5]},
    async run({base, launcher, say, expect}) {
      await ready(base, 3);
      say('Three worker processes are ready. Each one has one place.');
      const id = await submit(base, {inputTokens: 16000});
      const victim = (await until('an assignment', 5000, async () => { const j = await job(base, id); return j.assignment && j.firstTextMs === null && j; })).assignment.worker;
      say(`${id} runs on ${victim}, which is still reading the prompt. No text has been shown.`);
      say('Expected: the request goes back to the queue, another worker takes it, and the person sees one complete answer.');
      const stream = follow(base, id);
      await launcher.act('kill', {workerId: victim});
      say(`The process ${victim} was killed (SIGKILL). It could not say goodbye: the coordinator notices by its silence.`);
      const j = await until('the end of the request', 40000, async () => ended(await job(base, id)));
      await Promise.race([stream.done, wait(1000)]); stream.stop();
      expect('the request is done', j.state === 'done', j.state + (j.error ? ` (${j.error})` : ''));
      expect('another worker finished it', j.assignment?.worker !== victim, String(j.assignment?.worker));
      expect('it took 2 attempts', j.attempts === 2, words(j.attempts));
      expect('no piece of text came twice or is missing', stream.seen.repeated === 0 && stream.seen.pieces.length > 0 && !stream.seen.pieces.includes(undefined), `${stream.seen.pieces.length} pieces, ${stream.seen.repeated} repeated`);
      await launcher.act('restart', {workerId: victim});
      const back = await until(`${victim} is ready again`, 15000, async () => (await fleet(base)).workers.find(w => w.workerId === victim && w.state === 'ready'));
      expect(`${victim} is back as a new process`, !!back, `process ${back.incarnation}`);
    },
  },
  output: {
    title: 'A worker dies after text was shown',
    system: {workers: 3, speeds: [0.2, 0.2, 0.2]},
    async run({base, launcher, say, expect}) {
      await ready(base, 3);
      const id = await submit(base, {inputTokens: 200}), stream = follow(base, id);
      const j0 = await until('the first text', 15000, async () => { const j = await job(base, id); return j.state === 'streaming' && stream.seen.pieces.length > 0 && j; });
      const victim = j0.assignment.worker, before = stream.seen.pieces.length;
      say(`${id} is being answered by ${victim}. The person has read ${before} piece${before === 1 ? '' : 's'} of the answer.`);
      say('Expected: the request fails with a clear reason. It is NOT run again, because a second answer could say something else.');
      await launcher.act('kill', {workerId: victim});
      say(`The process ${victim} was killed.`);
      const j = await until('the end of the request', 30000, async () => ended(await job(base, id)));
      await Promise.race([stream.done, wait(1000)]); stream.stop();
      expect('the request failed', j.state === 'failed', j.state);
      expect('the reason is interrupted_after_output', j.error === 'interrupted_after_output', String(j.error));
      expect('there was 1 attempt, although two workers were free', j.attempts === 1, words(j.attempts));
      expect('the person was told', stream.seen.end?.error === 'interrupted_after_output', JSON.stringify(stream.seen.end));
    },
  },
  coordinator: {
    title: 'The coordinator dies and comes back',
    system: {workers: 2, speeds: [0.5, 0.5]},
    async run({base, launcher, say, expect}) {
      await ready(base, 2);
      const sized = [];
      for (let i = 0; i < 6; i++) sized.push(await submit(base, {inputTokens: 6000}));
      const key = 'demo-private-1', privateBody = {prompt: 'This sentence is private and must not be stored. '.repeat(100)};
      const secret = await submit(base, privateBody, {'idempotency-key': key});
      await until('two running requests', 8000, async () => (await fleet(base)).workers.filter(w => w.active > 0).length === 2);
      const before = await fleet(base);
      say(`Six requests that only state a size, and one with private text (${secret}), are in. Two are running, the others wait.`);
      say('Expected: the six are finished after the restart. The private one is reported as "send it again", because its text was never stored.');
      await launcher.crashCoordinator();
      const after = await until('the new coordinator', 15000, async () => { const f = await fleet(base); return f.epoch > before.epoch && f; });
      say(`The coordinator was killed and started again. Its life number went from ${before.epoch} to ${after.epoch}.`);
      const all = await until('all requests to end', 60000, async () => { const js = await Promise.all([...sized, secret].map(id => job(base, id))); return js.every(ended) && js; });
      const p = all.pop(), done = all.filter(j => j.state === 'done').length;
      expect('the six requests are done', done === 6, `${done} done${all.filter(j => j.error).map(j => `, ${j.id} ${j.error}`).join('')}`);
      expect('none of them was lost or doubled', new Set(all.map(j => j.id)).size === 6, `${new Set(all.map(j => j.id)).size} different requests`);
      expect('the private one must be sent again', p.state === 'failed' && p.error === 'resubmit_required', `${p.state} (${p.error})`);
      const again = await submit(base, privateBody, {'idempotency-key': key});
      expect('the same key still finds the same request', again === secret, `${again}`);
      const back = await until('both workers again', 15000, async () => { const w = (await fleet(base)).workers.filter(x => x.state === 'ready'); return w.length === 2 && w; }).catch(() => []);
      expect('both workers registered again by themselves', back.length === 2, `${back.length} ready`);
    },
  },
};

export async function runDemo(name, launcher, print) {
  const demo = DEMOS[name], t0 = performance.now(); let wrong = 0;
  const at = () => `${((performance.now() - t0) / 1000).toFixed(1).padStart(5)} s  `;
  print(`\n${demo.title}\n${'-'.repeat(demo.title.length)}\nThe workers are synthetic: separate processes on this computer that wait instead of computing.`);
  const say = text => print(at() + text);
  const expect = (what, ok, seen) => { if (!ok) wrong++; print(`${at()}${ok ? 'As expected' : 'DIFFERENT  '}  ${what}. Seen: ${seen}.`); };
  try { await demo.run({base: launcher.url, launcher, say, expect}); } catch (e) { wrong++; say(`The demonstration stopped: ${e.message}`); }
  print(wrong ? `${wrong} result${wrong === 1 ? ' differs' : 's differ'} from what was expected.` : 'Everything happened as expected.');
  return wrong === 0;
}
