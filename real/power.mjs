// How often would the planned study notice `short` against `fifo`, if the simulator were right? Development prompts only, 30 imagined studies per row.
//   node real/power.mjs
const R=new URL('..', import.meta.url).pathname.replace(/\/$/, ''); const {makeTrial,estimator}=await import(R+'/real/run.mjs'), {serverFrom,simulateRun}=await import(R+'/real/simulate.mjs'), {pairedInterval}=await import(R+'/real/analyze.mjs'), {rng}=await import(R+'/real/client.mjs'), {readJson}=await import(R+'/real/analyze.mjs');
import fs from 'node:fs'; const cal=JSON.parse(fs.readFileSync(R+'/research/results/real-calibration.json')), m=serverFrom(cal,4), mean=a=>a.reduce((x,y)=>x+y,0)/a.length, out=[];
// Longer waves are built by joining draws of 28 development prompts end to end in arrival time.
function wave(seed,load,parts,pattern){ const r=rng(seed*7+1); let t0=0; const all=[]; for(let p=0;p<parts;p++){ const tr=makeTrial({workload:'development',count:28,seed:seed*100+p,load,estimate:estimator(cal),workers:4,pattern}); for(const {at,row} of tr){ const long=row.prompt.length>1500,pool=cal.lengths.filter(x=>x[0]===long); all.push({at:(pattern==='burst'?0:t0)+at,promptTokens:Math.round(row.prompt.length/4)+30,answerTokens:Math.min(row.maxTokens,pool[Math.floor(r()*pool.length)][1])}); } t0+=tr.at(-1).at*28/27; } return all; }
for (const [load,parts,trials,pattern] of [[0.9,1,8],[1.3,1,8],[1.3,1,12],[1.3,2,8],[1.6,1,8],[2,1,8],[1,1,4,'burst'],[1,2,4,'burst']]) {
  const E=30; let hit=0, eff=[], worst=[]; 
  for(let e=0;e<E;e++){ const d=[],b=[]; for(let k=0;k<trials;k++){ const w=wave(1000*e+k+1,load,parts,pattern), f=simulateRun(w,'fifo',{},m), s=simulateRun(w,'short',{},m); d.push(mean(s.map(x=>x.ttft))-mean(f.map(x=>x.ttft))); b.push(mean(f.map(x=>x.ttft))); } const i=pairedInterval(d); hit+=i.high<0; eff.push(100*mean(d)/mean(b)); worst.push(mean(b)); }
  out.push({load:pattern??load,requests:28*parts,trials,'fifo mean s':+(mean(worst)/1000).toFixed(2),'effect %':+mean(eff).toFixed(1),'found in %':Math.round(100*hit/E)}); }
console.table(out);
