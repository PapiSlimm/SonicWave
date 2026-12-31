import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parseMidiMessage,MidiRecorder,mergeNotes,connectMidiInputs} from '../studio/webmidi.js';
import {validatePattern} from '../studio/synth.js';

test('parse: note on/off, velocity-0 note-on, and everything else ignored',()=>{
 assert.deepEqual(parseMidiMessage([0x90,60,100]),{type:'on',channel:0,pitch:60,velocity:100});
 assert.deepEqual(parseMidiMessage([0x93,61,1]),{type:'on',channel:3,pitch:61,velocity:1});
 assert.deepEqual(parseMidiMessage([0x90,60,0]),{type:'off',channel:0,pitch:60,velocity:0});
 assert.deepEqual(parseMidiMessage([0x80,60,64]),{type:'off',channel:0,pitch:60,velocity:0});
 for(const bad of [[0xe0,0,64],[0xb0,64,127],[0xf8],[0xf0,1,2,0xf7],[0x90,60],[],null,undefined,[0x90,128,50],[0x90,60,200],[0x90,NaN,1],['a','b','c'],[0x90,1.5,1],[0x190,60,1]])assert.equal(parseMidiMessage(bad),null,JSON.stringify(bad));
});
test('recorder quantises to steps at the pattern tempo and measures note length',()=>{
 const r=new MidiRecorder({bpm:120,steps:16}); // 125 ms per step
 r.start(1000);
 r.noteOn(60,100,1000);r.noteOff(60,1260);          // step 0, ~2 steps
 r.noteOn(64,80,1000+4*125+20);r.noteOff(64,1000+4*125+20+130); // step 4, 1 step
 const notes=r.finish(5000);
 assert.deepEqual(notes,[{pitch:60,step:0,length:2,velocity:100},{pitch:64,step:4,length:1,velocity:80}]);
 validatePattern({instrument:'keys',bpm:120,steps:16,notes});
});
test('loop wrap, end-of-pattern clamp, held notes closed at finish, out-of-range pitch dropped',()=>{
 const r=new MidiRecorder({bpm:120,steps:16});r.start(0);
 r.noteOn(60,90,16*125+10);                   // one full loop later => step 0
 r.noteOn(62,90,15*125);r.noteOff(62,15*125+2000); // length clamped to the single remaining step
 assert.equal(r.noteOn(10,90,0),false);assert.equal(r.noteOn(100,90,0),false);
 const notes=r.finish(16*125+500);
 assert.deepEqual(notes.map(n=>[n.pitch,n.step,n.length]),[[60,0,4],[62,15,1]]);
 const e=new MidiRecorder({bpm:120,steps:16});assert.equal(e.noteOn(60,90,0),false); // not started
 assert.throws(()=>new MidiRecorder({bpm:5,steps:16}),/Invalid/);assert.throws(()=>new MidiRecorder({bpm:120,steps:20}),/Invalid/);
});
test('duplicates keep the louder note; merge replaces same pitch+step and respects the 128 cap',()=>{
 const r=new MidiRecorder({bpm:120,steps:16});r.start(0);
 r.noteOn(60,50,0);r.noteOff(60,100);r.noteOn(60,110,10);r.noteOff(60,110);
 assert.equal(r.notes().length,1);assert.equal(r.notes()[0].velocity,110);
 const merged=mergeNotes([{pitch:60,step:0,length:3,velocity:70},{pitch:62,step:4,length:1,velocity:70}],r.notes());
 assert.equal(merged.length,2);assert.equal(merged[0].velocity,110);
 const many=Array.from({length:200},(_,i)=>({pitch:24+(i%73),step:Math.floor(i/73),length:1,velocity:90}));
 assert.ok(mergeNotes([],many).length<=128);
});
test('connect: blocked access and missing API give readable errors; messages reach the callback; close detaches',async()=>{
 await assert.rejects(()=>connectMidiInputs(()=>{}),/Web MIDI/);
 await assert.rejects(()=>connectMidiInputs(()=>{},{requestAccess:async()=>{throw new Error('denied');}}),/blocked/);
 const input={id:'1',name:'Keys',onmidimessage:null};const access={inputs:new Map([['1',input]]),onstatechange:null};
 const seen=[];const conn=await connectMidiInputs((m,t,name)=>seen.push([m.type,m.pitch,name]),{requestAccess:async o=>{assert.deepEqual(o,{sysex:false});return access;}});
 assert.deepEqual(conn.inputs,['Keys']);
 input.onmidimessage({data:[0x90,60,100],timeStamp:5});input.onmidimessage({data:[0xe0,0,0],timeStamp:6});input.onmidimessage({data:[0x80,60,0],timeStamp:7});
 assert.deepEqual(seen,[['on',60,'Keys'],['off',60,'Keys']]);
 const late={id:'2',name:'Pads',onmidimessage:null};access.inputs.set('2',late);access.onstatechange();late.onmidimessage({data:[0x90,40,9]});assert.equal(seen.length,3);
 conn.close();assert.equal(input.onmidimessage,null);assert.equal(late.onmidimessage,null);assert.equal(access.onstatechange,null);
});
