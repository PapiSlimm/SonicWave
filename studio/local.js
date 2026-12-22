import {blank,newTrack,id} from './model.js';
import {wavBytes} from './engine.js';
const DB='sonicwave-studio-l1002';
let connection;
async function db(){if(!connection)connection=new Promise((resolve,reject)=>{const request=indexedDB.open(DB,2);request.onupgradeneeded=()=>{for(const store of ['assets','projects','drafts'])if(!request.result.objectStoreNames.contains(store))request.result.createObjectStore(store);};request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});return connection;}
async function transact(store,mode,fn){const d=await db();return new Promise((resolve,reject)=>{const tx=d.transaction(store,mode);const req=fn(tx.objectStore(store));tx.oncomplete=()=>resolve(req.result);tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);});}
export const getAsset=key=>transact('assets','readonly',s=>s.get(key));
export const putAsset=(key,blob)=>transact('assets','readwrite',s=>s.put(blob,key));
export const getLocalProjects=()=>transact('projects','readonly',s=>s.getAll());
export const getDraft=key=>transact('drafts','readonly',s=>s.get(key));
export const putDraft=entry=>transact('drafts','readwrite',s=>s.put(entry,entry.id));
export const getDrafts=()=>transact('drafts','readonly',s=>s.getAll());
async function multi(stores,fn){const d=await db();return new Promise((resolve,reject)=>{const tx=d.transaction(stores,'readwrite');try{fn(tx);}catch(e){tx.abort();reject(e);}tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error||Error('Storage transaction aborted'));});}
export const putProject=entry=>multi(['projects','drafts'],tx=>{tx.objectStore('projects').put(entry,entry.id);tx.objectStore('drafts').delete(entry.id);});
export const restoreProject=(entry,assets)=>multi(['projects','assets'],tx=>{for(const [key,blob] of assets)tx.objectStore('assets').add(blob,key);tx.objectStore('projects').add(entry,entry.id);});

export const getProject=id=>transact('projects','readonly',s=>s.get(id));
export const deleteProject=id=>multi(['projects','drafts'],tx=>{tx.objectStore('projects').delete(id);tx.objectStore('drafts').delete(id);});
const SR=24000;
function noise(seed){let x=seed;return()=>{x=(x*1664525+1013904223)>>>0;return x/4294967296*2-1;};}
export function demoAudio(ctx,kind){
 // Original procedural demonstration, not sampled third-party material.
 const seconds=8,buffer=ctx.createBuffer(1,SR*seconds,SR),v=buffer.getChannelData(0);const rnd=noise(77+kind);const beat=60/120;const scale=[55,55,65.406,49,55,55,73.416,65.406];const chords=[[220,261.626,329.628],[196,246.942,293.665],[174.614,220,261.626],[196,246.942,293.665]];
 for(let i=0;i<v.length;i++){const t=i/SR,b=Math.floor(t/beat),p=t%beat;let value=0;
  if(kind===0){const kick=Math.sin(2*Math.PI*(52*p+70*(1-Math.exp(-p*22))/22))*Math.exp(-p*18)*.85;const sn=b%2===1?rnd()*Math.exp(-p*19)*.5:0;value=kick+sn;}
  if(kind===1){const q=t%(beat/2);value=rnd()*Math.exp(-q*40)*.17;}
  if(kind===2){const f=scale[Math.floor(b/2)%scale.length];value=(Math.sin(2*Math.PI*f*t)*.7+Math.sin(4*Math.PI*f*t)*.16)*Math.min(1,p*160)*Math.exp(-p*3)*.55;}
  if(kind===3){const a=chords[Math.floor(t/2)%chords.length],q=t%2;value=a.reduce((s,f)=>s+Math.sin(2*Math.PI*f*t)*.6+Math.sin(2*Math.PI*f*2.002*t)*.1,0)/3*Math.min(1,q*6,(2-q)*5)*.32;}
  v[i]=Math.max(-1,Math.min(1,value));
 }return buffer;
}
export async function createDemo(engine){
 const state=blank('Neon afterhours');state.masterGainDb=-6;
 const names=['Pulse drums','Silver hats','Sub bass','Atmosphere'];const gains=[-3,-7,-1,-6];
 for(let i=0;i<names.length;i++){const t=newTrack(names[i],i),key='demo:'+i;const b=demoAudio(engine.context(),i);engine.add(key,b);t.gainDb=gains[i];t.pan=i===1?.24:i===3?-.12:0;
 t.clips.push({id:id(),src:key,name:names[i],startTime:0,sourceOffsetSec:0,durationSec:8},{id:id(),src:key,name:names[i],startTime:8,sourceOffsetSec:0,durationSec:8});state.tracks.push(t);}
 return {id:'demo',name:state.name,state,updatedAt:Date.now()};
}
export async function loadLocalAudio(key,engine){
 if(key.startsWith('demo:')){const kind=Number(key.split(':')[1]);if(!Number.isInteger(kind)||kind<0||kind>3)throw Error('Bad demo source');return demoAudio(engine.context(),kind);}
 const blob=await getAsset(key);if(!blob)throw Error('Local audio asset missing');return engine.decode(blob);
}
