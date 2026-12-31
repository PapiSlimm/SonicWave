import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {notesToPatterns,midiRoom} from '../studio/transcribe.js';
import {validatePattern} from '../studio/synth.js';
const n=(pitch,start,duration,amplitude=.6)=>({pitch,start,duration,amplitude}),o={bpm:120,duration:8};
test('detected notes land on the 1/16 grid with pitch, length and loudness kept',()=>{
 const {patterns,notes,dropped}=notesToPatterns([n(60,.01,.24),n(64,.49,.26,1),n(67,1.02,.98,.1)],o);
 assert.deepEqual([notes,dropped,patterns.length],[3,0,1]);const p=patterns[0].pattern;assert.equal(p.steps,16);assert.equal(p.instrument,'keys');
 assert.deepEqual(p.notes.map(x=>[x.pitch,x.step,x.length]),[[60,0,2],[64,4,2],[67,8,8]]);assert.ok(p.notes[1].velocity>p.notes[0].velocity&&p.notes[0].velocity>p.notes[2].velocity);
});
test('long clips become 4-bar blocks, held notes carry over, silence makes no clip',()=>{
 const {patterns}=notesToPatterns([n(40,7.5,1.5),n(43,33,.5)],{bpm:120,duration:40});
 assert.deepEqual(patterns.map(p=>p.offsetSec),[0,8,32]);assert.equal(patterns[0].pattern.instrument,'bass');
 assert.deepEqual(patterns[0].pattern.notes.map(x=>[x.step,x.length]),[[60,4]]);assert.deepEqual(patterns[1].pattern.notes.map(x=>[x.step,x.length]),[[0,8]]);
});
test('duplicates merge, repeats cut the ringing note, junk and out-of-range notes are counted',()=>{
 const r=notesToPatterns([n(60,0,2),n(60,.02,.5,.9),n(60,1,.5),n(12,0,1),n(110,0,1),n(60,99,1),n(60,NaN,1)],o);
 assert.equal(r.dropped,4);assert.deepEqual(r.patterns[0].pattern.notes.map(x=>[x.step,x.length]),[[0,8],[8,4]]);
});
test('project limits keep the loudest notes and every pattern stays valid',()=>{
 let seed=7;const rnd=()=>(seed=seed*16807%2147483647)/2147483647;
 const many=Array.from({length:2000},()=>n(20+Math.floor(rnd()*80),rnd()*60,rnd()*3,rnd()));
 const r=notesToPatterns(many,{bpm:97,duration:60,maxNotes:300,maxWork:100});assert.ok(r.notes<=300&&r.dropped>0);let work=0,count=0;
 for(const {pattern:p} of r.patterns){validatePattern(p);count+=p.notes.length;work+=p.notes.reduce((s,x)=>s+x.length*15/97,0);}assert.equal(count,r.notes);assert.ok(work<=100.001);
 assert.deepEqual(notesToPatterns([],o),{patterns:[],notes:0,dropped:0});assert.equal(notesToPatterns([n(60,0,1)],{...o,maxNotes:0}).patterns.length,0);
 assert.equal(midiRoom({tracks:[{clips:[{midi:r.patterns[0].pattern},{}]}]}).notes,512-r.patterns[0].pattern.notes.length);
});
test('the vendored detector ships complete, licensed, and runs under the studio CSP (no eval)',async()=>{
 const d='studio/vendor/basic-pitch/',js=await readFile(d+'worker.js','utf8');assert.doesNotMatch(js,/new Function\(|[^.\w]eval\(/);
 const m=JSON.parse(await readFile(d+'model.json','utf8'));for(const g of m.weightsManifest)for(const p of g.paths)assert.ok((await readFile(d+p)).length>1000);
 assert.match(await readFile(d+'LICENSE','utf8'),/Apache License/);assert.match(await readFile(d+'NOTICE','utf8'),/Spotify/);
});
test('a stalled or failing graphics path is retried once on the processor; cancel stops at once',async t=>{
 const {transcribe}=await import('../studio/transcribe.js');t.mock.timers.enable({apis:['setTimeout']});
 const made=[];let mode='stall';globalThis.Worker=class{constructor(){made.push(this);}terminate(){this.dead=true;}
  postMessage(m){this.m=m;queueMicrotask(()=>{if(m.forceCpu){this.onmessage({data:{type:'backend',backend:'cpu'}});if(mode==='cpufail')this.onmessage({data:{type:'error',error:'x'}});else if(mode!=='hold')this.onmessage({data:{type:'done',notes:[1]}});}
   else{this.onmessage({data:{type:'backend',backend:'webgl'}});if(mode!=='stall')this.onmessage({data:{type:'error',error:'lost'}});}});}};
 try{
  const flush=()=>new Promise(r=>setImmediate(r));
  const p=transcribe(new Float32Array(9));await flush();assert.equal(made.length,1);t.mock.timers.tick(25001);assert.deepEqual(await p,[1]);assert.deepEqual(made.map(w=>[!!w.m.forceCpu,w.dead]),[[false,true],[true,true]]);assert.equal(made[1].m.audio.length,9);
  mode='fail';made.length=0;assert.deepEqual(await transcribe(new Float32Array(9)),[1]);assert.equal(made.length,2);
  mode='cpufail';await assert.rejects(transcribe(new Float32Array(9)),/could not be converted/);
  mode='hold';made.length=0;const c=new AbortController(),q=transcribe(new Float32Array(9),{signal:c.signal,forceCpu:true});await flush();c.abort(Error('stop'));await assert.rejects(q,/stop/);assert.ok(made[0].dead);
 }finally{delete globalThis.Worker;}
});
