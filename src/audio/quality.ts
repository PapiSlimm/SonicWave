import {spawn} from "node:child_process";
export interface RenderQuality {
 method:"ffmpeg-ebur128-pcm";
 integratedLufs:number|null;
 samplePeakDbfs:number|null;
 truePeakDbtp:number|null;
 loudnessRangeLu:number|null;
}
const finite=(s:string|undefined)=>s===undefined||!Number.isFinite(Number(s))?null:Number(s);
/** Parse only the final FFmpeg summary, not periodic frame output. */
export function parseQualitySummary(log:string):RenderQuality {
 const at=log.lastIndexOf("Summary:");
 if(at<0)throw Error("Missing FFmpeg loudness summary");
 const summary=log.slice(at),read=(re:RegExp)=>{const m=summary.match(re);if(!m)throw Error("Incomplete FFmpeg loudness summary");return finite(m[1]);};
 const integrated=read(/Integrated loudness:\s*I:\s*(-?(?:\d+(?:\.\d+)?|inf))\s+LUFS/i);
 return {method:"ffmpeg-ebur128-pcm",integratedLufs:integrated!==null&&integrated>-70?integrated:null,
  loudnessRangeLu:read(/Loudness range:\s*LRA:\s*(-?(?:\d+(?:\.\d+)?|inf))\s+LU/i),
  samplePeakDbfs:read(/Sample peak:\s*Peak:\s*(-?(?:\d+(?:\.\d+)?|inf))\s+dBFS/i),
  truePeakDbtp:read(/True peak:\s*Peak:\s*(-?(?:\d+(?:\.\d+)?|inf))\s+dBFS/i)};
}
/** Scan the final encoded local stereo WAV; do not normalize or modify it. */
export function analyzeRenderedWav(ffmpeg:string,path:string,signal?:AbortSignal):Promise<RenderQuality>{
 signal?.throwIfAborted();
 return new Promise((resolve,reject)=>{
  const child=spawn(ffmpeg,["-hide_banner","-nostats","-protocol_whitelist","file,pipe","-f","wav","-i",path,"-af","ebur128=peak=sample+true:framelog=verbose","-f","null","-"],{stdio:["ignore","ignore","pipe"]});
  let log="";const abort=()=>child.kill("SIGKILL");const timer=setTimeout(abort,120000);signal?.addEventListener("abort",abort,{once:true});if(signal?.aborted)abort();const cleanup=()=>{clearTimeout(timer);signal?.removeEventListener("abort",abort);};
  child.stderr.on("data",d=>{log=(log+d.toString()).slice(-16000);});
  child.once("error",err=>{cleanup();reject(signal?.aborted?signal.reason:err);});
  child.once("close",code=>{cleanup();if(signal?.aborted){reject(signal.reason);return;}if(code!==0){reject(Error("FFmpeg master analysis failed"));return;}try{resolve(parseQualitySummary(log));}catch(e){reject(e);}});
 });
}
