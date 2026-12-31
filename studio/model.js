import {validateEffects,validateAutomation} from './dsp.js';
import {validatePattern,patternDuration,MIDI_SOURCE} from './synth.js';
import {validateRouting,wouldCreateCycle,isBusId,MAX_BUSES,MAX_BUS_DEPTH} from './routing.js';
export const COLORS=['#8469ff','#45c9d1','#ed9a58','#df77b2','#5d93ff','#88c985'];
export const MAX_TRACKS=64,MAX_CLIPS=128,MAX_SECONDS=3600;
export const clamp=(n,min,max)=>Math.max(min,Math.min(max,n));
export const dbGain=db=>10**(db/20);
export const id=()=>crypto.randomUUID();
export const newTrack=(name='Audio track',index=0)=>({id:id(),name,color:COLORS[index%COLORS.length],gainDb:0,pan:0,muted:false,solo:false,clips:[]});
export function blank(name='Untitled session'){return {name,bpm:120,masterGainDb:-3,sampleRate:48000,tracks:[]};}
const isObj=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
// Mix buses (schema v2, optional): {id,name,gainDb,muted,targetBusId?,effects?,automation?}. Anything invalid is dropped, never repaired into a different mix.
export function normalizeBuses(raw){
 if(!Array.isArray(raw))return [];
 const seen=new Set(),out=[];
 for(const b of raw.filter(isObj)){
  if(out.length>=MAX_BUSES)break;
  const busId=typeof b.id==='string'&&isBusId(b.id)?b.id:null;if(!busId||seen.has(busId))continue;seen.add(busId);
  out.push({id:busId,name:String(b.name||'Bus '+(out.length+1)).slice(0,60),gainDb:bounded(b.gainDb,0,-96,18),muted:!!b.muted,...(typeof b.targetBusId==='string'?{targetBusId:b.targetBusId}:{}),
   ...(b.effects!==undefined?{effects:validateEffects(b.effects)}:{}),...(b.automation!==undefined?{automation:validateAutomation(b.automation)}:{})});
 }
 for(const b of out)if(b.targetBusId!==undefined&&!seen.has(b.targetBusId))delete b.targetBusId;
 try{validateRouting(out);}catch{for(const b of out)delete b.targetBusId;} // cycle or too deep: fall back to flat routing
 return out;
}
const bounded=(value,fallback,lo,hi)=>Number.isFinite(value)?clamp(value,lo,hi):fallback;
export function normalize(raw={},name='Untitled session',bpm=120){
 const seenTracks=new Set(),seenClips=new Set();let clipBudget=MAX_CLIPS;
 const out={...blank(name),name:String(raw.name||name).slice(0,100),bpm:Math.round(bounded(raw.bpm,bpm,40,240)),masterGainDb:bounded(raw.masterGainDb,-3,-96,18),
 sampleRate:[44100,48000,96000].includes(raw.sampleRate)?raw.sampleRate:48000,
 ...(raw.masterEffects!==undefined?{masterEffects:validateEffects(raw.masterEffects,true)}:{}),...(raw.masterAutomation!==undefined?{masterAutomation:validateAutomation(raw.masterAutomation)}:{}),
 tracks:(Array.isArray(raw.tracks)?raw.tracks:[]).filter(isObj).slice(0,MAX_TRACKS).map((t,i)=>({
  id:String(t.id||id()),...(typeof t.busId==='string'?{busId:t.busId}:{}),name:String(t.name||'Track '+(i+1)).slice(0,120),color:COLORS.includes(t.color)?t.color:COLORS[i%COLORS.length],
  gainDb:bounded(t.gainDb,0,-96,18),pan:bounded(t.pan,0,-1,1),muted:!!t.muted,solo:!!t.solo,
  ...(t.effects!==undefined?{effects:validateEffects(t.effects)}:{}),...(t.automation!==undefined?{automation:validateAutomation(t.automation)}:{}),
  clips:(Array.isArray(t.clips)?t.clips:[]).filter(isObj).slice(0,MAX_CLIPS).map(c=>({id:String(c.id||id()),src:String(c.src||''),name:String(c.name||t.name||'Audio clip').slice(0,120),
   startTime:bounded(c.startTime,typeof c.startMs==='number'?clamp(c.startMs/1000,0,MAX_SECONDS):0,0,MAX_SECONDS),
   sourceOffsetSec:bounded(c.sourceOffsetSec,0,0,MAX_SECONDS),
   ...(Number.isFinite(c.durationSec)?{durationSec:bounded(c.durationSec,1,.01,MAX_SECONDS)}:{}),
   ...(c.midi?{midi:validatePattern(c.midi)}:{})
  }))
 }))};
 const buses=normalizeBuses(raw.buses),busIds=new Set(buses.map(b=>b.id));
 if(buses.length)out.buses=buses;
 for(const t of out.tracks)if(t.busId!==undefined&&!busIds.has(t.busId))delete t.busId;
 // Server parity (studio/state schema): ids are unique, at most MAX_CLIPS clips in total, no clip ends past MAX_SECONDS.
 for(const t of out.tracks){
  if(seenTracks.has(t.id))t.id=id();seenTracks.add(t.id);
  t.clips=t.clips.filter(()=>clipBudget-->0);
  for(const c of t.clips){
   if(seenClips.has(c.id))c.id=id();seenClips.add(c.id);
   c.startTime=Math.min(c.startTime,MAX_SECONDS-.01);c.sourceOffsetSec=Math.min(c.sourceOffsetSec,MAX_SECONDS-.01);
   if(c.durationSec!==undefined)c.durationSec=Math.max(.01,Math.min(c.durationSec,MAX_SECONDS-c.startTime,MAX_SECONDS-c.sourceOffsetSec));
  }
 }
 return out;
}
export function clipDuration(c,buffer){return Math.max(0,Math.min(c.durationSec??(buffer?.duration??(c.midi?patternDuration(c.midi):2)),buffer?buffer.duration-(c.sourceOffsetSec||0):Infinity,MAX_SECONDS-c.startTime));}
export function projectLength(state,buffers){return state.tracks.reduce((end,t)=>t.clips.reduce((v,c)=>Math.max(v,c.startTime+clipDuration(c,buffers.get(c.src))),end),0);}
export function activeTracks(state){const any=state.tracks.some(t=>t.solo&&!t.muted);return state.tracks.filter(t=>!t.muted&&(!any||t.solo));}
export function locate(state,clipId){for(const t of state.tracks){const c=t.clips.find(c=>c.id===clipId);if(c)return {track:t,clip:c};}return null;}
export function quantize(sec,bpm,snap=true){if(!Number.isFinite(sec))return 0;const grid=60/(Number.isFinite(bpm)&&bpm>0?bpm:120)/4;return clamp(snap?Math.round(sec/grid)*grid:sec,0,MAX_SECONDS);}
export function moveClip(state,clipId,time,targetTrackId,buf,dosnap=true){
 if(!Number.isFinite(time))throw Error('Invalid clip position');
 const next=structuredClone(state);const found=locate(next,clipId);const to=next.tracks.find(t=>t.id===targetTrackId);if(!found||!to)throw Error('Clip or track missing');
 found.clip.startTime=clamp(quantize(time,next.bpm,dosnap),0,MAX_SECONDS-clipDuration(found.clip,buf));if(to.id!==found.track.id){found.track.clips=found.track.clips.filter(c=>c.id!==clipId);to.clips.push(found.clip);}return next;
}
export function splitClip(state,clipId,at,buffer){
 if(!Number.isFinite(at))throw Error('Invalid split position');
 const next=structuredClone(state);const found=locate(next,clipId);if(!found)throw Error('Select a clip');const {track,clip}=found;const duration=clipDuration(clip,buffer),delta=at-clip.startTime;
 if(delta<.01||delta>duration-.01)throw Error('Move the playhead inside the clip to split');
 if(next.tracks.reduce((n,t)=>n+t.clips.length,0)>=MAX_CLIPS)throw Error('Clip limit reached');
 const right={...clip,id:id(),startTime:at,sourceOffsetSec:clip.sourceOffsetSec+delta,durationSec:duration-delta};clip.durationSec=delta;track.clips.push(right);return next;
}
export function trimClip(state,clipId,offset,duration,buffer){
 const next=structuredClone(state);const found=locate(next,clipId);if(!found)throw Error('Select a clip');
 const c=found.clip;const limit=buffer?.duration??3600;if(!Number.isFinite(offset)||!Number.isFinite(duration)||offset<0||duration<.01||offset+duration>limit+.001||c.startTime+duration>MAX_SECONDS)throw Error('Trim exceeds the source or timeline');
 c.sourceOffsetSec=offset;c.durationSec=duration;return next;
}
export function duplicateClip(state,clipId,buffer){
 const next=structuredClone(state);const found=locate(next,clipId);if(!found)throw Error('Select a clip');
 if(next.tracks.reduce((n,t)=>n+t.clips.length,0)>=MAX_CLIPS)throw Error('Clip limit reached');
 const len=clipDuration(found.clip,buffer);if(len<=0||found.clip.startTime+2*len>MAX_SECONDS)throw Error('Timeline limit reached');
 found.track.clips.push({...found.clip,id:id(),startTime:found.clip.startTime+len,durationSec:len});return next;
}
export class History{
 constructor(limit=40){this.limit=limit;this.past=[];this.future=[];}
 record(state){this.past.push(structuredClone(state));if(this.past.length>this.limit)this.past.shift();this.future=[];}
 undo(state){if(!this.past.length)return null;this.future.push(structuredClone(state));return this.past.pop();}
 redo(state){if(!this.future.length)return null;this.past.push(structuredClone(state));return this.future.pop();}
 reset(){this.past=[];this.future=[];}
}
export function schedulePlan(state,buffers,position=0){
 const result=[];position=Number.isFinite(position)?Math.max(0,position):0;
 for(const t of activeTracks(state)){for(const c of t.clips){const b=buffers.get(c.src);if(!b)continue;const length=clipDuration(c,b);if(!Number.isFinite(length))continue;const elapsed=Math.max(0,position-c.startTime),remaining=length-elapsed;if(remaining<=.001)continue;result.push({trackId:t.id,clipId:c.id,src:c.src,when:Math.max(0,c.startTime-position),offset:(c.sourceOffsetSec||0)+elapsed,duration:remaining});}}
 return result;
}
/** Ruler bar lines. Bars are counted, not divided back out of a running time, which mislabelled them at some tempos. */
export function barTicks(bpm,duration,visible){
 const bar=240/bpm,every=Math.max(1,Math.ceil(duration/bar/100)),ticks=[];
 for(let n=0;n*bar<=visible;n+=every)ticks.push({bar:n+1,time:n*bar});
 return {step:bar*every,ticks};
}
export function formatTime(s){s=Math.max(0,s);return String(Math.floor(s/60)).padStart(2,'0')+':'+(s%60).toFixed(1).padStart(4,'0');}

// ---- bus editing (pure: each returns a new state, throws on invalid requests) ----
export function addBus(state,name){
 const buses=state.buses||[];if(buses.length>=MAX_BUSES)throw Error('Bus limit reached');
 const next=structuredClone(state);next.buses=[...buses,{id:'bus-'+id(),name:String(name||'Bus '+(buses.length+1)).slice(0,60),gainDb:0,muted:false}];return next;
}
export function updateBus(state,busId,patch){
 const next=structuredClone(state),bus=(next.buses||[]).find(b=>b.id===busId);if(!bus)throw Error('Bus not found');
 if(patch.name!==undefined)bus.name=String(patch.name).slice(0,60)||bus.name;
 if(patch.gainDb!==undefined){if(!Number.isFinite(patch.gainDb))throw Error('Invalid gain');bus.gainDb=clamp(patch.gainDb,-96,18);}
 if(patch.muted!==undefined)bus.muted=!!patch.muted;
 if(patch.targetBusId!==undefined){
  const target=patch.targetBusId===null||patch.targetBusId==='master'?undefined:patch.targetBusId;
  if(target===busId)throw Error('A bus cannot feed itself');
  if(target!==undefined&&!next.buses.some(b=>b.id===target))throw Error('Unknown bus');
  if(target!==undefined&&wouldCreateCycle(next.buses,busId,target))throw Error('That routing would create a loop');
  if(target===undefined)delete bus.targetBusId;else bus.targetBusId=target;
  try{validateRouting(next.buses);}catch{throw Error('Bus chains can be at most '+MAX_BUS_DEPTH+' deep');}
 }
 return next;
}
export function removeBus(state,busId){
 const next=structuredClone(state);next.buses=(next.buses||[]).filter(b=>b.id!==busId);
 for(const b of next.buses)if(b.targetBusId===busId)delete b.targetBusId; // children fall through to master
 for(const t of next.tracks)if(t.busId===busId)delete t.busId;
 if(!next.buses.length)delete next.buses;return next;
}
export function setTrackBus(state,trackId,busId){
 const next=structuredClone(state),t=next.tracks.find(v=>v.id===trackId);if(!t)throw Error('Track not found');
 if(busId===null||busId==='master'||busId===undefined)delete t.busId;
 else{if(!(next.buses||[]).some(b=>b.id===busId))throw Error('Unknown bus');t.busId=busId;}
 return next;
}
