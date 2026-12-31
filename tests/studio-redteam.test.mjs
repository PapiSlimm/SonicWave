import {test} from 'node:test';
import assert from 'node:assert/strict';
import {normalize,moveClip,splitClip,schedulePlan,quantize,blank,newTrack,MAX_CLIPS,MAX_SECONDS} from '../studio/model.js';

const clip=(o={})=>({id:'c'+Math.random(),src:'local:x',name:'c',startTime:0,sourceOffsetSec:0,durationSec:1,...o});

test('RT-1 normalize: clip end can never pass MAX_SECONDS',()=>{
 const s=normalize({tracks:[{id:'t',clips:[clip({startTime:1e9,durationSec:1e9,sourceOffsetSec:1e9})]}]});
 const c=s.tracks[0].clips[0];
 assert.ok(c.startTime+c.durationSec<=MAX_SECONDS+1e-9);
 assert.ok(c.sourceOffsetSec+c.durationSec<=MAX_SECONDS+1e-9);
});
test('RT-1 normalize: total clip cap holds across tracks',()=>{
 const tracks=Array.from({length:64},(_,i)=>({id:'t'+i,clips:Array.from({length:MAX_CLIPS},(_,j)=>clip({id:`c${i}-${j}`}))}));
 const s=normalize({tracks});
 assert.equal(s.tracks.reduce((n,t)=>n+t.clips.length,0),MAX_CLIPS);
});
test('RT-1 normalize: duplicate track and clip ids are made unique',()=>{
 const s=normalize({tracks:[{id:'dup',clips:[clip({id:'k'}),clip({id:'k'})]},{id:'dup',clips:[clip({id:'k'})]}]});
 const tids=s.tracks.map(t=>t.id),cids=s.tracks.flatMap(t=>t.clips.map(c=>c.id));
 assert.equal(new Set(tids).size,tids.length);assert.equal(new Set(cids).size,cids.length);
});
test('RT-1 normalize: hostile non-object entries are dropped, prototype keys stay inert',()=>{
 const s=normalize(JSON.parse('{"__proto__":{"x":1},"tracks":[null,7,"a",{"id":"t","clips":[null,{"id":"c","__proto__":{"polluted":1}}]}]}'));
 assert.equal(s.tracks.length,1);assert.equal({}.polluted,undefined);assert.equal({}.x,undefined);
});
test('RT-2 moveClip/splitClip/quantize reject or neutralise non-finite input',()=>{
 const st=blank('x');const t=newTrack(0);t.clips.push(clip({id:'m'}));st.tracks.push(t);
 for(const bad of [NaN,Infinity,-Infinity,undefined])assert.throws(()=>moveClip(st,'m',bad,t.id,{duration:2}),/Invalid/);
 assert.throws(()=>splitClip(st,'m',NaN,{duration:2}),/Invalid/);
 assert.equal(quantize(NaN,120),0);assert.equal(quantize(1,NaN),quantize(1,120));assert.equal(quantize(1,0),quantize(1,120));
 assert.ok(Number.isFinite(st.tracks[0].clips[0].startTime));
});
test('RT-3 schedulePlan never emits non-finite timings',()=>{
 const st=blank('x');const t=newTrack(0);t.clips.push(clip({id:'a',durationSec:undefined}));st.tracks.push(t);
 for(const dur of [Infinity,NaN]) for(const pos of [NaN,Infinity,-5,0]){
  const plan=schedulePlan(st,new Map([['local:x',{duration:dur}]]),pos);
  for(const p of plan)for(const k of ['when','offset','duration'])assert.ok(Number.isFinite(p[k]),`${k} ${p[k]} pos=${pos} dur=${dur}`);
 }
});
