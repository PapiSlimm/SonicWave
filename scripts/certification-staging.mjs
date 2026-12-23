// Collect a bounded, read-only probe record. No provider calls or deployment.
import {expectedRelease,validateTarget,runReleaseProbe} from './release-probe.mjs';
import {releaseFingerprint} from './certification-review.mjs';
try{
 const target=validateTarget(process.env.SONICWAVE_PROBE_URL||'',process.env.SONICWAVE_PROBE_CONFIRM);
 if(process.env.SONICWAVE_PROBE_CONFIRM!=='authorized-staging-readonly')throw Error('This evidence collector requires explicit authorized-staging-readonly confirmation');
 const release=await releaseFingerprint();
 const result=await runReleaseProbe(target,await expectedRelease());
 console.log(JSON.stringify({schema:'sonicwave-staging-probe-v1',origin:target.origin,release,recordedAt:new Date().toISOString(),result},null,2));
}catch(e){console.error('Staging evidence not collected:',e.name==='AssertionError'?'unexpected identity, dependency or security response':e.message);process.exitCode=1;}
