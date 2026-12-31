import {usesDSP,effectTail,activeDSPTracks,activeDSPBuses,assertDSPBudget} from './dsp.js';
import {dbGain,projectLength,schedulePlan,clamp,activeTracks} from './model.js';
export function wavBytes(buffer){
 const channels=Math.min(2,buffer.numberOfChannels),frames=buffer.length,bits=16,dataLength=frames*channels*2;
 const ab=new ArrayBuffer(44+dataLength);const v=new DataView(ab);const tag=(p,s)=>{for(let i=0;i<s.length;i++)v.setUint8(p+i,s.charCodeAt(i));};
 tag(0,'RIFF');v.setUint32(4,36+dataLength,true);tag(8,'WAVE');tag(12,'fmt ');v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,channels,true);v.setUint32(24,buffer.sampleRate,true);v.setUint32(28,buffer.sampleRate*channels*2,true);v.setUint16(32,channels*2,true);v.setUint16(34,bits,true);tag(36,'data');v.setUint32(40,dataLength,true);
 const data=Array.from({length:channels},(_,i)=>buffer.getChannelData(i));
 for(let i=0,index=44;i<frames;i++)for(let c=0;c<channels;c++,index+=2){const x=clamp(data[c][i]||0,-1,1);v.setInt16(index,x<0?Math.round(x*32768):Math.round(x*32767),true);}return ab;
}
// Mix buses: stereo gain stages wired bus -> parent bus -> master. Shared by the plain and the
// effects graph, so a bus behaves the same with and without effects on its tracks.
function busGraph(ctx,state,master,processor){
 // With `processor`, a bus that has effects or automation is one worklet: its rack, then its own gain.
 const nodes=new Map(),racks=new Set(processor?activeDSPBuses(state):[]);
 for(const b of state.buses||[]){if(racks.has(b)){nodes.set(b.id,processor(b));continue;}const g=ctx.createGain();g.channelCount=2;g.channelCountMode='explicit';g.channelInterpretation='speakers';g.gain.value=b.muted?0:dbGain(b.gainDb);nodes.set(b.id,g);}
 for(const b of state.buses||[])nodes.get(b.id).connect(nodes.get(b.targetBusId)||master);
 return nodes;
}
function graph(ctx,state,destination){
 const master=ctx.createGain();master.gain.value=dbGain(state.masterGainDb);master.connect(destination);
 const tracks=new Map();const active=new Set(activeTracks(state).map(t=>t.id));
 const busNodes=busGraph(ctx,state,master);
 for(const t of state.tracks){
  const input=ctx.createGain();input.channelCount=2;input.channelCountMode='explicit';input.channelInterpretation='speakers';input.gain.value=active.has(t.id)?dbGain(t.gainDb):0;
  const split=ctx.createChannelSplitter(2),left=ctx.createGain(),right=ctx.createGain(),merge=ctx.createChannelMerger(2);
  left.gain.value=Math.min(1,1-t.pan);right.gain.value=Math.min(1,1+t.pan);input.connect(split);split.connect(left,0);split.connect(right,1);left.connect(merge,0,0);right.connect(merge,0,1);merge.connect(busNodes.get(t.busId)||master);
  tracks.set(t.id,{input,left,right});
 }
 return {master,tracks,disconnect(){master.disconnect();for(const t of tracks.values()){t.input.disconnect();t.left.disconnect();t.right.disconnect();}for(const g of busNodes.values())g.disconnect();}};
}
const worklets=new WeakMap();
async function loadDSP(ctx){
 if(!ctx.audioWorklet||typeof AudioWorkletNode==='undefined')throw Error('Effects require AudioWorklet on HTTPS or localhost and a supported browser');
 let promise=worklets.get(ctx);if(!promise){promise=ctx.audioWorklet.addModule(new URL('./dsp-worklet.js',import.meta.url));worklets.set(ctx,promise);promise.catch(()=>worklets.delete(ctx));}
 await promise;
}
function advancedGraph(ctx,state,destination,anchor,pos,onError){
 const anchorFrame=Math.round(anchor*ctx.sampleRate),nodes=[],inputs=[],tracks=new Map(),failed=new WeakSet();
 let disconnected=false,busNodes=new Map();
 // Close the main-side port only after the processor confirms it has released
 // state; for completed offline contexts there is no active render thread.
 function disconnect(){
  if(disconnected)return;disconnected=true;
  for(const input of inputs)input.disconnect();
  for(const g of busNodes.values())g.disconnect();
  for(const n of nodes){
   n.onprocessorerror=null;
   try{
    if(ctx.state==='closed'||failed.has(n))n.port.close();
    else{
     n.port.onmessage=e=>{if(e.data?.type==='disposed'){n.port.onmessage=null;n.port.close();}};
     n.port.postMessage({type:'dispose'});
    }
   }catch{n.port.close();}
   n.disconnect();
  }
 }
 const node=(effects,automation,gainDb,pan,master=false)=>{
  const n=new AudioWorkletNode(ctx,'sonicwave-dsp',{numberOfInputs:1,numberOfOutputs:1,outputChannelCount:[2],channelCount:2,channelCountMode:'explicit',channelInterpretation:'speakers',processorOptions:{effects,automation,gainDb,pan,master,anchorFrame,startSeconds:pos}});
  nodes.push(n);n.onprocessorerror=()=>{failed.add(n);n.port.close();onError?.(Error('Audio DSP processor failed'));};return n;
 };
 try{
  const master=node(state.masterEffects,state.masterAutomation,state.masterGainDb,0,true);master.connect(destination);busNodes=busGraph(ctx,state,master,b=>node(b.effects,b.automation,b.gainDb,0));
  for(const t of activeDSPTracks(state)){
   const input=ctx.createGain();inputs.push(input);input.channelCount=2;input.channelCountMode='explicit';input.channelInterpretation='speakers';const fx=node(t.effects,t.automation,t.gainDb,t.pan);input.connect(fx);fx.connect(busNodes.get(t.busId)||master);tracks.set(t.id,{input,fx});
  }
  return {master,tracks,disconnect};
 }catch(e){disconnect();throw e;}
}
export class AudioEngine{
 constructor(){this.ctx=null;this.buffers=new Map();this.sources=[];this.playing=false;this.position=0;this.anchor=0;this.graph=null;this.analyser=null;this.generation=0;this.meterData=new Float32Array(512);this.dspError=null;this.rendering=false;}
 duration(state){if(!usesDSP(state))return projectLength(state,this.buffers);const end=projectLength({...state,tracks:activeDSPTracks(state)},this.buffers);return end>0?end+effectTail(state):0;}
 context(){return this.ctx??=new (window.AudioContext||window.webkitAudioContext)({latencyHint:"interactive"});}
 async decode(blob){if(blob.size>100*1024**2)throw Error('Audio file exceeds the 100 MB studio limit');const b=await this.context().decodeAudioData(await blob.arrayBuffer());if(b.duration>600)throw Error('Audio source exceeds 10 minutes');return b;}
 add(key,buffer){const current=[...this.buffers.values()].reduce((n,b)=>n+b.length*b.numberOfChannels*4,0);const old=this.buffers.get(key);if(current-(old?old.length*old.numberOfChannels*4:0)+buffer.length*buffer.numberOfChannels*4>256*1024**2)throw Error('Decoded audio memory limit reached');this.buffers.set(key,buffer);}
 clear(){this.pause();this.position=0;this.buffers.clear();}
 time(){return this.playing?this.position+Math.max(0,this.context().currentTime-this.anchor):this.position;}
 pause(){this.generation++;this.position=this.time();this.playing=false;for(const s of this.sources){try{s.stop();}catch{}try{s.disconnect();}catch{}}this.sources=[];this.graph?.disconnect();this.graph=null;this.analyser?.disconnect();this.analyser=null;}
 stop(){this.pause();this.position=0;}
 async play(state,pos=this.position){this.pause();this.dspError=null;const generation=this.generation,ctx=this.context(),advanced=usesDSP(state);await ctx.resume();
  if(advanced){const end=projectLength({...state,tracks:activeDSPTracks(state)},this.buffers);assertDSPBudget(state,end,ctx.sampleRate);await loadDSP(ctx);}
  if(generation!==this.generation)return false;
  this.position=clamp(pos,0,this.duration(state));this.anchor=Math.ceil((ctx.currentTime+.05)*ctx.sampleRate)/ctx.sampleRate;
  const plan=schedulePlan(state,this.buffers,this.position);if(!plan.length)return false;
  this.analyser=ctx.createAnalyser();this.analyser.fftSize=512;this.analyser.connect(ctx.destination);
  try{
   this.graph=advanced?advancedGraph(ctx,state,this.analyser,this.anchor,this.position,e=>{if(generation===this.generation)this.dspError=e;}):graph(ctx,state,this.analyser);
   for(const clip of plan){const s=ctx.createBufferSource();this.sources.push(s);s.buffer=this.buffers.get(clip.src);s.connect(this.graph.tracks.get(clip.trackId).input);s.start(this.anchor+clip.when,clip.offset,clip.duration);}this.playing=true;return true;
  }catch(e){this.pause();throw e;}
 }
 async _renderBuffer(state){
  const end=projectLength(state,this.buffers);if(end<=0)throw Error('Add audio before exporting');
  const advanced=usesDSP(state),sampleRate=state.sampleRate||48000,dryEnd=advanced?projectLength({...state,tracks:activeDSPTracks(state)},this.buffers):end;
  if(advanced)assertDSPBudget(state,dryEnd,sampleRate);else if(end>180)throw Error('Local export supports sessions up to 3 minutes; use cloud render for longer projects');
  const duration=advanced?(dryEnd>0?dryEnd+effectTail(state):1):end;
  const ctx=new OfflineAudioContext(2,Math.max(1,Math.ceil(duration*sampleRate)),sampleRate);let error=null;
  if(advanced)await loadDSP(ctx);
  const g=advanced?advancedGraph(ctx,state,ctx.destination,0,0,e=>{error=e;}):graph(ctx,state,ctx.destination);
  try{
   for(const clip of schedulePlan(state,this.buffers)){const s=ctx.createBufferSource();s.buffer=this.buffers.get(clip.src);s.connect(g.tracks.get(clip.trackId).input);s.start(clip.when,clip.offset,clip.duration);}
   const result=await ctx.startRendering();if(error)throw error;return result;
  }finally{g.disconnect();}
 }
 async _exclusiveRender(work){if(this.rendering)throw Error('Another mix render is in progress');this.rendering=true;try{return await work();}finally{this.rendering=false;}}
 async export(state){return this._exclusiveRender(async()=>new Blob([wavBytes(await this._renderBuffer(state))],{type:'audio/wav'}));}
 async analyze(state,onProgress){return this._exclusiveRender(async()=>{
  const buffer=await this._renderBuffer(state);const worker=new Worker(new URL('./quality-worker.js',import.meta.url),{type:'module'});
  const send=message=>new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>done(Error('Mix analysis timed out')),30000);
   function done(error,value){clearTimeout(timer);worker.onmessage=null;worker.onerror=null;worker.onmessageerror=null;error?reject(error):resolve(value);}
   worker.onmessage=e=>e.data.ok?done(null,e.data.result):done(Error(e.data.error||'Mix analysis failed'));
   worker.onerror=()=>done(Error('Mix analysis worker failed'));worker.onmessageerror=()=>done(Error('Mix analysis worker response invalid'));
   try{worker.postMessage(message,message.type==='chunk'?[message.left.buffer,message.right.buffer]:[]);}catch(e){done(e);}
  });
  try{await send({type:'start',rate:buffer.sampleRate});
   const l=buffer.getChannelData(0),r=buffer.getChannelData(1);
   for(let i=0;i<l.length;i+=32768){const end=Math.min(l.length,i+32768);await send({type:'chunk',left:l.slice(i,end),right:r.slice(i,end)});onProgress?.(end/l.length);}
   return await send({type:'finish'});
  }finally{worker.terminate();}
 });}
 meter(){if(!this.analyser)return 0;const data=this.meterData;this.analyser.getFloatTimeDomainData(data);return Math.min(1,Math.sqrt(data.reduce((sum,x)=>sum+x*x,0)/data.length)*3);}
}
