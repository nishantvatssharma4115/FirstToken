"""Retrain and export small models. Feature computation is shared with the gateway."""
import json, hashlib, subprocess, pathlib
import numpy as np
from sklearn.tree import DecisionTreeRegressor
from sklearn.neural_network import MLPRegressor
from sklearn.preprocessing import StandardScaler
import sklearn
from scipy.stats import spearmanr

base = pathlib.Path(__file__).resolve().parent
trace = base / 'data/code.csv'
script = """
const e=require('./engine.js'),r=e.parse(require('fs').readFileSync('data/code.csv','utf8'));
let a=Math.floor(.6*r.length),b=Math.floor(.8*r.length);
console.log(JSON.stringify([r.slice(0,a),r.slice(a,b),r.slice(b)].map(part=>{
  const h=e.history();return part.map(([t,x,y])=>[...h(t,x),y])
})))"""
parts = [np.array(p) for p in json.loads(subprocess.check_output(['node','-e',script], cwd=base))]
train, val, test = parts
X, y = train[:,:-1], train[:,-1]
scaler = StandardScaler().fit(X)
mlp = MLPRegressor(hidden_layer_sizes=(32,16), random_state=71, max_iter=300,
                   learning_rate_init=.003, alpha=.05, tol=.0001)
mlp.fit(scaler.transform(X),np.log1p(y))
tree = DecisionTreeRegressor(max_depth=6,min_samples_leaf=45,criterion='absolute_error',random_state=71).fit(X,y)
t = tree.tree_
models = {
  'constant': dict(type='constant',value=float(np.median(y))),
  'tree':dict(type='tree',feature=t.feature.tolist(),threshold=t.threshold.tolist(),
              left=t.children_left.tolist(),right=t.children_right.tolist(),value=t.value.ravel().tolist()),
  'mlp':dict(type='mlp',mean=scaler.mean_.tolist(),scale=scaler.scale_.tolist(),
             layers=[dict(w=w.tolist(),b=b.tolist()) for w,b in zip(mlp.coefs_,mlp.intercepts_)])
}
def assess(rows):
    x, actual = rows[:,:-1], rows[:,-1]
    pred = {'constant':np.full(len(rows),np.median(y)), 'tree':tree.predict(x),
            'mlp':np.clip(np.expm1(mlp.predict(scaler.transform(x))),1,4096)}
    return {name:dict(mae=float(np.mean(np.abs(actual-p))),rho=float(spearmanr(p,actual).statistic)
            if np.ptp(p)>0 else None) for name,p in pred.items()}
validation=assess(val)
winner=min(validation,key=lambda k:validation[k]['mae'])
info=dict(models=models,chosen=winner,version=1,sklearn=sklearn.__version__,split=list(map(len,parts)),
          traceSHA256=hashlib.sha256(trace.read_bytes()).hexdigest(),validation=validation,test=assess(test))
(base/'models.json').write_text(json.dumps(info,indent=1,allow_nan=False)+'\n')
print(json.dumps({k:v for k,v in info.items() if k!='models'},indent=2))
