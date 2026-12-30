"""Loads the trace and the features. Features are computed by ml/features.mjs, the file that serves them."""
import functools, hashlib, json, os, pathlib, subprocess
for k in ('OMP_NUM_THREADS', 'OPENBLAS_NUM_THREADS', 'MKL_NUM_THREADS', 'VECLIB_MAXIMUM_THREADS'):
    os.environ[k] = '2'                                      # shared machine. Must be set before numpy is imported
import numpy as np

ROOT = pathlib.Path(__file__).resolve().parent.parent
TRAIN, DEV, ALL = 5291, 7055, 8819                           # chronological: train [0, 5291), validation, test
SEED = 71

def trace_sha():
    return hashlib.sha256((ROOT / 'data/code.csv').read_bytes()).hexdigest()

@functools.lru_cache
def load(version='f2'):
    raw = json.loads(subprocess.check_output(['node', 'ml/export-features.mjs', version], cwd=ROOT))
    rows, X = np.array(raw['rows'], float), np.array(raw['features'], float)
    assert len(rows) == ALL and np.isfinite(X).all()
    return {'t': rows[:, 0], 'x': rows[:, 1], 'y': rows[:, 2], 'finish': np.array(raw['finishAt']), 'X': X}

def save(name, value):
    path = ROOT / 'ml/results' / name
    path.write_text(json.dumps(value, indent=1, allow_nan=False) + '\n')
    return path
