// Offline evidence consistency check. Not a signature verifier or release authority.
import {open,lstat,realpath,readFile} from 'node:fs/promises';
import {constants} from 'node:fs';
import {createHash} from 'node:crypto';
import {dirname,join,resolve,basename} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {expectedRelease,validateTarget} from './release-probe.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const MAX_ARTIFACT=32*1024*1024,MAX_JSON=1024*1024;
export const MANUAL_GATES=['hosted-ci-and-container','managed-restore-rollback','stripe-test-contract','minimax-test-contract','independent-security-review'];
export const PROBE_CHECKS=['release identity','four dependencies','liveness','anonymous denial','untrusted origin denial','studio headers'];
const sha=b=>createHash('sha256').update(b).digest('hex');
const need=(condition,message)=>{if(!condition)throw Error(message);};
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const label=v=>typeof v==='string'&&v.trim()===v&&v.length>0&&v.length<=200&&!/[\u0000-\u001f]/.test(v);
const num=(v,min,max)=>typeof v==='number'&&Number.isFinite(v)&&v>=min&&v<=max;
const integer=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const median=a=>{const s=[...a].sort((x,y)=>x-y),i=Math.floor(s.length/2);return s.length%2?s[i]:(s[i-1]+s[i])/2;};
const near=(a,b)=>num(a,0,750)&&Math.abs(a-b)<=.00101;
const iso=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
export async function releaseFingerprint(){
 const info=await expectedRelease();return {...info,bundleSha256:sha(await readFile(join(root,'dist/server.cjs')))};
}
function sameRelease(a,b){return object(a)&&Object.keys(b).every(k=>a[k]===b[k]);}
function checkTime(time,approved,now){need(iso(time)&&Date.parse(time)>=Date.parse(approved)&&Date.parse(time)<=now+60000,'missing, stale or future evidence timestamp');}
export function draft(release){
 return {schema:'sonicwave-certification-v1',release,policy:{approvedBy:'',approvedAt:'',stagingOrigin:'',devices:[
  {id:'windows-primary',os:'',browser:'',interface:'',driver:'',path:'acoustic-path',sampleRate:null,limits:{maxMedianMs:null,maxMarkerSpreadMs:null,maxRepeatSpreadMs:null,maxPlacementErrorMs:null,minPlaybackMinutes:null,maxUnderruns:null}},
  {id:'macos-primary',os:'',browser:'',interface:'',driver:'',path:'interface-loopback',sampleRate:null,limits:{maxMedianMs:null,maxMarkerSpreadMs:null,maxRepeatSpreadMs:null,maxPlacementErrorMs:null,minPlaybackMinutes:null,maxUnderruns:null}}
 ]},staging:null,hardware:[],manual:Object.fromEntries(MANUAL_GATES.map(x=>[x,null]))};
}
function validatePolicy(p,now){
 need(object(p)&&label(p.approvedBy)&&iso(p.approvedAt)&&Date.parse(p.approvedAt)<=now,'owner policy approval and timestamp required');
 need(typeof p.stagingOrigin==='string','exact approved staging origin required');
 const url=validateTarget(p.stagingOrigin,'authorized-staging-readonly');
 need(p.stagingOrigin===url.origin,'use the exact canonical HTTPS staging origin without a trailing slash');
 need(Array.isArray(p.devices)&&p.devices.length>=2&&p.devices.length<=12,'approve 2–12 physical device configurations');
 const ids=new Set(),platforms=new Set();
 for(const d of p.devices){
  need(object(d)&&[d.id,d.os,d.browser,d.interface,d.driver].every(label)&&/^[a-z0-9-]{1,48}$/.test(d.id)&&!ids.has(d.id),'unique device IDs and complete hardware metadata required');
  ids.add(d.id);let platform=/^windows\b/i.test(d.os)?'windows':/^macos\b/i.test(d.os)?'macos':null;
  need(platform,'record Windows or macOS with version');platforms.add(platform);
  need(['interface-loopback','acoustic-path'].includes(d.path)&&integer(d.sampleRate,8000,192000),'approve path and rate per device');
  const l=d.limits;need(object(l)&&num(l.maxMedianMs,.001,750)&&num(l.maxMarkerSpreadMs,0,10)&&num(l.maxRepeatSpreadMs,0,750)&&num(l.maxPlacementErrorMs,0,1000)&&num(l.minPlaybackMinutes,1,240)&&integer(l.maxUnderruns,0,10000),'approve numeric acceptance limits per device');
 }
 need(platforms.size===2,'Windows and macOS physical configurations required for this certification plan');
 return url;
}
export function validateDiagnostic(r,d,release,approved,now){
 need(object(r)&&r.schema==='sonicwave-audio-diagnostic-v1'&&r.appVersion===release.version&&r.measurement==='audio-context-loopback','wrong diagnostic schema, type or app version');
 checkTime(r.recordedAt,approved,now);
 need(r.path===d.path&&r.sampleRate===d.sampleRate,'diagnostic path/sample rate differs from approved configuration');
 const frames=Math.ceil(r.sampleRate*6.25),maxFrames=Math.floor(r.sampleRate*.75);
 need(r.captureSeconds===frames/r.sampleRate&&r.searchWindowMs===maxFrames/r.sampleRate*1000,'invalid diagnostic window');
 need(r.expectedMarkers===6&&r.detectedMarkers===6&&r.status==='measured'&&Array.isArray(r.flags)&&r.flags.length===0&&r.clippedFrames===0&&r.microphoneAudioStored===false,'diagnostic must be measured, unclipped, six markers and no flags');
 need(object(r.capture)&&r.capture.receivedFrames===frames&&['missingFrames','invalidFrames','gapFrames'].every(k=>r.capture[k]===0),'incomplete capture');
 need(object(r.inputSettings)&&['echoCancellation','noiseSuppression','autoGainControl'].every(k=>r.inputSettings[k]===false||r.inputSettings[k]===null),'input processing active or settings missing');
 need(Array.isArray(r.readings)&&r.readings.length===6,'six marker readings required');
 const delays=r.readings.map((m,i)=>{
  need(object(m)&&m.marker===i+1&&m.status==='detected'&&integer(m.delayFrames,0,maxFrames)&&num(m.correlation,.6,1)&&num(m.alternateCorrelation,0,1)&&['normal','inverted'].includes(m.polarity),'invalid marker reading');
  const ms=m.delayFrames/r.sampleRate*1000;need(near(m.delayMs,ms),'marker delay mismatch');return ms;
 });
 const med=median(delays),spread=Math.max(...delays)-Math.min(...delays),mad=median(delays.map(x=>Math.abs(x-med))),e=r.estimate;
 need(object(e)&&near(e.medianMs,med)&&near(e.minMs,Math.min(...delays))&&near(e.maxMs,Math.max(...delays))&&near(e.spreadMs,spread)&&near(e.medianAbsoluteDeviationMs,mad),'recomputed marker statistics differ');
 need(med<=d.limits.maxMedianMs&&spread<=d.limits.maxMarkerSpreadMs,'diagnostic exceeds approved latency or marker spread');
 return {recordedAt:r.recordedAt,medianMs:med};
}
async function boundedRead(path,max){
 const s=await lstat(path);need(s.isFile()&&!s.isSymbolicLink()&&s.size<=max,'artifact must be a bounded regular file, not a symlink');
 const handle=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW||0));
 try{
  const st=await handle.stat();need(st.isFile()&&st.size<=max,'artifact too large or not regular');
  const buffer=Buffer.alloc(st.size+1);let pos=0;
  while(pos<buffer.length){const r=await handle.read(buffer,pos,buffer.length-pos,pos);if(!r.bytesRead)break;pos+=r.bytesRead;}
  need(pos===st.size,'artifact changed while reading');return buffer.subarray(0,pos);
 }finally{await handle.close();}
}
const decodeJson=b=>JSON.parse(b.toString('utf8').replace(/^\uFEFF/,''));
export async function readJson(path){return decodeJson(await boundedRead(path,MAX_JSON));}
function makeLoader(directory){
 const used=new Set(),digests=new Set();
 return async(ref,json=false)=>{
  need(object(ref)&&typeof ref.file==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(ref.file)&&ref.file!=='.'&&ref.file!=='..'&&typeof ref.sha256==='string'&&/^[0-9a-f]{64}$/.test(ref.sha256),'artifact reference requires a simple filename and lowercase SHA-256');
  need(!used.has(ref.file)&&!digests.has(ref.sha256),'duplicate/replayed evidence file');
  const data=await boundedRead(join(directory,ref.file),json?MAX_JSON:MAX_ARTIFACT);
  need(data.length>0&&sha(data)===ref.sha256,'artifact hash mismatch or empty file');
  used.add(ref.file);digests.add(ref.sha256);
  return json?decodeJson(data):undefined;
 };
}
function reviewAttestation(x,approved,now){
 need(object(x)&&x.result==='pass'&&label(x.reviewer)&&label(x.method),'human reviewer, affirmative result and method required');
 checkTime(x.reviewedAt,approved,now);
}
export async function reviewEvidence(manifest,directory,release,{now=Date.now()}={}){
 const gates=[],add=(gate,status,detail)=>gates.push({gate,status,detail});
 const load=makeLoader(await realpath(directory));
 const decision=()=>({schema:'sonicwave-certification-review-v1',release,gates,status:gates.every(g=>g.status==='evidence-consistent')?'evidence-complete-review-required':'not-ready',productionApproved:false,limitations:'Checks file integrity, selected numerical consistency, and declared review records only. Does not authenticate people, prove hardware origin, independently verify attached manual evidence, or authorize deployment.'});
 if(!object(manifest)||manifest.schema!=='sonicwave-certification-v1'||!sameRelease(manifest.release,release)){add('release-identity','blocked','Manifest is missing or belongs to another build');return decision();}
 let target;
 try{target=validatePolicy(manifest.policy,now);add('approved-policy','evidence-consistent','Declared owner policy and thresholds recorded; approval identity is not authenticated');}
 catch(e){add('approved-policy','blocked',e.message);return decision();}
 const p=manifest.policy;
 async function gate(name,run){try{add(name,'evidence-consistent',await run());}catch(e){add(name,'blocked',e.code==='ENOENT'?'Referenced evidence file not found':e.message);}}
 await gate('read-only-staging-probe',async()=>{
  const x=await load(manifest.staging,true);
  need(x.schema==='sonicwave-staging-probe-v1'&&x.origin===target.origin&&sameRelease(x.release,release),'wrong origin, schema or release fingerprint');
  checkTime(x.recordedAt,p.approvedAt,now);
  need(x.result?.status==='passed'&&x.result.version===release.version&&x.result.migrationDigest===release.migrationDigest&&JSON.stringify(x.result.checks)===JSON.stringify(PROBE_CHECKS),'incomplete staging probe result');
  return 'Probe record structurally consistent with approved origin and candidate; not independent authentication of the remote image';
 });
 const hardware=Array.isArray(manifest.hardware)?manifest.hardware:[];
 for(const d of p.devices)await gate('physical-'+d.id,async()=>{
  const matches=hardware.filter(x=>x?.id===d.id);need(matches.length===1,'one hardware evidence record required');
  const h=matches[0];reviewAttestation(h,p.approvedAt,now);
  need(h.physicalDevice===true&&h.path===d.path&&h.sampleRate===d.sampleRate,'reviewer must attest actual physical device and matching configuration');
  need(Array.isArray(h.diagnostics)&&h.diagnostics.length===3,'three distinct diagnostic exports required');
  const rr=[];for(const ref of h.diagnostics)rr.push(validateDiagnostic(await load(ref,true),d,release,p.approvedAt,now));
  need(new Set(rr.map(r=>r.recordedAt)).size===3,'diagnostic timestamps must be distinct');
  need(rr.every(r=>Date.parse(r.recordedAt)<=Date.parse(h.reviewedAt)),'hardware review predates diagnostic evidence');
  const med=rr.map(r=>r.medianMs);need(Math.max(...med)-Math.min(...med)<=d.limits.maxRepeatSpreadMs,'repeat latency spread exceeds policy');
  need(object(h.placement)&&num(h.placement.maxAbsoluteErrorMs,0,d.limits.maxPlacementErrorMs)&&integer(h.placement.takeCount,3,1000),'three or more independent recorded placement checks required');
  await load(h.placement.artifact);
  need(Array.isArray(h.playback)&&h.playback.length===4,'four playback workloads required');
  for(const [i,n] of [1,4,8,16].entries()){
   const t=h.playback[i];need(object(t)&&t.tracks===n&&num(t.minutes,d.limits.minPlaybackMinutes,1440)&&integer(t.underruns,0,d.limits.maxUnderruns)&&label(t.instrumentation)&&t.deviceInstrumented===true,'missing instrumented workload or duration/underrun limit exceeded');
   await load(t.artifact);
  }
  return 'Three diagnostic metrics sets, independent placement and four device-instrumented playback records checked; human evidence review still required';
 });
 for(const name of MANUAL_GATES)await gate(name,async()=>{
  const x=manifest.manual?.[name];reviewAttestation(x,p.approvedAt,now);await load(x.artifact);return 'Declared reviewer and hashed supporting artifact present; contents require human review';
 });
 return decision();
}
async function main(){
 try{
  const release=await releaseFingerprint();
  if(process.argv[2]==='--init'&&process.argv.length===3){console.log(JSON.stringify(draft(release),null,2));return;}
  if(process.argv.length!==3)throw Error('Usage: node scripts/certification-review.mjs --init | <manifest.json>');
  const file=resolve(process.argv[2]),manifest=await readJson(file);
  const result=await reviewEvidence(manifest,dirname(file),release);
  console.log(JSON.stringify(result,null,2));process.exitCode=result.status==='not-ready'?2:0;
 }catch(e){console.error('Certification review failed:',e.message);process.exitCode=1;}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)await main();
