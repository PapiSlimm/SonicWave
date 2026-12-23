// Native disposable-only concurrent render and storage-copy/recovery drill.
// No external providers, no real credentials. All files remain in a temporary
// acceptance directory and the enclosing native harness removes both clusters.
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {mkdir,writeFile,readFile,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {S3Client,ListObjectsV2Command,GetObjectCommand,PutObjectCommand,CreateBucketCommand} from '@aws-sdk/client-s3';
import pg from 'pg';
import Stripe from 'stripe';
import {midiWav} from '../studio/synth.js';
import {defaultEffects} from '../studio/dsp.js';

const mode=process.argv[2]||'seed';
const dir=process.env.SONICWAVE_RECOVERY_DIR;
const base=new URL(process.env.SONICWAVE_CLOUD_TEST_URL||'http://invalid');
const endpoint=new URL(process.env.AWS_ENDPOINT_URL||'http://invalid');
const dbUrl=new URL(process.env.DATABASE_URL||'postgres://invalid');
const loop=x=>x.hostname==='127.0.0.1';
if(process.env.SONICWAVE_CLOUD_TEST_CONFIRM!=='disposable'||process.env.SONICWAVE_RECOVERY_CONFIRM!=='native-disposable'||!dir||!loop(base)||!loop(endpoint)||!loop(dbUrl)||base.protocol!=='http:'||endpoint.protocol!=='http:'||process.env.AWS_ACCESS_KEY_ID!=='S3RVER'||process.env.AWS_SECRET_ACCESS_KEY!=='S3RVER'||!['sonicwave-acceptance','sonicwave-acceptance-restored'].includes(process.env.STORAGE_BUCKET))throw Error('Run only inside native disposable acceptance harness');
const bucket=process.env.STORAGE_BUCKET;
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const s3=new S3Client({region:'us-east-1',endpoint:endpoint.href,forcePathStyle:true,credentials:{accessKeyId:'S3RVER',secretAccessKey:'S3RVER'},maxAttempts:2});
const request=async(path,{method='GET',token,json,body,headers={}}={},status=200)=>{
 const r=await fetch(new URL(path,base),{method,headers:{...headers,...(token?{Authorization:'Bearer '+token}:{}),...(json!==undefined?{'Content-Type':'application/json'}:{})},body:json!==undefined?JSON.stringify(json):body,signal:AbortSignal.timeout(20000)});
 assert.equal(r.status,status,path+' unexpected status');return r;
};
const getJson=async(...args)=>(await request(...args)).json();
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const file=join(dir,'fixture.json'),manifestPath=join(dir,'manifest.json');
async function dbCheck(fixture){
 const conn=new pg.Client({connectionString:dbUrl.href});await conn.connect();
 try{
  const row=(await conn.query('SELECT plan FROM entitlements WHERE user_id=$1',[fixture.owner.user.id])).rows[0];assert.equal(row.plan,'STARTER');
  const events=(await conn.query('SELECT count(*)::int AS n FROM processed_webhooks WHERE event_id=ANY($1)',[fixture.events])).rows[0];assert.equal(events.n,2);
  const receipts=(await conn.query("SELECT count(*)::int AS n FROM render_jobs WHERE id=ANY($1) AND status='completed' AND project_version=1",[fixture.projects.map(p=>p.jobId)])).rows[0];assert.equal(receipts.n,fixture.projects.length);
  const migrations=(await conn.query("SELECT count(*)::int AS n FROM schema_migrations")).rows[0];assert.equal(migrations.n,(await readdir(new URL('../migrations/',import.meta.url))).filter(f=>f.endsWith('.sql')).length);
 }finally{await conn.end();}
}
async function seed(){
 await mkdir(dir,{recursive:true,mode:0o700});
 const health=await getJson('/health/ready');assert.deepEqual(health.checks,{database:'ok',redis:'ok',storage:'ok',worker:'ok'});
 const register=async()=>{const email='sw-recovery-'+randomUUID()+'@example.test',password=randomUUID()+'-test';return {...await getJson('/api/auth/register',{method:'POST',json:{email,password}},201),email,password};};
 const owner=await register(),outsider=await register();
 // Local Stripe SDK signature verification: no Stripe HTTP calls. Exact configured
 // test price, duplicate delivery ignored and invalid signature rejected.
 const secret=process.env.STRIPE_WEBHOOK_SECRET,price=process.env.STRIPE_PRICE_SW_STARTER_MONTHLY;
 assert.ok(secret?.startsWith('whsec_disposable_')&&price?.startsWith('price_disposable_'));
 const stripe=new Stripe('sk_test_disposable_fixture'),customer='cus_disposable_'+randomUUID(),events=['evt_'+randomUUID(),'evt_'+randomUUID()];
 const signed=async(event)=>{const body=JSON.stringify(event),signature=stripe.webhooks.generateTestHeaderString({payload:body,secret});
 return request('/api/webhooks/stripe',{method:'POST',body,headers:{'Content-Type':'application/json','Stripe-Signature':signature}},200);};
 const checkout={id:events[0],type:'checkout.session.completed',data:{object:{customer,client_reference_id:owner.user.id}}};
 await request('/api/webhooks/stripe',{method:'POST',body:JSON.stringify(checkout),headers:{'Content-Type':'application/json','Stripe-Signature':'invalid'}},400);
 await signed(checkout);
 const subscription={id:events[1],type:'customer.subscription.created',data:{object:{id:'sub_disposable_'+randomUUID(),customer,status:'active',items:{data:[{price:{id:price}}]}}}};
 await signed(subscription);await signed(subscription);
 const midi={instrument:'pad',bpm:120,steps:64,notes:[{pitch:55,step:0,length:16,velocity:90},{pitch:60,step:16,length:16,velocity:88}]};
 const wav=midiWav(midi),projects=[];
 for(let i=0;i<3;i++){
  const p=await getJson('/api/projects',{method:'POST',token:owner.token,json:{name:'Recovery fixture '+i}},201);
  const upload=await getJson('/api/upload',{method:'POST',token:owner.token,headers:{'Content-Type':'audio/wav','X-Project-Id':p.id,'X-File-Name':'fixture.wav'},body:wav},200);
  const effects=defaultEffects();effects.delay.enabled=true;effects.reverb.enabled=true;
  const state={name:'Recovery fixture '+i,bpm:120,sampleRate:48000,masterEffects:defaultEffects(true),tracks:[{id:'t'+i,effects,clips:[{id:'a'+i,src:upload.objectName,startTime:0,durationSec:8}]}]};
  await request('/api/projects/'+p.id,{method:'PATCH',token:owner.token,json:{expectedVersion:0,op:{type:'STUDIO_SAVE',nextState:state}}},200);
  projects.push({id:p.id,source:upload.objectName,sourceHash:hash(wav)});
 }
 const queue=(p)=>getJson('/api/jobs/render',{method:'POST',token:owner.token,json:{projectId:p.id,expectedVersion:1}},202);
 // Submit independent real renders plus simultaneous duplicates of first version.
 const queued=await Promise.all([queue(projects[0]),queue(projects[0]),queue(projects[0]),queue(projects[1]),queue(projects[2])]);
 assert.equal(new Set(queued.slice(0,3).map(x=>x.jobId)).size,1);
 [queued[0],queued[3],queued[4]].forEach((q,i)=>projects[i].jobId=q.jobId);assert.equal(new Set(projects.map(p=>p.jobId)).size,3);
 const begin=Date.now();
 let pending=projects.slice();
 for(let i=0;i<8&&pending.length;i++){
  await wait(1800);
  const results=await Promise.all(pending.map(p=>getJson('/api/jobs/'+p.jobId,{token:owner.token})));
  const next=[];for(let j=0;j<pending.length;j++){
   const r=results[j],p=pending[j];assert.notEqual(r.state,'failed');
   if(r.state==='completed'){assert.ok(Number.isFinite(r.result.quality.integratedLufs));const wav=Buffer.from(await (await fetch(r.result.url,{signal:AbortSignal.timeout(20000)})).arrayBuffer());assert.equal(wav.toString('ascii',0,4),'RIFF');p.outputKey=r.result.key;p.outputHash=hash(wav);}
   else next.push(p);
  }pending=next;
 }
 assert.equal(pending.length,0,'Concurrent renders did not finish in test window');
 await request('/api/jobs/'+projects[0].jobId,{token:outsider.token},403);
 const fixture={owner,outsider,events,projects};await dbCheck(fixture);
 await writeFile(file,JSON.stringify(fixture),{mode:0o600});
 console.log('PASS: 3 real concurrent renders from 5 requests (active duplicate collapse), durable receipts, signed Stripe webhook/duplicate/invalid signature; observed batch polling '+(Date.now()-begin)+' ms');
}
async function snapshot(){
 const result=await s3.send(new ListObjectsV2Command({Bucket:bucket,MaxKeys:100}));assert.ok(!result.IsTruncated);
 const entries=[];let total=0;
 for(const [i,item] of (result.Contents||[]).entries()){
  assert.ok(item.Key&&Number(item.Size)<=32*1024**2);const object=await s3.send(new GetObjectCommand({Bucket:bucket,Key:item.Key}));const bytes=Buffer.from(await object.Body.transformToByteArray());total+=bytes.length;assert.ok(total<=128*1024**2);
  const name='object-'+i+'.bin';await writeFile(join(dir,name),bytes,{mode:0o600});entries.push({key:item.Key,name,sha:hash(bytes),bytes:bytes.length});
 }
 assert.ok(entries.length>=6);await writeFile(manifestPath,JSON.stringify(entries),{mode:0o600});console.log('PASS: bounded disposable bucket snapshot '+entries.length+' objects, '+total+' bytes, SHA-256 manifest');
}
async function restoreStorage(){
 assert.equal(bucket,'sonicwave-acceptance-restored');
 const entries=JSON.parse(await readFile(manifestPath,'utf8'));try{await s3.send(new CreateBucketCommand({Bucket:bucket}));}catch(e){if(e.name!=='BucketAlreadyOwnedByYou'&&e.name!=='BucketAlreadyExists')throw e;}
 for(const item of entries){const bytes=await readFile(join(dir,item.name));assert.equal(hash(bytes),item.sha);await s3.send(new PutObjectCommand({Bucket:bucket,Key:item.key,Body:bytes,ContentType:'audio/wav'}));const copied=await s3.send(new GetObjectCommand({Bucket:bucket,Key:item.key}));assert.equal(hash(Buffer.from(await copied.Body.transformToByteArray())),item.sha);}
 console.log('PASS: restored and re-read all '+entries.length+' objects from a separate storage directory/bucket');
}
// Read-only comparison of original fixture data across actual release binaries.
async function verifyUpgrade(){
 const f=JSON.parse(await readFile(file,'utf8'));
 const login=await getJson('/api/auth/login',{method:'POST',json:{email:f.owner.email,password:f.owner.password}});
 await dbCheck(f);
 for(const p of f.projects){
  assert.equal((await getJson('/api/projects/'+p.id,{token:login.token})).version,1);
  const media='/api/projects/'+p.id+'/media/'+p.source.slice(8)+'/content';
  assert.equal(hash(Buffer.from(await (await request(media,{token:login.token})).arrayBuffer())),p.sourceHash);
  await request(media,{token:f.outsider.token},404);
  const history=await getJson('/api/projects/'+p.id+'/renders',{token:login.token});
  assert.equal(history[0].jobId,p.jobId);
 }
 console.log('PASS: authenticated legacy project versions, original audio hashes, private media denial, render receipts and billing state each survived actual binary switch');
}
// Bounded local HTTP exercise, not a capacity or hardware audio benchmark.
async function soak(){
 const f=JSON.parse(await readFile(file,'utf8'));
 const duration=60_000,begin=performance.now();
 const paths=['/health/live','/health/ready','/api/projects/'+f.projects[0].id,'/api/projects/'+f.projects[1].id+'/renders'];
 const measurements=[];
 await Promise.all(paths.map(async path=>{
  while(performance.now()-begin<duration){
   const t=performance.now();
   const r=await request(path,{token:f.owner.token});
   const body=await r.json();
   if(path==='/health/ready')assert.equal(body.ready,true);
   if(path.includes('/renders'))assert.equal(body[0].jobId,f.projects[1].jobId);
   if(path==='/api/projects/'+f.projects[0].id)assert.equal(body.version,1);
   measurements.push(performance.now()-t);
   await wait(400);
  }
 }));
 measurements.sort((a,b)=>a-b);const quantile=p=>Number(measurements[Math.ceil(measurements.length*p)-1].toFixed(2));
 assert.ok(measurements.length>=400,'insufficient bounded traffic samples');
 console.log('PASS: 60-second 4-lane read/health exercise: '+JSON.stringify({requests:measurements.length,unexpectedResponses:0,p50Ms:quantile(.5),p95Ms:quantile(.95),maxMs:quantile(1),durationMs:Math.round(performance.now()-begin)}));
}
async function verify(){
 assert.equal(bucket,'sonicwave-acceptance-restored');
 const f=JSON.parse(await readFile(file,'utf8'));const login=await getJson('/api/auth/login',{method:'POST',json:{email:f.owner.email,password:f.owner.password}},200);
 await dbCheck(f);
 for(const p of f.projects){
  const project=await getJson('/api/projects/'+p.id,{token:login.token});assert.equal(project.version,1);
  const media='/api/projects/'+p.id+'/media/'+p.source.slice(8)+'/content';const source=Buffer.from(await (await request(media,{token:login.token})).arrayBuffer());assert.equal(hash(source),p.sourceHash);
  await request(media,{token:f.outsider.token},404);
  const history=await getJson('/api/projects/'+p.id+'/renders',{token:login.token});assert.equal(history[0].jobId,p.jobId);assert.equal(history[0].version,1);await request('/api/projects/'+p.id+'/renders',{token:f.outsider.token},403);
  const render=await getJson('/api/jobs/'+p.jobId,{token:login.token});assert.equal(render.recovered,true);assert.equal(render.state,'completed');
  const downloaded=Buffer.from(await (await fetch(render.result.url,{signal:AbortSignal.timeout(20000)})).arrayBuffer());assert.equal(hash(downloaded),p.outputHash);
  await request('/api/jobs/'+p.jobId,{token:f.outsider.token},403);
 }
 console.log('PASS: restarted app from offline PG clone + fresh Redis + restored object storage; login, versioned projects, original audio and prior completed WAVs SHA-256 identical; private access preserved, Stripe event/entitlement state retained');
 if(process.env.SW_ACCEPTANCE_BROWSER==='1'){
  const {chromium}=await import('playwright-core');const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE,headless:true,args:['--no-sandbox','--disable-dev-shm-usage','--disable-gpu','--no-zygote']});
  try{
   const page=await browser.newPage({viewport:{width:1440,height:900}});const errors=[];page.on('pageerror',e=>errors.push(e.message));page.on('requestfailed',r=>errors.push('requestfailed '+r.url().replace(base.origin,'')+' '+(r.failure()?.errorText||'')));page.on('response',r=>{if(r.status()>=400)errors.push(r.status()+' '+r.url().replace(base.origin,''));});
   await page.goto(new URL('/studio/',base).href);await page.waitForFunction(()=>document.querySelectorAll('.clip').length===8);
   await page.locator('#account').click();await page.getByPlaceholder('you@example.com').fill(f.owner.email);await page.getByPlaceholder('At least 8 characters').fill(f.owner.password);await page.getByRole('button',{name:'Sign in',exact:true}).click();
   const project=page.locator('.project-card').filter({hasText:'Recovery fixture 0'});await project.getByRole('button',{name:'Open',exact:true}).click();
   await page.waitForFunction(()=>document.querySelector('#session-name').value==='Recovery fixture 0'&&document.querySelectorAll('.clip').length===1);
   await page.locator('#export').click();await page.getByRole('button',{name:'Recent cloud renders'}).click();await page.getByRole('button',{name:'Get WAV link'}).first().waitFor({timeout:15000}).catch(async e=>{throw Error('History panel: '+JSON.stringify(await page.locator('#dialog-content').innerText())+' page errors: '+JSON.stringify(errors)+' appLog: '+JSON.stringify((await readFile(join(dir,'..','app.log'),'utf8').catch(()=>'')).slice(-1500)));});await page.getByRole('button',{name:'Get WAV link'}).first().click();
   const a=page.getByRole('link',{name:'Download WAV'});await a.waitFor();const href=await a.getAttribute('href');const audio=Buffer.from(await (await fetch(href,{signal:AbortSignal.timeout(20000)})).arrayBuffer());assert.equal(hash(audio),f.projects[0].outputHash);
   await page.getByRole('region',{name:'Mix quality results'}).waitFor();assert.deepEqual(errors,[]);
   console.log('PASS: actual Chromium cloud sign-in, restored project load, recent render history, fresh WAV link and analysis panel');
  }finally{await browser.close();}
 }
}
try{if(mode==='seed')await seed();else if(mode==='snapshot')await snapshot();else if(mode==='restore-storage')await restoreStorage();else if(mode==='verify')await verify();else if(mode==='verify-upgrade')await verifyUpgrade();else if(mode==='soak')await soak();else throw Error('Unknown drill phase');}finally{s3.destroy();}
