"""The prediction study of ml/length/PROTOCOL.md. Works only on counts and features, never on text.

  python3 ml/length/study.py select            cross-validation inside the training set, writes results/selection.json
  python3 ml/length/study.py freeze            fits the selected model on all training prompts, writes artifacts/<id>/ and frozen.json
  python3 ml/length/study.py test              judges the frozen model on the test set, once, writes results/test.json
"""
import os
os.environ.setdefault('OMP_NUM_THREADS', '1')              # 200 rows: several threads only wait for each other
import hashlib, json, subprocess, sys, time, warnings
from pathlib import Path
import numpy as np
from scipy.stats import spearmanr
from sklearn.ensemble import HistGradientBoostingRegressor
from sklearn.linear_model import Ridge
from sklearn.neural_network import MLPRegressor
from sklearn.preprocessing import StandardScaler

warnings.filterwarnings('ignore')
HERE = Path(__file__).resolve().parent; ROOT = HERE.parent.parent; OUT = HERE / 'results'
FOLDS, REPEATS, BOOT, SEED, GAP_MS = 10, 5, 2000, 2027, 200
LIMIT = 1                                                        # place of log_limit in every feature list
sha = lambda b: hashlib.sha256(b).hexdigest()

def export(split, model=None):
    return json.loads(subprocess.check_output(['node', 'ml/length/export.mjs', split] + (['--model', str(model)] if model else []), cwd=ROOT))

class Data:
    def __init__(s, raw):
        s.raw, s.rows, r = raw, raw['rows'], raw['rows']
        s.input = np.array([x['input'] for x in r], float); s.full = np.array([x['full'] for x in r], float)
        s.cut = np.array([x['cut'] for x in r]); s.family = np.array([x['family'] for x in r]); s.names = sorted(set(s.family))
        s.limit = {k: np.array([x['limits'][k] for x in r], float) for k in ('equal', 'app', 'lot')}
        s.X = {v: np.array([x['features'][v] for x in r], float) for v in r[0]['features']}
        s.ms = lambda tokens: 1000 * (s.input / raw['rates']['inputRate'] + tokens / raw['rates']['outputRate'])
    def x(s, version, kind):                                     # the limit as the request of this kind would state it
        X = s.X[version].copy(); X[:, LIMIT] = np.log(s.limit[kind]); return X
    def served(s, kind): return np.minimum(s.full, s.limit[kind])

# ------------------------------------------------------------------ models: fit(X, z) -> predict(X), in log(1 + tokens)
def ridge(alpha):
    def fit(X, z):
        s = StandardScaler().fit(X); m = Ridge(alpha=alpha).fit(s.transform(X), z); f = lambda A: m.predict(s.transform(A)); f.parts = (s, m); return f
    return fit
def trees(n, leaves, leaf):
    def fit(X, z):
        m = HistGradientBoostingRegressor(max_iter=n, learning_rate=.05, max_leaf_nodes=leaves, min_samples_leaf=leaf, l2_regularization=1, early_stopping=False, random_state=SEED).fit(X, z); f = m.predict; 
        g = lambda A: f(A); g.parts = m; return g
    return fit
def net(hidden, alpha):
    def fit(X, z):
        s = StandardScaler().fit(X); m = MLPRegressor(hidden, alpha=alpha, learning_rate_init=.003, max_iter=400, random_state=SEED).fit(s.transform(X), z); f = lambda A: m.predict(s.transform(A)); f.parts = (s, m); return f
    return fit
constant = lambda X, z: (lambda A, c=float(np.median(z)): np.full(len(A), c))
RIDGE = {f'alpha {a}': ridge(a) for a in (1, 3, 10, 30, 100, 300)}
TREES = {'40 trees, 4 leaves': trees(40, 4, 20), '80 trees, 4 leaves': trees(80, 4, 15), '80 trees, 8 leaves': trees(80, 8, 10)}
NETS = {'16 units': net((16,), 3.), '32 units': net((32,), 10.)}
p1 = lambda keep: lambda X: X[:, keep]
ALL = slice(None)
# name: (feature version, columns, grid). In order from simple to complex.
MODELS = {
    'constant': ('p1', [0], {'-': constant}),
    'prompt length': ('p1', [0], RIDGE),
    'answer limit only': ('p1', [1], RIDGE),
    'words and length, ridge': ('p1', [0] + list(range(2, 25)), RIDGE),
    'words, length and limit, ridge': ('p1', list(range(25)), RIDGE),
    'hashed words and length, ridge': ('h1', [0] + list(range(2, 66)), RIDGE),
    'words and length, trees': ('p1', [0] + list(range(2, 25)), TREES),
    'words, length and limit, trees': ('p1', list(range(25)), TREES),
    'words and length, neural network': ('p1', [0] + list(range(2, 25)), NETS),
}

def folds(family, k, seed):                                      # whole families, spread evenly
    names = np.array(sorted(set(family))); np.random.default_rng(seed).shuffle(names)
    return [np.isin(family, part) for part in np.array_split(names, k)]

def tune(grid, X, z, family, seed):                              # inner cross-validation, again with whole families
    if len(grid) == 1: return next(iter(grid))
    parts = folds(family, 5, seed)
    return min(grid, key=lambda g: sum(float(((grid[g](X[~t], z[~t])(X[t]) - z[t]) ** 2).sum()) for t in parts))

def cross(d, name, kind, seed, other=None):
    """Predicted full length of every prompt by a model that never saw its family. other: judged with the limits of another kind."""
    version, cols, grid = MODELS[name]; X = d.x(version, kind)[:, cols]; A = X if other is None else d.x(version, other)[:, cols]; z = np.log1p(d.full); out = np.zeros(len(z)); picked = []
    for i, t in enumerate(folds(d.family, FOLDS, seed)):
        g = tune(grid, X[~t], z[~t], d.family[~t], seed * 100 + i); picked.append(g); out[t] = grid[g](X[~t], z[~t])(A[t])
    return np.expm1(np.clip(out, np.log1p(1), np.log1p(4096))), picked

# ------------------------------------------------------------------ measures
class Order:
    """Pair order, summed per pair of families, so that whole families can be resampled."""
    def __init__(s, d, kind, mask=None):                         # mask: only these pairs
        w = d.ms(d.served(kind)); s.index = np.searchsorted(d.names, d.family); diff = w[:, None] - w[None, :]
        s.sign = np.where(np.abs(diff) >= GAP_MS, np.sign(diff), 0) * np.triu(np.ones_like(diff), 1) * (1 if mask is None else mask); s.n = len(d.names); s.total = s._sum(np.abs(s.sign))
    def _sum(s, M):
        F = np.zeros((s.n, len(s.index))); F[s.index, np.arange(len(s.index))] = 1; return F @ M @ F.T
    def right(s, score):
        g = np.sign(np.round(score[:, None] - score[None, :], 9)); return s._sum(np.abs(s.sign) * (g * s.sign + 1) / 2)
    def value(s, R, w=None):
        w = np.ones(s.n) if w is None else w; W = np.outer(w, w); np.fill_diagonal(W, w); return float((R * W).sum() / (s.total * W).sum())
def boot(d): g = np.random.default_rng(SEED); n = len(d.names); return [np.bincount(g.integers(0, n, n), minlength=n).astype(float) for _ in range(BOOT)]
ci = lambda v: [round(float(np.quantile(v, q)), 4) for q in (.025, .975)]

def measures(d, kind, full):
    p = np.minimum(full, d.limit[kind]); y = d.served(kind); known = ~(d.cut & (d.limit[kind] >= d.raw['limit']))
    return {'rankCorrelation': None if np.ptp(p) < 1e-9 else round(float(spearmanr(p, y).statistic), 3), 'meanAbsoluteTokens': round(float(np.abs(p - y).mean()), 1),
            'medianErrorFactor': round(float(np.exp(np.median(np.abs(np.log1p(p) - np.log1p(y))[known]))), 2)}

def table(d, kind, predictions, weights):
    o = Order(d, kind); length = o.right(d.input); out = {}
    base = o.value(length); baseB = [o.value(length, w) for w in weights]
    out['order by prompt length (no prediction)'] = {'pairOrder': round(base, 4), 'pairOrderCi': ci(baseB)}
    for name, runs in predictions.items():
        R = np.mean([o.right(d.ms(np.minimum(p, d.limit[kind]))) for p in runs], axis=0); b = [o.value(R, w) for w in weights]
        m = [measures(d, kind, p) for p in runs]; mean = {k: None if m[0][k] is None else round(float(np.mean([x[k] for x in m])), 3) for k in m[0]}
        out[name] = {'pairOrder': round(o.value(R), 4), 'pairOrderCi': ci(b), 'aboveLength': round(o.value(R) - base, 4), 'aboveLengthCi': ci(np.array(b) - np.array(baseB)), **mean, '_boot': b}
    return out
strip = lambda t: {k: {a: b for a, b in v.items() if a != '_boot'} for k, v in t.items()}
def save(path, data): path.parent.mkdir(parents=True, exist_ok=True); path.write_text(json.dumps(data, indent=1) + '\n'); print('wrote', path.relative_to(ROOT))
def describe(d):
    q = lambda v: [int(x) for x in np.quantile(v, [0, .25, .5, .75, 1])]
    return {'prompts': len(d.full), 'families': len(d.names), 'cutAt1024': int(d.cut.sum()), 'fullLengthQuartiles': q(d.full), 'promptTokensQuartiles': q(d.input),
            'cutByLimit': {k: int((d.full > d.limit[k]).sum() + (d.cut & (d.limit[k] >= d.raw['limit'])).sum()) for k in d.limit}, 'limitVersusFullLength': {k: round(float(spearmanr(d.limit[k], d.full).statistic), 3) for k in ('app', 'lot')},
            'promptLengthVersusFullLength': round(float(spearmanr(d.input, d.full).statistic), 3)}

def select():
    d = Data(export('train')); assert len(d.full) == 200, 'not all training answers are there'; w = boot(d); seeds = range(1, REPEATS + 1); result, picked = {}, {}
    use = [m for m in MODELS if 'neural' not in m]
    def run(names, kind): 
        out = {}
        for n in names:
            r = [cross(d, n, kind, s) for s in seeds]; out[n] = [x[0] for x in r]; picked[n + ' / ' + kind] = max(set(g := sum((x[1] for x in r), [])), key=g.count)
        return out
    equal = run([m for m in use if 'limit' not in m], 'equal'); t = table(d, 'equal', equal, w)
    gain = np.array(t['words and length, trees']['_boot']) - np.array(t['words and length, ridge']['_boot'])
    point = t['words and length, trees']['pairOrder'] - t['words and length, ridge']['pairOrder']; justified = point >= .01 and ci(gain)[0] > 0
    network = {'trained': bool(justified), 'treesMinusRidge': round(point, 4), 'treesMinusRidgeCi': ci(gain), 'rule': 'only if the trees beat ridge by 0.01 with an interval above zero'}
    if justified: equal |= run(['words and length, neural network'], 'equal'); t = table(d, 'equal', equal, w)
    order = ['constant', 'prompt length', 'words and length, ridge', 'hashed words and length, ridge', 'words and length, trees', 'words and length, neural network']
    best = max(t[n]['pairOrder'] for n in order if n in t); chosen = next(n for n in order if n in t and t[n]['pairOrder'] >= best - .01)
    save(OUT / 'cv-train.json', {'what': 'Full length of each training prompt, predicted by models that never saw its family. For the design of the trials', 'model': chosen, 'predicted': {x['id']: round(float(v), 1) for x, v in zip(d.rows, np.exp(np.mean([np.log(p) for p in equal[chosen]], axis=0)))}})
    limits = {'equal': strip(t)}
    for kind in ('app', 'lot'): limits[kind] = strip(table(d, kind, run([m for m in use if 'hashed' not in m], kind), w))
    moved = {f'learned with app limits, used with {k} limits': strip(table(d, k, {n: [cross(d, n, 'app', s, other=k)[0] for s in seeds] for n in ('answer limit only', 'words, length and limit, ridge')}, w)) for k in ('equal', 'lot')}
    save(OUT / 'selection.json', {'what': 'Cross-validation with whole families held out, training set only', 'data': describe(d), 'folds': FOLDS, 'repeats': REPEATS, 'bootstrap': BOOT, 'byLimit': limits, 'limitShift': moved, 'neuralNetwork': network, 'hyperparameters': picked, 'chosen': chosen})
    for k, v in limits.items(): print('\n' + k); [print(f"  {n:42} {x['pairOrder']:.3f} {x['pairOrderCi']}  above length {x.get('aboveLength', 0):+.3f} {x.get('aboveLengthCi', '')}  rho {x.get('rankCorrelation')}  mae {x.get('meanAbsoluteTokens')}  x{x.get('medianErrorFactor')}") for n, x in v.items()]
    print(json.dumps(moved, indent=0)[:1500]); print(network, '\nchosen:', chosen); print(describe(d))

def within():
    """Pairs of prompts from one fold only, so that both were judged by the same fitted model. Added after the review, decides nothing."""
    d = Data(export('train')); w = boot(d); out = {}
    for name in ('constant', 'prompt length', 'words and length, ridge', 'hashed words and length, ridge', 'words and length, trees'):
        total = right = base = 0.
        for s in range(1, REPEATS + 1):
            where = np.argmax(np.array(folds(d.family, FOLDS, s)), axis=0); o = Order(d, 'equal', where[:, None] == where[None, :])
            total = total + o.total; right = right + o.right(d.ms(np.minimum(cross(d, name, 'equal', s)[0], d.limit['equal']))); base = base + o.right(d.input)
        o.total = total; v = o.value(right) - o.value(base); b = [o.value(right, x) - o.value(base, x) for x in w]
        out[name] = {'pairOrder': round(o.value(right), 4), 'byPromptLength': round(o.value(base), 4), 'aboveLength': round(v, 4), 'aboveLengthCi': ci(b)}; print(name, out[name])
    save(OUT / 'selection-within-folds.json', {'what': 'Cross-validated pair order, equal limit, only pairs inside one fold. Across folds two different fitted models are compared, which pushes every model down', 'models': out})

def tree_json(p, shift=0.):
    v, leaf = p.nodes, p.nodes['is_leaf'].astype(bool); pick = lambda name, blank: np.where(leaf, blank, v[name].astype(float)).tolist()
    return dict(feature=[int(i) for i in pick('feature_idx', 0)], threshold=pick('num_threshold', 0.), left=[int(i) for i in pick('left', -1)], right=[int(i) for i in pick('right', -1)], value=np.where(leaf, v['value'], 0.).tolist())

def freeze():
    d = Data(export('train')); sel = json.loads((OUT / 'selection.json').read_text()); name = sel['chosen']; version, cols, grid = MODELS[name]; n = d.X[version].shape[1]; z = np.log1p(d.full)
    runs = [cross(d, name, 'equal', s)[0] for s in range(1, REPEATS + 1)]; res = np.sort(np.concatenate([z - np.log1p(p) for p in runs])); low, high = (float(np.quantile(res, q)) for q in (.1, .9))
    X = d.x(version, 'equal')[:, cols]; g = tune(grid, X, z, d.family, SEED); f = grid[g](X, z); kind = 'constant' if name == 'constant' else 'gbdt' if 'trees' in name else 'mlp' if 'neural' in name else 'linear'; id_ = {'linear': 'prompt-ridge-v1', 'gbdt': 'prompt-trees-v1', 'mlp': 'prompt-net-v1', 'constant': 'prompt-constant-v1'}[kind]
    if kind == 'linear':
        s, m = f.parts; mean, scale, coef = np.zeros(n), np.ones(n), np.zeros(n); mean[cols], scale[cols], coef[cols] = s.mean_, s.scale_, m.coef_; line = lambda b: {'coef': coef.tolist(), 'intercept': float(m.intercept_ + b)}
        params = {'mean': mean.tolist(), 'scale': scale.tolist(), 'low': line(low), 'p50': line(0), 'high': line(high)}; interval = None
    elif kind == 'gbdt':
        t = [tree_json(p) for (p,) in f.parts._predictors]
        for x in t: x['feature'] = [int(cols[i]) for i in x['feature']]
        b = float(np.ravel(f.parts._baseline_prediction)[0]); params = {q: {'baseline': b + o, 'trees': t} for q, o in (('low', low), ('p50', 0), ('high', high))}; interval = None
    elif kind == 'mlp':
        s, m = f.parts; mean, scale = np.zeros(n), np.ones(n); mean[cols], scale[cols] = s.mean_, s.scale_; w = np.zeros((n, m.coefs_[0].shape[1])); w[cols] = m.coefs_[0]
        params = {'mean': mean.tolist(), 'scale': scale.tolist(), 'layers': [dict(w=c.tolist(), b=b.tolist()) for c, b in zip([w, *m.coefs_[1:]], m.intercepts_)]}; interval = {'mode': 'around', 'low': low, 'high': high}
    else: params = {'p50': float(np.median(d.full)), 'low': float(np.quantile(d.full, .1)), 'high': float(np.quantile(d.full, .9))}; interval = None
    write(d, id_, kind, version, 'tokens' if kind == 'constant' else 'log1p', params, interval, {'name': name, 'hyperparameters': g, 'seed': SEED, 'library': 'scikit-learn ' + __import__('sklearn').__version__, 'command': 'python3 ml/length/study.py select && python3 ml/length/study.py freeze'}, sel['byLimit']['equal'][name], [low, high])
    # The gateway calculates in another language. Both must give the same number for every training prompt, or nothing is frozen.
    mine = np.expm1(f(X)) if kind != 'constant' else np.full(len(X), float(np.median(d.full))); js = np.array([x['predicted']['equal']['p50'] for x in export('train', HERE / 'artifacts' / id_ / 'model.json')['rows']])
    gap = float(np.max(np.abs(np.log1p(np.maximum(mine, 0)) - np.log1p(js))[mine > 1])); print('largest difference between Python and JavaScript, log scale:', gap); assert gap < 1e-6, 'Python and JavaScript disagree'
    # What "no prediction" means, as a registered model of its own: everybody gets the same length, so the order is that of the prompt length.
    write(d, 'prompt-constant-v1', 'constant', 'p1', 'tokens', {'p50': float(np.median(d.full)), 'low': float(np.quantile(d.full, .1)), 'high': float(np.quantile(d.full, .9))}, None, {'name': 'constant', 'seed': SEED, 'command': 'python3 ml/length/study.py freeze'}, sel['byLimit']['equal']['constant'], None)
    m = (HERE / 'artifacts' / id_ / 'manifest.json').read_bytes()
    save(HERE / 'frozen.json', {'model': id_, 'manifestSha256': sha(m), 'at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), 'note': 'Committed before any test answer was collected.'})

def write(d, id_, kind, version, space, params, interval, training, cv, residual):
    folder = HERE / 'artifacts' / id_; folder.mkdir(parents=True, exist_ok=True); X = d.x(version, 'equal')
    model = json.dumps({'format': 1, 'id': id_, 'kind': kind, 'featureVersion': version, 'space': space, 'params': params, 'interval': interval}) + '\n'; (folder / 'model.json').write_text(model)
    edges = [sorted(set(np.quantile(X[:, i], [.1, .2, .3, .4, .5, .6, .7, .8, .9]).round(6).tolist())) for i in range(X.shape[1])]
    counts = [np.bincount(np.searchsorted(e, X[:, i].round(6), side='left'), minlength=len(e) + 1).tolist() for i, e in enumerate(edges)]
    files = {f: sha((ROOT / f).read_bytes()) for f in ('workloads/length/train.jsonl', 'real/data/length-train.jsonl', 'ml/prompt-features.mjs')}
    save(folder / 'manifest.json', {'id': id_, 'kind': kind, 'task': 'answer_tokens', 'featureVersion': version, 'target': 'log1p of the full answer length in tokens, cut at 1024', 'unit': 'tokens',
        'dataset': {'name': 'length-train', 'prompts': len(d.full), 'families': len(d.names), 'sha256': files}, 'madeFor': {'model': 'qwen2.5-1.5b-instruct-q4_k_m', 'temperature': 0}, 'training': training,
        'metrics': {'crossValidation': cv, 'residualLog': residual}, 'serving': {'fallbackTokens': float(np.median(d.full)), 'inputTokens': [int(d.input.min()), int(d.input.max())], 'maxDistance': round(float(distance(d, version, X)), 3)},
        'reference': {'rows': len(X), 'bins': [{'edges': e, 'counts': c} for e, c in zip(edges, counts)]}, 'sha256': {'model.json': sha(model.encode())}})

def distance(d, version, X):                                     # how unusual the most unusual training prompts are, mean squared z value
    s = StandardScaler().fit(X); return np.quantile((np.clip(s.transform(X), -50, 50) ** 2).mean(1), .99) * 2

def test():
    frozen = json.loads((HERE / 'frozen.json').read_text()); folder = HERE / 'artifacts' / frozen['model']
    assert sha((folder / 'manifest.json').read_bytes()) == frozen['manifestSha256'], 'the frozen model has changed'
    assert not (OUT / 'test.json').exists() or '--again' in sys.argv, 'the test set has been used. --again repeats the same calculation'
    d = Data(export('test', folder / 'model.json')); assert len(d.full) == 200; w = boot(d); by = {}
    train = Data(export('train')); z = np.log1p(train.full); extra = {}
    for name in ('constant', 'prompt length', 'answer limit only', 'words, length and limit, ridge', 'hashed words and length, ridge', 'words and length, trees', 'words and length, ridge'):   # fitted on the training set only, for the tables
        version, cols, grid = MODELS[name]
        for kind in d.limit:
            X = train.x(version, kind)[:, cols]; f = grid[tune(grid, X, z, train.family, SEED)](X, z); extra.setdefault(kind, {})[name] = [np.expm1(np.clip(f(d.x(version, kind)[:, cols]), np.log1p(1), np.log1p(4096)))]
    for kind in d.limit:
        p = {k: np.array([x['predicted'][kind][k] for x in d.rows]) for k in ('p50', 'low', 'high')}; t = strip(table(d, kind, {'FROZEN ' + frozen['model']: [p['p50']], **extra[kind]}, w))
        y, L = d.served(kind), d.limit[kind]; inside = (y >= np.floor(np.minimum(p['low'], L))) & (y <= np.ceil(np.minimum(p['high'], L))); fam = np.array([inside[d.family == f].mean() for f in d.names]); by[kind] = {'table': t, 'coverage80': round(float(inside.mean()), 3), 'coverage80Ci': ci([float((fam * v).sum() / v.sum()) for v in w])}
    clean = json.loads((ROOT / 'workloads/length/manifest.json').read_text())['overlap']['testPromptsWithEightWordsInCommon']; keep = [i for i, x in enumerate(d.rows) if x['id'] not in clean]
    e = Data({**d.raw, 'rows': [d.rows[i] for i in keep]}); o = Order(e, 'equal'); p = np.array([x['predicted']['equal']['p50'] for x in e.rows])
    main = by['equal']['table']['FROZEN ' + frozen['model']]; cov = by['equal']['coverage80']
    gates = {'P1': {'what': 'pair order at least 0.05 above prompt length, interval above 0', 'value': main['aboveLength'], 'ci': main['aboveLengthCi'], 'passed': bool(main['aboveLength'] >= .05 and main['aboveLengthCi'][0] > 0)},
             'P2': {'what': 'the 80% interval holds for 70% to 90%', 'value': cov, 'ci': by['equal']['coverage80Ci'], 'passed': bool(.7 <= cov <= .9)}}
    fell = {}
    for x in d.rows:
        if x['reason']: fell[x['reason']] = fell.get(x['reason'], 0) + 1
    fam = [{'family': f, 'meanFull': round(float(d.full[d.family == f].mean())), 'meanPredicted': round(float(np.mean([x['predicted']['equal']['p50'] for x in d.rows if x['family'] == f]))), 'meanInput': round(float(d.input[d.family == f].mean()))} for f in d.names]
    save(OUT / 'test.json', {'what': 'The frozen predictor on prompts of other families by another author', 'frozen': frozen, 'data': describe(d), 'bootstrap': BOOT, 'gatewayWouldNotUseTheModel': {'note': 'The gates judge the model itself. For this many prompts the gateway would use the fixed length instead', 'prompts': sum(fell.values()), 'reasons': fell}, 'byLimit': by, 'withoutSharedPhrases': {'prompts': len(keep), 'pairOrder': round(o.value(o.right(e.ms(p))), 4), 'byPromptLength': round(o.value(o.right(e.input)), 4)}, 'gates': gates, 'families': fam})
    for k, v in by.items(): print('\n' + k, 'coverage', v['coverage80'], v['coverage80Ci']); [print(f"  {n:42} {x['pairOrder']:.3f} {x['pairOrderCi']}  above length {x.get('aboveLength', 0):+.3f} {x.get('aboveLengthCi', '')}  rho {x.get('rankCorrelation')}  mae {x.get('meanAbsoluteTokens')}  x{x.get('medianErrorFactor')}") for n, x in v['table'].items()]
    print(json.dumps(gates, indent=1)); print(describe(d))

if __name__ == '__main__': {'select': select, 'within': within, 'freeze': freeze, 'test': test}[sys.argv[1]]()
