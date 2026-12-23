import {createHash} from "node:crypto";

/** Same requester, project, saved version and output options share an active job.
 * BullMQ's atomic deduplication releases the key on terminal completion/failure. */
export function renderDeduplicationId(uid:string,projectId:string,version:number,format="wav",quality="high"):string{
 return createHash("sha256").update(JSON.stringify([uid,projectId,version,format,quality])).digest("hex");
}
export class RenderFailure extends Error{
 constructor(readonly code:string,readonly retryable=false){super(code);this.name="RenderFailure";}
}
export function isRetryableRenderFailure(e:unknown):boolean{
 if(e instanceof RenderFailure)return e.retryable;
 if(!e||typeof e!=="object")return false;
 const info=e as {code?:string;name?:string;$retryable?:unknown;$metadata?:{httpStatusCode?:number}};
 const status=info.$metadata?.httpStatusCode;
 if(status===408||status===429||(typeof status==="number"&&status>=500&&status<=599))return true;
 if(info.$retryable)return true;
 return ["ECONNRESET","ECONNREFUSED","ETIMEDOUT","EPIPE","EAI_AGAIN","ENETUNREACH","08000","08003","08006","57P01","53300","40001"].includes(info.code||"")||["TimeoutError","NetworkingError","ServiceUnavailable","SlowDown","ThrottlingException"].includes(info.name||"");
}
/** Explicit overall job budget, linked to worker shutdown. */
export function renderDeadline(timeoutMs:number,parent?:AbortSignal){
 if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>3600000)throw Error("Invalid render timeout");
 const controller=new AbortController();
 const abort=()=>controller.abort(parent?.reason??new RenderFailure("render_interrupted",true));
 if(parent?.aborted)abort();else parent?.addEventListener("abort",abort,{once:true});
 const timer=setTimeout(()=>controller.abort(new RenderFailure("render_deadline_exceeded")),timeoutMs);
 timer.unref();
 return {signal:controller.signal,close(){clearTimeout(timer);parent?.removeEventListener("abort",abort);}};
}
