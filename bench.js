'use strict';
const fs=require('node:fs'), crypto=require('node:crypto');
const E=require('./engine'), M=require('./models.json');
const file=fs.readFileSync(__dirname+'/data/code.csv');
if(crypto.createHash('sha256').update(file).digest('hex')!==M.traceSHA256)
  throw Error('Training data has changed. Verify provenance and retrain.');
const rows=E.parse(file.toString()).slice(-M.split[2]);
const policies={fifo:['fifo','constant'],short:['short','constant'],simple:['simple','constant'],
                tree:['guarded','tree'],mlp:['guarded','mlp']};
function report(c) {
  const metrics={};
  for(const [key,[policy,model]] of Object.entries(policies)){
    const r=E.replay(rows,c,policy,M.models[model]);
    const s=E.summary(r,c);
    metrics[key]={...s,failures:key==='fifo'?[]:E.gate(metrics.fifo,s)};
  }
  return {config:c,metrics};
}
const runs=[2,4,6,8].flatMap(workers=>[.5,1,2].map(speed=>report({...E.defaults,workers,speed})));
const out={trace:M.traceSHA256,modelChoice:M.chosen,split:M.split,runs};
const ref=runs.find(x=>x.config.speed===1&&x.config.workers===4);
console.table(Object.entries(ref.metrics).map(([key,s])=>({key,on:s.on,rate:s.rate.toFixed(2),p95:Math.round(s.p95),long95:Math.round(s.long95),p99:Math.round(s.p99),maxPassed:s.maxPassed,gate:key==='fifo'?'baseline':s.failures.length?'HOLD':'PASS'})));
for(const k of Object.keys(policies).slice(1)) console.log(k,runs.filter(r=>!r.metrics[k].failures.length).length,'of',runs.length,'passed');
if(process.argv.includes('--save')) fs.writeFileSync(__dirname+'/results/benchmark.json',JSON.stringify(out,null,2)+'\n');
if(process.argv.includes('--check')) {
  const refFile=require('./results/benchmark.json');
  require('node:assert/strict').deepEqual(out,refFile,'Benchmark drift. Inspect the changes before accepting a new snapshot.');
}
if(process.argv.includes('--gate')) {
  const k=process.argv[process.argv.indexOf('--gate')+1];
  if(!Object.hasOwn(policies,k)||k==='fifo')throw Error('Choose short, simple, tree or mlp');
  for(const r of runs) if(r.metrics[k].failures.length){
    console.error(r.config.workers,'workers',r.config.speed,'x',r.metrics[k].failures.join(' / '));
    process.exitCode=1;
  }
}
