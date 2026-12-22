// Deterministic, bounded PCM synthesizer shared by Web Audio and FFmpeg worker.
export const INSTRUMENTS=Object.freeze(['keys','bass','pluck','pad']);
export const MIDI_RATE=24000;
export const MIDI_SOURCE=/^midi:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const finiteInt=(x,a,b)=>Number.isInteger(x)&&x>=a&&x<=b;
export function validatePattern(p){
 if(!p||typeof p!=='object'||!INSTRUMENTS.includes(p.instrument)||!finiteInt(p.bpm,40,240)||![16,32,64].includes(p.steps)||!Array.isArray(p.notes)||p.notes.length>128)throw Error('Invalid MIDI pattern');
 const seen=new Set();const notes=p.notes.map(n=>{
  if(!n||!finiteInt(n.pitch,24,96)||!finiteInt(n.step,0,p.steps-1)||!finiteInt(n.length,1,p.steps-n.step)||!finiteInt(n.velocity,1,127))throw Error('Invalid MIDI note');
  const id=n.pitch+':'+n.step;if(seen.has(id))throw Error('Duplicate MIDI note');seen.add(id);
  return {pitch:n.pitch,step:n.step,length:n.length,velocity:n.velocity};
 }).sort((a,b)=>a.step-b.step||a.pitch-b.pitch);
 const result={instrument:p.instrument,bpm:p.bpm,steps:p.steps,notes};if(patternWork(result)>96)throw Error('MIDI pattern synthesis budget exceeded');return result;
}
export const patternDuration=p=>p.steps*15/p.bpm;
export const patternWork=p=>p.notes.reduce((n,note)=>n+note.length*15/p.bpm,0);
export function renderMidi(pattern){
 const p=validatePattern(pattern),stepTime=15/p.bpm,frames=Math.ceil(patternDuration(p)*MIDI_RATE),data=new Float32Array(frames);
 const tau=2*Math.PI;
 for(const n of p.notes){
  const begin=Math.round(n.step*stepTime*MIDI_RATE),count=Math.min(frames-begin,Math.round(n.length*stepTime*MIDI_RATE));
  const freq=440*2**((n.pitch-69)/12),velocity=n.velocity/127;
  const atk=p.instrument==='pad'?.08:.008,rel=p.instrument==='pad'?.12:.018;
  // Band-limited harmonic sets (no oscillator aliases above Nyquist).
  const harmonic=p.instrument==='bass'?[1,.28,.1]:p.instrument==='pluck'?[1,.44,.21,.12]:p.instrument==='pad'?[1,.4,.16]:[1,.22,.07];
  const decay=p.instrument==='pluck'?5:p.instrument==='keys'?1.8:p.instrument==='bass'?.35:.12;
  for(let i=0;i<count;i++){
   const t=i/MIDI_RATE,remaining=(count-i)/MIDI_RATE;
   const env=Math.min(1,t/atk,remaining/rel)*Math.exp(-t*decay);
   let sample=0;for(let h=0;h<harmonic.length;h++)if(freq*(h+1)<MIDI_RATE*.48)sample+=Math.sin(tau*freq*(h+1)*t)*harmonic[h];
   data[begin+i]+=sample*env*velocity*.18;
  }
 }
 // Fixed soft saturation prevents note stacking from clipping.
 for(let i=0;i<frames;i++)data[i]=Math.tanh(data[i]);
 return {data,sampleRate:MIDI_RATE,duration:frames/MIDI_RATE};
}
export function midiWav(pattern){
 const {data,sampleRate}=renderMidi(pattern),ab=new ArrayBuffer(44+data.length*2),v=new DataView(ab);
 const str=(p,s)=>{for(let i=0;i<s.length;i++)v.setUint8(p+i,s.charCodeAt(i));};
 str(0,'RIFF');v.setUint32(4,36+data.length*2,true);str(8,'WAVE');str(12,'fmt ');v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,1,true);v.setUint32(24,sampleRate,true);v.setUint32(28,sampleRate*2,true);v.setUint16(32,2,true);v.setUint16(34,16,true);str(36,'data');v.setUint32(40,data.length*2,true);
 for(let i=0;i<data.length;i++)v.setInt16(44+i*2,Math.round(data[i]<0?data[i]*32768:data[i]*32767),true);
 return new Uint8Array(ab);
}
export function midiBuffer(ctx,pattern){
 // Quantize to exactly the same 16-bit source samples the worker materializes.
 const bytes=midiWav(pattern),view=new DataView(bytes.buffer),frames=(bytes.length-44)/2,b=ctx.createBuffer(1,frames,MIDI_RATE),data=b.getChannelData(0);
 for(let i=0;i<frames;i++)data[i]=view.getInt16(44+i*2,true)/32768;
 return b;
}
