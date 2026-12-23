// Read-only certification probe. Never writes to the selected service or calls providers.
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {join} from 'node:path';
const root=fileURLToPath(new URL('../',import.meta.url));
const sha=data=>createHash('sha256').update(data).digest('hex');
export async function expectedRelease(dir=root){
 const pkg=JSON.parse(await readFile(join(dir,'package.json'),'utf8'));
 const files=(await readdir(join(dir,'migrations'))).filter(x=>/^\d+_[\w-]+\.sql$/.test(x)).sort();
 if(!files.length)throw Error('Migration manifest empty');
 const entries=await Promise.all(files.map(async filename=>({filename,checksum:sha(await readFile(join(dir,'migrations',filename)))})));
 return {service:'SonicWave API',version:pkg.version,migrationDigest:sha(JSON.stringify(entries))};
}
export function validateTarget(input,confirmation){
 const u=new URL(input);
 const loop=['127.0.0.1','localhost','[::1]'].includes(u.hostname);
 if(u.username||u.password||u.pathname!=='/'||u.search||u.hash)throw Error('Supply only a service origin (no credentials, routes, queries or fragments)');
 if(loop&&['http:','https:'].includes(u.protocol)&&confirmation==='local-readonly')return u;
 if(!loop&&u.protocol==='https:'&&confirmation==='authorized-staging-readonly')return u;
 throw Error('Target is not explicitly authorized: use local-readonly for loopback or authorized-staging-readonly for HTTPS staging');
}
async function boundedText(r,max=65536){
 if(!r.body)return '';
 const reader=r.body.getReader(),decoder=new TextDecoder();let text='',size=0;
 try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>max)throw Error('Unexpected oversized response');text+=decoder.decode(value,{stream:true});}return text+decoder.decode();}
 finally{await reader.cancel().catch(()=>{});}
}
export async function runReleaseProbe(base,expected,{fetchImpl=fetch}={}){
 const req=async(path,status,headers={},method='GET')=>{
  const r=await fetchImpl(new URL(path,base),{method,headers,signal:AbortSignal.timeout(8000),redirect:'error',cache:'no-store'});
  const body=await boundedText(r);
  assert.equal(r.status,status,path+' status mismatch');return {headers:r.headers,body};
 };
 const identity=await req('/health/release',200);assert.deepEqual(JSON.parse(identity.body),expected);assert.match(identity.headers.get('cache-control')||'',/no-store/);
 const health=JSON.parse((await req('/health/ready',200)).body);assert.deepEqual(health,{ready:true,checks:{database:'ok',redis:'ok',storage:'ok',worker:'ok'}});
 assert.deepEqual(JSON.parse((await req('/health/live',200)).body),{alive:true});
 await req('/api/projects',401);
 await req('/api/projects',403,{Origin:'https://untrusted-sonicwave-release.invalid'});
 const studio=await req('/studio/',200,{},'HEAD');
 assert.match(studio.headers.get('content-security-policy')||'',/frame-ancestors 'none'/);
 assert.equal(studio.headers.get('x-content-type-options'),'nosniff');
 assert.equal(studio.headers.get('x-frame-options'),'DENY');
 return {status:'passed',version:expected.version,migrationDigest:expected.migrationDigest,checks:['release identity','four dependencies','liveness','anonymous denial','untrusted origin denial','studio headers'],scope:'read-only service probe, not full production certification'};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{const target=validateTarget(process.env.SONICWAVE_PROBE_URL||'',process.env.SONICWAVE_PROBE_CONFIRM);console.log(JSON.stringify(await runReleaseProbe(target,await expectedRelease()),null,2));}
 catch(e){console.error('Release probe failed:',e instanceof assert.AssertionError?'unexpected release identity, dependency status or security response':e.message);process.exitCode=1;}
}
