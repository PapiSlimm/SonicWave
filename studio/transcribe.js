// Audio clip -> MIDI (L105.0). Spotify's Basic Pitch runs in a worker on this device; nothing is uploaded.
import {validatePattern,patternDuration,patternWork} from './synth.js';
export const TRANSCRIBE_RATE=22050,MAX_TRANSCRIBE_SECONDS=120;
const clamp=(n,a,b)=>Math.max(a,Math.min(b,n));

/** The part of `buffer` a clip plays, as mono 22.05 kHz samples. */
export async function clipAudio(buffer,offset,duration){
 const length=Math.max(1,Math.ceil(duration*TRANSCRIBE_RATE)),ctx=new OfflineAudioContext(1,length,TRANSCRIBE_RATE),s=ctx.createBufferSource();
 s.buffer=buffer;s.connect(ctx.destination);s.start(0,offset,duration);return (await ctx.startRendering()).getChannelData(0).slice();
}
/** Resolves to [{start,duration,pitch,amplitude}] in seconds. Abort stops the work at once. */
export async function transcribe(audio,options={}){
 try{return await run(audio,options);}
 catch(e){if(e!==GPU_FAILED)throw e;return run(audio,{...options,forceCpu:true});}
}
const GPU_FAILED=Error('graphics path failed'),GPU_WAIT_MS=25000;
// A graphics driver that errors, or shows no progress for 25 s, is retried once on the processor.
function run(audio,{onProgress,signal,forceCpu=false}){
 return new Promise((resolve,reject)=>{
  if(signal?.aborted){reject(signal.reason);return;}
  const worker=new Worker(new URL('./vendor/basic-pitch/worker.js',import.meta.url));
  let gpu=false,timer;const watch=()=>{clearTimeout(timer);if(gpu)timer=setTimeout(()=>finish(reject,GPU_FAILED),GPU_WAIT_MS);};
  const finish=(fn,v)=>{clearTimeout(timer);signal?.removeEventListener('abort',stop);worker.terminate();fn(v);},stop=()=>finish(reject,signal.reason);
  signal?.addEventListener('abort',stop,{once:true});
  worker.onmessage=({data})=>{if(data.type==='backend'){gpu=data.backend==='webgl';watch();}else if(data.type==='progress'){watch();onProgress?.(data.value);}else if(data.type==='done')finish(resolve,data.notes);else if(data.type==='error')finish(reject,gpu?GPU_FAILED:Error('Audio could not be converted: '+data.error));};
  worker.onerror=e=>{e.preventDefault?.();finish(reject,Error('Audio-to-MIDI could not start in this browser'));};
  worker.postMessage({audio,forceCpu});
 });
}
/**
 * Turn detected notes into studio MIDI patterns of up to 4 bars on a 1/16 grid that starts at the clip.
 * Pure. When the project's MIDI limits would be exceeded the quietest notes go first, and `dropped` says how many.
 * @returns {{patterns:{offsetSec:number,pattern:object}[],notes:number,dropped:number}}
 */
export function notesToPatterns(detected,{bpm,duration,maxNotes=512,maxWork=240}){
 const step=15/bpm,total=Math.max(1,Math.ceil(duration/step-1e-6)),byKey=new Map();let dropped=0;
 for(const n of detected){
  const pitch=Math.round(n.pitch),at=Math.round(n.start/step);
  if(!Number.isFinite(n.start)||!Number.isFinite(n.duration)||pitch<24||pitch>96||at<0||at>=total){dropped++;continue;}
  const note={pitch,at,end:Math.min(total,Math.max(at+1,Math.round((n.start+n.duration)/step))),velocity:Math.round(clamp(40+(n.amplitude||0)*87,1,127))};
  const key=pitch+':'+at,old=byKey.get(key);if(old){old.end=Math.max(old.end,note.end);old.velocity=Math.max(old.velocity,note.velocity);}else byKey.set(key,note);
 }
 // One voice per pitch: a repeat cuts the ringing note, as a key press would.
 const sorted=[...byKey.values()].sort((a,b)=>a.pitch-b.pitch||a.at-b.at);
 for(let i=1;i<sorted.length;i++)if(sorted[i].pitch===sorted[i-1].pitch)sorted[i-1].end=Math.min(sorted[i-1].end,sorted[i].at);
 const pitches=sorted.map(n=>n.pitch).sort((a,b)=>a-b),instrument=pitches.length&&pitches[pitches.length>>1]<48?'bass':'keys';
 // Loudest first, so any limit removes the quietest notes. Long notes continue in the next 4-bar block.
 const blocks=new Map();let notes=0,work=0;
 for(const n of sorted.sort((a,b)=>b.velocity-a.velocity||a.at-b.at)){
  const parts=[];for(let at=n.at;at<n.end;){const block=Math.floor(at/64),end=Math.min(n.end,(block+1)*64);if(at===n.at||end-at>=2)parts.push({block,note:{pitch:n.pitch,step:at-block*64,length:end-at,velocity:n.velocity}});at=end;}
  const seconds=parts.reduce((s,p)=>s+p.note.length*step,0);
  if(notes+parts.length>maxNotes||work+seconds>maxWork||parts.some(p=>{const b=blocks.get(p.block);return b&&(b.notes.length>=128||b.work+p.note.length*step>96);})){dropped++;continue;}
  for(const p of parts){const b=blocks.get(p.block)||{notes:[],work:0};b.notes.push(p.note);b.work+=p.note.length*step;blocks.set(p.block,b);}
  notes+=parts.length;work+=seconds;
 }
 const patterns=[...blocks].sort((a,b)=>a[0]-b[0]).map(([block,b])=>{
  const last=Math.max(...b.notes.map(n=>n.step+n.length)),steps=last<=16?16:last<=32?32:64;
  return {offsetSec:block*64*step,pattern:validatePattern({instrument,bpm,steps,notes:b.notes})};
 });
 return {patterns,notes,dropped};
}
/** What is left of the project-wide MIDI budget (512 notes, 300 s, 240 s of synthesis). */
export function midiRoom(state){
 let notes=0,seconds=0,work=0;for(const t of state.tracks)for(const c of t.clips)if(c.midi){notes+=c.midi.notes.length;seconds+=patternDuration(c.midi);work+=patternWork(c.midi);}
 return {notes:512-notes,seconds:300-seconds,work:240-work};
}
