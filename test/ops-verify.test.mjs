import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn, execFileSync} from 'node:child_process';
import {overall, testStep} from '../ops/verify.mjs';

const root = path.resolve(import.meta.dirname, '..'), read = f => fs.readFileSync(path.join(root, f), 'utf8');

test('a skipped or failing test is never reported as a pass', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'firsttoken-ops-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const go = async body => { fs.writeFileSync(path.join(dir, 'x.test.mjs'), `import test from 'node:test';\n${body}`); return testStep(['x.test.mjs'], dir); };
  const good = await go("test('a', () => {});");
  assert.deepEqual([good.status, good.counts.passed], ['passed', 1]);
  const skipped = await go("test('a', () => {}); test('no socket', {skip: true}, () => {});");
  assert.deepEqual([skipped.status, skipped.counts.passed, skipped.counts.skipped], ['incomplete', 1, 1]);
  assert.match(skipped.output, /no socket/);
  const bad = await go("test('a', () => {}); test('broken', () => { throw new Error('x'); });");
  assert.deepEqual([bad.status, bad.counts.failed], ['failed', 1]);
  assert.match(bad.output, /broken/);
});

test('the overall verdict is passed only when every step passed', () => {
  const v = (...s) => overall(s.map(status => ({status})));
  assert.deepEqual([v('passed', 'passed'), v('passed', 'not run'), v('passed', 'incomplete'), v('incomplete', 'failed'), v()],
    ['passed', 'incomplete', 'incomplete', 'failed', 'incomplete']);
});

test('the container receives every file the server loads', () => {
  const copied = [...read('Containerfile').matchAll(/^COPY (.+) \S+$/gm)].flatMap(m => m[1].split(' '));
  const covered = f => copied.some(c => c === f || f.startsWith(c + '/') || (c === '*.js' && /^[^/]+\.js$/.test(f)));
  for (const c of copied) if (c !== '*.js') assert(fs.existsSync(path.join(root, c)), `Containerfile copies ${c}, which does not exist`);
  const seen = new Set(), queue = ['serve.js'];
  while (queue.length) {
    const f = queue.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    assert(covered(f), `the server loads ${f}, which the Containerfile does not copy`);
    if (!/\.m?js$/.test(f)) continue;
    for (const m of read(f).matchAll(/(?:require\(|import\(|from |import )['"](\.{1,2}\/[^'"]+)['"]/g)) {
      const base = path.join(path.dirname(f), m[1]);
      queue.push([base, base + '.js', base + '.json'].find(p => fs.existsSync(path.join(root, p)) && fs.statSync(path.join(root, p)).isFile()) ?? base);
    }
  }
  assert(seen.size > 5);
});

// Following imports misses files that are read from disk or requested by the browser. So copy exactly what the image would hold
// into an empty folder, start the server there, and load the whole page from it.
test('the files in the container are enough to run the server and load every page module', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'firsttoken-image-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  for (const [, sources, target] of read('Containerfile').matchAll(/^COPY (.+) (\S+)$/gm)) for (const source of sources.split(' ')) {
    const files = source === '*.js' ? fs.readdirSync(root).filter(f => f.endsWith('.js')) : [source];
    for (const f of files) fs.cpSync(path.join(root, f), target.endsWith('/') ? path.join(dir, target, path.basename(f)) : path.join(dir, target), {recursive: true});
  }
  const allowed = read('.dockerignore');
  for (const f of ['mlops/registry.json', 'mlops/registry.mjs', 'mlops/artifacts.mjs', 'mlops/drift.mjs', 'mlops/length/registry.json', 'ml/prompt-features.mjs', 'ml/length/artifacts']) assert(allowed.includes(`!${f}\n`), `.dockerignore leaves out ${f}`);
  for (const d of fs.readdirSync(dir, {withFileTypes: true}).filter(d => d.isDirectory())) assert(allowed.includes(`!${d.name}\n`), `.dockerignore leaves out ${d.name}`);

  // The image's own settings, except that a test must stay on this computer and must not claim a fixed port.
  const settings = Object.fromEntries(/^ENV (.+)$/m.exec(read('Containerfile'))[1].split(' ').map(s => s.split('=')));
  assert(settings.FIRSTTOKEN_ALLOWED_HOSTS && settings.FIRSTTOKEN_BIND);
  const child = spawn(process.execPath, ['serve.js'], {cwd: dir, env: {PATH: process.env.PATH, ...settings, FIRSTTOKEN_BIND: '127.0.0.1', FIRSTTOKEN_PORT: '0', FIRSTTOKEN_DB: 'off'}, stdio: ['ignore', 'pipe', 'pipe']});
  t.after(() => child.kill());
  const base = await new Promise((resolve, reject) => {
    let out = '';
    const read = d => { out += d; const m = /(http:\/\/127\.0\.0\.1:\d+)\/app\//.exec(out); if (m) resolve(m[1]); };
    child.stdout.on('data', read); child.stderr.on('data', read);
    child.on('exit', code => reject(new Error(`the server stopped with ${code}: ${out}`)));
  });
  const {estimator} = await fetch(base + '/v1/state').then(r => r.json());
  assert.equal(estimator.source, 'registry', estimator.reason);
  // The optional model that reads the prompt must be complete in there too, although nobody has switched it on here.
  const probe = "const r = require('./runtime/length-model.js').loadLengthModel(process.cwd(), 'prompt-ridge-v1'); console.log(JSON.stringify([r.info, r.create()?.predict({id: 1, prompt: 'Write a story', inputTokens: 50, maxTokens: 99})]))";
  const [info, guess] = JSON.parse(execFileSync(process.execPath, ['-e', probe], {cwd: dir, encoding: 'utf8'}));
  assert.equal(info.source, 'registry', info.reason); assert.equal(guess.source, 'model');
  const views = fs.readdirSync(path.join(root, 'web/app/views')).filter(f => f.endsWith('.mjs')); // main.mjs loads these by route name
  const seen = new Set(), queue = [base + '/app/', ...views.map(f => `${base}/app/views/${f}`)];
  while (queue.length) {
    const url = queue.pop();
    if (seen.has(url)) continue;
    seen.add(url);
    const r = await fetch(url), body = await r.text();
    assert.equal(r.status, 200, `the page needs ${new URL(url).pathname}, which the container does not hold`);
    const links = url.endsWith('/') ? /\b(?:src|href)=["']([\w./-]+)["']/g : /['"`](\.{0,2}\/[\w./-]+\.mjs)['"`]/g;
    for (const m of body.matchAll(links)) queue.push(new URL(m[1], url).href);
  }
  assert(seen.size > 20, `only ${seen.size} files were found`);
});

test('the container runs as a normal user and nothing is published beyond this machine', () => {
  const c = read('Containerfile');
  assert.match(c, /^USER node$/m);
  assert.match(c, /^HEALTHCHECK /m);
  const ports = [...read('ops/compose.yaml').matchAll(/^\s+- "?([\d.:]+:\d+)"?$/gm)].map(m => m[1]);
  assert.equal(ports.length, 3);
  for (const p of [...ports, /-p (\S+) firsttoken/.exec(c)[1]]) assert.match(p, /^127\.0\.0\.1:/);
  assert.match(read('.github/workflows/replay.yml'), /^permissions:\n {2}contents: read$/m);
});

test('dashboard and alerts only use metric names from the documented list', () => {
  const known = new Set(read('ops/RUNBOOK.md').match(/firsttoken_[a-z_]+/g));
  const used = (read('ops/alerts.yml') + read('ops/grafana/firsttoken.json')).match(/firsttoken_[a-z_]+/g);
  for (const name of used) assert(known.has(name.replace(/_bucket$/, '')), `${name} is not listed in ops/RUNBOOK.md`);
});
