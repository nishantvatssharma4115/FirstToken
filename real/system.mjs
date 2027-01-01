// What macOS can say about the machine without administrator rights. Every value that cannot be read is null, never a guess.
//   memoryFree    percent, kern.memorystatus_level: the system's own estimate of memory that can still be handed out
//   swapMB        swap space in use
//   cpu           average number of CPU cores used by the model server since the previous sample (from its accumulated CPU time)
//   rssMB         memory the model server has touched and still holds
//   gpu           percent, "Device Utilization %" of the graphics driver, for the whole machine and not only the model
import {execFile} from 'node:child_process';
import os from 'node:os';
import fs from 'node:fs';

const run = (cmd, args) => new Promise(resolve => execFile(cmd, args, {timeout: 3000, maxBuffer: 4e6}, (e, out, err) => resolve(e ? '' : out + err))); // some tools write their answer to stderr
const cpuSeconds = t => { const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):([\d.]+)$/.exec(t); return m ? (+(m[1] ?? 0)) * 86400 + (+(m[2] ?? 0)) * 3600 + +m[3] * 60 + +m[4] : null; };

export function createSampler({pid, everyMs = 1000} = {}) {
  const samples = []; let last = null, timer = null, busy = false;
  async function sample() {
    if (busy) return; busy = true;
    const at = performance.now();
    const [sys, ps, gpu] = await Promise.all([run('sysctl', ['-n', 'kern.memorystatus_level', 'vm.swapusage']), pid ? run('ps', ['-o', 'rss=,time=', '-p', String(pid)]) : '', run('ioreg', ['-r', '-d', '1', '-w', '0', '-c', 'IOAccelerator'])]);
    const [level] = sys.split('\n'), swap = /used = ([\d.]+)M/.exec(sys), p = /^\s*(\d+)\s+(\S+)/.exec(ps), g = /"Device Utilization %"=(\d+)/.exec(gpu), cpu = p && cpuSeconds(p[2]);
    samples.push({at, memoryFree: level ? Number(level) : null, swapMB: swap ? Number(swap[1]) : null, rssMB: p ? Math.round(p[1] / 1024) : null,
      cpu: cpu !== null && last ? (cpu - last.cpu) / ((at - last.at) / 1000) : null, gpu: g ? Number(g[1]) : null});
    if (cpu !== null) last = {cpu, at};
    busy = false;
  }
  return {
    samples, sample,
    start() { sample(); timer = setInterval(sample, everyMs); return this; },
    stop() { clearInterval(timer); return samples; },
    // Averages over a stretch of time on the same clock as performance.now().
    between(from, to) {
      const s = samples.filter(x => x.at >= from && x.at <= to), of = k => s.map(x => x[k]).filter(v => v !== null), mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
      return {samples: s.length, gpu: mean(of('gpu')), cpu: mean(of('cpu')), rssMB: of('rssMB').length ? Math.max(...of('rssMB')) : null,
        memoryFreeMin: of('memoryFree').length ? Math.min(...of('memoryFree')) : null, swapMB: of('swapMB').length ? [of('swapMB')[0], of('swapMB').at(-1)] : null};
    },
  };
}

// Low Power Mode and battery power slow the graphics chip down, so results from different power states must not be mixed.
export async function powerState() {
  const [batt, set] = await Promise.all([run('pmset', ['-g', 'batt']), run('pmset', ['-g'])]);
  return {power: /AC Power/.test(batt) ? 'mains' : /Battery Power/.test(batt) ? 'battery' : null, lowPowerMode: /lowpowermode\s+1/.test(set)};
}

export async function batteryLow(limit = 20) {
  const batt = await run('pmset', ['-g', 'batt']), percent = /(\d+)%/.exec(batt)?.[1];
  return /Battery Power/.test(batt) && percent !== undefined && Number(percent) < limit;
}

// What a result depends on. No user name, host name or path.
export async function environment({server, model} = {}) {
  const [macos, power, build] = await Promise.all([run('sw_vers', ['-productVersion']), powerState(), run('llama-server', ['--version'])]);
  const version = /version: (.*)/.exec(build)?.[1] ?? null;
  let source = null; try { source = JSON.parse(fs.readFileSync(new URL('../.firsttoken/models/source.json', import.meta.url), 'utf8')); } catch { /* unknown origin */ }
  return {date: new Date().toISOString().slice(0, 10), chip: os.cpus()[0].model, cores: os.cpus().length, memoryGB: Math.round(os.totalmem() / 2 ** 30), macos: macos.trim(), node: process.version,
    ...power, runtime: 'llama.cpp', runtimeVersion: version,
    model: source && model?.endsWith(source.file) ? source : null, serverOptions: server?.args.filter((a, i, all) => !['--model', '--port'].includes(a) && !['--model', '--port'].includes(all[i - 1])) ?? null};
}

// Closing the lid puts a laptop to sleep whatever a program asks for, and the clock runs on. A timer that comes back much too late shows it.
// longest() is the longest such pause in ms since the last call, or 0.
export function watchPauses({every = 250, limit = 2000} = {}) {
  let last = performance.now(), worst = 0;
  const tick = () => { const now = performance.now(), gap = now - last - every; last = now; if (gap > limit) worst = Math.max(worst, gap); };
  const timer = setInterval(tick, every); timer.unref();
  return {longest() { tick(); const w = worst; worst = 0; return Math.round(w); }, stop() { clearInterval(timer); }};
}
