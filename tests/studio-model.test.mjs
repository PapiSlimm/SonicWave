import {test} from 'node:test';
import assert from 'node:assert/strict';
import {blank,newTrack,normalize,splitClip,trimClip,duplicateClip,moveClip,History,schedulePlan,activeTracks,projectLength} from '../studio/model.js';
import {wavBytes} from '../studio/engine.js';
const clip={id:'clip',src:'local:one',name:'Clip',startTime:1,sourceOffsetSec:2,durationSec:4};
const buffer={duration:8}, buffers=new Map([[clip.src,buffer]]);
const state={...blank(),tracks:[{...newTrack('First'),id:'t1',clips:[clip]},{...newTrack('Second'),id:'t2'}]};
test('non-destructive split retains source and continuous offsets',()=>{const n=splitClip(state,'clip',3,buffer);assert.equal(n.tracks[0].clips[0].durationSec,2);assert.equal(n.tracks[0].clips[1].sourceOffsetSec,4);assert.equal(n.tracks[0].clips[1].startTime,3);assert.equal(state.tracks[0].clips.length,1);assert.throws(()=>splitClip(state,'clip',1,buffer));});
test('trim and duplicate enforce source/timeline bounds',()=>{assert.throws(()=>trimClip(state,'clip',7,2,buffer));const n=trimClip(state,'clip',1,2,buffer);assert.equal(n.tracks[0].clips[0].durationSec,2);assert.equal(duplicateClip(n,'clip',buffer).tracks[0].clips[1].startTime,3);});
test('move between tracks, snap and undo/redo',()=>{let n=moveClip(state,'clip',2.12,'t2',buffer);assert.equal(n.tracks[1].clips[0].startTime,2.125);const h=new History();h.record(state);assert.deepEqual(h.undo(n),state);assert.deepEqual(h.redo(state),n);});
test('playback schedule handles seek, trim, solo and mute',()=>{assert.equal(projectLength(state,buffers),5);assert.deepEqual(schedulePlan(state,buffers,2)[0],{trackId:'t1',clipId:'clip',src:clip.src,when:0,offset:3,duration:3});const solo=structuredClone(state);solo.tracks[1].solo=true;assert.deepEqual(activeTracks(solo).map(t=>t.id),['t2']);assert.equal(schedulePlan(solo,buffers).length,0);solo.tracks[1].muted=true;assert.equal(schedulePlan(solo,buffers).length,1);});
test('legacy ms clip data normalizes and WAV samples encode correctly',()=>{assert.equal(normalize({tracks:[{clips:[{startMs:1250}]}]}).tracks[0].clips[0].startTime,1.25);const b=Buffer.from(wavBytes({numberOfChannels:2,length:2,sampleRate:48000,getChannelData:i=>i?[.5,-.5]:[1,-1]}));assert.equal(b.toString('ascii',0,4),'RIFF');assert.equal(b.readUInt16LE(22),2);assert.equal(b.readUInt32LE(24),48000);assert.equal(b.readInt16LE(44),32767);assert.equal(b.readInt16LE(48),-32768);});

test('ruler counts every bar once at every tempo',async()=>{
 const {barTicks}=await import('../studio/model.js');
 for(let bpm=40;bpm<=240;bpm++){const {ticks}=barTicks(bpm,60,200);assert.deepEqual(ticks.map(t=>t.bar),ticks.map((_,i)=>i+1),'bpm '+bpm);}
 const long=barTicks(240,3600,3600);assert.equal(long.step,36);assert.deepEqual(long.ticks.slice(0,3).map(t=>t.bar),[1,37,73]);
});
