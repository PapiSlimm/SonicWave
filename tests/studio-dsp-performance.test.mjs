import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {StereoDSP,defaultEffects} from '../studio/dsp.js';
import {StereoDSP as PriorDSP} from './fixtures/dsp-l1007-reference.mjs';

const makeEffects=()=>{const fx=defaultEffects();for(const e of Object.values(fx))e.enabled=true;
 Object.assign(fx.eq,{lowDb:-5,midDb:8,highDb:4,midQ:2.5});
 Object.assign(fx.compressor,{thresholdDb:-25,ratio:5,attackMs:4,releaseMs:65});
 Object.assign(fx.delay,{timeMs:40,feedback:.47,mix:.24});
 Object.assign(fx.reverb,{mix:.3,decaySec:.8});
 Object.assign(fx.limiter,{ceilingDb:-2.5,releaseMs:60});return fx;};
const points={gainDb:[{time:.00201,value:-15},{time:.0777,value:4},{time:.198123,value:-22},{time:.51,value:5},{time:1.5,value:-10}],
 delayMix:[{time:0,value:0},{time:.087,value:.55},{time:.51,value:.2}],
 reverbMix:[{time:.00001,value:.1},{time:.10101,value:.9},{time:.31,value:.04},{time:.507,value:.5}]};
function fixture(rate){
 const n=Math.round(rate*.85),l=new Float32Array(n),r=new Float32Array(n);
 let seed=123456789;
 for(let i=0;i<rate*.55;i++){
  seed=(Math.imul(seed,1664525)+1013904223)>>>0;
  const noise=seed/4294967296-.5;
  l[i]=.45*Math.sin(2*Math.PI*i*330/rate)+noise*.3;
  r[i]=.2*Math.sin(2*Math.PI*i*997/rate)+noise*.15;
 }
 // Include silence/tail and nonfinite defensive sanitation.
 l[17]=NaN;r[31]=Infinity;return [l,r];
}
function render(Impl,opts,l,r,partition){
 const dsp=new Impl(opts),a=new Float32Array(l.length),b=new Float32Array(l.length);
 if(!partition)dsp.process(l,r,a,b);
 else for(let i=0,p=0;i<l.length;p++){const n=Math.min(partition[p%partition.length],l.length-i);dsp.process(l,r,a,b,n,i);i+=n;}
 return [a,b];
}
const difference=(a,b)=>{let max=0,sq=0;for(let c=0;c<2;c++)for(let i=0;i<a[c].length;i++){const d=a[c][i]-b[c][i];assert.ok(Number.isFinite(a[c][i]));max=Math.max(max,Math.abs(d));sq+=d*d;}return {max,rms:Math.sqrt(sq/(2*a[0].length))};};
test('prior DSP reference matches the exact L100.7 release source',async()=>{
 const bytes=await readFile(new URL('./fixtures/dsp-l1007-reference.mjs',import.meta.url));
 assert.equal(createHash('sha256').update(bytes).digest('hex'),'f104e9ef338b0c6b831c18fcb80c59bc45892415e48db25afdf2d35b5d033c60');
});
test('optimized rack without automation is bit identical to L100.7 including nonfinite input and tails',()=>{
 const [l,r]=fixture(48000),opts={sampleRate:48000,effects:makeEffects(),gainDb:-3,pan:.2};
 assert.deepEqual(render(StereoDSP,opts,l,r),render(PriorDSP,opts,l,r));
});
test('all three frame-compiled automation lanes match prior waveform across rates and arbitrary chunk boundaries',()=>{
 for(const rate of [44100,48000,96000]){
  const [l,r]=fixture(rate),opts={sampleRate:rate,effects:makeEffects(),automation:points,pan:-.25};
  const before=render(PriorDSP,opts,l,r),after=render(StereoDSP,opts,l,r);
  const d=difference(after,before);assert.ok(d.max<=2e-6&&d.rms<=2e-7,JSON.stringify({rate,...d}));
  // sample clock and recurrence are deterministic regardless of process call size.
  assert.deepEqual(render(StereoDSP,opts,l,r,[1,7,127,128,129,513,4096]),after);
  console.log('rack waveform parity',JSON.stringify({rate,...d}));
 }
});
test('gain and wet automation keep absolute clock on nonzero seeks and mono sources',()=>{
 const rate=48000,[l]=fixture(rate);
 for(const startSeconds of [.07553,.198123,.49,1.6]){
  const opts={sampleRate:rate,effects:makeEffects(),automation:points,startSeconds};
  const before=render(PriorDSP,opts,l,null),after=render(StereoDSP,opts,l,null,[127,128,3,1024]);
  const d=difference(after,before);assert.ok(d.max<=2e-6&&d.rms<=2e-7,JSON.stringify({startSeconds,...d}));
  assert.deepEqual(after,render(StereoDSP,opts,l,null));
 }
});
test('near-sample and sub-sample points, maximum rate and very steep gain ramps remain finite and accurate',()=>{
 const rate=192000,t=1/rate;
 const automation={gainDb:[{time:0,value:-60},{time:Number.MIN_VALUE,value:12},{time:t-Number.EPSILON*t,value:-40},{time:t,value:12},{time:t+Number.EPSILON*t,value:-20},{time:2.25*t,value:0},{time:.0005,value:12},{time:.006,value:-60}],delayMix:[{time:0,value:1},{time:Number.MIN_VALUE,value:0},{time:t,value:1},{time:1.5*t,value:0}]};
 const x=new Float32Array(4096).fill(.1);
 const opts={sampleRate:rate,effects:defaultEffects(),automation};
 const d=difference(render(StereoDSP,opts,x,x),render(PriorDSP,opts,x,x));
 assert.ok(d.max<2e-6,JSON.stringify(d));
});
test('worklet suppresses pre-anchor samples, preserves mono/absent input, and terminates on dispose',async()=>{
 const saved={};
 for(const key of ['AudioWorkletProcessor','registerProcessor','sampleRate','currentFrame'])saved[key]=Object.getOwnPropertyDescriptor(globalThis,key);
 let Processor,posted=[],closed=false;
 try{
  globalThis.AudioWorkletProcessor=class{constructor(){this.port={postMessage:value=>posted.push(value),close:()=>{closed=true;},onmessage:null};}};
  globalThis.registerProcessor=(name,ctor)=>{assert.equal(name,'sonicwave-dsp');Processor=ctor;};globalThis.sampleRate=48000;globalThis.currentFrame=100;
  await import('../studio/dsp-worklet.js');
  const p=new Processor({processorOptions:{anchorFrame:103,gainDb:0}});
  const out=[new Float32Array(8).fill(99),new Float32Array(8).fill(99)],mono=new Float32Array(8).fill(.25);
  assert.equal(p.process([[mono]],[out]),true);assert.deepEqual([...out[0]],[0,0,0,.25,.25,.25,.25,.25]);assert.deepEqual(out[0],out[1]);assert.equal(p.dsp.frame,5);
  globalThis.currentFrame=108;assert.equal(p.process([],[out]),true);assert.ok(out[0].every(x=>x===0));assert.equal(p.dsp.frame,13);
  p.port.onmessage({data:{type:'unrelated'}});assert.equal(p.disposed,false);
  p.port.onmessage({data:{type:'dispose'}});assert.deepEqual(posted,[{type:'disposed'}]);assert.equal(closed,true);assert.equal(p.dsp,null);assert.equal(p.process([[mono]],[out]),false);
 }finally{for(const [key,desc] of Object.entries(saved)){if(desc)Object.defineProperty(globalThis,key,desc);else delete globalThis[key];}}
});

test('invalid DSP time and output bounds fail instead of trapping the audio loop',()=>{
 for(const startSeconds of [NaN,Infinity,-1,3601])assert.throws(()=>new StereoDSP({sampleRate:48000,startSeconds}),/DSP start position/);
 const d=new StereoDSP({sampleRate:48000}),a=new Float32Array(128),b=new Float32Array(64);
 for(const [length,offset] of [[NaN,0],[1.5,0],[128,0],[1,-1],[20,50]])assert.throws(()=>d.process(null,null,a,b,length,offset),/DSP block/);
 d.process(null,null,a,b,0);assert.equal(d.frame,0);
});
