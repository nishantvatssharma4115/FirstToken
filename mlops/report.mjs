// A readable markdown report of one stored evaluation. It only formats numbers; it computes none.
const pct = v => `${v > 0 ? '+' : ''}${(100 * v).toFixed(1)}%`;
const pts = v => `${v > 0 ? '+' : ''}${v.toFixed(2)} pts`;
const sec = v => (v / 1000).toFixed(2);
const RESULT = {pass: 'Pass', fail: 'Fail', inconclusive: 'Not shown'};
const HEAD = {pass: 'passed', fail: 'failed', inconclusive: 'did not pass (the data cannot settle it)'};

export function evaluationReport(e, policy, decision) {
  const pct2 = v => `${v > 0 ? '+' : ''}${(100 * v).toFixed(2)}%`;
  const show = c => c.unit === 'points' ? pts : c.unit === 'conditions' ? String : c.id === 'mae' ? pct2 : pct;
  const why = {mae: policy.accuracy.maxMaeIncrease.reason, onTime: policy.scheduling.minOnTimeGainPoints.reason,
    longP95: policy.scheduling.maxLongP95Increase.reason, ttftP99: policy.scheduling.maxTtftP99Increase.reason,
    totalP95: policy.scheduling.maxTotalP95Increase.reason, singleCondition: policy.singleCondition.reason};
  const m = e.method, conf = Math.round(100 * m.uncertainty.confidence), out = [];
  const p = (...lines) => out.push(...lines, '');
  p(`# ${e.candidate} against ${e.champion}`);
  p(`**The candidate ${HEAD[e.verdict]}.** ${e.reasons.join(' ') || 'Every accuracy and scheduling check passed.'}`);
  if (decision) p(`Decision on ${decision.at}: **${decision.verdict}**${decision.override ? ' by an explicit override' : ''}. ${decision.reasons.join(' ')}`);
  p('## Checks');
  p(`Change is candidate minus champion. The range is a ${conf}% interval for the true change.`);
  p('| Check | Change | Range | Limit | Result |\n| --- | ---: | ---: | ---: | --- |\n' + e.checks.map(c => {
    const f = show(c), limit = c.id === 'onTime' ? `above ${c.limit} pts` : c.unit === 'conditions' ? '0' : `at most ${pct(c.limit)}`;
    return `| ${c.label} | ${f(c.change)} | ${c.unit === 'conditions' ? '' : `${f(c.low)} to ${f(c.high)}`} | ${limit} | ${RESULT[c.result]} |`;
  }).join('\n'));
  const claim = e.claimedMae.candidate;
  p(`Mean absolute error at 4 workers and 1x: ${e.mae.champion.toFixed(2)} tokens for ${e.champion}, ${e.mae.candidate.toFixed(2)} for ${e.candidate}` +
    (claim === null ? '. The manifest states no validation error.' : Math.abs(claim - e.mae.candidate) < .005 ? ', as its manifest states.'
      : `. Its manifest states ${claim.toFixed(2)}; features that depend on finished requests differ between that calculation and this replay.`));
  p('Why these limits:', '', ...e.checks.map(c => `- ${c.label}: ${why[c.id]}`));
  p('## Every condition');
  p('Seconds, champion then candidate. Bold marks harm that the whole interval supports.');
  p('| Workers | Speed | On time | Long prompts p95 | First token p99 | Completion p95 |\n| ---: | ---: | ---: | ---: | ---: | ---: |\n' +
    e.conditions.map(c => {
      const cell = (k, text) => c.harm.includes(k) ? `**${text}**` : text;
      return `| ${c.workers} | ${c.speed}x | ${cell('onTime', `${c.champion.onTime} → ${c.candidate.onTime}`)} | ` +
        ['longP95', 'ttftP99', 'totalP95'].map(k => cell(k, `${sec(c.champion[k])} → ${sec(c.candidate[k])} (${pct(c.metrics[k].change)})`)).join(' | ') + ' |';
    }).join('\n'));
  p('## How it was measured');
  p(`- Rows ${e.rows.range[0]} to ${e.rows.range[1] - 1} of the trace: the ${e.rows.n} validation requests, ${e.rows.long} of them long. The test rows were not read.`,
    `- Both models chose under the same rule (${m.scheduler.policy}, cap ${m.scheduler.cap}) with identical arrivals, for ${m.grid.workers.join(', ')} workers at ${m.grid.speeds.join('x, ')}x speed.`,
    `- ${m.uncertainty.iterations} paired resamples of blocks of ${m.uncertainty.blockRows} rows, seed ${m.uncertainty.seed}. ${m.uncertainty.reason}`,
    `- Same data, other block lengths: ${e.sensitivity.map(s => `${s.blockRows} rows gives ${s.verdict}`).join(', ')}.`,
    `- ${e.evaluationsBefore} evaluation${e.evaluationsBefore === 1 ? '' : 's'} used these rows before this one. Every further look at the same rows makes a lucky pass more likely.`,
    '- The latencies are simulated with fixed processing speeds. They are not measurements of a real model server.');
  p('## Inputs', '', ...Object.entries(e.inputs).map(([k, v]) => `- ${k}: \`${v}\``), `- Run on ${e.at} with Node ${m.node}, ${m.seconds} s.`);
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}
