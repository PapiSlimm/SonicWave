// Repeatable synthetic throughput probe (not an audio-device latency test).
// Counts elapsed processing time of 128-frame blocks in a single Node process.
// At 48kHz a block's theoretical deadline is 2.667 ms.
import {performance} from 'node:perf_hooks';
import {cpus} from 'node:os';
import {StereoDSP,defaultEffects} from '../studio/dsp.js';
const rate=48000,block=128,seconds=Number(process.env.SONICWAVE_BENCH_SECONDS||8);
if(!Number.isFinite(seconds)||seconds<2||seconds>30)throw Error('Benchmark duration must be 2–30 seconds');
const frames=Math.floor(seconds*rate/block)*block;
const fx=defaultEffects();for(const key of Object.keys(fx))fx[key].enabled=true;
fx.eq.midDb=4;fx.eq.highDb=-3;fx.compressor.thresholdDb=-18;fx.delay.mix=.2;fx.reverb.mix=.1;fx.limiter.ceilingDb=-2;
const masterFx=defaultEffects(true);masterFx.compressor.enabled=true;
const lane={gainDb:[{time:0,value:-6},{time:seconds/2,value:-3},{time:seconds,value:-9}],delayMix:[{time:0,value:.15},{time:seconds,value:.25}]};
const samplesL=Float32Array.from({length:frames},(_,i)=>.15*Math.sin(2*Math.PI*440*i/rate)+.04*Math.sin(2*Math.PI*1111*i/rate));
const samplesR=Float32Array.from({length:frames},(_,i)=>.12*Math.sin(2*Math.PI*659*i/rate));
function run(count){
 const buses=Array.from({length:count},()=>new StereoDSP({sampleRate:rate,effects:fx,automation:lane,pan:.2}));
 const master=new StereoDSP({sampleRate:rate,effects:masterFx,master:true,gainDb:-9});
 const sumL=new Float32Array(block),sumR=new Float32Array(block),l=new Float32Array(block),r=new Float32Array(block),outL=new Float32Array(block),outR=new Float32Array(block);
 const delays=[];let sum=0,over=0;const deadline=block/rate*1000,begin=performance.now(),cpu=process.cpuUsage();
 for(let i=0;i<frames;i+=block){const inputL=samplesL.subarray(i,i+block),inputR=samplesR.subarray(i,i+block);const t=performance.now();sumL.fill(0);sumR.fill(0);
  for(const dsp of buses){dsp.process(inputL,inputR,l,r);for(let j=0;j<block;j++){sumL[j]+=l[j];sumR[j]+=r[j];}}
  master.process(sumL,sumR,outL,outR);sum+=Math.abs(outL[0]);const elapsed=performance.now()-t;delays.push(elapsed);if(elapsed>deadline)over++;
 }
 const elapsed=performance.now()-begin,used=process.cpuUsage(cpu);delays.sort((a,b)=>a-b);
 const p=n=>delays[Math.min(delays.length-1,Math.floor(delays.length*n))];
 if(!Number.isFinite(sum)||sum===0)throw Error('Benchmark produced invalid samples');
 return {tracks:count,seconds:frames/rate,elapsedMs:elapsed,realtimeFactor:(frames/rate)/(elapsed/1000),cpuMs:(used.user+used.system)/1000,p50BlockMs:p(.5),p99BlockMs:p(.99),maxBlockMs:delays.at(-1),blocks:delays.length,deadlineMs:deadline,overDeadline:over,rssMiB:process.memoryUsage().rss/1048576};
}
// Warm JIT with an actual 1-track trial excluded from reported metrics.
run(1);
const results=[1,4,8,16].map(run);
console.log(JSON.stringify({node:process.version,cpu:cpus()[0]?.model,platform:process.platform,rate,block,results},null,2));
if(process.env.SONICWAVE_BENCH_STRICT==='1'&&results.some(x=>x.realtimeFactor<1||x.p99BlockMs>x.deadlineMs))process.exitCode=1;
