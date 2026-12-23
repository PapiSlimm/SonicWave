import type {Db} from "./pg.ts";
import type {RenderResult} from "../audio/renderWorker.ts";
import type {RenderQuality} from "../audio/quality.ts";
import {RenderFailure} from "../audio/renderReliability.ts";
export interface RenderReceipt{
 id:string;project_id:string;user_id:string;project_version:number|null;
 output_key:string;bytes:string|number;quality:RenderQuality|null;
}
export async function saveRenderReceipt(db:Db,projectId:string,uid:string,jobId:string,version:number|undefined,result:RenderResult){
 // New jobs are globally random UUIDs, not Redis-counter-dependent.
 const {rows}=await db.query<{id:string}>(`INSERT INTO render_jobs(id,project_id,user_id,status,output_key,bytes,project_version,quality)
 VALUES ($1,$2,$3,'completed',$4,$5,$6,$7::jsonb)
 ON CONFLICT(id) DO UPDATE SET status='completed',output_key=EXCLUDED.output_key,bytes=EXCLUDED.bytes,
 project_version=EXCLUDED.project_version,quality=EXCLUDED.quality,updated_at=now()
 WHERE render_jobs.project_id=EXCLUDED.project_id AND render_jobs.user_id=EXCLUDED.user_id
 AND render_jobs.project_version IS NOT DISTINCT FROM EXCLUDED.project_version
 RETURNING id`,[jobId,projectId,uid,result.key,result.bytes,version??null,JSON.stringify(result.quality)]);
 if(rows.length!==1)throw new RenderFailure("render_receipt_conflict");
}
export async function findRenderReceipt(db:Db,id:string):Promise<RenderReceipt|null>{
 const {rows}=await db.query<RenderReceipt>(`SELECT id,project_id,user_id,project_version,output_key,bytes,quality
 FROM render_jobs WHERE id=$1 AND status='completed' AND output_key IS NOT NULL AND bytes IS NOT NULL`,[id]);
 return rows[0]??null;
}
