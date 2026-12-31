import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createAudioCache,MAX_ENTRY_BYTES} from '../studio/opfs-cache.js';

// Minimal in-memory stand-in for the Origin Private File System.
function fakeRoot(opts={}){
 const files=new Map();let clock=1;
 const fileHandle=name=>({kind:'file',name,
  async getFile(){const f=files.get(name);if(!f)throw new Error('NotFound');return Object.assign(new Blob([f.data]),{lastModified:f.time});},
  async createWritable(){if(opts.failWrite)throw new Error('QuotaExceeded');let data;return{async write(b){data=Buffer.from(await b.arrayBuffer());},async close(){files.set(name,{data,time:clock++});}};}});
 const dirHandle={
  async getFileHandle(name,{create}={}){if(!files.has(name)&&!create)throw new Error('NotFound');return fileHandle(name);},
  async removeEntry(name){if(!files.delete(name))throw new Error('NotFound');},
  async *entries(){for(const n of [...files.keys()])yield [n,fileHandle(n)];}};
 const root={async getDirectoryHandle(){return dirHandle;}};
 return {root,files};
}
const blob=n=>new Blob([new Uint8Array(n).fill(7)]);

test('put/get round-trips and a miss returns null',async()=>{
 const {root}=fakeRoot();const c=createAudioCache({getRoot:async()=>root});
 assert.equal(await c.get('u1','k'),null);
 assert.equal(await c.put('u1','k',blob(1000)),true);
 const hit=await c.get('u1','k');assert.equal(hit.size,1000);
});
test('entries are isolated per account: another user never reads a hit',async()=>{
 const {root}=fakeRoot();const c=createAudioCache({getRoot:async()=>root});
 await c.put('alice','uploads/a/b.wav',blob(500));
 assert.equal(await c.get('bob','uploads/a/b.wav'),null);
 assert.ok(await c.get('alice','uploads/a/b.wav'));
});
test('clear(namespace) removes only that account; clear() removes all (sign-out)',async()=>{
 const {root,files}=fakeRoot();const c=createAudioCache({getRoot:async()=>root});
 await c.put('alice','k1',blob(10));await c.put('alice','k2',blob(10));await c.put('bob','k1',blob(10));
 await c.clear('alice');assert.equal(files.size,1);assert.ok(await c.get('bob','k1'));
 await c.clear();assert.equal(files.size,0);
});
test('LRU eviction keeps the cache under maxBytes, oldest first',async()=>{
 const {root,files}=fakeRoot();const c=createAudioCache({getRoot:async()=>root,maxBytes:2500});
 await c.put('u','a',blob(1000));await c.put('u','b',blob(1000));await c.put('u','c',blob(1000));
 assert.equal(await c.get('u','a'),null);assert.ok(await c.get('u','b'));assert.ok(await c.get('u','c'));
 assert.ok([...files.values()].reduce((n,f)=>n+f.data.length,0)<=2500);
});
test('oversize, empty and malformed requests are refused without throwing',async()=>{
 const {root}=fakeRoot();const c=createAudioCache({getRoot:async()=>root,maxBytes:5000});
 assert.equal(await c.put('u','big',blob(6000)),false);
 assert.equal(await c.put('u','empty',new Blob([])),false);
 assert.equal(await c.put('','k',blob(5)),false);assert.equal(await c.put('u','',blob(5)),false);
 assert.equal(await c.put('u','k',null),false);assert.equal(await c.get(undefined,'k'),null);
 assert.ok(MAX_ENTRY_BYTES===100*1024**2);
});
test('no OPFS / quota errors behave as a miss, never an exception',async()=>{
 const none=createAudioCache({getRoot:async()=>{throw new Error('SecurityError');}});
 assert.equal(await none.get('u','k'),null);assert.equal(await none.put('u','k',blob(5)),false);assert.equal(await none.clear(),false);
 const {root}=fakeRoot({failWrite:true});const q=createAudioCache({getRoot:async()=>root});
 assert.equal(await q.put('u','k',blob(5)),false);assert.equal(await q.get('u','k'),null);
});
test('through(): second call is served from cache; a failing download is not hidden',async()=>{
 const {root}=fakeRoot();const c=createAudioCache({getRoot:async()=>root});let calls=0;
 const fetcher=async()=>{calls++;return blob(300);};
 await c.through('u','k',fetcher);await new Promise(r=>setTimeout(r,20));
 const second=await c.through('u','k',fetcher);
 assert.equal(calls,1);assert.equal(second.size,300);
 await assert.rejects(()=>c.through('u','other',async()=>{throw new Error('403');}),/403/);
});
test('path-hostile keys cannot escape or collide: names are hashes',async()=>{
 const {root,files}=fakeRoot();const c=createAudioCache({getRoot:async()=>root});
 await c.put('u','../../etc/passwd',blob(5));await c.put('u','..\\x',blob(5));
 for(const n of files.keys())assert.match(n,/^[0-9a-f]{16}-[0-9a-f]{48}$/);
 assert.equal(files.size,2);
});
