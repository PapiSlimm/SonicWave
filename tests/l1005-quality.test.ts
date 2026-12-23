import {test} from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {parseQualitySummary,analyzeRenderedWav} from "../src/audio/quality.ts";

test("Encoded WAV analysis parser handles silence and rejects partial summaries",()=>{
 const summary="Summary:\nIntegrated loudness:\n I: -70.0 LUFS\nLoudness range:\n LRA: 0.0 LU\nSample peak:\n Peak: -inf dBFS\nTrue peak:\n Peak: -inf dBFS";
 assert.deepEqual(parseQualitySummary(summary),{method:"ffmpeg-ebur128-pcm",integratedLufs:null,samplePeakDbfs:null,truePeakDbtp:null,loudnessRangeLu:0});
 assert.throws(()=>parseQualitySummary("I: -20.5 LUFS"));assert.throws(()=>parseQualitySummary(summary.split("True peak:")[0]!));
});
test("Encoded WAV quality: actual 24-bit stereo FFmpeg scan and missing-file rejection",async t=>{
 try{execFileSync("ffmpeg",["-version"],{stdio:"ignore"});}catch{return t.skip("FFmpeg unavailable");}
 const dir=await mkdtemp(join(tmpdir(),"sw-quality-test-"));
 try{
 const source=join(dir,"master.wav");
 execFileSync("ffmpeg",["-v","error","-f","lavfi","-i","aevalsrc=0.25*sin(2*PI*997*t)|0.25*sin(2*PI*997*t):s=48000:d=4","-c:a","pcm_s24le","-y",source]);
 const q=await analyzeRenderedWav("ffmpeg",source);assert.equal(q.method,"ffmpeg-ebur128-pcm");assert.ok(Math.abs(q.integratedLufs!+12)<.4);assert.ok(Math.abs(q.samplePeakDbfs!+12)<.2);assert.ok(Math.abs(q.truePeakDbtp!+12)<.2);
 await assert.rejects(analyzeRenderedWav("ffmpeg",join(dir,"missing.wav")));
 }finally{await rm(dir,{recursive:true,force:true});}
});

import {Readable,Writable} from "node:stream";
import {pipeline} from "node:stream/promises";
import {limitAudioBytes} from "../src/storage/s3.ts";
import {runRender} from "../src/audio/renderWorker.ts";

test("Render source streaming limit rejects excess bytes regardless of Content-Length",async()=>{
 let bytes=0;const sink=()=>new Writable({write(chunk,_enc,cb){bytes+=chunk.length;cb();}});
 await pipeline(Readable.from([Buffer.alloc(5),Buffer.alloc(5)]),limitAudioBytes(10),sink());assert.equal(bytes,10);
 bytes=0;await assert.rejects(pipeline(Readable.from([Buffer.alloc(6),Buffer.alloc(6)]),limitAudioBytes(10),sink()),/byte limit/);assert.equal(bytes,6);
});
test("Repeated clips reuse one authorized source download; actual master measurement returned",async t=>{
 try{execFileSync("ffmpeg",["-version"],{stdio:"ignore"});}catch{return t.skip("FFmpeg unavailable");}
 const dir=await mkdtemp(join(tmpdir(),"sw-source-cache-"));let fetches=0,uploads=0;
 try{
 const source=join(dir,"source.wav");execFileSync("ffmpeg",["-v","error","-f","lavfi","-i","sine=frequency=440:sample_rate=48000:duration=1","-y",source]);
 const result=await runRender("project","cache-test",{
  loadProjectMix:async()=>({tracks:[{id:"t",clips:[{id:"1",src:"uploads/reused",startTime:0,durationSec:.5},{id:"2",src:"uploads/reused",startTime:.5,durationSec:.5}]}]}),
  storage:{fetchToLocal:async()=>{fetches++;return source;},upload:async(_path:string,key:string)=>{uploads++;return key;}}
 });
 assert.equal(fetches,1);assert.equal(uploads,1);assert.ok(result.bytes>10000);assert.equal(result.quality?.method,"ffmpeg-ebur128-pcm");assert.ok(Number.isFinite(result.quality.integratedLufs));
 }finally{await rm(dir,{recursive:true,force:true});}
});
