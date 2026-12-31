import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {draft,reviewEvidence,validateDiagnostic,MANUAL_GATES,PROBE_CHECKS,readJson} from '../scripts/certification-review.mjs';
import {makeDiagnosticSignal,analyzeLoopback} from '../studio/audio-diagnostic.js';
const release={service:'SonicWave API',version:'1.1.0',migrationDigest:'a'.repeat(64),bundleSha256:'b'.repeat(64)};
const approvedAt='2026-12-21T00:00:00.000Z',now=Date.parse('2026-12-22T19:00:00.000Z'),reviewedAt='2026-12-22T18:00:00.000Z';
const digest=b=>createHash('sha256').update(b).digest('hex');
const policy=()=>({approvedBy:'Fixture owner',approvedAt,stagingOrigin:'https://sonicwave-staging.example.test',devices:['windows','macos'].map((id,i)=>({id,os:i?'macOS fixture':'Windows fixture',browser:'Browser fixture',interface:'Interface fixture',driver:'Driver fixture',path:'interface-loopback',sampleRate:8000,limits:{maxMedianMs:100,maxMarkerSpreadMs:5,maxRepeatSpreadMs:5,maxPlacementErrorMs:15,minPlaybackMinutes:10,maxUnderruns:0}}))});
const attestation=()=>({result:'pass',reviewer:'Fixture reviewer',method:'Synthetic fixture — never actual hardware evidence',reviewedAt});
function report(i=0){
 const rate=8000,{plan,samples}=makeDiagnosticSignal(rate),delayed=new Float32Array(plan.frames);
 delayed.set(samples.subarray(0,plan.frames-640),640);
 const data=analyzeLoopback(delayed,rate,{receivedFrames:plan.frames,missingFrames:0,invalidFrames:0,gapFrames:0});
 return {...data,path:'interface-loopback',recordedAt:new Date(Date.parse('2026-12-22T12:00:00.000Z')+i*1000).toISOString(),reportedBaseLatencyMs:null,reportedOutputLatencyMs:null,inputSettings:{echoCancellation:false,noiseSuppression:false,autoGainControl:false},microphoneAudioStored:false};
}
async function fixture(t,complete=true){
 const dir=await mkdtemp(join(tmpdir(),'sw-cert-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const put=async(file,data)=>{const bytes=Buffer.from(typeof data==='string'?data:JSON.stringify(data));await writeFile(join(dir,file),bytes);return {file,sha256:digest(bytes)};};
 const m=draft(release);
 if(!complete)return {dir,m,put};
 m.policy=policy();
 m.staging=await put('probe.json',{schema:'sonicwave-staging-probe-v1',origin:m.policy.stagingOrigin,release,recordedAt:reviewedAt,result:{status:'passed',version:release.version,migrationDigest:release.migrationDigest,checks:PROBE_CHECKS}});
 for(const [i,d] of m.policy.devices.entries()){
  const diagnostics=[];for(let j=0;j<3;j++)diagnostics.push(await put(d.id+'-diag-'+j+'.json',report(i*3+j)));
  const playback=[];for(const tracks of [1,4,8,16])playback.push({tracks,minutes:10,underruns:0,deviceInstrumented:true,instrumentation:'Fixture only',artifact:await put(d.id+'-play-'+tracks+'.txt',d.id+' synthetic playback '+tracks)});
  m.hardware.push({...attestation(),id:d.id,physicalDevice:true,path:d.path,sampleRate:d.sampleRate,diagnostics,placement:{maxAbsoluteErrorMs:4,takeCount:3,artifact:await put(d.id+'-placement.txt',d.id+' synthetic placement')},playback});
 }
 for(const name of MANUAL_GATES)m.manual[name]={...attestation(),artifact:await put(name+'.txt','synthetic '+name)};
 return {dir,m,put};
}
const review=(m,dir)=>reviewEvidence(m,dir,release,{now});
const blocked=(r,g)=>assert.equal(r.gates.find(x=>x.gate===g)?.status,'blocked');
test('draft fails closed; version or bundle mismatch also blocks',async t=>{
 const {dir,m}=await fixture(t,false);let r=await review(m,dir);assert.equal(r.status,'not-ready');assert.equal(r.productionApproved,false);blocked(r,'approved-policy');
 m.release={...release,bundleSha256:'c'.repeat(64)};r=await review(m,dir);blocked(r,'release-identity');
});
test('complete SYNTHETIC fixture is evidence-consistent only, never approved',async t=>{
 const {dir,m}=await fixture(t);const r=await review(m,dir);assert.equal(r.status,'evidence-complete-review-required');assert.equal(r.productionApproved,false);assert.equal(r.gates.length,9);assert.ok(r.gates.every(g=>g.status==='evidence-consistent'));
});
test('unapproved origin, invalid thresholds, missing macOS or absent owner block policy',async t=>{
 const {dir,m}=await fixture(t,false);
 for(const change of [p=>p.stagingOrigin='http://example.test',p=>p.stagingOrigin='https://user:pass@example.test',p=>p.devices[0].limits.minPlaybackMinutes=null,p=>p.devices.pop(),p=>p.approvedAt='2026-12-30T00:00:00.000Z',p=>p.approvedBy='']){
  m.policy=policy();change(m.policy);blocked(await review(m,dir),'approved-policy');
 }
});
test('wrong staging origin, missing checks, stale evidence and wrong candidate block',async t=>{
 const {dir,m,put}=await fixture(t);
 const valid={schema:'sonicwave-staging-probe-v1',origin:m.policy.stagingOrigin,release,recordedAt:reviewedAt,result:{status:'passed',version:release.version,migrationDigest:release.migrationDigest,checks:PROBE_CHECKS}};
 for(const [i,v] of [{...valid,origin:'https://elsewhere.test'},{...valid,result:{...valid.result,checks:[]}},{...valid,recordedAt:'2026-12-20T12:00:00.000Z'},{...valid,release:{...release,version:'1.0.9'}}].entries()){
  m.staging=await put('invalid-probe-'+i+'.json',v);blocked(await review(m,dir),'read-only-staging-probe');
 }
});
test('actual analyzer output passes recomputation and bad reports fail',()=>{
 const d=policy().devices[0],r=report();
 assert.equal(validateDiagnostic(r,d,release,approvedAt,now).medianMs,80);
 for(const change of [x=>x.appVersion='1.0.9',x=>x.capture.receivedFrames--,x=>x.estimate.medianMs=10,x=>x.readings[0].delayMs=10,x=>x.flags.push('test'),x=>x.inputSettings.echoCancellation=true,x=>x.status='partial',x=>x.recordedAt='2026-12-20T00:00:00.000Z',x=>x.path='acoustic-path']){
  const copy=structuredClone(r);change(copy);assert.throws(()=>validateDiagnostic(copy,d,release,approvedAt,now));
 }
 assert.throws(()=>validateDiagnostic(r,{...d,limits:{...d.limits,maxMedianMs:70}},release,approvedAt,now));
});
test('replayed report and duplicate timestamps block hardware',async t=>{
 const {dir,m,put}=await fixture(t);
 const orig=m.hardware[0].diagnostics[1];m.hardware[0].diagnostics[1]=m.hardware[0].diagnostics[0];blocked(await review(m,dir),'physical-windows');
 m.hardware[0].diagnostics[1]=orig;
 m.hardware[0].diagnostics[1]=await put('same-time.json',{...report(0),reportedBaseLatencyMs:10});
 blocked(await review(m,dir),'physical-windows');
});
test('placement limit, uninstrumented playback, incomplete workloads and underruns block',async t=>{
 const {dir,m}=await fixture(t);
 const original=structuredClone(m.hardware[0]);
 for(const change of [h=>h.placement.maxAbsoluteErrorMs=20,h=>h.placement.takeCount=1,h=>h.playback[0].deviceInstrumented=false,h=>h.playback.pop(),h=>h.playback[1].underruns=1,h=>h.playback[3].minutes=1,h=>h.physicalDevice=false]){
  m.hardware[0]=structuredClone(original);change(m.hardware[0]);blocked(await review(m,dir),'physical-windows');
 }
});
test('tampering, traversal, missing artifact, symlink and reused artifact all rejected',async t=>{
 const {dir,m,put}=await fixture(t);const name=MANUAL_GATES[0],orig=structuredClone(m.manual[name]);
 await writeFile(join(dir,orig.artifact.file),'changed');
 blocked(await review(m,dir),name);
 m.manual[name].artifact={...orig.artifact,file:'../secret.txt'};blocked(await review(m,dir),name);
 m.manual[name].artifact={...orig.artifact,file:'missing.txt'};blocked(await review(m,dir),name);
 const safe=await put('safe.txt','test safe content');
 let linked=true;try{await symlink(join(dir,safe.file),join(dir,'link.txt'))}catch(e){if(e.code!=='EPERM'&&e.code!=='EACCES')throw e;linked=false}/* Windows without Developer Mode cannot create symlinks */
 if(linked){m.manual[name].artifact={...safe,file:'link.txt'};blocked(await review(m,dir),name)}
 m.manual[name].artifact=m.hardware[0].placement.artifact;blocked(await review(m,dir),name);
});
test('missing, failed or unreviewed manual gates never become approved',async t=>{
 const {dir,m}=await fixture(t);const name=MANUAL_GATES[1];m.manual[name]=null;blocked(await review(m,dir),name);
 m.manual[name]={...attestation(),result:'fail'};blocked(await review(m,dir),name);
 const r=await review(m,dir);assert.equal(r.status,'not-ready');assert.equal(r.productionApproved,false);
});

test('UTF-8 BOM from Windows PowerShell is supported; review must follow diagnostics',async t=>{
 const {dir,m,put}=await fixture(t);
 const path=join(dir,'windows-powershell.json');
 await writeFile(path,'\uFEFF'+JSON.stringify(m));assert.deepEqual(await readJson(path),m);
 m.hardware[0].reviewedAt='2026-12-22T11:00:00.000Z';
 blocked(await review(m,dir),'physical-windows');
});
