import {validateEffects,validateAutomation,usesDSP,assertDSPBudget,activeDSPTracks} from './dsp.js';
import {validatePattern,patternDuration,patternWork,MIDI_SOURCE} from './synth.js';
import {id,normalize,MAX_TRACKS,MAX_CLIPS} from './model.js';
import {validateRouting,isBusId,MAX_BUSES} from './routing.js';
export const MAX_BACKUP_BYTES=64*1024**2;
const fail=msg=>{throw Error(msg);};
const num=(x,min,max)=>Number.isFinite(x)&&x>=min&&x<=max;
const text=(v,max)=>typeof v==='string'&&v.length>0&&v.length<=max;
function bytesToB64(bytes){let s='';for(let i=0;i<bytes.length;i+=32768)s+=String.fromCharCode(...bytes.subarray(i,i+32768));return btoa(s);}
function b64ToBytes(base64){if(typeof base64!=='string'||base64.length>4*Math.ceil(MAX_BACKUP_BYTES/3))fail('Invalid backup media');const s=atob(base64),b=new Uint8Array(s.length);for(let i=0;i<s.length;i++)b[i]=s.charCodeAt(i);return b;}
export async function sha256(bytes){return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');}
export function validateBackupState(raw){
 if(!raw||!text(raw.name,100)||!Number.isInteger(raw.bpm)||!num(raw.bpm,40,240)||!num(raw.masterGainDb,-96,18)||![44100,48000,96000].includes(raw.sampleRate)||!Array.isArray(raw.tracks)||raw.tracks.length>MAX_TRACKS)fail('Invalid backup project');
 if(raw.masterEffects!==undefined)validateEffects(raw.masterEffects,true);if(raw.masterAutomation!==undefined)validateAutomation(raw.masterAutomation);
 if(raw.buses!==undefined){
  if(!Array.isArray(raw.buses)||raw.buses.length>MAX_BUSES)fail('Invalid backup buses');
  for(const b of raw.buses)if(!b||!isBusId(b.id)||!text(b.name,60)||!num(b.gainDb,-96,18)||typeof b.muted!=='boolean'||(b.targetBusId!==undefined&&typeof b.targetBusId!=='string'))fail('Invalid backup bus');else{if(b.effects!==undefined)validateEffects(b.effects);if(b.automation!==undefined)validateAutomation(b.automation);}
  try{validateRouting(raw.buses,raw.tracks);}catch{fail('Invalid backup routing');}
 }else if(raw.tracks.some(t=>t&&t.busId!==undefined))fail('Invalid backup routing');
 const tids=new Set(),cids=new Set(),patterns=new Map();let total=0,notes=0,seconds=0,work=0;
 for(const t of raw.tracks){
  if(!t||!text(t.id,128)||tids.has(t.id)||!text(t.name,120)||!num(t.gainDb,-96,18)||!num(t.pan,-1,1)||typeof t.muted!=='boolean'||typeof t.solo!=='boolean'||!Array.isArray(t.clips))fail('Invalid backup track');tids.add(t.id);if(t.effects!==undefined)validateEffects(t.effects);if(t.automation!==undefined)validateAutomation(t.automation);
  for(const c of t.clips){
   if(++total>MAX_CLIPS||!c||!text(c.id,128)||cids.has(c.id)||!text(c.src,256)||!text(c.name,120)||!num(c.startTime,0,3600)||!num(c.sourceOffsetSec,0,3600)||!num(c.durationSec,.01,3600)||c.startTime+c.durationSec>3600.001||c.sourceOffsetSec+c.durationSec>3600.001)fail('Invalid backup clip');cids.add(c.id);
   if(MIDI_SOURCE.test(c.src)!==!!c.midi)fail('Invalid backup MIDI source');
   if(c.midi){const p=validatePattern(c.midi);if(c.sourceOffsetSec+c.durationSec>patternDuration(p)+.001)fail('Invalid MIDI trim');notes+=p.notes.length;seconds+=patternDuration(p);work+=patternWork(p);const value=JSON.stringify(p);if(patterns.has(c.src)&&patterns.get(c.src)!==value)fail('Conflicting MIDI source');patterns.set(c.src,value);}
  }
 }
 if(notes>512||seconds>300||work>240)fail('MIDI budget exceeded');
 // Reconstruct allowed fields; no untrusted keys, executable content, URLs, or credentials used.
 const state=normalize(raw);if(usesDSP(state))assertDSPBudget(state,activeDSPTracks(state).flatMap(t=>t.clips).reduce((end,c)=>Math.max(end,c.startTime+c.durationSec),0));return state;
}
export async function createBackup(raw,getBlob){
 const state=validateBackupState(raw),assets=[];let size=0;
 // Source references remain opaque inside this portable file. Restore always assigns new local IDs.
 const refs=new Set(state.tracks.flatMap(t=>t.clips.filter(c=>!c.midi).map(c=>c.src)));
 for(const key of refs){const blob=await getBlob(key);if(!(blob instanceof Blob)||!blob.size)fail('Missing audio source');size+=blob.size;if(size>MAX_BACKUP_BYTES)fail('Portable backups limited to 64 MiB of audio');const bytes=new Uint8Array(await blob.arrayBuffer());assets.push({key,mime:blob.type||'application/octet-stream',sha256:await sha256(bytes),bytes:bytesToB64(bytes)});}
 return new Blob([JSON.stringify({format:'sonicwave-project',version:1,state,assets})],{type:'application/json'});
}
export async function readBackup(file){
 if(!file||file.size>Math.ceil(MAX_BACKUP_BYTES*4/3)+4*1024**2)fail('Backup file exceeds size limit');
 let parsed;try{parsed=JSON.parse(await file.text());}catch{fail('Invalid project backup JSON');}
 if(parsed?.format!=='sonicwave-project'||parsed.version!==1||!Array.isArray(parsed.assets)||parsed.assets.length>MAX_CLIPS)fail('Unsupported backup format');
 const state=validateBackupState(parsed.state),needed=new Set(state.tracks.flatMap(t=>t.clips.filter(c=>!c.midi).map(c=>c.src))),keys=new Map(),assets=new Map();let size=0;
 for(const asset of parsed.assets){if(!asset||!needed.has(asset.key)||keys.has(asset.key)||!text(asset.mime,120)||!/^[0-9a-f]{64}$/.test(asset.sha256))fail('Invalid or duplicate asset entry');const bytes=b64ToBytes(asset.bytes);size+=bytes.length;if(!bytes.length||size>MAX_BACKUP_BYTES||await sha256(bytes)!==asset.sha256)fail('Backup asset integrity check failed');const key='local:'+id();keys.set(asset.key,key);assets.set(key,new Blob([bytes],{type:asset.mime}));}
 if(keys.size!==needed.size)fail('Backup missing required media');
 for(const t of state.tracks)for(const c of t.clips)if(!c.midi)c.src=keys.get(c.src);
 state.name=(state.name.slice(0,89)+' (restored)').slice(0,100);
 return {state,assets};
}
