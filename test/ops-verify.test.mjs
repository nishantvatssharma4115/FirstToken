import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
