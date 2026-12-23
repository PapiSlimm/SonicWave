import {test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {Queue,Worker} from "bullmq";
import IORedis from "ioredis";
import {createRenderWorker} from "../src/audio/renderWorker.ts";
import {RenderFailure} from "../src/audio/renderReliability.ts";

const url=process.env.SONICWAVE_INTEGRATION_REDIS_URL;
const confirmed=process.env.SONICWAVE_INTEGRATION_REDIS_CONFIRM==="disposable";
test("L100.5 real Redis/BullMQ fault path: failed authorization or missing media never uploads",{skip:!url||!confirmed,timeout:30000},async()=>{
 const redis=new IORedis(url!,{maxRetriesPerRequest:null});
 const prefix="sw-fault-test-"+randomUUID(),queue=new Queue("audio-processing",{connection:redis,prefix});
 let uploads=0,fetches=0;
 class IsolatedWorker extends Worker {constructor(name:string,processor:any,options:any){super(name,processor,{...options,prefix});}}
 const worker=createRenderWorker(IsolatedWorker,redis,{
  loadProjectMix:async(project:string)=>{if(project==="revoked")throw new RenderFailure("render_authorization_revoked");return {tracks:[{id:"t",clips:[{id:"a",src:"uploads/missing",startTime:0,durationSec:1}]}]};},
  storage:{fetchToLocal:async()=>{fetches++;throw new RenderFailure("media_unavailable");},upload:async()=>{uploads++;return "unexpected";}}
 });
 try{
  await worker.waitUntilReady();
  const denied=await queue.add("render",{projectId:"revoked",uid:"u",expectedVersion:1});
  const missing=await queue.add("render",{projectId:"test",uid:"u",expectedVersion:1});
  for(let i=0;i<100;i++){if(await denied.getState()==="failed"&&await missing.getState()==="failed")break;await new Promise(r=>setTimeout(r,75));}
  assert.equal(await denied.getState(),"failed");assert.equal(await missing.getState(),"failed");
  const a=await queue.getJob(denied.id!),b=await queue.getJob(missing.id!);
  assert.match(a!.failedReason,/render_authorization_revoked/);assert.match(b!.failedReason,/media_unavailable/);
  assert.equal(uploads,0);assert.equal(fetches,1);assert.equal(a!.returnvalue,null);assert.equal(b!.returnvalue,null);
 }finally{await worker.close();await queue.obliterate({force:true});await queue.close();await redis.quit();}
});
