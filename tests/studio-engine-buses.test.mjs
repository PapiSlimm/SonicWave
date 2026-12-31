import {test} from 'node:test';
import assert from 'node:assert/strict';
import {AudioEngine,BUS_DSP_MESSAGE} from '../studio/engine.js';
import {normalize,addBus,updateBus,setTrackBus} from '../studio/model.js';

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
test('buses combined with effects are refused with a clear message',async()=>{
 const state=clipState(s=>{s=addBus(s,'B');s.tracks[0].effects={eq:{enabled:true,midHz:1000,midDb:6,midQ:1}};return s;});
 await assert.rejects(()=>build(state),new RegExp(BUS_DSP_MESSAGE.slice(0,20)));
 await assert.rejects(()=>new AudioEngine().play(state),/Buses cannot be combined/);
});
