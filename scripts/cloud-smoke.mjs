// Opt-in, destructive-to-test-data smoke gate. ONLY run against an isolated,
// disposable SonicWave stack (own Postgres + Redis + private test bucket).
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {defaultEffects} from "../studio/dsp.js";
import {midiWav} from '../studio/synth.js';
const input=process.env.SONICWAVE_CLOUD_TEST_URL;
if(!input||process.env.SONICWAVE_CLOUD_TEST_CONFIRM!=='disposable')throw Error('Set SONICWAVE_CLOUD_TEST_URL and SONICWAVE_CLOUD_TEST_CONFIRM=disposable; never point at production');
const base=new URL(input);
if(!['http:','https:'].includes(base.protocol)||base.username||base.password)throw Error('Invalid disposable stack URL');
if(!['localhost','127.0.0.1','[::1]'].includes(base.hostname)&&process.env.SONICWAVE_ALLOW_REMOTE_TEST!=='disposable-staging')throw Error('Remote test requires explicit SONICWAVE_ALLOW_REMOTE_TEST=disposable-staging');
const req=async(path,{method='GET',token,json,body,headers={}}={})=>fetch(new URL(path,base),{method,headers:{...headers,...(token?{Authorization:'Bearer '+token}:{}),...(json!==undefined?{'Content-Type':'application/json'}:{})},body:json!==undefined?JSON.stringify(json):body,signal:AbortSignal.timeout(30000)});
const expect=async(path,options,status)=>{const r=await req(path,options);assert.equal(r.status,status,path+' returned unexpected status');return r;};
let owner,pid;
try{
 const health=await (await expect('/health/ready',{},200)).json();assert.deepEqual(health.checks,{database:'ok',redis:'ok',storage:'ok',worker:'ok'});
 const register=async()=>{const email='sw-smoke-'+randomUUID()+'@example.test';const r=await expect('/api/auth/register',{method:'POST',json:{email,password:randomUUID()+'-test'}},201);return {...await r.json(),email};};
 owner=await register();const editor=await register(),third=await register();
 const project=await (await expect('/api/projects',{method:'POST',token:owner.token,json:{name:'Disposable MIDI & audio smoke'}},201)).json();pid=project.id;const path='/api/projects/'+encodeURIComponent(pid);
 const midi={instrument:'pluck',bpm:120,steps:16,notes:[{pitch:60,step:0,length:4,velocity:100}]};
 const wav=midiWav(midi);
 const upload=await (await expect('/api/upload',{method:'POST',token:owner.token,headers:{'Content-Type':'audio/wav','X-Project-Id':pid,'X-File-Name':'test.wav'},body:wav},200)).json();
 const media=path+'/media/'+upload.objectName.slice(8)+'/content';
 const bytes=new Uint8Array(await (await expect(media,{token:owner.token},200)).arrayBuffer());assert.deepEqual(bytes,wav);
 await expect(media,{token:third.token},404);
 const effects=defaultEffects();Object.assign(effects.delay,{enabled:true,timeMs:125,feedback:.4,mix:.25});const masterEffects=defaultEffects(true);masterEffects.limiter.ceilingDb=-6;
 const state={name:'Disposable MIDI & audio DSP smoke',bpm:120,masterGainDb:-6,masterEffects,sampleRate:48000,tracks:[{id:'t1',gainDb:0,pan:0,effects,automation:{gainDb:[{time:0,value:-12},{time:2,value:0}]},clips:[{id:'a',src:upload.objectName,startTime:0,durationSec:2}]},{id:'t2',gainDb:-6,pan:0,clips:[{id:'m',src:'midi:'+randomUUID(),midi,startTime:.25,durationSec:2}]}]};
 await expect(path,{method:'PATCH',token:owner.token,json:{expectedVersion:0,op:{type:'STUDIO_SAVE',nextState:state}}},200);
 await expect(path+'/collaborators',{method:'POST',token:owner.token,json:{email:editor.email}},201);
 await expect(media,{token:editor.token},200);
 await expect('/api/jobs/render',{method:'POST',token:owner.token,json:{projectId:pid,expectedVersion:0}},409);
 const queued=await (await expect('/api/jobs/render',{method:'POST',token:owner.token,json:{projectId:pid,expectedVersion:1}},202)).json();
 await expect('/api/jobs/'+queued.jobId,{token:third.token},403);
 let completed;
 for(let i=0;i<60;i++){const poll=await (await expect('/api/jobs/'+queued.jobId,{token:owner.token},200)).json();if(poll.state==='failed')throw Error('Disposable render job failed');if(poll.state==='completed'){completed=poll;break;}await new Promise(r=>setTimeout(r,3000));}
 assert.ok(completed?.result?.url,'render did not complete');
 const quality=completed.result.quality;assert.equal(quality?.method,'ffmpeg-ebur128-pcm');assert.ok(Number.isFinite(quality.integratedLufs));assert.ok(Number.isFinite(quality.samplePeakDbfs)&&quality.samplePeakDbfs<=-5.9);assert.ok(Number.isFinite(quality.truePeakDbtp));
 const result=await fetch(completed.result.url,{signal:AbortSignal.timeout(30000)});assert.equal(result.status,200);
 const out=Buffer.from(await result.arrayBuffer());assert.equal(out.toString('ascii',0,4),'RIFF');assert.equal(out.toString('ascii',8,12),'WAVE');assert.ok(out.length>100000);
 let dataStart=-1,dataSize=0;for(let p=12;p+8<=out.length;){const length=out.readUInt32LE(p+4);if(out.toString('ascii',p,p+4)==='data'){dataStart=p+8;dataSize=length;break;}p+=8+length+(length%2);}
 assert.ok(dataStart>=0&&dataStart+dataSize<=out.length);assert.ok(Math.abs(dataSize/6/48000-6.25)<.05,'expected DSP effect tail');let peak=0,tail=0;for(let i=0;i<dataSize;i+=6){const x=Math.abs(out.readIntLE(dataStart+i,3))/8388608;peak=Math.max(peak,x);if(i/6>2.25*48000)tail+=x;}assert.ok(peak>0&&peak<=10**(-6/20)+.00001);assert.ok(tail>0,'expected non-silent DSP tail');
 await expect(path+'/collaborators/'+editor.user.id,{method:'DELETE',token:owner.token},200);
 await expect(media,{token:editor.token},404);
 console.log('PASS: readiness, JWT, storage upload/download, private media, editor grants, MIDI+audio+DSP save, Redis job, actual processed WAV artifact and loudness analysis, job ownership, revocation');
}finally{
 if(owner&&pid){try{await expect('/api/projects/'+encodeURIComponent(pid),{method:'DELETE',token:owner.token},200);}catch{console.warn('Disposable project cleanup failed; destroy disposable test stack');}}
}
