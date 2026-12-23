// Repeatable synthetic throughput/processing-time probe, not device latency.
// Exact L100.7 DSP is a test-only comparison target. No network or sound device.
import {performance} from 'node:perf_hooks';
import {cpus} from 'node:os';
import {Worker} from 'node:worker_threads';
const reference=process.env.SONICWAVE_BENCH_REFERENCE==='1';
const {StereoDSP,defaultEffects}=reference?await import('../tests/fixtures/dsp-l1007-reference.mjs'):await import('../studio/dsp.js');
const rate=Number(process.env.SONICWAVE_BENCH_RATE||48000),block=128,seconds=Number(process.env.SONICWAVE_BENCH_SECONDS||8);
if(![44100,48000,96000].includes(rate))throw Error('Benchmark rate must be 44100, 48000 or 96000');
if(!Number.isFinite(seconds)||seconds<2||seconds>30)throw Error('Benchmark duration must be 2–30 seconds');
const frames=Math.floor(seconds*rate/block)*block,blocks=frames/block;
const fx=defaultEffects();for(const key of Object.keys(fx))fx[key].enabled=true;
fx.eq.midDb=4;fx.eq.highDb=-3;fx.compressor.thresholdDb=-18;fx.delay.mix=.2;fx.reverb.mix=.1;fx.limiter.ceilingDb=-2;
const masterFx=defaultEffects(true);masterFx.compressor.enabled=true;
// Three automated lanes and all track effects enabled, same for both variants.
const lane={gainDb:[{time:0,value:-6},{time:seconds/2,value:-3},{time:seconds,value:-9}],delayMix:[{time:0,value:.15},{time:seconds,value:.25}],reverbMix:[{time:0,value:.1},{time:seconds/2,value:.25},{time:seconds,value:.12}]};
const samplesL=Float32Array.from({length:frames},(_,i)=>.15*Math.sin(2*Math.PI*440*i/rate)+.04*Math.sin(2*Math.PI*1111*i/rate));
const samplesR=Float32Array.from({length:frames},(_,i)=>.12*Math.sin(2*Math.PI*659*i/rate));
// Preallocate views, timings and output buffers outside the measured loop.
// Neither baseline nor candidate is charged for per-block benchmark allocations.
const viewsL=Array.from({length:blocks},(_,i)=>samplesL.subarray(i*block,(i+1)*block));
const viewsR=Array.from({length:blocks},(_,i)=>samplesR.subarray(i*block,(i+1)*block));
function run(count,numBlocks=blocks){
 const buses=Array.from({length:count},()=>new StereoDSP({sampleRate:rate,effects:fx,automation:lane,pan:.2}));
 const master=new StereoDSP({sampleRate:rate,effects:masterFx,master:true,gainDb:-9});
 const sumL=new Float32Array(block),sumR=new Float32Array(block),l=new Float32Array(block),r=new Float32Array(block),outL=new Float32Array(block),outR=new Float32Array(block);
 const delays=new Float64Array(numBlocks);let sum=0,over=0,consecutive=0,maxConsecutive=0;const deadline=block/rate*1000,begin=performance.now(),cpu=process.cpuUsage();
 for(let i=0;i<numBlocks;i++){
  const inputL=viewsL[i],inputR=viewsR[i],t=performance.now();sumL.fill(0);sumR.fill(0);
  for(const dsp of buses){dsp.process(inputL,inputR,l,r);for(let j=0;j<block;j++){sumL[j]+=l[j];sumR[j]+=r[j];}}
  master.process(sumL,sumR,outL,outR);sum+=Math.abs(outL[0]);const elapsed=performance.now()-t;delays[i]=elapsed;
  if(elapsed>deadline){over++;consecutive++;maxConsecutive=Math.max(consecutive,maxConsecutive);}else consecutive=0;
 }
 const elapsed=performance.now()-begin,used=process.cpuUsage(cpu);delays.sort();
 const p=n=>delays[Math.max(0,Math.min(delays.length-1,Math.ceil(delays.length*n)-1))];
 if(!Number.isFinite(sum)||sum===0)throw Error('Benchmark produced invalid samples');
 return {tracks:count,seconds:numBlocks*block/rate,elapsedMs:elapsed,realtimeFactor:(numBlocks*block/rate)/(elapsed/1000),cpuMs:(used.user+used.system)/1000,p50BlockMs:p(.5),p95BlockMs:p(.95),p99BlockMs:p(.99),p999BlockMs:p(.999),maxBlockMs:delays.at(-1),blocks:delays.length,deadlineMs:deadline,overDeadline:over,overDeadlinePercent:100*over/delays.length,maxConsecutiveOverruns:maxConsecutive,rssMiB:process.memoryUsage().rss/1048576};
}
// Optional bounded synthetic competing workload in a worker thread.
// Busy for roughly 2 ms, then yield ~3 ms. Not real device or UI load.
let background;
if(process.env.SONICWAVE_BENCH_BACKGROUND==='1'){
 background=new Worker("const {parentPort}=require('node:worker_threads');const {performance}=require('node:perf_hooks');let state=1;function work(){const end=performance.now()+2;while(performance.now()<end)state=Math.sin(state)+.1;setTimeout(work,3);}parentPort.postMessage('ready');work();",{eval:true});
 await new Promise((resolve,reject)=>{background.once('message',resolve);background.once('error',reject);});
}
let results;
try{
 // Equal 1- and 16-track JIT warmup, excluded from results.
 const warm=Math.min(blocks,Math.ceil(rate*1.5/block));
 run(1,warm);run(16,warm);
 results=[1,4,8,16].map(n=>run(n));
 console.log(JSON.stringify({variant:reference?'L100.7 reference':'L100.8 candidate',node:process.version,cpu:cpus()[0]?.model,platform:process.platform,rate,block,background:!!background,lanes:3,results},null,2));
}finally{if(background)await background.terminate();}
// Preserve prior strict policy. Zero-overrun gate is intentionally stronger
// and optional; neither should be described as physical-device certification.
if(process.env.SONICWAVE_BENCH_STRICT==='1'&&results.some(x=>x.realtimeFactor<1||x.p99BlockMs>x.deadlineMs))process.exitCode=1;
if(process.env.SONICWAVE_BENCH_ZERO_MISSES==='1'&&results.some(x=>x.overDeadline>0))process.exitCode=1;
