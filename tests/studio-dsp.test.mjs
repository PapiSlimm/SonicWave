import {test} from 'node:test';
import assert from 'node:assert/strict';
import {StereoDSP,defaultEffects,validateEffects,validateAutomation,setAutomationPoint,automationValue,assertDSPBudget,effectTail} from '../studio/dsp.js';
import {normalize,blank,newTrack} from '../studio/model.js';
import {createBackup,readBackup} from '../studio/backup.js';
const rate=48000;
const tone=(freq,length=rate,amp=.15)=>Float32Array.from({length},(_,i)=>amp*Math.sin(2*Math.PI*freq*i/rate));
const rms=(a,start=0,end=a.length)=>Math.sqrt(a.subarray(start,end).reduce((s,x)=>s+x*x,0)/(end-start));
function process(input,options={}){const l=new Float32Array(input.length),r=new Float32Array(input.length);new StereoDSP({sampleRate:rate,...options}).process(input,input,l,r);return l;}
test('DSP EQ bell responds at target frequency with bounded off-band change',()=>{
 const fx=defaultEffects();Object.assign(fx.eq,{enabled:true,midHz:1000,midDb:12,midQ:3});
 const high=tone(1000),off=tone(100),a=process(high,{effects:fx}),b=process(off,{effects:fx});
 assert.ok(rms(a,8000)/rms(high,8000)>3.5);assert.ok(rms(b,8000)/rms(off,8000)<1.15);
});
test('DSP compressor reduces sustained level and limiter bounds stereo sample peaks',()=>{
 const fx=defaultEffects();Object.assign(fx.compressor,{enabled:true,thresholdDb:-24,ratio:8,attackMs:2,releaseMs:80});const dry=tone(440,rate,.7),wet=process(dry,{effects:fx});assert.ok(rms(wet,rate/2)<rms(dry,rate/2)*.4);
 const limiter=defaultEffects();Object.assign(limiter.limiter,{enabled:true,ceilingDb:-12});const out=process(dry,{effects:limiter,gainDb:12});const peak=out.reduce((n,x)=>Math.max(n,Math.abs(x)),0);assert.ok(peak<=10**(-12/20)+1e-6&&peak>.24);
});
test('DSP delay has sample-aligned repeats and reverb generates stereo decay',()=>{
 const impulse=new Float32Array(rate);impulse[0]=.5;
 const fx=defaultEffects();Object.assign(fx.delay,{enabled:true,timeMs:100,feedback:.5,mix:1});
 const wet=process(impulse,{effects:fx});assert.equal(wet[0],0);assert.ok(Math.abs(wet[4800]-.5)<1e-6);assert.ok(Math.abs(wet[9600]-.25)<1e-6);
 const rv=defaultEffects();Object.assign(rv.reverb,{enabled:true,mix:1,decaySec:1});
 const a=new Float32Array(rate),b=new Float32Array(rate);new StereoDSP({sampleRate:rate,effects:rv}).process(impulse,impulse,a,b);
 assert.ok(a.subarray(1000,rate).some(x=>Math.abs(x)>1e-5));assert.notDeepEqual(a,b);
});
test('DSP volume automation interpolates absolute dB and stays identical across chunk boundaries',()=>{
 const src=new Float32Array(rate).fill(.25),automation={gainDb:[{time:0,value:-20},{time:1,value:0}]};
 const out=process(src,{automation});assert.ok(Math.abs(out[0]-.025)<1e-6);assert.ok(Math.abs(out[rate/2]-.25*10**(-10/20))<1e-6);assert.ok(Math.abs(out[rate-1]-.25)<.00003);
 const a=new Float32Array(rate),b=new Float32Array(rate),dsp=new StereoDSP({sampleRate:rate,automation});
 for(let i=0;i<rate;i+=127)dsp.process(src,src,a,b,Math.min(127,rate-i),i);assert.deepEqual(out,a);
 const wet=defaultEffects();Object.assign(wet.delay,{enabled:true,timeMs:100,mix:0});const impulse=new Float32Array(rate);impulse[0]=.5;const changed=process(impulse,{effects:wet,automation:{delayMix:[{time:0,value:0},{time:.1,value:1}]}});
 assert.ok(changed[4800]>.49);
});
test('DSP validation rejects nonfinite/out-of-range/unknown effects, unsorted automation and render over-budget',()=>{
 assert.throws(()=>validateEffects({delay:{feedback:1}}));assert.throws(()=>validateEffects({eq:{midHz:NaN}}));assert.throws(()=>validateEffects({unknown:{}}));assert.throws(()=>validateAutomation({gainDb:[{time:2,value:0},{time:1,value:0}]}));
 assert.throws(()=>validateAutomation({delayMix:[{time:0,value:2}]}));const a=setAutomationPoint({},'gainDb',2,-8),b=setAutomationPoint(a,'gainDb',2,-6);assert.deepEqual(b.gainDb,[{time:2,value:-6}]);assert.equal(automationValue(b.gainDb,0,0),-6);
 const state={tracks:[{clips:[{}]}],masterEffects:defaultEffects(true)};assert.throws(()=>assertDSPBudget(state,181));assert.throws(()=>assertDSPBudget({...state,tracks:Array.from({length:17},()=>({clips:[{}]}))},1));assert.equal(effectTail({...state,masterEffects:{delay:{enabled:true}}}),4);
});
test('effects and automation survive normalization and portable backup, bad parameters rejected',async()=>{
 const fx=defaultEffects();fx.delay.enabled=true;const track={...newTrack('FX'),effects:fx,automation:{gainDb:[{time:0,value:-12}]},clips:[{id:'a',name:'Tone',src:'local:test',startTime:0,sourceOffsetSec:0,durationSec:1}]};
 const state={...blank('FX project'),tracks:[track],masterEffects:defaultEffects(true)};
 const normalized=normalize(state);assert.deepEqual(normalized.tracks[0].effects,fx);
 const backup=await createBackup(state,async()=>new Blob(['tone'])),restored=await readBackup(backup);
 assert.deepEqual(restored.state.tracks[0].effects,fx);assert.deepEqual(restored.state.tracks[0].automation,track.automation);assert.equal(restored.state.masterEffects.limiter.enabled,true);
 const bad=structuredClone(state);bad.tracks[0].effects.delay.feedback=1;await assert.rejects(createBackup(bad,async()=>new Blob(['tone'])));
});
