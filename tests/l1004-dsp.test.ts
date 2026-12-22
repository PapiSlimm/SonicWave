import {test} from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtemp,writeFile,rm,readFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {validateStudioState} from "../src/audio/studioState.ts";
import {buildProjectMix,type MixPolicy} from "../src/audio/projectMix.ts";
import {runRender} from "../src/audio/renderWorker.ts";
import {defaultEffects,StereoDSP} from "../studio/dsp.js";
const policy:MixPolicy={memberIds:new Set(["alice"]),allowedAiTrackIds:new Set()};
const clip={id:"a",src:"uploads/alice/take.wav",startTime:0,sourceOffsetSec:0,durationSec:.25};
const validated=(p:any)=>{const r:any=validateStudioState(p,policy);assert.equal(r.ok,true,JSON.stringify(r));return r.state;};
const rejects=(p:any)=>assert.equal((validateStudioState(p,policy) as any).ok,false);
test("L100.4 state validation retains FX and automation, rejects unsafe values, missing duration and over-length in DSP mode",()=>{
 const fx=defaultEffects();fx.eq.enabled=true;
 const p={tracks:[{id:"t",effects:fx,automation:{gainDb:[{time:0,value:-6},{time:.25,value:0}]},clips:[clip]}],masterEffects:defaultEffects(true)};
 const s=validated(p);assert.equal(s.tracks[0].effects.eq.enabled,true);assert.equal(s.tracks[0].automation.gainDb.length,2);assert.ok(s.masterEffects.limiter.enabled);
 rejects({...p,tracks:[{id:"t",clips:[clip],effects:{delay:{feedback:.99}}}]});
 rejects({...p,tracks:[{id:"t",clips:[{...clip,durationSec:undefined}]}]});
 rejects({...p,tracks:[{id:"t",clips:[{...clip,durationSec:185}]}]});
 rejects({...p,tracks:[{id:"t",clips:[clip],automation:{gainDb:[{time:1,value:0},{time:0,value:0}]}}]});
 // no FX -> legacy path stays valid without explicit durations
 assert.equal((validateStudioState({tracks:[{id:"t",clips:[{id:"a",src:"uploads/alice/take.wav"}]}]},policy) as any).ok,true);
});
test("L100.4 foreign media is still refused when FX are present",()=>{
 rejects({tracks:[{id:"t",effects:defaultEffects(),clips:[{...clip,src:"uploads/mallory/x.wav"}]}]});
});
test("L100.4 real FFmpeg + shared DSP worker audio matches direct PCM fixture within 24-bit tolerance",async(t)=>{
 try{execFileSync("ffmpeg",["-version"],{stdio:"ignore"});}catch{return t.skip("FFmpeg unavailable");}
 const dir=await mkdtemp(join(tmpdir(),"sw-dsp-test-"));
 try{
 const rate=48000,n=12000,source=join(dir,"stereo.wav"),wav=Buffer.alloc(44+n*4);
 wav.write("RIFF",0);wav.writeUInt32LE(wav.length-8,4);wav.write("WAVEfmt ",8);wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(2,22);wav.writeUInt32LE(rate,24);wav.writeUInt32LE(rate*4,28);wav.writeUInt16LE(4,32);wav.writeUInt16LE(16,34);wav.write("data",36);wav.writeUInt32LE(n*4,40);
 const fx=defaultEffects();Object.assign(fx.eq,{enabled:true,midHz:440,midDb:5});Object.assign(fx.compressor,{enabled:true,thresholdDb:-18,ratio:3});Object.assign(fx.delay,{enabled:true,timeMs:100,mix:.4,feedback:.2});Object.assign(fx.reverb,{enabled:true,mix:.12,decaySec:.5});
 const automation={gainDb:[{time:0,value:-6},{time:.25,value:0}],delayMix:[{time:0,value:.1},{time:.25,value:.5}]};
 const master=defaultEffects(true);master.limiter.ceilingDb=-3;
 const frames=Math.ceil((.25+4)*rate),left=new Float32Array(frames),right=new Float32Array(frames),outL=new Float32Array(frames),outR=new Float32Array(frames),masterL=new Float32Array(frames),masterR=new Float32Array(frames);
 for(let i=0;i<n;i++){const l=Math.round(Math.sin(2*Math.PI*440*i/rate)*10000),r=Math.round(Math.sin(2*Math.PI*550*i/rate)*8000);wav.writeInt16LE(l,44+i*4);wav.writeInt16LE(r,46+i*4);left[i]=l/32768;right[i]=r/32768;}
 await writeFile(source,wav);
 new StereoDSP({sampleRate:rate,effects:fx,automation,gainDb:-4,pan:.2}).process(left,right,outL,outR);
 new StereoDSP({sampleRate:rate,effects:master,gainDb:-3,master:true}).process(outL,outR,masterL,masterR);
 let captured:Buffer|undefined;
 const result=await runRender("dsp-project","dsp-test",{
  loadProjectMix:async()=>buildProjectMix(validated({sampleRate:rate,masterGainDb:-3,masterEffects:master,tracks:[{id:"t",gainDb:-4,pan:.2,effects:fx,automation,clips:[clip]}]}),policy),
  storage:{fetchToLocal:async()=>source,upload:async(path:string,key:string)=>{const header=await readFile(path);assert.equal(header.toString("ascii",0,4),"RIFF");captured=execFileSync("ffmpeg",["-v","error","-i",path,"-f","f32le","-acodec","pcm_f32le","-"],{maxBuffer:4*1024*1024});return key;}}
 });
 const actual=captured!;assert.equal(actual.length,frames*8);assert.ok(result.bytes>100000);
 let max=0,energy=0,tail=0;for(let i=0;i<frames;i++){const l=actual.readFloatLE(i*8),r=actual.readFloatLE(i*8+4);max=Math.max(max,Math.abs(l-masterL[i]!),Math.abs(r-masterR[i]!));energy+=Math.abs(l);if(i>=n)tail+=Math.abs(l);}
 assert.ok(max<.00002,"PCM parity max error: "+max);assert.ok(energy>100&&tail>1);
 }finally{await rm(dir,{recursive:true,force:true});}
});
