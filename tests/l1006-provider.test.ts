import {test} from "node:test";
import assert from "node:assert/strict";
import express from "express";
import {randomUUID} from "node:crypto";
import {execFileSync} from "node:child_process";
import {createDb,makeProjectAuthz,withTransaction} from "../src/db/pg.ts";
import {runMigrations} from "../src/db/migrate.ts";
import {createMusicGen,readProviderJson} from "../src/ai/musicGen.ts";
import {logger} from "../src/lib/logger.ts";
import {defaultEffects} from "../studio/dsp.js";

test("MiniMax response reader rejects advertised and streamed oversized JSON",async()=>{
 assert.deepEqual(await readProviderJson(new Response('{"ok":true}'),30),{ok:true});
 await assert.rejects(readProviderJson(new Response("{}",{headers:{"Content-Length":"100"}}),20),/too large/);
 await assert.rejects(readProviderJson(new Response("x".repeat(21)),20),/too large/);
});
const url=process.env.SONICWAVE_INTEGRATION_DATABASE_URL;
test("MiniMax local transport contract: protected dispatch, quota, DSP append, malformed response and durable usage (no external request)",{skip:!url,timeout:30000},async t=>{
 let audio:Buffer;try{audio=execFileSync("ffmpeg",["-v","error","-f","lavfi","-i","sine=frequency=440:sample_rate=44100:duration=1","-f","mp3","-"],{maxBuffer:1024*1024});}catch{return t.skip("FFmpeg unavailable");}
 const db=await createDb(url!),owner=randomUUID(),outsider=randomUUID(),pid=randomUUID();let server:ReturnType<typeof express.application.listen>|undefined;
 let calls=0,mode="success";
 try{
  await runMigrations(db);for(const id of [owner,outsider])await db.query("INSERT INTO users(id,email,password_hash) VALUES($1,$2,'local-test')",[id,id+"@example.test"]);
  await db.query("INSERT INTO entitlements(user_id,plan) VALUES($1,'STARTER')",[owner]);
  await db.query("INSERT INTO projects(id,name,user_id) VALUES($1,'DSP fixture',$2)",[pid,owner]);
  await db.query("INSERT INTO project_states(project_id,state) VALUES($1,$2::jsonb)",[pid,JSON.stringify({tracks:[],masterEffects:defaultEffects(true)})]);
  const auth=makeProjectAuthz(db),app=express();app.use(express.json());app.use(createMusicGen({db,...auth,logger,getUserPlan:async()=>"STARTER" as any,withTx:(fn:any)=>withTransaction(db,(tx:any)=>fn(tx.query.bind(tx))),verifyToken:async token=>({uid:token}),providerApiKey:"local-test-not-live",
   providerFetch:async(input,init)=>{
    calls++;assert.equal(input,"https://api.minimax.io/v1/music_generation");assert.equal((init?.headers as Record<string,string>).Authorization,"Bearer local-test-not-live");
    const request=JSON.parse(String(init?.body));assert.equal(request.model,"music-3.0");assert.equal(request.is_instrumental,true);assert.equal(request.audio_setting.format,"mp3");assert.equal(request.prompt,"Original test tone");
    if(mode==="network")throw Error("synthetic network failure");
    if(mode==="invalid")return new Response(JSON.stringify({base_resp:{status_code:0},data:{audio:"bad hex"}}),{status:200});
    return new Response(JSON.stringify({base_resp:{status_code:0},data:{audio:audio.toString("hex")},extra_info:{music_duration:1000}}),{status:200});
   }}));
  server=app.listen(0,"127.0.0.1");await new Promise<void>(r=>server!.once("listening",r));
  const base="http://127.0.0.1:"+(server.address() as {port:number}).port;
  const request=(uid:string)=>fetch(base+"/api/ai/generate-track",{method:"POST",headers:{authorization:"Bearer "+uid,"content-type":"application/json"},body:JSON.stringify({projectId:pid,style:"Original test tone",instrumental:true})});
  assert.equal((await request(outsider)).status,403);assert.equal(calls,0);
  const result=await request(owner);assert.equal(result.status,200);const body=await result.json() as any;assert.equal(body.addedToProject,true);
  const state=(await db.query<any>("SELECT state,version FROM project_states WHERE project_id=$1",[pid])).rows[0];assert.equal(state.version,1);assert.equal(state.state.tracks[0].clips[0].durationSec,1);
  const playback=await fetch(base+body.audioUrl,{headers:{authorization:"Bearer "+owner}});assert.equal(playback.status,200);assert.deepEqual(Buffer.from(await playback.arrayBuffer()),audio);
  assert.equal((await fetch(base+body.audioUrl,{headers:{authorization:"Bearer "+outsider}})).status,404);
  mode="invalid";assert.equal((await request(owner)).status,502);
  mode="network";assert.equal((await request(owner)).status,502);assert.equal(calls,3);
  const counts=await db.query<any>("SELECT status,count(*)::int AS n FROM ai_generation_usage WHERE user_id=$1 GROUP BY status ORDER BY status",[owner]);
  assert.deepEqual(counts.rows,[{status:"failed",n:2},{status:"success",n:1}]);
 }finally{server?.close();await db.end();}
});
