// One command that checks the whole project:   node ops/verify.mjs   [--only build,tests,benchmark,research,artifacts,smoke]
// Prints a table and writes ops/last-verify.json. Exit code 0: every step passed. 1: something failed. 2: nothing failed,
// but a step or a test did not run, which is never reported as passed. With --only the file is not written and the exit
// code covers the chosen steps.
import {spawn} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cleanEnv = extra => {                              // the caller's own FirstToken settings must not change the result
  const env = {...process.env, ...extra};
  for (const k of Object.keys(env)) if ((k.startsWith('FIRSTTOKEN_') && !(k in extra)) || k === 'NODE_TEST_CONTEXT') delete env[k];
  return env;
};

function node(args, {timeoutMs = 120000, cwd = ROOT} = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, args, {cwd, env: cleanEnv({}), stdio: ['ignore', 'pipe', 'pipe']});
    let out = '', timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', d => out += d); child.stderr.on('data', d => out += d);
    child.on('error', e => { clearTimeout(timer); resolve({code: 1, out: out + e.message, timedOut}); });
    child.on('close', code => { clearTimeout(timer); resolve({code: code ?? 1, out, timedOut}); });
  });
}
const failed = (detail, output = '', counts) => ({status: 'failed', detail, output, counts});

// Reads the totals that node --test prints in TAP format.
export function readTap(text) {
  const n = k => Number(new RegExp(`^# ${k} (\\d+)$`, 'm').exec(text)?.[1] ?? NaN);
  const names = [...text.matchAll(/^\s*(?:not )?ok \d+ - (.*?) # (?:SKIP|TODO)\b.*$/gm)].map(m => m[1]);
  return {tests: n('tests'), passed: n('pass'), failed: n('fail'), cancelled: n('cancelled'), skipped: n('skipped'), todo: n('todo'), notRun: names};
}
export async function testStep(files = [], cwd = ROOT) {
  const r = await node(['--test', '--test-reporter=tap', ...files], {timeoutMs: 300000, cwd}), {notRun, ...c} = readTap(r.out);
  if (r.timedOut) return failed('timed out after 300 s', r.out);
  if (!Number.isFinite(c.tests)) return failed('no test totals were printed', r.out);
  const text = `${c.passed} of ${c.tests} passed, ${c.failed} failed, ${c.skipped} skipped`;
  if (r.code || c.failed || c.cancelled || !c.passed) {
    const lines = r.out.split('\n').filter(l => /^\s*not ok|^\s+(error|location):/.test(l) && !/subtestsFailed/.test(l));
    return failed(text, lines.join('\n'), c);
  }
  if (c.skipped || c.todo) return {status: 'incomplete', detail: text, output: 'Not run: ' + notRun.join('; '), counts: c};
  return {status: 'passed', detail: text, counts: c};
}

async function buildStep() {
  const page = path.join(ROOT, 'FirstToken.html');
  const hash = () => fs.existsSync(page) ? crypto.createHash('sha256').update(fs.readFileSync(page)).digest('hex') : null;
  const before = hash(), r = await node(['build.js']);
  if (r.code) return failed('node build.js failed', r.out);
  return before === hash() ? {status: 'passed', detail: 'FirstToken.html matches its sources'}
    : failed('FirstToken.html was out of date. It has been rebuilt: check it and run this again');
}
async function benchmarkStep() {
  const r = await node(['bench.js', '--check']);
  if (r.code) return failed('results differ from results/benchmark.json', r.out);
  const runs = JSON.parse(fs.readFileSync(path.join(ROOT, 'results/benchmark.json'))).runs, results = runs.reduce((n, x) => n + Object.keys(x.metrics).length, 0);
  return {status: 'passed', detail: `${results} results in ${runs.length} conditions match the reference`, counts: {results, conditions: runs.length}};
}
// The stored experiments carry a fingerprint of the code that made them, so old numbers cannot pass for current ones.
async function researchStep() {
  const r = await node(['research/run.mjs', '--check-fresh']);
  return r.code ? failed('stored results were made by other code; run node research/run.mjs', r.out) : {status: 'passed', detail: 'stored experiments were made by the current code'};
}
async function artifactStep() {
  const r = {code: 0}, v = {rows: []};
  for (const line of ['mlops/cli.mjs', 'mlops/length.mjs']) { // the models trained on the trace, and those that read the prompt
    const one = await node([line, 'verify', '--json']); r.code ||= one.code;
    try { v.rows.push(...JSON.parse(one.out).rows); } catch { return failed(`${line} did not finish`, one.out); }
  }
  const bad = v.rows.filter(x => !x.ok), counts = {checks: v.rows.length, failed: bad.length};
  return r.code || bad.length ? failed(`${bad.length} of ${v.rows.length} checks failed`, bad.map(x => `${x.item}: ${x.problems.join('; ')}`).join('\n'), counts)
    : {status: 'passed', detail: `${v.rows.length} checks of models, evaluations and the registry`, counts};
}

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer().once('error', reject).listen(0, '127.0.0.1', () => { const {port} = s.address(); s.close(() => resolve(port)); });
});
async function smokeStep() {
  const port = await freePort(), base = `http://127.0.0.1:${port}`, wait = ms => new Promise(r => setTimeout(r, ms));
  const child = spawn(process.execPath, ['serve.js'], {cwd: ROOT, env: cleanEnv({FIRSTTOKEN_PORT: String(port)}), stdio: ['ignore', 'pipe', 'pipe']});
  let log = '', exit = null;
  child.stdout.on('data', d => log += d); child.stderr.on('data', d => log += d);
  const closed = new Promise(r => child.on('close', (code, signal) => { exit = {code, signal}; r(); }));
  const call = async (route, options) => {
    const r = await fetch(base + route, {signal: AbortSignal.timeout(5000), ...options});
    if (!r.ok) throw new Error(`${route} answered ${r.status}`);
    return r.json();
  };
  try {
    let health;
    for (const end = Date.now() + 15000; !health; await wait(50)) {
      if (exit) return failed('the server stopped while starting', log);
      if (Date.now() > end) return failed('the server did not answer within 15 s', log);
      health = await call('/health').catch(() => null);
    }
    if (health.ok !== true) return failed('/health is not ok', JSON.stringify(health));
    const {ids} = await call('/demo/burst', {method: 'POST', body: '{}'});
    let s;
    for (const end = Date.now() + 60000; ; await wait(100)) {
      s = await call('/state');
      if (!s.queued.length && !s.running.length) break;
      if (Date.now() > end) return failed('the burst did not finish within 60 s', log);
    }
    const {done, failed: bad} = s.summary, counts = {requests: ids.length, done, failed: bad};
    if (done !== ids.length || bad) return failed(`${done} of ${ids.length} burst requests finished, ${bad} failed`, log, counts);
    child.kill('SIGTERM');
    await Promise.race([closed, wait(5000)]);
    if (!exit) return failed('the server did not stop within 5 s of SIGTERM', log, counts);
    if (exit.code !== 0) return failed(`the server stopped with ${exit.signal ?? 'code ' + exit.code}`, log, counts);
    return {status: 'passed', detail: `started, served ${done} of ${ids.length} mock requests, stopped cleanly`, counts};
  } catch (e) { return failed(e.message, log); } finally { if (!exit) child.kill('SIGKILL'); }
}

const STEPS = {build: buildStep, tests: testStep, benchmark: benchmarkStep, research: researchStep, artifacts: artifactStep, smoke: smokeStep};
export function overall(steps) {
  if (steps.some(s => s.status === 'failed')) return 'failed';
  return steps.every(s => s.status === 'passed') && steps.length ? 'passed' : 'incomplete';
}

async function main(argv) {
  const only = argv[0] === '--only' ? (argv[1] ?? '').split(',') : null;
  if ((argv.length && !only) || only?.some(n => !STEPS[n])) { console.error(`Use --only with some of: ${Object.keys(STEPS).join(', ')}`); return 1; }
  const started = performance.now(), run = async name => {
    if (only && !only.includes(name)) return {name, status: 'not run', seconds: 0, detail: 'left out by --only'};
    const t = performance.now(), r = await STEPS[name]().catch(e => failed(e.message, e.stack));
    return {name, status: r.status, seconds: Math.round(performance.now() - t) / 1000, detail: r.detail, counts: r.counts, output: r.output};
  };
  const steps = [await run('build')];                    // the tests read the built page, so this one goes first
  steps.push(...await Promise.all(Object.keys(STEPS).slice(1).map(run)));
  const verdict = overall(steps), count = s => steps.filter(x => x.status === s).length;
  for (const s of steps) console.log(`${s.name.padEnd(10)} ${s.status.toUpperCase().padEnd(11)} ${s.seconds.toFixed(1).padStart(6)} s  ${s.detail}`);
  for (const s of steps) if (s.output && s.status !== 'passed') console.log(`\n--- ${s.name}\n${s.output.trim().split('\n').slice(-40).join('\n')}`);
  console.log(`\n${verdict.toUpperCase()}: ${count('passed')} of ${steps.length} steps passed, ${count('failed')} failed, ${count('incomplete')} incomplete, ${count('not run')} not run.`);
  if (!only) fs.writeFileSync(path.join(ROOT, 'ops/last-verify.json'), JSON.stringify({verdict, at: new Date().toISOString(),
    seconds: Math.round(performance.now() - started) / 1000, node: process.version, platform: `${os.platform()} ${os.release()} ${os.arch()}`,
    cpus: os.cpus().length, memoryGb: Math.round(os.totalmem() / 2 ** 30), steps: steps.map(({output, ...s}) => s)}, null, 2) + '\n');
  return overall(only ? steps.filter(s => s.status !== 'not run') : steps) === 'passed' ? 0 : verdict === 'failed' ? 1 : 2;
}
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) process.exitCode = await main(process.argv.slice(2));
