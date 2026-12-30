const $=id=>document.getElementById(id), E=FirstToken;
const policies={short:'Shortest prompt',simple:'Capped shortest',free:'Predicted duration',guarded:'Capped prediction'};
const hints={short:'Short prompts go first, even if earlier requests keep getting passed. Try Capped shortest next.',
simple:'A request can be overtaken only up to the chosen cap. Zero reproduces arrival order.',
free:'Rank by estimated time to read the prompt and generate the answer. The true answer length stays hidden.',
guarded:'Use the predicted duration until a waiting request reaches the bypass cap.'};
let rows=SAMPLE, policy='short', output;
const sec=t=>t==null?'N/A':(t/1000).toFixed(2)+' s';
const count=n=>n.toLocaleString('en-US');
const signed=n=>(n>0?'+':'')+n;
function chart(data,goal) {
  const lines=data.map(r=>r.map(x=>x.ttft).sort((a,b)=>a-b));
  const x=i=>60+5.96*i;
  const sample=lines.map(r=>Array.from({length:100},(_,i)=>r[Math.max(0,Math.ceil(i*r.length/100)-1)]));
  const max=Math.max(goal,...sample.flat())*1.06;
  const y=v=>213-193*v/max;
  let s='<svg role="img" aria-label="First-token latency from the minimum to the 99th percentile" viewBox="0 0 680 250">';
  for(let i=0;i<=4;i++){
    const v=i*max/4;
    s+='<path d="M60 '+y(v)+'H654" stroke="#e3e9f1"/><text x="51" text-anchor="end" y="'+(y(v)+4)+'">'+(v/1000).toFixed(max<3000?2:1)+'s</text>';
  }
  for(const p of [0,20,40,60,80,95])s+='<text x="'+x(p)+'" text-anchor="middle" y="236">p'+p+'</text>';
  s+='<path d="M60 '+y(goal)+'H654" stroke="#d57b39" stroke-dasharray="6 4"/>';
  sample.forEach((values,k)=>{
    const c=k?'#4645d9':'#8593a9';
    s+='<polyline fill="none" stroke="'+c+'" stroke-width="3" stroke-linejoin="round" points="'+values.map((v,i)=>x(i)+','+y(v)).join(' ')+'"/>';
    s+='<circle r="5" fill="'+c+'" stroke="white" cx="'+x(95)+'" cy="'+y(values[95])+'"/>';
  });
  $('chart').innerHTML=s+'</svg>';
}
function inspect(){
  const {baseline:a,candidate:b}=output;
  const delta=j=>j.ttft-a[j.id].ttft;
  const rank=j=>$('sort').value==='passed'?j.passed:$('sort').value==='gain'?-delta(j):delta(j);
  $('inspectRows').innerHTML=b.slice().sort((u,v)=>rank(v)-rank(u)).slice(0,6).map(j=>{
    const d=Math.round(delta(j));
    return '<tr><td class="mini">#'+String(j.id+1).padStart(4,'0')+'</td><td>'+count(j.x)+'</td><td>'+count(j.y)+'</td><td>'+j.passed+'</td><td>'+sec(a[j.id].ttft)+'</td><td>'+sec(j.ttft)+'</td><td class="'+(d>0?'bad':d<0?'good':'')+'">'+signed(d)+' ms</td></tr>';
  }).join('');
}
function draw() {
  const c={};
  for(const k of Object.keys(E.defaults)){
    if(!$(k).checkValidity()||!$(k).value)$(k).value=E.defaults[k];
    c[k]=Number($(k).value);
  }
  const model=$('model').value;
  $('model').disabled=!['guarded','free'].includes(policy);
  $('cap').disabled=!['guarded','simple'].includes(policy);
  $('source').textContent=(rows===SAMPLE?'AZURE CODE  /  FINAL 20%':'IMPORTED TRACE')+'  /  '+count(rows.length)+' REQUESTS';
  $('tabs').innerHTML=Object.entries(policies).map(([k,v])=>'<button data-p="'+k+'" aria-pressed="'+(policy===k)+'">'+v+'</button>').join('');
  $('hint').textContent=hints[policy];
  const all={}, stats={};
  for(const k of ['fifo',...Object.keys(policies)]){
    all[k]=E.replay(rows,c,k,MODEL.models[model]);
    stats[k]=E.summary(all[k],c);
  }
  const a=stats.fifo,b=stats[policy],fail=E.gate(a,b);
  output={source:rows===SAMPLE?'Azure code test':'Imported CSV',config:c,policy,predictor:$('model').disabled?null:model,stats,failures:fail,baseline:all.fifo,candidate:all[policy]};
  $('decision').className=fail.length?'':'ok';
  $('decision').innerHTML='<strong>'+(fail.length?'HOLD':'PASS')+'</strong><div>'+ (fail.length?fail.join(' · '):'More requests met the target. All three tail metrics stayed within the 5% allowance.')+'</div>';
  $('metrics').innerHTML=[['On time',b.rate.toFixed(2)+'%',signed(b.on-a.on)+' vs. arrival order'],['Median first token',sec(b.median),'Baseline '+sec(a.median)],['Long prompts · p95',sec(b.long95),'Baseline '+sec(a.long95)],['Most bypasses',count(b.maxPassed),'Later requests served first']].map(([t,v,s])=>'<div class="panel"><span>'+t+'</span><b>'+v+'</b><small>'+s+'</small></div>').join('');
  chart([all.fifo,all[policy]],c.target);
  $('bars').innerHTML=Object.entries(stats).map(([k,v])=>'<div class="row"><button class="compare '+(k===policy?'selected':'')+'" '+(k==='fifo'?'disabled':'data-p="'+k+'"')+'>'+(policies[k]||'Arrival order')+'</button><b class="mini">'+count(v.on)+'</b></div><div class="rail"><div class="'+(k===policy?'focus':'')+'" style="width:'+v.rate+'%;'+(k==='fifo'?'background:#8593a9':'')+'"></div></div>').join('');
  const wins=all[policy].filter((j,i)=>j.ttft<=c.target&&all.fifo[i].ttft>c.target).length;
  $('impact').textContent=wins+' newly on time · '+(wins+a.on-b.on)+' newly late';
  $('checks').innerHTML='<thead><tr><th>Metric</th><th>Arrival order</th><th>Candidate</th><th>Limit</th></tr></thead><tbody>'+[['long95','Long prompts, ≥4,096 input tokens ('+a.longN+') · p95'],['p99','First token · p99'],['total95','Completion · p95']].map(([k,v])=>'<tr><td>'+v+'</td><td>'+sec(a[k])+'</td><td class="'+(a[k]===null||b[k]>a[k]*1.05?'bad':'good')+'">'+sec(b[k])+'</td><td>'+sec(a[k]===null?null:a[k]*1.05)+'</td></tr>').join('')+'</tbody>';
  inspect();
}
function reset(){
  rows=SAMPLE;policy='short';$('model').value='mlp';$('sort').value='loss';$('error').textContent='';
  for(const [k,v] of Object.entries(E.defaults))$(k).value=v;
  draw();
}
for(const k of [...Object.keys(E.defaults),'model'])$(k).onchange=draw;
$('sort').onchange=inspect;
for(const k of ['tabs','bars'])$(k).onclick=e=>{if(e.target.dataset.p){policy=e.target.dataset.p;draw()}};
$('reset').onclick=reset;
$('upload').onclick=()=>$('csv').click();
$('csv').onchange=async()=>{
  const f=$('csv').files[0]; if(!f)return;
  try{
    if(f.size>3000000)throw Error('File exceeds 3 MB.');
    rows=E.parse(await f.text());$('error').textContent='';draw();
  }catch(e){$('error').textContent=e.message}
  $('csv').value='';
};
$('save').onclick=()=>{
  const a=document.createElement('a');
  a.href=URL.createObjectURL(new Blob([JSON.stringify(output)],{type:'application/json'}));
  a.download='firsttoken-replay.json';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),2000);
};
$('modelInfo').innerHTML='<p>Azure split in time order · 5,291 training / 1,764 validation / 1,764 test. Mean absolute error in output tokens on the test set was '+Object.entries(MODEL.test).map(([k,v])=>k+' '+v.mae.toFixed(2)).join(', ')+'. Validation selected the median. The other models remain available for experiments. Imported files do not retrain them.</p>';
reset();
