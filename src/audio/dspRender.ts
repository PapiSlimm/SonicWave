/** Bounded, disk-backed stereo render with shared sample-by-sample DSP.
 * Only a few PCM blocks are kept in RAM. FFmpeg decodes and aligns each bus;
 * the shared StereoDSP applies effects/automation, then FFmpeg encodes WAV.
 */
import { promises as fs } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { StereoDSP,activeDSPBuses,activeDSPTracks,assertDSPBudget,effectTail } from "../../studio/dsp.js";
import { stageRoutes } from "../../studio/routing.js";
import { buildDryStemArgs,type ProjectMix } from "./renderCommand.ts";
const BLOCK=4096,FRAME_BYTES=8;
async function readBlock(file:FileHandle,buf:Buffer,bytes:number,pos:number){
  buf.fill(0,0,bytes);let used=0;
  while(used<bytes){const r=await file.read(buf,used,bytes-used,pos+used);if(!r.bytesRead)break;used+=r.bytesRead;}
  if(used%FRAME_BYTES)throw Error("Invalid float PCM stem");
}
async function writeBlock(file:FileHandle,buf:Buffer,bytes:number,pos:number){
  let used=0;while(used<bytes){const r=await file.write(buf,used,bytes-used,pos+used);if(!r.bytesWritten)throw Error("PCM write failed");used+=r.bytesWritten;}
}
export async function renderDSP(mix:ProjectMix,workDir:string,outPath:string,run:(args:string[])=>Promise<void>,progress?:(pct:number)=>void|Promise<void>,signal?:AbortSignal){
 const rate=mix.sampleRate??48000,tracks=activeDSPTracks(mix),clips=tracks.flatMap(t=>t.clips);
 if(clips.some(c=>c.durationSec===undefined))throw Error("DSP requires explicit clip durations; open and save the project");
 const end=clips.reduce((n,c)=>Math.max(n,c.startTime+(c.durationSec??0)),0);
 assertDSPBudget(mix,end,rate);
 // One running sum per stage: each bus with its own effects or automation, then the master.
 const racks=new Map(activeDSPBuses(mix).map(b=>[b.id,b])),route=stageRoutes(mix.buses??[],mix.tracks,b=>racks.has(b.id));
 const frames=end>0?Math.ceil((end+effectTail(mix))*rate):Math.round(rate),maxBytes=frames*FRAME_BYTES;
 const sums=new Map(route.stages.map((id,i)=>[id,join(workDir,`dsp-sum-${i}.f32le`)])),sumPath=sums.get("master")!,open=new Map<string,FileHandle>();
 const left=new Float32Array(BLOCK),right=new Float32Array(BLOCK),outL=new Float32Array(BLOCK),outR=new Float32Array(BLOCK);
 const dry=Buffer.alloc(BLOCK*FRAME_BYTES),acc=Buffer.alloc(BLOCK*FRAME_BYTES);
 /** Run `source` through `dsp` and add the result, times `gain`, to `dest`. */
 const mixInto=async(source:FileHandle,dest:FileHandle,dsp:StereoDSP,gain:number)=>{
  for(let frame=0;frame<frames;frame+=BLOCK){
   signal?.throwIfAborted();
   const count=Math.min(BLOCK,frames-frame),bytes=count*FRAME_BYTES,pos=frame*FRAME_BYTES;
   await readBlock(source,dry,bytes,pos);await readBlock(dest,acc,bytes,pos);
   for(let i=0;i<count;i++){left[i]=dry.readFloatLE(i*8);right[i]=dry.readFloatLE(i*8+4);}
   dsp.process(left,right,outL,outR,count);
   for(let i=0;i<count;i++){acc.writeFloatLE(acc.readFloatLE(i*8)+outL[i]!*gain,i*8);acc.writeFloatLE(acc.readFloatLE(i*8+4)+outR[i]!*gain,i*8+4);}
   await writeBlock(dest,acc,bytes,pos);
  }
 };
 try{
  for(const [id,file] of sums){const f=await fs.open(file,"w+");open.set(id,f);await f.truncate(maxBytes);}
  for(const [index,t] of tracks.entries()){
   signal?.throwIfAborted();
   const to=route.into(t.busId);
   if(to.gain!==0){
    const stemPath=join(workDir,"dsp-track-"+index+".f32le");
    const trackEnd=t.clips.reduce((n,c)=>Math.max(n,c.startTime+(c.durationSec??0)),0);
    await run(buildDryStemArgs(t,rate,trackEnd,stemPath).args);
    const stat=await fs.stat(stemPath);if(stat.size>Math.ceil((trackEnd+.02)*rate)*FRAME_BYTES||stat.size%FRAME_BYTES)throw Error("Invalid DSP stem size");
    const stem=await fs.open(stemPath,"r");
    try{await mixInto(stem,open.get(to.stage)!,new StereoDSP({sampleRate:rate,effects:t.effects,automation:t.automation,gainDb:t.gainDb??0,pan:t.pan??0}),to.gain);}
    finally{await stem.close();await fs.rm(stemPath,{force:true});}
   }
   await progress?.(25+Math.round(45*(index+1)/Math.max(1,tracks.length)));
  }
  // Leaves first: everything that feeds a bus is already in its sum when its turn comes.
  for(const id of route.stages){
   if(id==="master")continue;
   const b=racks.get(id)!,to=route.after(id),own=open.get(id)!;
   if(to.gain!==0)await mixInto(own,open.get(to.stage)!,new StereoDSP({sampleRate:rate,effects:b.effects,automation:b.automation,gainDb:b.gainDb??0}),to.gain);
   await own.close();open.delete(id);await fs.rm(sums.get(id)!,{force:true});
  }
  const sum=open.get("master")!,master=new StereoDSP({sampleRate:rate,effects:mix.masterEffects,automation:mix.masterAutomation,gainDb:mix.masterGainDb??0,master:true});
  for(let frame=0;frame<frames;frame+=BLOCK){
   signal?.throwIfAborted();
   const count=Math.min(BLOCK,frames-frame),bytes=count*FRAME_BYTES,pos=frame*FRAME_BYTES;await readBlock(sum,acc,bytes,pos);
   for(let i=0;i<count;i++){left[i]=acc.readFloatLE(i*8);right[i]=acc.readFloatLE(i*8+4);}
   master.process(left,right,outL,outR,count);
   for(let i=0;i<count;i++){acc.writeFloatLE(outL[i]!,i*8);acc.writeFloatLE(outR[i]!,i*8+4);}
   await writeBlock(sum,acc,bytes,pos);
  }
 }finally{for(const f of open.values())await f.close();}
 signal?.throwIfAborted();await run(["-f","f32le","-ar",String(rate),"-ac","2","-i",sumPath,"-c:a","pcm_s24le","-y",outPath]);
}
