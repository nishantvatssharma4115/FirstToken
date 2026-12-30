"""Compares the trained models with the constant and writes ml/results/evaluation.json.

  python3 ml/evaluate.py           train and validation rows only
  python3 ml/evaluate.py --test    also scores the test rows, for gbdt-v2 and constant-v1 only. Meant to be run once
"""
import sys
from train import *

parts = {p.stem: json.loads(p.read_text()) for p in sorted((ROOT / 'ml/results/parts').glob('*.json'))}
artifact = lambda i: json.loads((ROOT / f'ml/artifacts/{i}/model.json').read_text())
analysis, scheduling = (json.loads((ROOT / 'ml/results' / f).read_text()) for f in ('analysis.json', 'scheduling.json'))

def compare(actual, base, models):
    out = {'constant': score(actual, base)}
    for k, p in models.items():
        out[k] = {**score(actual, p), 'against_constant': against(actual, p, base)}
    return out

val, base_val = y[TRAIN:DEV], predict([(artifact('constant-v1'), TRAIN, DEV)])[0]
rolled_base = rolling('constant', {}, EDGES)
truth = y[EDGES[0]:DEV]
out = {'seed': SEED, 'block_rows': BLOCK, 'bootstrap_repetitions': REPS, 'features': NAMES['names'], 'not_run': [k for k in ('linear', 'online') if k not in parts],
       'hyperparameters': {k: {'chosen': p['hyperparameters'], 'search': p['search']} for k, p in parts.items()},
       'python_js_max_difference': {k: p.get('python_js_max_difference') for k, p in parts.items()},
       'rolling_origin': {'rows': len(truth), 'folds': [[0, a, b] for a, b in zip(EDGES, EDGES[1:])], **compare(truth, rolled_base, {k: np.array(p['rolled']) for k, p in parts.items()})},
       'validation': {'rows': len(val), **compare(val, base_val, {k: np.array(p['val']) for k, p in parts.items()})},
       'ablation_gbdt': parts['gbdt'].get('ablation')}

# Where does gbdt-v2 differ from the constant? Pooled rolling-origin rows, by prompt size, by time and by whether a repeat had finished
g, xs = np.array(parts['gbdt']['rolled']), data['x'][EDGES[0]:DEV]
seen = X[EDGES[0]:DEV, NAMES['names'].index('same_done')] == 1
cuts = np.quantile(xs, [1 / 3, 2 / 3])
groups = {'prompts_short': xs <= cuts[0], 'prompts_middle': (xs > cuts[0]) & (xs <= cuts[1]), 'prompts_long': xs > cuts[1], 'repeat_finished_within_10s': seen, 'no_finished_repeat': ~seen,
          **{f'fold_{i + 1}': (np.arange(len(xs)) >= a - EDGES[0]) & (np.arange(len(xs)) < b - EDGES[0]) for i, (a, b) in enumerate(zip(EDGES, EDGES[1:]))}}
out['error_analysis_gbdt'] = {k: {'rows': int(m.sum()), 'mae': float(np.abs(truth - g[:, 0])[m].mean()), 'constant_mae': float(np.abs(truth - rolled_base[:, 0])[m].mean()),
    'coverage80': float(((truth >= g[:, 1]) & (truth <= g[:, 2]))[m].mean()), 'spearman': float(spearmanr(g[m, 0], truth[m]).statistic)} for k, m in groups.items()}
out['analysis'], out['scheduling'] = analysis, scheduling

target = ROOT / 'ml/results/evaluation.json'
if '--test' in sys.argv:
    actual = load('f2')['y'][DEV:]
    b, m = predict([(artifact('constant-v1'), DEV, ALL), (artifact('gbdt-v2'), DEV, ALL)])
    out['test'] = {'note': 'Scored once, after every choice was made on validation. Not pristine: earlier work already reported results on these rows.', 'rows': len(actual), **compare(actual, b, {'gbdt': m})}
elif target.exists() and 'test' in (old := json.loads(target.read_text())):
    out['test'] = old['test']
save('evaluation.json', out)
f = lambda v: f"{v['difference']:+.4f} [{v['ci95'][0]:+.4f}, {v['ci95'][1]:+.4f}]"
for name in ('rolling_origin', 'validation', 'test'):
    for k, s in out.get(name, {}).items():
        if isinstance(s, dict):
            a = s.get('against_constant')
            print(f"{name:14s} {k:8s} mae {s['mae']:.3f} log {s['log_mae']:.4f} rho {s['spearman'] and round(s['spearman'], 3)} cover {s['coverage80']:.3f} width {s['mean_width']:.1f}", '' if not a else f"| MAE {f(a['mae'])} log {f(a['log_mae'])} pin {f(a['pinball'])} rho {[round(v, 3) for v in a['spearman_ci95']]}")
print('ablation', {k: (round(v['log_mae_increase_without'], 4), [round(c, 4) for c in v['ci95']]) for k, v in out['ablation_gbdt'].items()})
print('errors', {k: (v['rows'], round(v['mae'] - v['constant_mae'], 3), round(v['coverage80'], 3), round(v['spearman'], 3)) for k, v in out['error_analysis_gbdt'].items()})
