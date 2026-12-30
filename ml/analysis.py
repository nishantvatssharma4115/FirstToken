"""How much of the output length is predictable at all? Runs before any modelling. Uses train and validation rows only.

  python3 ml/analysis.py      writes ml/results/analysis.json
"""
from data import *
from scipy.stats import spearmanr
from sklearn.ensemble import HistGradientBoostingRegressor
from sklearn.model_selection import KFold

rng = np.random.default_rng(SEED)
d = load('f2')
t, x, y, finish, X = (d[k][:DEV] for k in ('t', 'x', 'y', 'finish', 'X'))     # the test rows are cut off here
ly, n = np.log1p(y), DEV
rho = lambda a, b: float(spearmanr(a, b).statistic)

def boot(fn, m, reps=1000):
    s = [fn(rng.integers(0, m, m)) for _ in range(reps)]
    return [float(v) for v in np.quantile(s, [.025, .975])]

out = {'rows': n, 'note': 'train and validation rows only'}

# 1. What the constant has to beat, and where its error comes from
c = float(np.median(y[:TRAIN]))
err = np.abs(y - c)
big = y >= np.quantile(y, .95)
out['target'] = {'quantiles': {str(q): float(np.quantile(y, q)) for q in (.1, .25, .5, .75, .9, .95, .99, 1)},
                 'constant': c, 'constant_mae': float(err.mean()),
                 'share_of_error_from_longest_5pct': float(err[big].sum() / err.sum())}

# 2. Input length: rank correlation, medians by decile, mutual information against a shuffled null
def mi(a, b, k=12):
    cut = lambda v: np.searchsorted(np.unique(np.quantile(v, np.linspace(0, 1, k + 1)[1:-1])), v, side='right')
    h = np.histogram2d(cut(a), cut(b), bins=(k, k))[0] / len(a)
    p = h.sum(1, keepdims=True) @ h.sum(0, keepdims=True)
    return float((h[h > 0] * np.log(h[h > 0] / p[h > 0])).sum())
null = [mi(rng.permutation(x), y) for _ in range(500)]
decile = np.searchsorted(np.quantile(x, np.linspace(0, 1, 11)[1:-1]), x, side='right')
out['input_length'] = {
    'spearman': rho(x, y), 'spearman_ci95': boot(lambda i: rho(x[i], y[i]), n, 500),
    'median_output_by_decile': [float(np.median(y[decile == k])) for k in range(10)],
    'p90_output_by_decile': [float(np.quantile(y[decile == k], .9)) for k in range(10)],
    'mutual_information_nats': mi(x, y), 'shuffled_mean': float(np.mean(null)), 'shuffled_p95': float(np.quantile(null, .95)),
    'permutation_p': float((1 + sum(v >= mi(x, y) for v in null)) / 501)}

# 3. Requests that repeat an earlier size, by how long ago that size was last seen
prev, seen = np.full(n, -1), {}
for i in range(n):
    prev[i] = seen.get(x[i], -1); seen[x[i]] = i
has = prev >= 0
gap = np.where(has, (t - t[prev]) / 1000, np.inf)
done = has & (finish[prev] <= t)                       # was the earlier one finished when this one arrived?
chance = float((np.unique(y, return_counts=True)[1] / n) @ (np.unique(y, return_counts=True)[1] / n))
out['repeated_size'] = {'share_of_rows_with_any_earlier_same_size': float(has.mean()), 'chance_of_equal_output': chance, 'by_gap_seconds': []}
for lo, hi in ((0, 1), (1, 3), (3, 10), (10, 60), (60, 600), (600, 1e9)):
    for label, extra in (('all', has), ('finished', done)):
        i = np.where(extra & (gap >= lo) & (gap < hi))[0]
        if len(i) < 40: continue
        a, b = y[prev[i]], y[i]
        out['repeated_size']['by_gap_seconds'].append({'from': lo, 'to': None if hi > 1e8 else hi, 'which': label, 'rows': len(i),
            'spearman': rho(a, b), 'ci95': boot(lambda j: rho(a[j], b[j]), len(i), 500), 'equal_output': float((a == b).mean())})
# control: another request equally recent, but of a different size
i = np.where(has & (gap < 10))[0]
other = np.array([next((k for k in range(j - 1, -1, -1) if x[k] != x[j]), 0) for j in i])
out['repeated_size']['control_previous_request_of_another_size'] = {'rows': len(i), 'spearman': rho(y[other], y[i])}

# 4. Do recent outputs predict the next one, whatever its size?
band = 1.96 / np.sqrt(n)
z = ly - ly.mean()
out['recent_requests'] = {'autocorrelation_lag_1_to_20': [float((z[k:] * z[:-k]).mean() / z.var()) for k in range(1, 21)], 'null_band95': float(band),
    'spearman_with_median_of_last_16_finished': rho(X[:, 11], y), 'spearman_with_mean_of_last_64_finished': rho(X[:, 12], y),
    'median_output_by_tenth_of_time': [float(np.median(p)) for p in np.array_split(y, 10)]}

# 5. Rough ceiling. "cheating" also sees neighbours that had not finished, and neighbours from the future, and is scored
#    with shuffled folds. Nothing deployable can use that, so it bounds what these three columns contain.
order = np.argsort(t, kind='stable')
by_size = {}
for i in range(n): by_size.setdefault(x[i], []).append(i)
twin = np.full((n, 4), np.nan)
for group in by_size.values():
    for k, i in enumerate(group):
        for col, j in ((0, k - 1), (2, k + 1)):
            if 0 <= j < len(group) and abs(t[group[j]] - t[i]) <= 10000:
                twin[i, col], twin[i, col + 1] = ly[group[j]], abs(t[group[j]] - t[i])
causal, cheat = X, np.column_stack([X, twin])
def cv(M, shuffle):
    p = np.empty(n)
    for a, b in KFold(5, shuffle=shuffle, random_state=SEED if shuffle else None).split(M):
        p[b] = HistGradientBoostingRegressor(loss='absolute_error', max_iter=150, learning_rate=.05, max_leaf_nodes=15,
            min_samples_leaf=40, l2_regularization=1, early_stopping=False, random_state=SEED).fit(M[a], ly[a]).predict(M[b])
    return np.expm1(p)
out['ceiling'] = {'rows_with_a_same_size_neighbour_within_10s_either_side': float(np.isfinite(twin[:, [0, 2]]).any(1).mean()),
                  'rows_with_a_finished_one_before': float((X[:, 14] == 1).mean())}
for name, M in (('size_only', X[:, :1]), ('causal_f2', causal), ('cheating', cheat)):
    p = cv(M, True)
    gain = err - np.abs(y - p)
    out['ceiling'][name] = {'mae': float(np.abs(y - p).mean()), 'mae_reduction': float(gain.mean()), 'mae_reduction_ci95': boot(lambda i: gain[i].mean(), n),
        'mae_reduction_pct': float(100 * gain.mean() / err.mean()), 'spearman': rho(p, y), 'spearman_ci95': boot(lambda i: rho(p[i], y[i]), n, 300),
        'log_r2': float(1 - ((ly - np.log1p(p)) ** 2).mean() / ((ly - np.median(ly)) ** 2).mean())}
save('analysis.json', out)
print(json.dumps(out, indent=1))
