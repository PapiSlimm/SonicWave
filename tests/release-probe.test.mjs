import {test} from 'node:test';
import assert from 'node:assert/strict';
import {validateTarget,runReleaseProbe,expectedRelease} from '../scripts/release-probe.mjs';
test('read-only probe rejects unapproved, non-HTTPS remote, credential-bearing and ambiguous targets',()=>{
 for(const [url,confirm] of [['https://production.example','local-readonly'],['http://staging.example','authorized-staging-readonly'],['https://u:p@staging.example','authorized-staging-readonly'],['https://staging.example/path','authorized-staging-readonly'],['https://staging.example/?q=x','authorized-staging-readonly'],['http://127.0.0.1:8080','']])assert.throws(()=>validateTarget(url,confirm));
 assert.equal(validateTarget('http://127.0.0.1:8080','local-readonly').origin,'http://127.0.0.1:8080');
 assert.equal(validateTarget('https://staging.example','authorized-staging-readonly').origin,'https://staging.example');
});
test('probe validates release and security checks, refuses mismatches and disables redirects',async()=>{
 const expected=await expectedRelease();let wrong=false,broken=false,calls=0;
 const fetchImpl=async(url,opts)=>{calls++;assert.equal(opts.redirect,'error');const json=(value,status=200,headers={})=>Response.json(value,{status,headers});switch(url.pathname){
 case '/health/release':return json({...expected,version:wrong?'wrong':expected.version},200,{'Cache-Control':'no-store'});
 case '/health/ready':return json({ready:!broken,checks:{database:'ok',redis:'ok',storage:broken?'fail':'ok',worker:'ok'}},broken?503:200);
 case '/health/live':return json({alive:true});
 case '/api/projects':return json({},opts.headers.Origin?403:401);
 case '/studio/':return new Response(null,{status:200,headers:{'Content-Security-Policy':"frame-ancestors 'none'",'X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY'}});
 default:throw Error('Unexpected path');
 }};
 const base=new URL('http://127.0.0.1:8080');assert.equal((await runReleaseProbe(base,expected,{fetchImpl})).status,'passed');assert.equal(calls,6);
 wrong=true;await assert.rejects(runReleaseProbe(base,expected,{fetchImpl}));wrong=false;broken=true;await assert.rejects(runReleaseProbe(base,expected,{fetchImpl}));
});
