"""Convert the three estimators in models.json to ml/artifacts/<id>/. models.json is only read, never written.

The p50 of every converted model is identical to engine.predict (test/ml-runtime.test.mjs). The original models had no
interval, so one is added: the 10th and 90th percentile of the training outputs for the constant, and of the training
log-residuals for the tree and the network.   Run: python3 ml/convert_v1.py
"""
import hashlib, json, pathlib, subprocess
import numpy as np
from scipy.stats import spearmanr

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = ROOT / 'ml/artifacts'
sha = lambda b: hashlib.sha256(b).hexdigest()
source = json.loads((ROOT / 'models.json').read_text())
trace = (ROOT / 'data/code.csv').read_bytes()
assert sha(trace) == source['traceSHA256'], 'models.json was trained on another file'

# Features and p50 come from the frozen engine itself.
script = """
const e=require('./engine.js'),fs=require('fs'),r=e.parse(fs.readFileSync('data/code.csv','utf8'));
const m=JSON.parse(fs.readFileSync('models.json','utf8')).models,a=Math.floor(.6*r.length),b=Math.floor(.8*r.length);
console.log(JSON.stringify([r.slice(0,a),r.slice(a,b),r.slice(b)].map(p=>{const h=e.history();
  return p.map(([t,x,y])=>{const f=h(t,x);return [y,...['constant','tree','mlp'].map(k=>e.predict(f,m[k]))]})})))"""
parts = [np.array(p) for p in json.loads(subprocess.check_output(['node', '-e', script], cwd=ROOT))]
train, val, test = parts

def interval(name, p):
    if name == 'constant':
        return None
    r = np.log1p(train[:, 0]) - np.log1p(p)
    return {'mode': 'around', 'low': float(np.quantile(r, .1)), 'high': float(np.quantile(r, .9))}

def score(rows, p, iv, params):
    y = rows[:, 0]
    if iv:
        lo, hi = (np.expm1(np.log1p(p) + iv[k]) for k in ('low', 'high'))
        lo, hi = np.minimum(np.clip(lo, 1, 4096), p), np.maximum(np.clip(hi, 1, 4096), p)
    else:
        lo, hi = params['low'], params['high']
    return {'mae': float(np.mean(np.abs(y - p))),
            'spearman': float(spearmanr(p, y).statistic) if np.ptp(p) > 0 else None,
            'coverage80': float(np.mean((y >= lo) & (y <= hi)))}

for i, name in enumerate(['constant', 'tree', 'mlp'], 1):
    old, mid = source['models'][name], f'{name}-v1'
    params = {k: v for k, v in old.items() if k != 'type'}
    if name == 'constant':
        params = {'p50': old['value'], 'low': float(np.quantile(train[:, 0], .1)), 'high': float(np.quantile(train[:, 0], .9))}
    iv = interval(name, train[:, i])
    model = {'format': 1, 'id': mid, 'kind': name, 'featureVersion': 'f1', 'space': 'log1p' if name == 'mlp' else 'tokens',
             'params': params, 'interval': iv}
    folder = OUT / mid
    folder.mkdir(parents=True, exist_ok=True)
    text = (json.dumps(model, indent=1, allow_nan=False) + '\n').encode()
    (folder / 'model.json').write_bytes(text)
    a, b, n = len(train), len(train) + len(val), sum(map(len, parts))
    manifest = {
        'id': mid, 'kind': name, 'task': 'output_tokens', 'featureVersion': 'f1',
        'dataset': {'name': 'azure-code-2023', 'sha256': sha(trace), 'rows': n,
                    'split': {'train': [0, a], 'val': [a, b], 'test': [b, n]}},
        'training': {'seed': 71, 'params': {}, 'library': 'scikit-learn ' + source['sklearn'],
                     'command': 'python3 train.py; python3 ml/convert_v1.py',
                     'note': 'Point model converted unchanged from models.json. The interval was added at conversion.'},
        'metrics': {'val': score(val, val[:, i], iv, params), 'test': score(test, test[:, i], iv, params)},
        'sha256': {'model.json': sha(text)}}
    (folder / 'manifest.json').write_text(json.dumps(manifest, indent=2, allow_nan=False) + '\n')
    print(mid, json.dumps(manifest['metrics']))
