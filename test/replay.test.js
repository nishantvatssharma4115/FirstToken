'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const E = require('../engine');
const M = require('../models.json');
const read = name => fs.readFileSync(path.join(__dirname,'..',name),'utf8');
const rows = E.parse(read('data/code.csv'));
const held = rows.slice(-M.split[2]);
const cfg = E.defaults;
const median = M.models.constant;

test('trace is sorted, split boundaries are stable, invalid inputs rejected', () => {
  assert.equal(rows.length,8819);
  assert.deepEqual(M.split,[5291,1764,1764]);
  const header='TIMESTAMP,ContextTokens,GeneratedTokens\n';
  for (const data of ['','2024-02-30 00:00:00,2,3','2024-01-01 00:00:00,3,0',
    '2024-01-02 12:30:30,1,3\n2024-01-01 12:30:30,2,2']) {
    assert.throws(()=>E.parse(header+data));
  }
});

test('a hand-calculated two-job queue separates first token from completion', () => {
  const r=E.replay([[0,10,2],[250,5,1]],{...cfg,workers:1,inputRate:10,outputRate:2},'fifo',median);
  assert.deepEqual(r.map(j=>[j.start,j.ttft,j.finish]),[[0,1500,2000],[2000,2750,3000]]);
});

test('the selector cannot read the actual output size', () => {
  const q=[50,20,60].map((x,id)=>({id,x,passed:0,pred:5,get y(){throw Error('label leak')}}));
  assert.equal(E.take(q,'guarded',cfg).id,1);
});

test('all jobs run exactly once, workers do not overlap and capped queues respect the bound', () => {
  for (const cap of [0,1,3,8]) {
    const r=E.replay(held,{...cfg,cap},'guarded',M.models.mlp);
    assert.equal(new Set(r.map(j=>j.id)).size,held.length);
    const clock=Array(cfg.workers).fill(0);
    for (const j of r.slice().sort((a,b)=>a.start-b.start)) {
      assert(j.start>=j.arrival && j.start>=clock[j.worker]);
      clock[j.worker]=j.finish;
      assert(j.passed<=cap);
      assert(r.slice(j.id+1).filter(k=>k.start<j.start).length<=cap);
    }
    if (cap===0) assert.deepEqual(r,E.replay(held,cfg,'fifo',M.models.mlp));
  }
});

test('equal priorities preserve arrival order and an idle worker waits for arrivals', () => {
  const r=E.replay([[0,3,4],[0,3,4],[10000,1,1]],{...cfg,workers:1},'short',median);
  assert(r[0].start<r[1].start);
  assert.equal(r[2].wait,0);
});

test('JS model inference agrees with Python test error', () => {
  for (const m of Object.values(M.models)) {
    const r=E.replay(held,cfg,'fifo',m);
    const mae=r.reduce((s,j)=>s+Math.abs(j.pred-j.y),0)/r.length;
    assert(Math.abs(mae-M.test[m.type].mae)<1e-7);
  }
});

test('reject a high hit rate when long prompts suffer', () => {
  const s=p=>E.summary(E.replay(held,cfg,p,median),cfg);
  assert.equal(E.gate(s('fifo'),s('short')).length,3);
  assert.deepEqual(E.gate(s('fifo'),s('simple')),[]);
  assert.equal(s('short').maxPassed,215);
});

test('offline dashboard script renders and changes verdict using a minimal DOM stub', () => {
  const html=read('FirstToken.html');
  const nodes=Object.fromEntries([...html.matchAll(/id="(\w+)"/g)].map(m=>[m[1],{checkValidity:()=>true}]));
  vm.runInNewContext(html.split('<script>')[1].split('</script>')[0],{document:{getElementById:k=>nodes[k]}});
  assert.match(nodes.decision.innerHTML,/HOLD/);
  assert.match(nodes.metrics.innerHTML,/72.51/);
  nodes.tabs.onclick({target:{dataset:{p:'simple'}}});
  assert.match(nodes.decision.innerHTML,/PASS/);
  nodes.workers.value=8;
  nodes.workers.onchange();
  assert.match(nodes.decision.innerHTML,/HOLD/);
  nodes.reset.onclick();
  assert.match(nodes.metrics.innerHTML,/72.51/);
});
