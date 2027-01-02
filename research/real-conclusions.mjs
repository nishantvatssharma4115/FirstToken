// The sentences of research/REAL_MODEL.md that say what the results mean. Every claim is checked against the stored results by `must`,
// which stops the report when the data no longer supports it. Numbers are never typed here.
export function conclusions({pol, sim, val, one, four, len, led, C, must, n, s, sign, iv, pairedInterval}) {
  const o = C.overload, b = C.busy, all = C.burst, l = C.light, v = k => o.versusFifo[k], RULES = ['short', 'capped', 'aging'], low = k => k.toLowerCase();
  const name = k => low(o.policies[k].label), gain = k => -v(k).firstMeanMs.difference, sec = x => iv(x), clear = x => x.low > 0 || x.high < 0;
  const first = (c, k) => c.policies[k].firstMeanMs, cr = sim.criterion, off = cr.cells.filter(x => Math.abs(x.percent) > 15), W = cr.largestErrorPercent;

  must(RULES.every(k => v(k).conclusion === 'sooner'), 'every rule brings the first text sooner under overload');
  must(RULES.every(k => b.versusFifo[k].conclusion === 'undecided'), 'busy is undecided for every rule');
  must(l.versusFifo.short.conclusion === 'undecided' && Math.abs(l.versusFifo.short.firstMeanMs.percent) < 10, 'no clear difference under light load');
  must(RULES.every(k => all.versusFifo[k].conclusion === 'undecided') && ['short', 'aging'].every(k => all.versusFifo[k].verdict === 'sooner'), 'the burst is undecided only because of uneven trials');
  must(v('short').worstMs.low > 0 && v('aging').worstMs.low > 0 && !clear(v('capped').worstMs), 'the longest wait grows with two rules and not measurably with the limit');
  must(RULES.every(k => !clear(v(k).longFirstMeanMs) && v(k).shortFirstMeanMs.high < 0), 'short prompts gain, and the loss of long prompts is not proven');
  must(!cr.met && cr.clearPairsInTheRightOrder === cr.clearPairs, 'the simulator ranks the rules correctly but misses the written criterion');
  must(led.totals.recordedNotDone === 0, 'no recorded answer failed');

  must(RULES.every(k => o.policies[k].perTrialFirstMeanMs.every((x, i) => x < o.policies.fifo.perTrialFirstMeanMs[i])), 'every overload trial points the same way');
  must(cr.cells.every(x => x.percent < 0), 'the simulator is too optimistic everywhere');

  const worstGap = (a, c) => pairedInterval(o.policies[a].perTrialWorstMs.map((x, i) => x - o.policies[c].perTrialWorstMs[i])), vsShort = worstGap('capped', 'short'), vsCredit = worstGap('capped', 'aging'), rose = o.policies.capped.perTrialWorstMs.filter((x, i) => x > o.policies.fifo.perTrialWorstMs[i]).length;
  must(vsShort.high < 0 && vsCredit.high < 0, 'the limit makes the longest wait clearly shorter than the other two rules do');
  const power = (p, c) => sim.meansByPower.find(x => x.power === p && x.condition === c).percent;
  must(['overload', 'busy'].every(c => Math.abs(power('battery', c)) < 6 && power('mains', c) < -15), 'the simulator errs on mains power and not on battery');
  const cutShare = led.recorded.find(r => r.file.endsWith('main-4-workers.jsonl')), cut = 100 * cutShare.cutOffAtTheLimit / cutShare.attempted;

  const state = side => side ? null : 'not measured yet';
  const sideText = () => {
    if (!one || !four) return 'The side study that separates the rule from the number of workers is **not finished**. The battery guard stopped it after one run for each number of workers. Those runs are set aside and not used, so research question 4 is open.';
    const A = one.conditions[0], B = four.conditions[0], d = k => pairedInterval(B.policies[k].perTrialFirstMeanMs.map((x, i) => x - A.policies[k].perTrialFirstMeanMs[i])), machine = d('fifo'), rule = A.versusFifo.short.firstMeanMs;
    const both = pairedInterval(A.policies.short.perTrialFirstMeanMs.map((x, i) => x - B.policies.fifo.perTrialFirstMeanMs[i])), rule4 = B.versusFifo.short.firstMeanMs, odd = four.sensitivity.uneven.length, kept = four.sensitivity.conditions[0].versusFifo.short;
    must(both.low > 0 && rule.high < 0 && rule4.high < 0 && machine.high < 0 && kept.verdict === 'sooner', 'the side study decides: both help, and the number of places helps more');
    return `In the side study, 24 requests came at once. Serving four at a time instead of one brought the first text ${s(-machine.difference)} s sooner in arrival order [${s(-machine.high)}, ${s(-machine.low)}]. The rule brought it ${s(-rule.difference)} s sooner with one place [${s(-rule.high)}, ${s(-rule.low)}] and ${s(-rule4.difference)} s with four [${s(-rule4.high)}, ${s(-rule4.low)}]. **So the number of places mattered more than the rule:** one place with the better rule was still ${s(both.difference)} s [${s(both.low)}, ${s(both.high)}] later than four places in arrival order. Both together were best. Four places are four requests in one model server on the same laptop, not four machines. The whole burst ended after ${s(B.policies.fifo.tookMs, 0)} s instead of ${s(A.policies.fifo.tookMs, 0)} s, because the model works on several requests in one step.${odd ? ` ${odd} of the ${B.trials} trials with four places was uneven. Without it the rule is still sooner.` : ''} All runs with one place were made first and those with four afterwards, so a slow change of the machine in between cannot be excluded. It would have to be very large to explain this difference.`;
  };
  const words = len.accuracy['words of the request'], best = len.value.find(x => x.id === 'overload').simulatedFirstMs;

  return {
    abstract: `FirstToken puts a queue in front of a local language model and decides who is served next. We ran ${pol.conditions.reduce((t, c) => t + Object.values(c.policies).reduce((a, p) => a + p.requests, 0), 0).toLocaleString('en')} real requests to a model with 1.5 billion parameters on a laptop with 8 GB of memory, under four levels of demand.
When more was asked than the machine can do, all three rules that prefer short prompts brought the first word sooner than arrival order: ${name('short')} by ${s(gain('short'))} s of ${s(first(o, 'fifo'))} s (interval ${sec(v('short').firstMeanMs)}), ${name('aging')} by ${s(gain('aging'))} s and ${name('capped')} by ${s(gain('capped'))} s.
The price is paid by a few: with ${name('short')} the longest wait in a run rose by ${s(v('short').worstMs.difference)} s on average. With the limit of 3 the longest wait was ${s(-vsShort.difference)} s shorter than that, and a rise against arrival order could not be shown, though a small one is likely. At ${n(b.loadReached.mean, 1)} of the capacity and below, no effect could be shown.
A simulator calibrated on other prompts predicted the direction of every clear difference but missed the accuracy we had demanded in advance. The results hold for one machine, one model and prompts written for this study.`,

    results: `**Overload.** Every rule is better than arrival order in the mean, also without the uneven trials. Short prompts gain ${s(-v('short').shortFirstMeanMs.difference)} s with ${name('short')}. Long prompts lose ${s(v('short').longFirstMeanMs.difference)} s in the mean, but that interval includes zero. All trials point the same way, those on mains power and those on battery. How much is saved differs a lot between trials. The draw of prompts is one reason, the power state may be another, and the two cannot be separated here.

**Busy.** All three differences point towards sooner, and all three intervals include zero. That is undecided. It is not evidence that the rules do nothing.

**Everybody at once.** Over all trials two rules look clearly sooner. But ${pol.sensitivity.uneven.filter(u => u.key.startsWith('burst/')).length} of the ${all.trials} trials were uneven, and a rule added while the first trial was running, before any result had been looked at, says that such a conclusion must survive without them. It cannot, so it counts as undecided. In these trials the limit of 3 made ${all.versusFifo.capped.worse} requests later and only ${all.versusFifo.capped.better} sooner, and long prompts waited ${sec(all.versusFifo.capped.longFirstMeanMs)} s longer. So the limit is not free when everybody comes at once.

**Light.** The queue is almost always empty, so there is nothing to reorder.

${sideText()}

**Power.** The charger was unplugged during the study. ${pol.problems.some(p => /power states/.test(p)) ? 'The later trials ran on battery, where writing was faster, probably because macOS does its background work on mains power. Rules are compared inside one trial, and only one trial contains both states.' : ''}`,

    simulation: `The criterion, written before measuring, was: every mean within 15%, and the same order of two rules wherever the measured difference between them is clear. **It is not met.** The direction is right in ${cr.clearPairsInTheRightOrder} of ${cr.clearPairs} clear pairs (original simulation: ${cr.clearPairsInTheRightOrderOriginal}). But ${off.length} of ${cr.cells.length} means are more than 15% off, the worst being ${low(C[W.condition].label.split(',')[0])} in arrival order with ${sign(W.percent, 0)}%.
All means err in the same direction: the simulation is too optimistic (bias ${s(sim.errors.biasMs, 2)} s). It was calibrated on battery power, and there it fits: the means are off by ${sign(power('battery', 'overload'), 0)}% (overload) and ${sign(power('battery', 'busy'), 0)}% (busy) in the trials on battery, against ${sign(power('mains', 'overload'), 0)}% and ${sign(power('mains', 'busy'), 0)}% on mains, where the machine was slower. This split was made after seeing the results, so it explains the miss and does not excuse it. Kendall's tau above is below 1 for two conditions, because rules that are close together swap places. The simulator was not adjusted afterwards, because fitting it to these results would make the comparison worthless.
It may be used to choose which rules are worth measuring. It should not be used to promise a waiting time.`,

    fairness: `Under overload, Jain's index rises with every rule, because the short requests, half of all, no longer wait behind long ones. That hides who pays. With ${name('short')} one request was overtaken ${o.policies.short.maxPassed} times, and the longest wait per run grew by ${sec(v('short').worstMs)} s. The credit for waiting softens this to ${sec(v('aging').worstMs)} s. With the limit of 3 the change is ${sec(v('capped').worstMs)} s. That includes zero, but the longest wait rose in ${rose} of ${o.trials} trials, so a small rise is likely. What is clear is the comparison with the other two: the longest wait is ${sec(vsShort)} s against ${name('short')} and ${sec(vsCredit)} s against ${name('aging')}. The limit keeps ${n(100 * gain('capped') / gain('short'), 0)}% of the gain.

The credit for waiting was chosen in the simulator so that the longest wait should rise by 25% at most. On the real machine it rose by ${n(v('aging').worstMs.percent ?? 100 * v('aging').worstMs.difference / o.policies.fifo.worstMs, 0)}%.

"Longest wait" means the longest time to the first text in a run, reading included.`,

    failures: `Every recorded request finished. ${n(cut, 0)}% of the answers in the main study stopped at the token limit that we had set, so many of them end in the middle of a thought. This is the same for every rule and keeps the work fixed, but it is not how people use a model. It also says nothing about failures of the system, because nothing was broken on purpose in this study. Three things went wrong around it:

- The first attempt at the main study stood still for almost a day without serving one request, because of a mistake in the script that starts it. Nothing had been measured yet. The script was repaired, and the study started from the beginning.
- One calibration was thrown away because the computer had slept during it. Since then the scripts notice sleep.
- ${led.totals.setAsideAfterInterruption ? 'The battery guard stopped both side studies when the charge fell below 20%. The runs made until then are set aside and are not part of any result.' : 'No run had to be set aside.'}`,

    conclusions: `1. **Yes, under overload.** ${o.policies.short.label} lowers the mean time to the first word by ${s(gain('short'))} s [${s(-v('short').firstMeanMs.high)}, ${s(-v('short').firstMeanMs.low)}], or ${n(-v('short').firstMeanMs.percent, 0)}%. At busy load the same question stays undecided.
2. **A few requests pay with a much longer wait, and a limit avoids most of that.** If one rule has to be chosen for a small machine, we would take ${name('capped')}: it keeps ${n(100 * gain('capped') / gain('short'), 0)}% of the gain, and its longest wait is ${s(-vsShort.difference)} s [${s(-vsShort.high)}, ${s(-vsShort.low)}] shorter than with ${name('short')}. This is a judgement made after seeing the results. No rule for choosing had been written down.
3. **No difference could be shown when the machine is mostly idle.** Arrival order is fine there, and simpler.
4. ${one && four ? sideText() : 'Whether the rule or the number of workers matters more is **open**, because the side study is not finished.'}
5. **The calibrated simulator gets the direction of clear differences right and the times only roughly.** Its mean absolute error is ${n(sim.errors.percent, 0)}% of the measured mean, against ${n(sim.errors.original.percent, 0)}% for the original simulation with assumed speeds. On the validation prompts it had been ${n(val.errors.percent, 0)}%, so its accuracy did not carry over fully.`,

    future: `${one && four ? '- Repeat the side study with one and four places alternating' : '- Finish the side study with one and four workers'}.
- Repeat busy and burst with more trials and in one power state, because they are undecided, not answered.
- **Predict the length of the answer.** From the words of the request, two requests can be put in the right order of work in ${n(100 * words.pairsInRightOrder, 0)}% of the pairs, against ${n(100 * len.accuracy.constant.pairsInRightOrder, 0)}% from prompt length alone, which is what the rules use today. In the simulator this brings little under overload (${s(best['shortest prompt'], 2)} s to ${s(best['predicted work (words of the request)'], 2)} s, and ${s(best['true work (nobody can know this)'], 2)} s with perfect knowledge), so it is not the most urgent step.
- Measure with the prompt cache on and with conversations, where the order changes the cost of reading.
- Repeat the study on a second machine.`,
    missing: [state(one), state(four)].filter(Boolean),
  };
}
