import {validateEffects,validateAutomation} from './dsp.js';
import {validatePattern,patternDuration,MIDI_SOURCE} from './synth.js';
export const COLORS=['#8469ff','#45c9d1','#ed9a58','#df77b2','#5d93ff','#88c985'];
export const MAX_TRACKS=64,MAX_CLIPS=128,MAX_SECONDS=3600;
export const clamp=(n,min,max)=>Math.max(min,Math.min(max,n));
export const dbGain=db=>10**(db/20);
export const id=()=>crypto.randomUUID();
export const newTrack=(name='Audio track',index=0)=>({id:id(),name,color:COLORS[index%COLORS.length],gainDb:0,pan:0,muted:false,solo:false,clips:[]});
export function blank(name='Untitled session'){return {name,bpm:120,masterGainDb:-3,sampleRate:48000,tracks:[]};}
const bounded=(value,fallback,lo,hi)=>Number.isFinite(value)?clamp(value,lo,hi):fallback;
export function normalize(raw={},name='Untitled session',bpm=120){
 return {...blank(name),name:String(raw.name||name).slice(0,100),bpm:Math.round(bounded(raw.bpm,bpm,40,240)),masterGainDb:bounded(raw.masterGainDb,-3,-96,18),
 sampleRate:[44100,48000,96000].includes(raw.sampleRate)?raw.sampleRate:48000,
 ...(raw.masterEffects!==undefined?{masterEffects:validateEffects(raw.masterEffects,true)}:{}),...(raw.masterAutomation!==undefined?{masterAutomation:validateAutomation(raw.masterAutomation)}:{}),
 tracks:(Array.isArray(raw.tracks)?raw.tracks:[]).slice(0,MAX_TRACKS).map((t,i)=>({
  id:String(t.id||id()),name:String(t.name||'Track '+(i+1)).slice(0,120),color:COLORS.includes(t.color)?t.color:COLORS[i%COLORS.length],
  gainDb:bounded(t.gainDb,0,-96,18),pan:bounded(t.pan,0,-1,1),muted:!!t.muted,solo:!!t.solo,
  ...(t.effects!==undefined?{effects:validateEffects(t.effects)}:{}),...(t.automation!==undefined?{automation:validateAutomation(t.automation)}:{}),
  clips:(Array.isArray(t.clips)?t.clips:[]).slice(0,MAX_CLIPS).map(c=>({id:String(c.id||id()),src:String(c.src||''),name:String(c.name||t.name||'Audio clip').slice(0,120),
   startTime:bounded(c.startTime,typeof c.startMs==='number'?clamp(c.startMs/1000,0,MAX_SECONDS):0,0,MAX_SECONDS),
   sourceOffsetSec:bounded(c.sourceOffsetSec,0,0,MAX_SECONDS),
   ...(Number.isFinite(c.durationSec)?{durationSec:bounded(c.durationSec,1,.01,MAX_SECONDS)}:{}),
   ...(c.midi?{midi:validatePattern(c.midi)}:{})
  }))
 }))};
}
export function clipDuration(c,buffer){return Math.max(0,Math.min(c.durationSec??(buffer?.duration??(c.midi?patternDuration(c.midi):2)),buffer?buffer.duration-(c.sourceOffsetSec||0):Infinity,MAX_SECONDS-c.startTime));}
export function projectLength(state,buffers){return state.tracks.reduce((end,t)=>t.clips.reduce((v,c)=>Math.max(v,c.startTime+clipDuration(c,buffers.get(c.src))),end),0);}
export function activeTracks(state){const any=state.tracks.some(t=>t.solo&&!t.muted);return state.tracks.filter(t=>!t.muted&&(!any||t.solo));}
export function locate(state,clipId){for(const t of state.tracks){const c=t.clips.find(c=>c.id===clipId);if(c)return {track:t,clip:c};}return null;}
export function quantize(sec,bpm,snap=true){const grid=60/bpm/4;return clamp(snap?Math.round(sec/grid)*grid:sec,0,MAX_SECONDS);}
export function moveClip(state,clipId,time,targetTrackId,buf,dosnap=true){
 const next=structuredClone(state);const found=locate(next,clipId);const to=next.tracks.find(t=>t.id===targetTrackId);if(!found||!to)throw Error('Clip or track missing');
 found.clip.startTime=clamp(quantize(time,next.bpm,dosnap),0,MAX_SECONDS-clipDuration(found.clip,buf));if(to.id!==found.track.id){found.track.clips=found.track.clips.filter(c=>c.id!==clipId);to.clips.push(found.clip);}return next;
}
export function splitClip(state,clipId,at,buffer){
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
 const result=[];
 for(const t of activeTracks(state)){for(const c of t.clips){const b=buffers.get(c.src);if(!b)continue;const length=clipDuration(c,b),elapsed=Math.max(0,position-c.startTime),remaining=length-elapsed;if(remaining<=.001)continue;result.push({trackId:t.id,clipId:c.id,src:c.src,when:Math.max(0,c.startTime-position),offset:(c.sourceOffsetSec||0)+elapsed,duration:remaining});}}
 return result;
}
export function formatTime(s){s=Math.max(0,s);return String(Math.floor(s/60)).padStart(2,'0')+':'+(s%60).toFixed(1).padStart(4,'0');}
