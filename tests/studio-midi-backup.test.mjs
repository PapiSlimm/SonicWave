import {test} from 'node:test';
import assert from 'node:assert/strict';
import {validatePattern,renderMidi,midiWav,patternDuration,midiBuffer} from '../studio/synth.js';
import {createBackup,readBackup,validateBackupState} from '../studio/backup.js';
import {blank,newTrack} from '../studio/model.js';
const pattern={instrument:'keys',bpm:120,steps:16,notes:[{pitch:69,step:0,length:4,velocity:100},{pitch:72,step:8,length:4,velocity:75}]};
const midiKey='midi:11111111-1111-4111-8111-111111111111';
const state={...blank('Portable session'),tracks:[{...newTrack('Audio'),clips:[{id:'c1',name:'Audio',src:'local:original',startTime:0,sourceOffsetSec:0,durationSec:.5},{id:'midi1',name:'MIDI',src:midiKey,startTime:1,sourceOffsetSec:0,durationSec:2,midi:pattern}]}]};
test('MIDI synthesis is deterministic, pitched, bounded and non-silent',()=>{
 const a=renderMidi(pattern),b=renderMidi(pattern);assert.equal(a.duration,2);assert.deepEqual(a.data,b.data);assert.ok(a.data.some(x=>Math.abs(x)>.01));assert.ok(a.data.slice(24000-2000,24000).every(x=>x===0));
 const freqPart=a.data.slice(2400,4800);let crossings=0;for(let i=1;i<freqPart.length;i++)if(freqPart[i-1]<=0&&freqPart[i]>0)crossings++;assert.ok(Math.abs(crossings/0.1-440)<25);
 const wav=Buffer.from(midiWav(pattern));assert.equal(wav.toString('ascii',0,4),'RIFF');assert.equal(wav.readUInt32LE(24),24000);assert.equal(wav.readUInt32LE(40),96000);
 const buf=midiBuffer({createBuffer:(_channels,len,sr)=>{const d=new Float32Array(len);return {sampleRate:sr,getChannelData:()=>d};}},pattern);assert.equal(buf.getChannelData(0)[350],wav.readInt16LE(44+350*2)/32768);
});
test('MIDI validation rejects out-of-bounds and duplicate events',()=>{
 assert.throws(()=>validatePattern({...pattern,bpm:0}));assert.throws(()=>validatePattern({...pattern,notes:[{pitch:97,step:0,length:1,velocity:96}]}));assert.throws(()=>validatePattern({...pattern,notes:[{pitch:60,step:15,length:2,velocity:96}]}));assert.throws(()=>validatePattern({...pattern,notes:[pattern.notes[0],pattern.notes[0]]}));assert.equal(patternDuration({...pattern,bpm:60}),4);assert.throws(()=>validatePattern({instrument:'pad',bpm:40,steps:64,notes:Array.from({length:5},(_,i)=>({pitch:60+i,step:0,length:64,velocity:127}))}),/budget/);
});
test('portable backup roundtrips audio and MIDI, remaps keys and names',async()=>{
 const blob=new Blob([new Uint8Array([1,2,3,4,5])],{type:'audio/wav'});const backup=await createBackup(state,async()=>blob);const restored=await readBackup(backup);const [first,midi]=restored.state.tracks[0].clips;assert.notEqual(first.src,state.tracks[0].clips[0].src);assert.match(first.src,/^local:/);assert.deepEqual(midi.midi,validatePattern(pattern));assert.equal(midi.src,midiKey);assert.deepEqual(new Uint8Array(await restored.assets.get(first.src).arrayBuffer()),new Uint8Array(await blob.arrayBuffer()));assert.match(restored.state.name,/restored/);
});
test('portable backup rejects tampered/missing/duplicate assets and invalid clips',async()=>{
 const backup=await createBackup(state,async()=>new Blob(['audio']));const b=JSON.parse(await backup.text());const asBlob=x=>new Blob([JSON.stringify(x)]);
 const bad=structuredClone(b);bad.assets[0].bytes=btoa('other');await assert.rejects(readBackup(asBlob(bad)),/integrity/);
 await assert.rejects(readBackup(asBlob({...b,assets:[]})),/missing/);await assert.rejects(readBackup(asBlob({...b,assets:[b.assets[0],b.assets[0]]})),/duplicate/);
 const invalid=structuredClone(state);invalid.tracks[0].clips[1].durationSec=30;assert.throws(()=>validateBackupState(invalid),/MIDI trim/);
});
