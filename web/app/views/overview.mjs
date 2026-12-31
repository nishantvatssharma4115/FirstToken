import {h, clear, source} from '../lib/dom.mjs';
import {api} from '../lib/api.mjs';
import {findings} from '../components/findings.mjs';

const TRUTH = [
  ['simulated', 'Everything on this page, the policy lab and most of the research.', 'The rules are the real ones, the machine is assumed: it reads 12,000 tokens and writes 100 tokens per second. Good for comparing rules, not for predicting a real machine.'],
  ['synthetic', 'The live queue and the stored experiments, unless a real model is connected.', 'Queueing, timing, cancelling and failures really happen on this computer. The answers are filler text from a stand-in, so they say nothing about quality or model speed.'],
  ['real', 'The pages Real model and Measured, and whatever else is marked like this.', 'A small language model wrote the answers on one computer. The times hold for that model on that machine. Another model, or another machine, will give other numbers.'],
];

export default {mount(root, {navigate}) {
  let figure = null, gone = false;
  const stage = h('div', {class: 'story-stage', 'aria-busy': 'true'}, h('p', {class: 'quiet'}, 'Working out the timetable'), h('div', {class: 'skeleton story-wait'}));
  const found = h('div', {class: 'found'}, h('div', {class: 'skeleton found-wait'}));
  root.append(
    h('section', {class: 'wrap story-section'},
      h('div', {class: 'story-head'}, h('h1', {}, 'Who gets answered next?'),
        h('p', {class: 'lede'}, 'A machine that runs a language model can only work on so many requests at once. Everyone else waits in line. FirstToken picks who goes next, and measures what that choice costs the others.')),
      stage),
    h('section', {class: 'wrap section'}, h('div', {class: 'head'}, h('h2', {}, 'What the research found')), found),
    h('section', {class: 'wrap section'}, h('div', {class: 'head'}, h('h2', {}, 'How much of this is real')),
      h('div', {class: 'truth'}, TRUTH.map(([kind, what, how]) => h('div', {class: 'truth-row'}, source(kind), h('p', {}, h('b', {}, what)), h('p', {class: 'quiet'}, how)))),
      h('div', {class: 'row truth-go'}, h('button', {type: 'button', class: 'btn btn-primary', onclick: () => navigate('live')}, 'Open the live queue'), h('button', {type: 'button', class: 'btn', onclick: () => navigate('lab')}, 'Compare rules in the lab'))));

  async function load() {
    try {
      const [{simulate}, {storyFigure}] = await Promise.all([import('/lib/sim/index.mjs'), import('../components/story.mjs')]);
      if (gone) return;
      figure = storyFigure(simulate); clear(stage).append(figure.el);
    } catch (e) {
      console.error(e); if (gone) return;
      clear(stage).append(h('div', {class: 'note', dataset: {kind: 'bad'}}, h('p', {}, h('b', {}, 'The figure could not start.')), h('p', {}, 'It needs the simulator files from this project. Check that the sim and scheduler folders are present, then reload the page.')));
    }
    stage.removeAttribute('aria-busy');
  }
  load();
  findings(api).then(el => { if (!gone) clear(found).append(el); });
  return () => { gone = true; figure?.destroy(); };
}};
