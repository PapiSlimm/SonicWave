import {dbGain,projectLength,schedulePlan,clamp,activeTracks} from './model.js';
export function wavBytes(buffer){
 const channels=Math.min(2,buffer.numberOfChannels),frames=buffer.length,bits=16,dataLength=frames*channels*2;
 const ab=new ArrayBuffer(44+dataLength);const v=new DataView(ab);const tag=(p,s)=>{for(let i=0;i<s.length;i++)v.setUint8(p+i,s.charCodeAt(i));};
 tag(0,'RIFF');v.setUint32(4,36+dataLength,true);tag(8,'WAVE');tag(12,'fmt ');v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,channels,true);v.setUint32(24,buffer.sampleRate,true);v.setUint32(28,buffer.sampleRate*channels*2,true);v.setUint16(32,channels*2,true);v.setUint16(34,bits,true);tag(36,'data');v.setUint32(40,dataLength,true);
 const data=Array.from({length:channels},(_,i)=>buffer.getChannelData(i));
 for(let i=0,index=44;i<frames;i++)for(let c=0;c<channels;c++,index+=2){const x=clamp(data[c][i]||0,-1,1);v.setInt16(index,x<0?Math.round(x*32768):Math.round(x*32767),true);}return ab;
}
function graph(ctx,state,destination){
 const master=ctx.createGain();master.gain.value=dbGain(state.masterGainDb);master.connect(destination);
 const tracks=new Map();const active=new Set(activeTracks(state).map(t=>t.id));
 for(const t of state.tracks){
  const input=ctx.createGain();input.channelCount=2;input.channelCountMode='explicit';input.channelInterpretation='speakers';input.gain.value=active.has(t.id)?dbGain(t.gainDb):0;
  const split=ctx.createChannelSplitter(2),left=ctx.createGain(),right=ctx.createGain(),merge=ctx.createChannelMerger(2);
  left.gain.value=Math.min(1,1-t.pan);right.gain.value=Math.min(1,1+t.pan);input.connect(split);split.connect(left,0);split.connect(right,1);left.connect(merge,0,0);right.connect(merge,0,1);merge.connect(master);
  tracks.set(t.id,{input,left,right});
 }
 return {master,tracks,disconnect(){master.disconnect();for(const t of tracks.values()){t.input.disconnect();t.left.disconnect();t.right.disconnect();}}};
}
export class AudioEngine{
 constructor(){this.ctx=null;this.buffers=new Map();this.sources=[];this.playing=false;this.position=0;this.anchor=0;this.graph=null;this.analyser=null;this.generation=0;this.meterData=new Float32Array(512);}
 context(){return this.ctx??=new (window.AudioContext||window.webkitAudioContext)({latencyHint:"interactive"});}
 async decode(blob){if(blob.size>100*1024**2)throw Error('Audio file exceeds the 100 MB studio limit');const b=await this.context().decodeAudioData(await blob.arrayBuffer());if(b.duration>600)throw Error('Audio source exceeds 10 minutes');return b;}
 add(key,buffer){const current=[...this.buffers.values()].reduce((n,b)=>n+b.length*b.numberOfChannels*4,0);if(!this.buffers.has(key)&&current+buffer.length*buffer.numberOfChannels*4>256*1024**2)throw Error('Decoded audio memory limit reached');this.buffers.set(key,buffer);}
 clear(){this.pause();this.position=0;this.buffers.clear();}
 time(){return this.playing?this.position+Math.max(0,this.context().currentTime-this.anchor):this.position;}
 pause(){this.generation++;this.position=this.time();this.playing=false;for(const s of this.sources){try{s.stop();s.disconnect();}catch{}}this.sources=[];this.graph?.disconnect();this.graph=null;this.analyser?.disconnect();this.analyser=null;}
 stop(){this.pause();this.position=0;}
 async play(state,pos=this.position){this.pause();const generation=this.generation,ctx=this.context();await ctx.resume();if(generation!==this.generation)return false;
  this.position=clamp(pos,0,projectLength(state,this.buffers));this.anchor=ctx.currentTime+.035;
  this.analyser=ctx.createAnalyser();this.analyser.fftSize=512;this.analyser.connect(ctx.destination);this.graph=graph(ctx,state,this.analyser);
  const plan=schedulePlan(state,this.buffers,this.position);if(!plan.length){this.graph.disconnect();this.graph=null;this.analyser.disconnect();this.analyser=null;return false;}
  for(const clip of plan){const s=ctx.createBufferSource();s.buffer=this.buffers.get(clip.src);s.connect(this.graph.tracks.get(clip.trackId).input);s.start(this.anchor+clip.when,clip.offset,clip.duration);this.sources.push(s);}this.playing=true;return true;
 }
 async export(state){
  const end=projectLength(state,this.buffers);if(end<=0)throw Error('Add audio before exporting');if(end>180)throw Error('Local export supports sessions up to 3 minutes; use cloud render for longer projects');
  const sampleRate=state.sampleRate||48000;const ctx=new OfflineAudioContext(2,Math.max(1,Math.ceil(end*sampleRate)),sampleRate);const g=graph(ctx,state,ctx.destination);
  for(const clip of schedulePlan(state,this.buffers)){const s=ctx.createBufferSource();s.buffer=this.buffers.get(clip.src);s.connect(g.tracks.get(clip.trackId).input);s.start(clip.when,clip.offset,clip.duration);}
  const result=await ctx.startRendering();return new Blob([wavBytes(result)],{type:'audio/wav'});
 }
 meter(){if(!this.analyser)return 0;const data=this.meterData;this.analyser.getFloatTimeDomainData(data);return Math.min(1,Math.sqrt(data.reduce((sum,x)=>sum+x*x,0)/data.length)*3);}
}
