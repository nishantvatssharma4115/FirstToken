// What the commands do. Each function returns plain data; cli.mjs prints it.
import fs from 'node:fs';
import path from 'node:path';
import {ROOT, checkArtifact, loadTrace, manifestPath, sha256} from './artifacts.mjs';
import {appendEvent, championStack, checkRegistry, loadRegistry, updateRegistry, writeAtomic} from './registry.mjs';
import {evaluate as compare} from './evaluate.mjs';

const refuse = message => { throw Object.assign(new Error(message), {refused: true}); };
const LABELS = {onTime: 'onTimePoints', longP95: 'longP95', ttftP99: 'ttftP99', totalP95: 'totalP95', mae: 'mae'};

// line: another family of models with its own registry, folder, gates and evidence (mlops/length.mjs). Without it, the estimators trained on the trace.
export function createLifecycle({root = ROOT, now = () => new Date(), line = null} = {}) {
  const dir = line?.dir ?? 'mlops', file = path.join(root, dir, 'registry.json'), policyFile = path.join(root, dir, 'policy.json');
  const change = fn => updateRegistry(file, fn, line?.artifacts);
  let trace;
  const data = () => trace ??= loadTrace(root);
  const at = () => now().toISOString();
  const policyText = () => fs.readFileSync(policyFile);
  const entry = (reg, id) => reg.models.find(m => m.id === id) ?? refuse(`${id} is not registered`);
  const trusted = (id, pinned) => {
    const c = line ? line.check(id, pinned) : checkArtifact(id, {root, trace: data(), pinned});
    if (!c.ok) refuse(`${id} was refused: ${c.problems.join('; ')}`);
    return c;
  };
  const readEvaluation = e => {
    const bytes = fs.readFileSync(path.join(root, e.file));
    if (sha256(bytes) !== e.sha256) refuse(`${e.file} has changed since it was written`);
    return JSON.parse(bytes);
  };

  // A line judges by files that were measured elsewhere. If one of them is different now, the verdict is about something else.
  const evidenceProblems = e => !line ? [] : Object.values(readEvaluation(e).evidence).filter(x => { let now = null; try { now = sha256(fs.readFileSync(path.join(root, x.file))); } catch { /* missing */ } return now !== x.sha256; }).map(x => `${x.file} is not what it was at the evaluation. Evaluate again`);

  // Everything that would make an old evaluation meaningless today.
  function evaluationProblems(reg, m) {
    const e = m.evaluation;
    if (!e) return ['it has not been evaluated'];
    const p = [];
    if (e.verdict !== 'pass') p.push(`its evaluation did not pass (${e.verdict})`);
    if (e.champion !== reg.champion) p.push(`it was compared with ${e.champion}, but the champion is now ${reg.champion}`);
    if (e.manifestSha256 !== m.manifestSha256) p.push('the artifact is not the one that was evaluated');
    if (e.policySha256 !== sha256(policyText())) p.push(`${dir}/policy.json has changed since the evaluation`);
    try { p.push(...evidenceProblems(e)); } catch (x) { p.push(x.refused ? x.message : `${e.file} cannot be read`); }
    return p;
  }
  const scheduling = e => Object.fromEntries(e.checks.filter(c => LABELS[c.id])
    .map(c => [LABELS[c.id], {change: c.change, low: c.low, high: c.high, limit: c.limit, unit: c.unit, result: c.result}]));

  return {
    root, file,
    registry: () => loadRegistry(file, line?.artifacts),

    register(id, {champion = false} = {}) {
      const c = trusted(id), val = c.manifest.metrics?.val ?? {};
      return change(reg => {
        const old = reg.models.find(m => m.id === id);
        if (old) refuse(old.manifestSha256 === c.manifestSha256 ? `${id} is already registered`
          : `${id} is already registered with other contents. Artifacts never change: give the new model a new id`);
        if (champion && reg.champion) refuse(`${reg.champion} is the champion. Evaluate ${id} and promote it instead`);
        const m = {id, kind: c.manifest.kind, status: 'candidate', manifest: manifestPath(id, line?.artifacts), manifestSha256: c.manifestSha256,
          featureVersion: c.manifest.featureVersion, metrics: line ? line.metrics(c.manifest) : {valMae: val.mae ?? null, valSpearman: val.spearman ?? null,
            valCoverage80: val.coverage80 ?? null}, evaluation: null, decision: null};
        reg.models.push(m);
        appendEvent(reg, {at: at(), type: 'registered', model: id, note: line ? 'Hashes, task and feature version checked.' : 'Hashes, dataset, split and feature version checked.'});
        if (champion) {
          const when = at(), reason = 'First champion. There was no earlier model to compare it with.';
          m.status = 'champion'; reg.champion = id;
          m.decision = {at: when, verdict: 'promoted', reasons: [reason], scheduling: {}};
          appendEvent(reg, {at: when, type: 'promoted', model: id, note: reason});
        }
        return m;
      });
    },

    evaluate(id, {policy: override} = {}) {
      const reg = loadRegistry(file), broken = checkRegistry(reg);
      if (broken.length) refuse('The registry is not consistent: ' + broken.join('; '));
      if (!reg.champion) refuse('There is no champion to compare with');
      if (id === reg.champion) refuse(`${id} is the champion`);
      const m = entry(reg, id), champion = entry(reg, reg.champion);
      const a = trusted(champion.id, champion.manifestSha256), b = trusted(id, m.manifestSha256);
      const text = policyText(), policy = override ?? JSON.parse(text), started = performance.now();
      const r = line ? line.compare({id, manifestSha256: b.manifestSha256, policy}) : compare({champion: a.model, candidate: b.model, rows: data().val, policy});
      const when = at(), earlier = reg.events.filter(e => e.type === 'evaluated').length;
      const record = line ? {format: 1, at: when, candidate: id, champion: champion.id, verdict: r.verdict, reasons: r.reasons, checks: r.checks, evidence: r.evidence, evaluationsBefore: earlier,
        inputs: {policySha256: sha256(text), championManifestSha256: a.manifestSha256, candidateManifestSha256: b.manifestSha256}} : {format: 1, at: when, candidate: id, champion: champion.id, verdict: r.verdict, reasons: r.reasons,
        checks: r.checks, mae: r.mae, claimedMae: {champion: a.manifest.metrics?.val?.mae ?? null, candidate: b.manifest.metrics?.val?.mae ?? null},
        rows: {...r.rows, range: data().split.val}, evaluationsBefore: earlier, conditions: r.conditions, sensitivity: r.sensitivity,
        method: {scheduler: policy.scheduler, grid: policy.grid, uncertainty: policy.uncertainty, node: process.version,
          seconds: Math.round(performance.now() - started) / 1000},
        inputs: {policySha256: sha256(text), datasetSha256: data().sha256, championManifestSha256: a.manifestSha256,
          candidateManifestSha256: b.manifestSha256}};
      const name = `${dir}/evaluations/${id}-vs-${champion.id}-${when.replace(/[-:]|\.\d+/g, '')}.json`, out = JSON.stringify(record, null, 1) + '\n';
      fs.mkdirSync(path.join(root, dir, 'evaluations'), {recursive: true});
      writeAtomic(path.join(root, name), out);
      change(now => {
        if (now.champion !== champion.id) refuse('The champion changed during the evaluation. Run it again');
        const n = entry(now, id);
        n.evaluation = {at: when, champion: champion.id, verdict: r.verdict, reasons: r.reasons, scheduling: line ? {} : scheduling(r), ...(line && {checks: r.checks}), file: name,
          sha256: sha256(out), policySha256: record.inputs.policySha256, manifestSha256: b.manifestSha256};
        appendEvent(now, {at: when, type: 'evaluated', model: id,
          note: `${r.verdict} against ${champion.id}. ${r.reasons.join(' ') || 'Every check passed.'}`});
      });
      return record;
    },

    promote(id, {override = false, reason = ''} = {}) {
      const known = entry(loadRegistry(file), id);
      trusted(id, known.manifestSha256);                 // an override never covers a tampered or mismatched artifact
      return change(reg => {
        const m = entry(reg, id);
        if (reg.champion === id) refuse(`${id} is already the champion`);
        const problems = evaluationProblems(reg, m);
        if (problems.length && !override) refuse(`${id} was not promoted: ${problems.join('; ')}`);
        if (problems.length && !reason.trim()) refuse('An override needs a reason: --override --reason "..."');
        const forced = problems.length > 0, when = at();
        const reasons = forced ? [`Override: ${reason.trim()}`, ...problems.map(p => `Not met: ${p}`)] : ['Every check passed.', ...(reason ? [reason] : [])];
        const old = reg.models.find(x => x.id === reg.champion);
        if (old) old.status = 'retired';
        m.status = 'champion'; reg.previous = reg.champion; reg.champion = id;
        m.decision = {at: when, verdict: 'promoted', reasons, scheduling: m.evaluation?.scheduling ?? {}, ...(forced && {override: true})};
        appendEvent(reg, {at: when, type: 'promoted', model: id, note: reasons.join(' '), ...(forced && {override: true})});
        return m;
      });
    },

    reject(id, {reason = ''} = {}) {
      return change(reg => {
        const m = entry(reg, id), e = m.evaluation;
        if (reg.champion === id) refuse(`${id} is the champion. Use rollback`);
        if (!reason.trim() && (!e || e.verdict === 'pass'))
          refuse(e ? `${id} passed its evaluation. Rejecting it needs --reason "..."` : `${id} has not been evaluated. Give --reason "..."`);
        const when = at(), reasons = [...(reason.trim() ? [reason.trim()] : []), ...(e && e.verdict !== 'pass' ? e.reasons : [])];
        m.status = 'rejected';
        m.decision = {at: when, verdict: 'rejected', reasons, scheduling: e?.scheduling ?? {}};
        appendEvent(reg, {at: when, type: 'rejected', model: id, note: reasons.join(' ')});
        return m;
      });
    },

    rollback({reason = ''} = {}) {
      const before = loadRegistry(file);
      if (!before.previous) refuse('There is no previous champion to go back to');
      trusted(before.previous, entry(before, before.previous).manifestSha256);
      return change(reg => {
        if (reg.previous !== before.previous || reg.champion !== before.champion) refuse('The registry changed. Run the command again');
        const from = entry(reg, reg.champion), to = entry(reg, reg.previous), when = at();
        from.status = 'retired'; to.status = 'champion';
        const note = `Back to ${to.id} from ${from.id}.${reason.trim() ? ' ' + reason.trim() : ''}`;
        appendEvent(reg, {at: when, type: 'rollback', model: to.id, note, from: from.id});
        reg.champion = to.id; reg.previous = championStack(reg.events).at(-2) ?? null;
        return {champion: to, from: from.id};
      });
    },

    // Checks everything on disk. Each row: {item, ok, problems}.
    verify() {
      const rows = [], add = (item, problems) => rows.push({item, ok: !problems.length, problems});
      let reg;
      try { reg = loadRegistry(file); } catch (e) { add('registry', ['cannot be read: ' + e.message]); return {ok: false, rows}; }
      add('registry', fs.existsSync(file) ? checkRegistry(reg) : [`${dir}/registry.json does not exist`]);
      if (!line) {
      const models = JSON.parse(fs.readFileSync(path.join(root, 'models.json'), 'utf8'));
      add('dataset', data().sha256 === models.traceSHA256 ? [] : ['data/code.csv is not the file models.json was trained on']);
      }
      for (const m of reg.models ?? []) {
        add(`model ${m.id}`, (line ? line.check(m.id, m.manifestSha256) : checkArtifact(m.id, {root, trace: data(), pinned: m.manifestSha256})).problems);
        if (!m.evaluation) continue;
        const problems = [];
        try {
          const e = readEvaluation(m.evaluation);
          if (e.verdict !== m.evaluation.verdict || e.candidate !== m.id) problems.push('the registry and the evaluation file disagree');
          problems.push(...evidenceProblems(m.evaluation));
        } catch (e) { problems.push(e.refused ? e.message : `${m.evaluation.file} cannot be read`); }
        add(`evaluation ${m.id}`, problems);
      }
      const folder = path.join(root, line?.artifacts ?? 'ml/artifacts'), known = new Set((reg.models ?? []).map(m => m.id));
      for (const d of fs.readdirSync(folder, {withFileTypes: true})) if (d.isDirectory() && !known.has(d.name)) {
        const c = line ? line.check(d.name, null) : checkArtifact(d.name, {root, trace: data()});
        rows.push({item: `model ${d.name}`, ok: c.ok, problems: c.problems, note: 'not registered'});
      }
      return {ok: rows.every(r => r.ok), rows};
    },

    readEvaluation, evaluationProblems, data, trusted, entry,
  };
}
