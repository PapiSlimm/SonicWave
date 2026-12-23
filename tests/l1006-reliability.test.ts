import {test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {Queue,Worker} from "bullmq";
import IORedis from "ioredis";
import {createRenderWorker,runRender} from "../src/audio/renderWorker.ts";
import {RenderFailure,renderDeduplicationId,isRetryableRenderFailure,renderDeadline} from "../src/audio/renderReliability.ts";
import {createReadinessProbe,checkReady} from "../src/http/health.ts";

test("readiness includes storage and worker, coalesces parallel probes and fails bounded",async()=>{
 let calls=0;const probe=createReadinessProbe({pingDb:async()=>{calls++;},pingRedis:async()=>{},pingStorage:async()=>{throw Error("storage offline");},pingWorker:async()=>{}},1000,30);
 const rs=await Promise.all(Array.from({length:10},()=>probe()));assert.equal(calls,1);
 assert.ok(rs.every(r=>r.status===503&&r.body.checks.storage==="fail"&&r.body.checks.worker==="ok"));
 const stuck=await checkReady({pingDb:async()=>{},pingRedis:async()=>{},pingWorker:()=>new Promise(()=>{})},10);assert.equal(stuck.body.checks.worker,"fail");
});
test("render dedup scope and transient classification are explicit",()=>{
 const a=renderDeduplicationId("u","p",1);assert.equal(a,renderDeduplicationId("u","p",1));
 assert.notEqual(a,renderDeduplicationId("u2","p",1));assert.notEqual(a,renderDeduplicationId("u","p",2));
 assert.equal(isRetryableRenderFailure({$metadata:{httpStatusCode:503}}),true);
 assert.equal(isRetryableRenderFailure({$metadata:{httpStatusCode:404}}),false);
 assert.equal(isRetryableRenderFailure(new RenderFailure("render_version_changed")),false);
 assert.equal(isRetryableRenderFailure(new RenderFailure("render_interrupted",true)),true);
});
test("deadline propagates cancellation and abort reason; terminal failures cannot upload",async()=>{
 const abort=new AbortController();const d=renderDeadline(1000,abort.signal);abort.abort(new RenderFailure("render_interrupted",true));assert.throws(()=>d.signal.throwIfAborted(),/render_interrupted/);d.close();
 let uploads=0;
 await assert.rejects(runRender("p",randomUUID(),{
  timeoutMs:30,loadProjectMix:async()=>({tracks:[{id:"t",clips:[{id:"c",src:"uploads/test",startTime:0,durationSec:1}]}]}),
  storage:{fetchToLocal:(_src:string,_dir?:string,signal?:AbortSignal)=>new Promise<string>((_,reject)=>{const timer=setTimeout(()=>reject(Error("did not abort")),1000);signal?.addEventListener("abort",()=>{clearTimeout(timer);reject(signal.reason);},{once:true});}),upload:async()=>{uploads++;return ""}}
 },1,"u"),/render_deadline_exceeded/);assert.equal(uploads,0);
});
const url=process.env.SONICWAVE_INTEGRATION_REDIS_URL,confirm=process.env.SONICWAVE_INTEGRATION_REDIS_CONFIRM==="disposable";
test("real Redis atomic render deduplication and global concurrency across two workers",{skip:!url||!confirm,timeout:30000},async()=>{
 const redis=new IORedis(url!,{maxRetriesPerRequest:null}),prefix="sw-global-"+randomUUID(),q=new Queue("audio-processing",{connection:redis,prefix});
 let active=0,max=0,executed=0;const worker=()=>new Worker("audio-processing",async()=>{active++;max=Math.max(max,active);executed++;await new Promise(r=>setTimeout(r,150));active--;return "ok";},{connection:redis,prefix,concurrency:2});
 let w1:Worker|undefined,w2:Worker|undefined;
 try{
  await q.setGlobalConcurrency(2);await q.pause();
  const ids=await Promise.all(Array.from({length:10},()=>q.add("render",{p:1},{jobId:randomUUID(),deduplication:{id:renderDeduplicationId("u","p",1)}})));
  assert.equal(new Set(ids.map(j=>j.id)).size,1);
  const jobs=[ids[0]!];for(let i=2;i<=6;i++)jobs.push(await q.add("render",{p:i},{jobId:randomUUID(),deduplication:{id:renderDeduplicationId("u","p",i)}}));
  assert.equal(await q.getWaitingCount(),6);w1=worker();w2=worker();await Promise.all([w1.waitUntilReady(),w2.waitUntilReady()]);await q.resume();
  for(let i=0;i<150;i++){if((await Promise.all(jobs.map(j=>j.getState()))).every(s=>s==="completed"))break;await new Promise(r=>setTimeout(r,50));}
  assert.equal(executed,6);assert.equal(max,2);assert.ok((await Promise.all(jobs.map(j=>j.getState()))).every(s=>s==="completed"));
  const again=await q.add("render",{p:1},{jobId:randomUUID(),deduplication:{id:renderDeduplicationId("u","p",1)}});assert.notEqual(again.id,ids[0]!.id);
 }finally{await Promise.all([w1?.close(),w2?.close()]);await q.obliterate({force:true});await q.close();await redis.quit();}
});
test("real BullMQ retries explicit transient errors and does not retry terminal failures",{skip:!url||!confirm,timeout:30000},async()=>{
 const redis=new IORedis(url!,{maxRetriesPerRequest:null}),prefix="sw-retry-"+randomUUID(),q=new Queue("audio-processing",{connection:redis,prefix,defaultJobOptions:{attempts:3,backoff:{type:"fixed",delay:25}}});
 let transient=0,terminal=0,uploads=0,receipts=0;
 class IsolatedWorker extends Worker{constructor(name:string,proc:any,opts:any){super(name,proc,{...opts,prefix});}}
 const worker=createRenderWorker(IsolatedWorker,redis,{
  loadProjectMix:async(pid:string)=>{if(pid==="terminal"){terminal++;throw new RenderFailure("render_version_changed");}if(++transient===1)throw {$metadata:{httpStatusCode:503}};return {tracks:[]};},
  storage:{fetchToLocal:async()=>"",upload:async(_path:string,key:string)=>{uploads++;return key;}},
  persistResult:async()=>{receipts++;}
 });
 try{
  await worker.waitUntilReady();
  const a=await q.add("render",{projectId:"transient",uid:"u",expectedVersion:1},{jobId:randomUUID()});
  const b=await q.add("render",{projectId:"terminal",uid:"u",expectedVersion:1},{jobId:randomUUID()});
  for(let i=0;i<140;i++){if(await a.getState()==="completed"&&await b.getState()==="failed")break;await new Promise(r=>setTimeout(r,75));}
  assert.equal(await a.getState(),"completed");assert.equal(await b.getState(),"failed");assert.equal(transient,2);assert.equal(terminal,1);assert.equal(uploads,1);assert.equal(receipts,1);
  assert.equal((await q.getJob(b.id!))!.failedReason,"render_version_changed");
 }finally{await worker.close();await q.obliterate({force:true});await q.close();await redis.quit();}
});
