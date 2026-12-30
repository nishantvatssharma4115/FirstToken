'use strict';
// All clocks in milliseconds. Arrival order is the stable tie-breaker.
const FirstToken = (() => {
  const names = {fifo:'Arrival order', short:'Shortest prompt', free:'Predicted · uncapped',
                 guarded:'Predicted · capped', simple:'Prompt · capped'};
  const defaults = {workers:4, speed:1, inputRate:12000, outputRate:100, target:1000, cap:3};
  function parse(text) {
    const lines=text.trim().replace(/^\uFEFF/,'').split(/\r?\n/);
    if(lines.shift().trim()!=='TIMESTAMP,ContextTokens,GeneratedTokens' || !lines.length || lines.length>25000)
      throw Error('Expected the Azure header and 1–25,000 rows.');
    let origin, last=-1;
    return lines.map((line,i)=>{
      const m=/^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)(?:\.(\d{1,7}))?Z?,(\d+),(\d+)$/.exec(line.trim());
      if(!m) throw Error('Malformed CSV line '+(i+2));
      const base=Date.parse(m[1]+'T'+m[2]+'Z'), x=+m[4], y=+m[5];
      if(!Number.isFinite(base)||new Date(base).toISOString().slice(0,19)!==m[1]+'T'+m[2]||
         x<1||y<1||Math.max(x,y)>1e6) throw Error('Invalid timestamp or token count at line '+(i+2));
      origin ??= base;
      const t=base-origin+Number('0.'+(m[3]||'0'))*1000;
      if(t<last) throw Error('Sort the file by arrival time.');
      last=t;
      return [t,x,y];
    });
  }
  function history() {
    const recent=[];
    return function(t,x) {
      const gap=recent.length ? t-recent.at(-1).t : 60000;
      const z=Math.log1p(x);
      const f=[z,Math.log1p(Math.min(60000,gap)),Math.log1p(recent.filter(r=>t-r.t<=1000).length),
               Math.abs(z-(recent.at(-1)?.z ?? z)),recent.filter(r=>Math.abs(r.z-z)<.03).length];
      recent.push({t,z});
      if(recent.length>32)recent.shift();
      return f;
    };
  }
  function predict(f,m) {
    if(m.type==='constant') return m.value;
    if(m.type==='tree') {
      let i=0;
      while(m.left[i]!==-1) i=Math.fround(f[m.feature[i]])<=m.threshold[i]?m.left[i]:m.right[i];
      return m.value[i];
    }
    let a=f.map((v,i)=>(v-m.mean[i])/m.scale[i]);
    for(const [k,l] of m.layers.entries()) {
      const prev=a;
      a=l.b.map((b,j)=>{
        let sum=b;
        for(let i=0;i<prev.length;i++)sum+=prev[i]*l.w[i][j];
        return k===m.layers.length-1?sum:Math.max(0,sum);
      });
    }
    return Math.max(1,Math.min(4096,Math.expm1(a[0])));
  }
  // The selector sees only features available on arrival and bypass counters.
  // It cannot read the true output count. Also used by the live gateway.
  function take(queue,policy,cfg) {
    if(policy==='fifo') return queue.shift();
    const capped=policy==='guarded'||policy==='simple';
    const learned=policy==='guarded'||policy==='free';
    let best=0, min=Infinity;
    for(let i=0;i<queue.length;i++) {
      const j=queue[i];
      const score=j.x/cfg.inputRate+(learned ? j.pred/cfg.outputRate : 0);
      if(score<min){min=score;best=i}
      if(capped && j.passed>=cfg.cap)break;
    }
    for(let k=0;k<best;k++)queue[k].passed++;
    return queue.splice(best,1)[0];
  }
  function replay(rows,cfg,policy,model) {
    if(!rows.length||!Object.hasOwn(names,policy))throw Error('Missing rows or invalid scheduler');
    for(const k of Object.keys(defaults))
      if(!Number.isFinite(cfg[k])||cfg[k]<(k==='cap'?0:0.00001))throw Error('Invalid '+k);
    if(!Number.isInteger(cfg.workers)||cfg.workers>128||!Number.isInteger(cfg.cap))throw Error('Check workers and bypass limit');
    const lanes=Array(cfg.workers).fill(0), queue=[], result=[], seen=history();
    let next=0, now=0;
    for(let n=0;n<rows.length;n++) {
      const earliest=Math.min(...lanes), worker=lanes.indexOf(earliest);
      now=Math.max(now,earliest);
      if(!queue.length) now=Math.max(now,(rows[next][0]-rows[0][0])/cfg.speed);
      while(next<rows.length) {
        const [t,x]=rows[next], arrival=(t-rows[0][0])/cfg.speed;
        if(arrival>now)break;
        queue.push({id:next++,x,arrival,passed:0,pred:predict(seen(arrival,x),model)});
      }
      const depth=queue.length, j=take(queue,policy,cfg);
      const y=rows[j.id][2], first=now+1000*(j.x/cfg.inputRate+1/cfg.outputRate);
      const finish=first+1000*(y-1)/cfg.outputRate;
      lanes[worker]=finish;
      result[j.id]={...j,worker,y,depth,start:now,wait:now-j.arrival,ttft:first-j.arrival,
                    total:finish-j.arrival,finish};
    }
    return result;
  }
  function pct(a,q=.95) {
    if(!a.length)return null;
    return a.slice().sort((a,b)=>a-b)[Math.ceil(q*a.length)-1];
  }
  function summary(r,cfg) {
    const tt=r.map(j=>j.ttft), on=r.filter(j=>j.ttft<=cfg.target).length;
    const long=r.filter(j=>j.x>=4096);
    return {n:r.length,on,rate:100*on/r.length,median:pct(tt,.5),p95:pct(tt),p99:pct(tt,.99),
      longN:long.length,long95:pct(long.map(j=>j.ttft)),total95:pct(r.map(j=>j.total)),
      maxPassed:Math.max(...r.map(j=>j.passed)),maxWait:Math.max(...r.map(j=>j.wait))};
  }
  function gate(a,b) {
    const fail=[];
    if(b.on<=a.on)fail.push('No net gain in on-time requests');
    if(b.long95===null)fail.push('No long prompts to evaluate');
    else if(b.long95>a.long95*1.05)fail.push('Long-prompt p95 rose over 5%');
    if(b.p99>a.p99*1.05)fail.push('First-token p99 rose over 5%');
    if(b.total95>a.total95*1.05)fail.push('Completion p95 rose over 5%');
    return fail;
  }
  return {parse,history,predict,take,replay,summary,gate,defaults,names};
})();
if(typeof module!=='undefined') module.exports=FirstToken;
