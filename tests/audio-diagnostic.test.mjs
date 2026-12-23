import {test} from 'node:test';
import assert from 'node:assert/strict';
import {diagnosticPlan,markerWave,makeDiagnosticSignal,analyzeLoopback} from '../studio/audio-diagnostic.js';
import {requestDiagnosticStream,bounded} from '../studio/audio-diagnostic-session.js';
const full=plan=>({receivedFrames:plan.frames,missingFrames:0,invalidFrames:0,gapFrames:0});
function fixture(rate,delays,amplitude=1,noise=0){
 const plan=diagnosticPlan(rate),marker=markerWave(rate),data=new Float32Array(plan.frames);let seed=918273;
 if(noise)for(let i=0;i<data.length;i++){seed=(Math.imul(seed,1664525)+1013904223)>>>0;data[i]=(seed/4294967296-.5)*noise;}
 for(let i=0;i<plan.positions.length;i++){if(delays[i]==null)continue;const start=plan.positions[i]+delays[i];for(let j=0;j<marker.length;j++)data[start+j]+=marker[j]*amplitude;}
 return {plan,data};
}
test('diagnostic marker train is bounded and emits exactly six quiet tapered markers',()=>{
 for(const rate of [8000,44100,48000,96000,192000]){
  const {plan,samples}=makeDiagnosticSignal(rate),marker=markerWave(rate);
  assert.equal(plan.positions.length,6);assert.ok(samples.length<=rate*6.25+1);assert.ok(marker.every(x=>Number.isFinite(x)&&Math.abs(x)<=.025));
  assert.equal(marker[0],0);assert.ok(Math.abs(marker.at(-1))<1e-8);
  assert.ok(plan.positions.at(-1)+plan.maxDelayFrames+plan.markerFrames<plan.frames);
 }
 for(const rate of [NaN,0,7999,48000.5,192001])assert.throws(()=>diagnosticPlan(rate));
});
test('normalized correlation recovers exact delay across sample rates, sign inversion and noise',()=>{
 for(const rate of [8000,44100,48000,96000,192000]){
  const delay=Math.round(rate*.071)+1,{plan,data}=fixture(rate,Array(6).fill(delay),-.45,.0012);
  const r=analyzeLoopback(data,rate,full(plan));assert.equal(r.status,'measured',JSON.stringify(r));assert.equal(r.detectedMarkers,6);
  for(const reading of r.readings){assert.ok(Math.abs(reading.delayFrames-delay)<=1);assert.equal(reading.polarity,'inverted');}
  assert.ok(Math.abs(r.estimate.medianMs-delay/rate*1000)<.05);assert.ok(!('samples' in r));
 }
});
test('marker timing spread, missing markers and frame gaps are reported without an underrun claim',()=>{
 const rate=48000,delays=[2400,2448,null,2352,2496,2400],{plan,data}=fixture(rate,delays,.7);
 const r=analyzeLoopback(data,rate,{...full(plan),receivedFrames:plan.frames-128,gapFrames:128});
 assert.equal(r.status,'partial');assert.equal(r.detectedMarkers,5);assert.equal(r.estimate.medianMs,50);assert.equal(r.estimate.spreadMs,3);
 assert.ok(r.flags.includes('capture_incomplete'));assert.ok(r.flags.includes('missing_or_ambiguous_markers'));assert.equal(r.capture.gapFrames,128);
 assert.match(r.limitations,/not a count of physical audio underruns/);
});
test('silence, stationary tone/noise, too little signal, comparable reflections and clipped input refuse false calibration',()=>{
 const rate=48000,plan=diagnosticPlan(rate);
 for(const samples of [new Float32Array(plan.frames),Float32Array.from({length:plan.frames},(_,i)=>.1*Math.sin(i*2*Math.PI*1000/rate)),fixture(rate,Array(6).fill(1000),.00001).data]){
  const result=analyzeLoopback(samples,rate,full(plan));assert.equal(result.status,'unreliable');assert.equal(result.estimate,null);
 }
 const a=fixture(rate,Array(6).fill(2000),.8).data,b=fixture(rate,Array(6).fill(4000),.8).data;
 const reflected=a.map((x,i)=>x+b[i]);const r=analyzeLoopback(reflected,rate,full(plan));assert.equal(r.status,'unreliable');assert.ok(r.readings.every(x=>x.status==='ambiguous'));
 const clipped=fixture(rate,Array(6).fill(1800),.8).data;clipped[0]=1;
 const c=analyzeLoopback(clipped,rate,full(plan));assert.equal(c.estimate,null);assert.ok(c.flags.includes('clipping_detected'));
 assert.throws(()=>analyzeLoopback(new Float32Array(5),rate),/length/);clipped[1]=NaN;assert.throws(()=>analyzeLoopback(clipped,rate),/Invalid input/);
});
test('unknown or malformed continuity metadata cannot be treated as complete evidence',()=>{
 const rate=48000,{plan,data}=fixture(rate,Array(6).fill(3000));
 for(const stats of [{},{...full(plan),receivedFrames:plan.frames+1},{...full(plan),missingFrames:128}]){
  const r=analyzeLoopback(data,rate,stats);assert.equal(r.status,'partial');assert.ok(r.estimate);assert.ok(r.flags.some(x=>x.startsWith('capture_')));
 }
});
test('permission cancellation cleans up a late-arriving microphone stream; no video or processing requested',async()=>{
 let resolveStream,requested,stopped=0;
 const fake={getUserMedia:opts=>{requested=opts;return new Promise(resolve=>resolveStream=resolve);}};
 const controller=new AbortController(),request=requestDiagnosticStream(fake,'chosen-device',controller.signal);
 controller.abort(new DOMException('Cancelled','AbortError'));
 await assert.rejects(request,e=>e.name==='AbortError');
 resolveStream({getTracks:()=>[{stop:()=>stopped++}]});await new Promise(resolve=>setImmediate(resolve));assert.equal(stopped,1);
 assert.deepEqual(requested,{audio:{echoCancellation:false,noiseSuppression:false,autoGainControl:false,channelCount:1,deviceId:{exact:'chosen-device'}},video:false});
 let called=0;await assert.rejects(requestDiagnosticStream({getUserMedia:()=>{called++;}},'',controller.signal));assert.equal(called,0);
 await assert.rejects(requestDiagnosticStream({getUserMedia:()=>Promise.reject(new Error('Permission denied'))},'',undefined),/Permission denied/);
});
test('bounded operation releases late resources on timeout and does not release an accepted result twice',async()=>{
 let finish,released=0;const promise=new Promise(resolve=>finish=resolve);
 await assert.rejects(bounded(promise,undefined,5,()=>released++),/timed out/);finish('late');await new Promise(resolve=>setImmediate(resolve));assert.equal(released,1);
 assert.equal(await bounded(Promise.resolve('ok'),undefined,50,()=>released++),'ok');assert.equal(released,1);
});
test('real capture processor contract: exact frame window, silent output, gaps, finite bounds and cancellation',async()=>{
 const saved={};for(const key of ['AudioWorkletProcessor','registerProcessor','sampleRate','currentFrame'])saved[key]=Object.getOwnPropertyDescriptor(globalThis,key);
 let Processor,posted=[],closed=0;
 try{
  globalThis.AudioWorkletProcessor=class{constructor(){this.port={postMessage:value=>posted.push(value),close:()=>{closed++;},onmessage:null};}};
  globalThis.registerProcessor=(name,ctor)=>{assert.equal(name,'sonicwave-diagnostic-capture');Processor=ctor;};globalThis.sampleRate=48000;globalThis.currentFrame=100;
  await import('../studio/audio-diagnostic-worklet.js');
  const capture=new Processor({processorOptions:{startFrame:103,frames:12}}),out=[new Float32Array(8).fill(99)],input=new Float32Array([1,2,3,4,5,6,7,8]);
  assert.equal(capture.process([[input]],[out]),true);assert.ok(out[0].every(x=>x===0));
  globalThis.currentFrame=110;assert.equal(capture.process([], [out]),false);assert.ok(out[0].every(x=>x===0));
  assert.equal(posted.length,1);assert.deepEqual([...posted[0].data],[4,5,6,7,8,0,0,0,0,0,0,0]);
  assert.deepEqual(posted[0].stats,{receivedFrames:5,missingFrames:5,invalidFrames:0,gapFrames:2});assert.equal(capture.data,null);assert.equal(closed,1);
  assert.throws(()=>new Processor({processorOptions:{startFrame:0,frames:400000}}));
  const cancelled=new Processor({processorOptions:{startFrame:200,frames:20}});cancelled.port.onmessage({data:{type:'cancel'}});assert.equal(cancelled.data,null);assert.equal(cancelled.process([[input]],[out]),false);assert.equal(posted.length,1);
 }finally{for(const [key,desc] of Object.entries(saved)){if(desc)Object.defineProperty(globalThis,key,desc);else delete globalThis[key];}}
});

test('large marker delay variation produces a review flag, rather than a complete measurement',()=>{
 const rate=48000,{plan,data}=fixture(rate,[2400,2500,2800,3000,3200,3400]);const r=analyzeLoopback(data,rate,full(plan));
 assert.equal(r.detectedMarkers,6);assert.equal(r.status,'partial');assert.ok(r.estimate.spreadMs>10);assert.ok(r.flags.includes('marker_spread_over_10_ms'));assert.equal(r.searchWindowMs,750);
});
