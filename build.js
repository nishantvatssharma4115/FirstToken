'use strict';
const fs=require('node:fs'), E=require('./engine'), M=require('./models.json');
const read=p=>fs.readFileSync(__dirname+'/'+p,'utf8');
const rows=E.parse(read('data/code.csv')).slice(-M.split[2]);
const sample=rows.map(([t,x,y])=>[t-rows[0][0],x,y]);
let html=read('web/template.html');
for(const [key,v] of Object.entries({ENGINE:read('engine.js'),MODELS:JSON.stringify(M),SAMPLE:JSON.stringify(sample),APP:read('web/ui.js')}))
  html=html.replace('/*'+key+'*/',()=>v);
fs.writeFileSync(__dirname+'/FirstToken.html',html);
