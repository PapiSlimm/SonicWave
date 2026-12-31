import {test} from 'node:test';
import assert from 'node:assert/strict';
import {AudioEngine} from '../studio/engine.js';
import {normalize,addBus,updateBus,setTrackBus} from '../studio/model.js';
import {defaultEffects} from '../studio/dsp.js';

// Recording fake of just enough Web Audio to inspect the graph the engine builds.
function fakeContext(){
 const nodes=[];let kind=0;
 const node=(type)=>{const n={type,id:kind++,gain:{value:1},edges:[],connect(to){this.edges.push(to);return to;},disconnect(){this.disconnected=true;}};nodes.push(n);return n;};
 class Ctx{constructor(){this.sampleRate=48000;this.destination=node('destination');}
  createGain(){return node('gain');}createChannelSplitter(){return node('split');}createChannelMerger(){return node('merge');}
  createBufferSource(){const n=node('source');n.start=()=>{};return n;}
  startRendering(){return Promise.resolve({length:48000,numberOfChannels:2,sampleRate:48000,getChannelData:()=>new Float32Array(48000)});}}
 return {Ctx,nodes};
}
async function build(state){
 const {Ctx,nodes}=fakeContext();globalThis.OfflineAudioContext=Ctx;
 const engine=new AudioEngine();engine.buffers.set('local:a',{duration:1,length:48000,numberOfChannels:1,sampleRate:48000});
 await engine._renderBuffer(state).catch(e=>{throw e;});return nodes;
}
const clipState=(extra)=>{
 let s=normalize({name:'x',tracks:[{id:'t',clips:[{id:'c',src:'local:a',startTime:0,durationSec:1}]}]});
 return extra(s);
};
test('without buses the graph is unchanged: track merge feeds master directly',async()=>{
 const nodes=await build(clipState(s=>s));
 const dest=nodes.find(n=>n.type==='destination');
 const master=nodes.find(n=>n.type==='gain'&&n.edges.includes(dest));assert.ok(master);
 const merge=nodes.find(n=>n.type==='merge');assert.ok(merge.edges.includes(master));
});
test('track -> bus -> parent bus -> master with the configured gains',async()=>{
 const state=clipState(s=>{s=addBus(s,'Drums');s=addBus(s,'Kick');const [d,k]=s.buses;s=updateBus(s,k.id,{targetBusId:d.id,gainDb:-6});s=updateBus(s,d.id,{gainDb:3});return setTrackBus(s,'t',k.id);});
 const nodes=await build(state);
 const dest=nodes.find(n=>n.type==='destination'),master=nodes.find(n=>n.type==='gain'&&n.edges.includes(dest));
 const merge=nodes.find(n=>n.type==='merge');
 const kickBus=merge.edges[0];assert.notEqual(kickBus,master);
 assert.ok(Math.abs(kickBus.gain.value-10**(-6/20))<1e-9);
 const drumsBus=kickBus.edges[0];assert.notEqual(drumsBus,master);assert.ok(Math.abs(drumsBus.gain.value-10**(3/20))<1e-9);
 assert.ok(drumsBus.edges.includes(master));
});
test('muted bus has zero gain',async()=>{
 const state=clipState(s=>{s=addBus(s,'B');s=updateBus(s,s.buses[0].id,{muted:true,gainDb:6});return setTrackBus(s,'t',s.buses[0].id);});
 const nodes=await build(state);const merge=nodes.find(n=>n.type==='merge');assert.equal(merge.edges[0].gain.value,0);
});
test('effects graph: track worklet -> bus -> parent bus -> master worklet, all released on disconnect',async()=>{
 const {Ctx,nodes}=fakeContext();const worklets=[];
 class FxCtx extends Ctx{constructor(){super();this.audioWorklet={addModule:async()=>{}};}}
 globalThis.OfflineAudioContext=FxCtx;
 globalThis.AudioWorkletNode=class{constructor(_c,_n,o){this.type='worklet';this.master=o.processorOptions.master;this.edges=[];this.port={postMessage(){},close(){}};worklets.push(this);}connect(to){this.edges.push(to);}disconnect(){this.disconnected=true;}};
 try{
  const state=clipState(s=>{s=addBus(s,'Drums');s=addBus(s,'Kick');const [d,k]=s.buses;s=updateBus(s,k.id,{targetBusId:d.id,gainDb:-6});s=updateBus(s,d.id,{muted:true});s=setTrackBus(s,'t',k.id);s.tracks[0].effects=defaultEffects();return s;});
  const engine=new AudioEngine();engine.buffers.set('local:a',{duration:1,length:48000,numberOfChannels:1,sampleRate:48000});
  await engine._renderBuffer(state);
  const master=worklets.find(w=>w.master),track=worklets.find(w=>!w.master),kick=track.edges[0];
  assert.equal(kick.type,'gain');assert.ok(Math.abs(kick.gain.value-10**(-6/20))<1e-9);
  const drums=kick.edges[0];assert.equal(drums.gain.value,0);assert.equal(drums.edges[0],master);
  assert.equal(master.edges[0].type,'destination');assert.ok(kick.disconnected&&drums.disconnected);
  assert.ok(nodes.length);
 }finally{delete globalThis.AudioWorkletNode;}
});
test('a bus with effects is one worklet between its tracks and its target; a muted one is plain silence',async()=>{
 const {Ctx}=fakeContext();const worklets=[];
 class FxCtx extends Ctx{constructor(){super();this.audioWorklet={addModule:async()=>{}};}}
 globalThis.OfflineAudioContext=FxCtx;
 globalThis.AudioWorkletNode=class{constructor(_c,_n,o){this.type='worklet';this.o=o.processorOptions;this.edges=[];this.port={postMessage(){},close(){}};worklets.push(this);}connect(to){this.edges.push(to);}disconnect(){this.disconnected=true;}};
 try{
  for(const muted of [false,true]){worklets.length=0;
   const state=clipState(s=>{s=addBus(s,'Drums');s=updateBus(s,s.buses[0].id,{gainDb:-4,muted});s=setTrackBus(s,'t',s.buses[0].id);s.buses[0].effects=defaultEffects();s.buses[0].effects.compressor.enabled=true;return s;});
   const engine=new AudioEngine();engine.buffers.set('local:a',{duration:1,length:48000,numberOfChannels:1,sampleRate:48000});await engine._renderBuffer(state);
   const master=worklets.find(w=>w.o.master);
   if(muted){assert.equal(worklets.length,2);const track=worklets.find(w=>!w.o.master);assert.equal(track.edges[0].gain.value,0);}
   else{const bus=worklets.find(w=>w.o.gainDb===-4),track=worklets.find(w=>w!==bus&&w!==master);assert.equal(worklets.length,3);assert.equal(bus.o.effects.compressor.enabled,true);assert.equal(track.edges[0],bus);assert.equal(bus.edges[0],master);assert.ok(bus.disconnected);}
  }
 }finally{delete globalThis.AudioWorkletNode;}
});
