/**
 * Real readiness/liveness checks.
 *
 * The original `/api/health` returned a static `{status:"ok"}` that never
 * touched the DB or Redis, so a readiness probe could never fail and a broken
 * dependency still routed traffic. Here `/health/ready` actually pings its
 * dependencies and returns 503 when any is down.
 *
 * Dependencies are injected so this is unit-testable without live services.
 */
export interface HealthDeps {
  pingDb: () => Promise<void>;
  pingRedis: () => Promise<void>;
  pingStorage?:()=>Promise<void>;
  pingWorker?:()=>Promise<void>;
}

export interface ReadyResult {
  status: number; // 200 ready, 503 not ready
  body: {
    ready: boolean;
    checks: Record<string, "ok" | "fail">;
  };
}

async function bounded(fn:()=>Promise<void>,timeoutMs:number) {
  let timer:ReturnType<typeof setTimeout>|undefined;
  try { await Promise.race([Promise.resolve().then(fn),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error("dependency timeout")),timeoutMs);})]); }
  finally { if(timer)clearTimeout(timer); }
}
/** Safe, secret-free description of a probe failure (error name/code/HTTP status only; never the message). */
export function describeProbeFailure(error:unknown):string{
  const e=error as {name?:unknown;code?:unknown;Code?:unknown;$metadata?:{httpStatusCode?:unknown}}|null;
  const part=(v:unknown)=>typeof v==="string"||typeof v==="number"?String(v).replace(/[^A-Za-z0-9_.:-]/g,"").slice(0,60):"";
  return [part(e?.name),part(e?.code??e?.Code),part(e?.$metadata?.httpStatusCode)].filter(Boolean).join("/")||"unknown";
}
export async function checkReady(deps: HealthDeps, timeoutMs=3000, onFail?:(name:string,reason:string)=>void): Promise<ReadyResult> {
  const checks: Record<string, "ok" | "fail"> = {};

  const probes:Record<string,()=>Promise<void>>={database:deps.pingDb,redis:deps.pingRedis};
  if(deps.pingStorage)probes.storage=deps.pingStorage;
  if(deps.pingWorker)probes.worker=deps.pingWorker;
  await Promise.all(Object.entries(probes).map(async([name,fn])=>{try{await bounded(fn,timeoutMs);checks[name]="ok";}catch(error){checks[name]="fail";try{onFail?.(name,describeProbeFailure(error));}catch{/* logging must never affect readiness */}}}));

  const ready = Object.values(checks).every((v) => v === "ok");
  return { status: ready ? 200 : 503, body: { ready, checks } };
}

/** Liveness is intentionally cheap: is the event loop responding at all. */
export function checkLive(): { status: number; body: { alive: true } } {
  return { status: 200, body: { alive: true } };
}

/** Coalesce simultaneous load-balancer probes and briefly cache both success and
 * failure to avoid multiplying storage requests during a dependency incident. */
export function createReadinessProbe(deps:HealthDeps,ttlMs=1000,timeoutMs=3000,log?:(fields:{check:string;reason:string})=>void,logEveryMs=30000){
 const lastLogged=new Map<string,number>();
 const onFail=log?(check:string,reason:string)=>{const now=Date.now();const key=`${check}:${reason}`;if(now-(lastLogged.get(key)??0)<logEveryMs)return;lastLogged.set(key,now);log({check,reason});}:undefined;
 let cached:ReadyResult|undefined,expires=0,flight:Promise<ReadyResult>|undefined;
 return ()=>{if(cached&&Date.now()<expires)return Promise.resolve(cached);if(flight)return flight;
  flight=checkReady(deps,timeoutMs,onFail).then(value=>{cached=value;expires=Date.now()+ttlMs;return value;}).finally(()=>{flight=undefined;});
  return flight;
 };
}
