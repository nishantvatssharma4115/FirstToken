// The study of predicted work in words and rows. No DOM here, so it can be tested in Node. Input: research/results/length-value.json and the registry line.
import {dec, int, signed} from './format.mjs';

export const RULE = {fifo: 'Arrival order', short: 'Shortest prompt first', capped: 'Shortest prompt, limit 3', predicted: 'Predicted work, limit 3'};
export const GATE = {P1: 'Orders the work better', P2: 'Knows how sure it is', P3: 'Costs almost nothing', S1: 'Sooner than the same rule without it', S2: 'Sooner than arrival order', H1: 'Long prompts stay within the limit', H2: 'The longest wait stays within the limit', C1: 'Everything is finished', evidence: 'Evidence', complete: 'Complete measurement'};
export const RESULT = {pass: 'Passed', fail: 'Failed', 'not shown': 'Not shown', missing: 'Missing'};
export const percent = share => `${signed(100 * share, v => dec(v, 1))}%`;

// One sentence for a paired comparison of first text. An interval that touches zero is never called an effect.
export function effect(c) {
  if (c.difference === null) return 'Not comparable: some requests showed no text';
  const size = `${dec(Math.abs(c.difference) / 1000, 1)} s (${dec(Math.abs(100 * c.share), 0)}%)`, range = c.low === null ? '' : `95% interval ${percent(c.shareCi[0])} to ${percent(c.shareCi[1])}`;
  if (c.low === null) return `${percent(c.share)} in a single trial, so nothing is known about its certainty`;
  return c.high < 0 ? `${size} sooner, ${range}` : c.low > 0 ? `${size} later, ${range}` : `no difference shown (${percent(c.share)}, ${range})`;
}
// What was decided about a model, and by what. A model without a decision is never shown as approved.
export function decision(model, champion) {
  if (!model) return {word: 'No candidate', text: 'No model that reads the prompt has been registered.'};
  const e = model.evaluation, failed = (e?.checks ?? []).filter(c => c.result !== 'pass');
  if (model.id === champion) return {word: 'In charge', text: 'It is the one that is used when the predicted rule is switched on.'};
  if (model.status === 'rejected') return {word: 'Rejected', text: model.decision?.note || model.decision?.reasons?.[0] || failed[0]?.sentence || ''};
  if (!e) return {word: 'Not tested', text: 'It has been registered and nothing more.'};
  return e.verdict === 'pass' ? {word: 'May be promoted', text: 'Every gate is passed. A person has to promote it.'} : {word: 'Not promoted', text: `${failed.length} of ${e.checks.length} gates not passed.`};
}
// Each request once: how much sooner (negative) or later its first text came under rule a than under rule b.
export const winners = (condition, a, b) => condition.requests.map(r => ({id: r.id, delta: r.first[a] - r.first[b], long: r.input >= 400, input: r.input, served: r.served, predicted: r.predicted, trial: r.trial}));
export const within = (requests, factor = 2) => requests.filter(r => Math.max(r.predicted, r.served) / Math.max(1, Math.min(r.predicted, r.served)) <= factor).length;

// Aggregates and counts only. There is no prompt and no answer in the result, so there is none here.
export function toCsv(report) {
  const rows = [['condition', 'trial', 'power', 'uneven', 'rule', 'first_text_ms', 'first_text_long_prompts_ms', 'longest_wait_ms', 'all_finished_ms']];
  for (const c of report.conditions) for (const t of c.perTrial) for (const [rule, v] of Object.entries(t.rules)) rows.push([c.id, t.trial, t.power, t.uneven ?? '', rule, v.firstMeanMs, v.longFirstMeanMs, v.worstMs, v.tookMs]);
  return rows.map(r => r.map(v => /[",\n]/.test(String(v)) ? `"${String(v).replaceAll('"', '""')}"` : v).join(',')).join('\n') + '\n';
}
export const spread = (values, f = int) => values.length ? `${f(Math.min(...values))} to ${f(Math.max(...values))}` : '–';
