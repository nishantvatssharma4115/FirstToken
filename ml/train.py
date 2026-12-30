"""Trains the f2 estimators, exports them for ml/runtime.mjs and evaluates them on train and validation rows.

  python3 ml/train.py gbdt     trains one kind: gbdt, mlp, tree, linear or online. Writes ml/artifacts/<kind>-v2 and
                               ml/results/parts/<kind>.json. Kinds are independent, so they can run side by side.
  python3 ml/evaluate.py       then compares them with the constant

Order of work, so that nothing is chosen on the rows it is judged on:
  1. hyperparameters: three rolling-origin folds inside the training rows
  2. estimates of error: five rolling-origin folds over train + validation, each fitted only on earlier rows
  3. final models: fitted on the training rows, measured on validation. The test rows are never scored here
Every prediction that is scored comes from the JavaScript runtime, the code that would serve it.
"""
import time, warnings
from data import *
from scipy.stats import spearmanr
from sklearn.ensemble import HistGradientBoostingRegressor
from sklearn.exceptions import ConvergenceWarning
from sklearn.linear_model import QuantileRegressor
from sklearn.neural_network import MLPRegressor
from sklearn.preprocessing import StandardScaler
from sklearn.tree import DecisionTreeRegressor

warnings.filterwarnings('ignore', category=ConvergenceWarning)
LEVELS = {'low': .1, 'p50': .5, 'high': .9}
BLOCK, REPS = 100, 2000                      # whole blocks of consecutive rows are resampled, as in mlops/policy.json
started = time.time()
NAMES = json.loads(subprocess.check_output(['node', '--input-type=module', '-e',
    "import {FEATURES} from './ml/features.mjs'; console.log(JSON.stringify(FEATURES.f2))"], cwd=ROOT))

# ------------------------------------------------------------------ models: fit(X, log1p(y)) -> exportable params
def scaler(X):
    s = StandardScaler().fit(X)
    return s, {'mean': s.mean_.tolist(), 'scale': s.scale_.tolist()}

def fit_constant(X, z, hp):
    return {q: float(np.expm1(np.quantile(z, a))) for q, a in LEVELS.items()}, None

def fit_linear(X, z, hp):
    s, params = scaler(X)
    est = {q: QuantileRegressor(quantile=a, alpha=hp['alpha'], solver='highs').fit(s.transform(X), z) for q, a in LEVELS.items()}
    params.update({q: {'coef': m.coef_.tolist(), 'intercept': float(m.intercept_)} for q, m in est.items()})
    return params, lambda A: np.column_stack([est[q].predict(s.transform(A)) for q in ('p50', 'low', 'high')])

def fit_online(X, z, hp):
    params, _ = fit_linear(X, z, hp)
    return {**params, 'rate': hp['rate']}, None

def fit_tree(X, z, hp):
    m = DecisionTreeRegressor(max_depth=hp['depth'], min_samples_leaf=hp['leaf'], criterion='absolute_error', random_state=SEED).fit(X, np.expm1(z))
    t = m.tree_
    return dict(feature=t.feature.tolist(), threshold=t.threshold.tolist(), left=t.children_left.tolist(),
                right=t.children_right.tolist(), value=t.value.ravel().tolist()), lambda A: np.log1p(m.predict(A))[:, None]

def fit_gbdt(X, z, hp):
    params, est = {}, {}
    for q, a in LEVELS.items():
        m = est[q] = HistGradientBoostingRegressor(loss='quantile', quantile=a, max_iter=hp['trees'], learning_rate=.05,
            max_leaf_nodes=hp['leaves'], min_samples_leaf=hp['leaf'], l2_regularization=1, early_stopping=False, random_state=SEED).fit(X, z)
        trees = []
        for (p,) in m._predictors:
            v, leaf = p.nodes, p.nodes['is_leaf'].astype(bool)
            pick = lambda name, blank: np.where(leaf, blank, v[name].astype(float)).tolist()   # child indexes are unsigned
            trees.append(dict(feature=[int(i) for i in pick('feature_idx', 0)], threshold=pick('num_threshold', 0.), left=[int(i) for i in pick('left', -1)],
                              right=[int(i) for i in pick('right', -1)], value=np.where(leaf, v['value'], 0.).tolist()))
        params[q] = {'baseline': float(np.ravel(m._baseline_prediction)[0]), 'trees': trees}
    return params, lambda A: np.column_stack([est[q].predict(A) for q in ('p50', 'low', 'high')])

def fit_mlp(X, z, hp):
    s, params = scaler(X)
    m = MLPRegressor(hidden_layer_sizes=tuple(hp['hidden']), alpha=hp['alpha'], learning_rate_init=.002, max_iter=80,
                     early_stopping=True, validation_fraction=.15, random_state=SEED).fit(s.transform(X), z)
    params['layers'] = [dict(w=w.tolist(), b=b.tolist()) for w, b in zip(m.coefs_, m.intercepts_)]
    return params, lambda A: m.predict(s.transform(A))[:, None]

KINDS = {  # kind: (fit, output space, how calibration is applied, hyperparameter grid)
    'constant': (fit_constant, 'tokens', None, [{}]),
    'linear': (fit_linear, 'log1p', 'widen', [{'alpha': a} for a in (.002, .01)]),
    'tree': (fit_tree, 'tokens', 'around', [{'depth': 4, 'leaf': 60}]),
    'gbdt': (fit_gbdt, 'log1p', 'widen', [{'trees': t, 'leaves': l, 'leaf': m} for t, l, m in ((40, 5, 80), (80, 7, 60), (120, 15, 40))]),
    'mlp': (fit_mlp, 'log1p', 'around', [{'hidden': [32, 16], 'alpha': 1.}]),
    'online': (fit_online, 'log1p', 'widen', [{'alpha': .01, 'rate': .002}]),
}
data = load('f2')
X, y, z = data['X'], data['y'], np.log1p(data['y'])

def build(kind, a, b, hp, mask=None):
    """Fit on rows [a, b). Interval ends are calibrated on the last fifth, by a model that did not see it, then refitted."""
    fit, space, mode, _ = KINDS[kind]
    M = X if mask is None else X * mask              # ablation: a removed feature is constant, so no model can use it
    make = lambda params, iv: {'format': 1, 'id': f'{kind}-v2', 'kind': kind, 'featureVersion': 'f2', 'space': space, 'params': params, 'interval': iv}
    interval = None
    if mode:
        cut = a + int(.8 * (b - a))
        early = make(fit(M[a:cut], z[a:cut], hp)[0], None)
        p = np.log1p(predict([(early, cut, b)])[0]) if mask is None else None
        if p is not None:                            # conformalized quantile regression, each end at 10%, finite-sample rank
            lo, hi = (p[:, 0], p[:, 0]) if mode == 'around' else (p[:, 1], p[:, 2])
            rank = min(1., np.ceil(.9 * (b - cut + 1)) / (b - cut))
            interval = {'mode': mode, 'low': -float(np.quantile(lo - z[cut:b], rank, method='higher')),
                        'high': float(np.quantile(z[cut:b] - hi, rank, method='higher'))}
    params, py = fit(M[a:b], z[a:b], hp)
    return make(params, interval), py

def predict(jobs):
    payload = json.dumps({'jobs': [{'model': m, 'from': a, 'to': b} for m, a, b in jobs]})
    raw = subprocess.run(['node', 'ml/predict.mjs'], input=payload, capture_output=True, text=True, check=True, cwd=ROOT).stdout
    return [np.array(p) for p in json.loads(raw)]

# ------------------------------------------------------------------ scores
def pinball(actual, p, a):
    e = np.log1p(actual) - np.log1p(p)
    return np.maximum(a * e, (a - 1) * e)

def score(actual, p):
    inside = (actual >= p[:, 1]) & (actual <= p[:, 2])
    return {'mae': float(np.abs(actual - p[:, 0]).mean()), 'log_mae': float(np.abs(np.log1p(actual) - np.log1p(p[:, 0])).mean()),
            'spearman': float(spearmanr(p[:, 0], actual).statistic) if np.ptp(p[:, 0]) > 0 else None,
            'pinball': float(np.mean([pinball(actual, p[:, i], a).mean() for i, a in ((1, .1), (0, .5), (2, .9))])),
            'coverage80': float(inside.mean()), 'mean_width': float((p[:, 2] - p[:, 1]).mean())}

def block_ci(fn, m, seed=SEED):
    rng, size = np.random.default_rng(seed), -(-m // BLOCK)
    reps = []
    for _ in range(REPS):
        i = (rng.integers(0, m - BLOCK + 1, size)[:, None] + np.arange(BLOCK)).ravel()[:m]
        reps.append(fn(i))
    return [float(v) for v in np.quantile(reps, [.025, .975])]

def against(actual, p, base):
    """Paired differences from the constant. Negative means fewer errors than the constant."""
    gain = lambda f: f(p) - f(base)
    mae = gain(lambda q: np.abs(actual - q[:, 0]))
    log = gain(lambda q: np.abs(np.log1p(actual) - np.log1p(q[:, 0])))
    pin = gain(lambda q: np.mean([pinball(actual, q[:, i], a) for i, a in ((1, .1), (0, .5), (2, .9))], axis=0))
    out = {k: {'difference': float(v.mean()), 'ci95': block_ci(lambda i: v[i].mean(), len(v))} for k, v in (('mae', mae), ('log_mae', log), ('pinball', pin))}
    if np.ptp(p[:, 0]) > 0:
        rank = lambda i: spearmanr(p[i, 0], actual[i]).statistic
        out['spearman_ci95'] = block_ci(rank, len(actual))
    return out

def rolling(kind, hp, edges, mask=None):
    jobs = [(build(kind, 0, a, hp, mask)[0], a, b) for a, b in zip(edges, edges[1:])]
    if mask is None:
        return np.vstack(predict(jobs))
    return None

HYPER_EDGES = [int(TRAIN * f) for f in (.5, .67, .84, 1)]           # inside the training rows
EDGES = [int(DEV * f) for f in (.4, .52, .64, .76, .88, 1)]         # over train + validation

def ablation(hp):
    """The median model without each feature group, over the rolling-origin folds."""
    truth = z[EDGES[0]:DEV]
    def errors(drop):
        keep = [i for i in range(X.shape[1]) if i not in drop]
        fit = lambda a: HistGradientBoostingRegressor(loss='quantile', quantile=.5, max_iter=hp['trees'], learning_rate=.05, max_leaf_nodes=hp['leaves'],
            min_samples_leaf=hp['leaf'], l2_regularization=1, early_stopping=False, random_state=SEED).fit(X[:a][:, keep], z[:a])
        return np.abs(truth - np.concatenate([fit(a).predict(X[a:b][:, keep]) for a, b in zip(EDGES, EDGES[1:])]))
    full = errors([])
    return {g: {'log_mae_increase_without': float(d.mean()), 'ci95': block_ci(lambda i: d[i].mean(), len(d))}
            for g, d in ((g, errors(ix) - full) for g, ix in NAMES['groups'].items())}

def part(kind):
    grid = KINDS[kind][3]
    actual = z[HYPER_EDGES[0]:TRAIN]
    search = [float(np.abs(actual - np.log1p(rolling(kind, hp, HYPER_EDGES)[:, 0])).mean()) for hp in grid] if len(grid) > 1 else [None]
    hp = grid[int(np.argmin(search))] if len(grid) > 1 else grid[0]
    out = {'kind': kind, 'hyperparameters': hp, 'search': [{**g, 'log_mae': v} for g, v in zip(grid, search)]}
    out['rolled'] = rolling(kind, hp, EDGES).tolist()
    model, py = build(kind, 0, TRAIN, hp)
    out['val'] = predict([(model, TRAIN, DEV)])[0].tolist()
    if py:                                                          # Python against JavaScript, every train and validation row
        want = np.clip(py(X[:DEV]), np.log1p(1), np.log1p(4096))
        if want.shape[1] == 3:
            want = np.column_stack([want[:, 0], np.minimum(want[:, 1], want[:, 0]), np.maximum(want[:, 2], want[:, 0])])
        got = np.log1p(predict([({**model, 'interval': None}, 0, DEV)])[0])[:, :want.shape[1]]
        out['python_js_max_difference'] = float(np.abs(want - got).max())
        assert out['python_js_max_difference'] < 1e-9, out['python_js_max_difference']
        probe = np.linspace(0, DEV - 1, 60).astype(int)
        out['parity'] = {'features': X[probe].tolist(), 'python_log': want[probe].tolist()}
    text = (json.dumps(model, allow_nan=False) + '\n').encode()
    folder = ROOT / 'ml/artifacts' / model['id']
    folder.mkdir(parents=True, exist_ok=True)
    (folder / 'model.json').write_bytes(text)
    s = score(y[TRAIN:DEV], np.array(out['val']))
    manifest = {'id': model['id'], 'kind': kind, 'task': 'output_tokens', 'featureVersion': 'f2',
        'dataset': {'name': 'azure-code-2023', 'sha256': trace_sha(), 'rows': ALL, 'split': {'train': [0, TRAIN], 'val': [TRAIN, DEV], 'test': [DEV, ALL]}},
        'training': {'seed': SEED, 'params': hp, 'library': 'scikit-learn ' + __import__('sklearn').__version__, 'command': f'python3 ml/train.py {kind}',
                     'note': 'Interval calibrated on the last fifth of the training rows, then refitted on all of them.'},
        'metrics': {'val': s, 'test': {}}, 'sha256': {'model.json': hashlib.sha256(text).hexdigest()}}
    (folder / 'manifest.json').write_text(json.dumps(manifest, indent=2, allow_nan=False) + '\n')
    if kind == 'gbdt':
        out['ablation'] = ablation(hp)
    out['seconds'] = round(time.time() - started, 1)
    folder = ROOT / 'ml/results/parts'
    folder.mkdir(parents=True, exist_ok=True)
    (folder / f'{kind}.json').write_text(json.dumps(out, allow_nan=False) + '\n')
    print(kind, hp, 'parity', out.get('python_js_max_difference'), out['seconds'], 's', flush=True)

if __name__ == '__main__':
    import sys
    for kind in sys.argv[1:] or ['gbdt', 'mlp', 'tree']:
        part(kind)
