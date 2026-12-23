// Alternating independent Node processes limit order and JIT cross-contamination.
// Default 3 A/B rounds; raw results retained. No cherry-picking or claims about
// physical audio hardware.
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const script=fileURLToPath(new URL('./bench-dsp.mjs',import.meta.url));
const rounds=Number(process.env.SONICWAVE_COMPARE_ROUNDS||3);
if(!Number.isInteger(rounds)||rounds<2||rounds>5)throw Error('Comparison rounds must be 2–5');
const trials=[];
for(let round=1;round<=rounds;round++){
 const order=round%2===1?[true,false]:[false,true];
 for(const reference of order){
  const r=spawnSync(process.execPath,[script],{env:{...process.env,SONICWAVE_BENCH_REFERENCE:reference?'1':'0',SONICWAVE_BENCH_STRICT:'0',SONICWAVE_BENCH_ZERO_MISSES:'0'},encoding:'utf8',timeout:180000,maxBuffer:1024*1024});
  if(r.error||r.status!==0)throw Error('DSP comparison child failed: '+(r.error?.message||r.stderr));
  trials.push({round,...JSON.parse(r.stdout)});
 }
}
const median=values=>{const a=values.slice().sort((x,y)=>x-y);return (a[Math.floor((a.length-1)/2)]+a[Math.ceil((a.length-1)/2)])/2;};
const summarize=(variant,tracks)=>{
 const r=trials.filter(t=>t.variant===variant).map(t=>t.results.find(x=>x.tracks===tracks));
 return {medianRealtimeFactor:median(r.map(x=>x.realtimeFactor)),medianP99Ms:median(r.map(x=>x.p99BlockMs)),medianP999Ms:median(r.map(x=>x.p999BlockMs)),totalOverruns:r.reduce((n,x)=>n+x.overDeadline,0),totalBlocks:r.reduce((n,x)=>n+x.blocks,0),worstBlockMs:Math.max(...r.map(x=>x.maxBlockMs)),worstConsecutiveOverruns:Math.max(...r.map(x=>x.maxConsecutiveOverruns))};
};
const results=[1,4,8,16].map(tracks=>{
 const reference=summarize('L100.7 reference',tracks),candidate=summarize('L100.8 candidate',tracks);
 return {tracks,reference,candidate,throughputIncreasePct:100*(candidate.medianRealtimeFactor/reference.medianRealtimeFactor-1),p99ReductionPct:100*(1-candidate.medianP99Ms/reference.medianP99Ms)};
});
console.log(JSON.stringify({rounds,rate:trials[0].rate,block:trials[0].block,background:trials[0].background,results,trials},null,2));
