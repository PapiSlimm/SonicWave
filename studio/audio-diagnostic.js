// Local-only, bounded loopback marker generator and correlation analysis.
// The timebase is one AudioContext. This measures the selected loop's
// round-trip path, not an isolated driver latency or MediaRecorder offset.
export const DIAGNOSTIC_VERSION='1.1.0';
export function diagnosticPlan(rate){
 if(!Number.isInteger(rate)||rate<8000||rate>192000)throw Error('Unsupported diagnostic sample rate');
 const markerFrames=Math.round(rate*.032),frames=Math.ceil(rate*6.25);
 const positions=Array.from({length:6},(_,i)=>Math.round((.25+i)*rate));
 return {rate,frames,markerFrames,positions,maxDelayFrames:Math.floor(.75*rate)};
}
export function markerWave(rate){
 const {markerFrames:n}=diagnosticPlan(rate),out=new Float32Array(n);
 const lo=480,hi=Math.min(3200,rate*.39);
 for(let i=0;i<n;i++){const t=i/rate,duration=n/rate,window=.5-.5*Math.cos(2*Math.PI*i/(n-1));
  // Fixed quiet peak <= .025 FS (~-32 dBFS), tapered to avoid sharp clicks.
  out[i]=.025*window*Math.sin(2*Math.PI*(lo*t+(hi-lo)*t*t/(2*duration)));
 }return out;
}
export function makeDiagnosticSignal(rate){
 const plan=diagnosticPlan(rate),samples=new Float32Array(plan.frames),marker=markerWave(rate);
 for(const pos of plan.positions)samples.set(marker,pos);
 return {plan,samples};
}
const round=(x,n=3)=>Number(x.toFixed(n));
const median=arr=>{const a=arr.slice().sort((x,y)=>x-y),i=Math.floor(a.length/2);return a.length%2?a[i]:(a[i-1]+a[i])/2;};
export function analyzeLoopback(samples,rate,capture={}){
 const plan=diagnosticPlan(rate),marker=markerWave(rate);
 if(!(samples instanceof Float32Array)||samples.length!==plan.frames)throw Error('Unexpected diagnostic capture length');
 let peak=0,clipped=0,invalid=0;
 for(const x of samples){if(!Number.isFinite(x)){invalid++;continue;}const a=Math.abs(x);peak=Math.max(peak,a);if(a>=.99)clipped++;}
 if(invalid)throw Error('Invalid input samples');
 const stride=Math.max(1,Math.ceil(rate/12000)),minRms=.0001;
 let coarseEnergy=0,coarseCount=0,fullEnergy=0;
 for(let j=0;j<marker.length;j++){fullEnergy+=marker[j]*marker[j];if(j%stride===0){coarseEnergy+=marker[j]*marker[j];coarseCount++;}}
 function correlation(offset,step,energy,n){
  let dot=0,power=0;
  for(let j=0;j<marker.length;j+=step){const x=samples[offset+j];dot+=x*marker[j];power+=x*x;}
  if(power<n*minRms*minRms||power===0)return 0;
  return dot/Math.sqrt(power*energy);
 }
 const readings=[];
 for(const [index,pos] of plan.positions.entries()){
  const count=Math.floor(plan.maxDelayFrames/stride)+1,scores=new Float32Array(count);
  let best=0,bestIndex=0;
  for(let i=0;i<count;i++){const score=Math.abs(correlation(pos+i*stride,stride,coarseEnergy,coarseCount));scores[i]=score;if(score>best){best=score;bestIndex=i;}}
  // Inspect a second well-separated echo/correlation peak; do not choose one
  // apparent path when two comparably plausible paths exist.
  let alternate=0;const separation=Math.ceil(rate*.015/stride);
  for(let i=0;i<count;i++)if(Math.abs(i-bestIndex)>separation)alternate=Math.max(alternate,scores[i]);
  let delay=bestIndex*stride,signed=0;
  for(let d=Math.max(0,delay-2*stride),end=Math.min(plan.maxDelayFrames,delay+2*stride);d<=end;d++){
   const score=correlation(pos+d,1,fullEnergy,marker.length);if(Math.abs(score)>Math.abs(signed)){signed=score;delay=d;}
  }
  const confidence=Math.abs(signed);
  const reason=confidence<.60?'not_detected':alternate>=.60&&alternate>=best*.82?'ambiguous':null;
  readings.push({marker:index+1,status:reason??'detected',delayFrames:reason?null:delay,delayMs:reason?null:round(delay/rate*1000),correlation:round(confidence),polarity:reason?null:signed<0?'inverted':'normal',alternateCorrelation:round(alternate)});
 }
 const accepted=readings.filter(x=>x.status==='detected'),delays=accepted.map(x=>x.delayFrames/rate*1000);
 const stat=v=>Number.isSafeInteger(v)&&v>=0&&v<=plan.frames?v:null;
 const captureStats={receivedFrames:stat(capture.receivedFrames),missingFrames:stat(capture.missingFrames),invalidFrames:stat(capture.invalidFrames),gapFrames:stat(capture.gapFrames)};
 const flags=[];
 if(clipped)flags.push('clipping_detected');
 if(accepted.length!==plan.positions.length)flags.push('missing_or_ambiguous_markers');
 if(captureStats.receivedFrames===null||captureStats.missingFrames===null||captureStats.gapFrames===null||captureStats.invalidFrames===null)flags.push('capture_continuity_unavailable');
 else if(captureStats.receivedFrames!==plan.frames||captureStats.missingFrames||captureStats.gapFrames||captureStats.invalidFrames)flags.push('capture_incomplete');
 const usable=delays.length>=3&&!clipped;
 let estimate=null;
 if(usable){const middle=median(delays);estimate={medianMs:round(middle),minMs:round(Math.min(...delays)),maxMs:round(Math.max(...delays)),spreadMs:round(Math.max(...delays)-Math.min(...delays)),medianAbsoluteDeviationMs:round(median(delays.map(x=>Math.abs(x-middle))))};if(estimate.spreadMs>10)flags.push('marker_spread_over_10_ms');}
 return {schema:'sonicwave-audio-diagnostic-v1',appVersion:DIAGNOSTIC_VERSION,measurement:'audio-context-loopback',sampleRate:rate,captureSeconds:plan.frames/rate,searchWindowMs:plan.maxDelayFrames/rate*1000,expectedMarkers:plan.positions.length,detectedMarkers:accepted.length,status:!usable?'unreliable':flags.length?'partial':'measured',estimate,readings,peakDbfs:peak>0?round(20*Math.log10(peak)):null,clippedFrames:clipped,capture:captureStats,flags,limitations:'Selected round-trip path only. Missing markers or frame gaps are not a count of physical audio underruns. Not MediaRecorder clip placement or an automatic compensation value.'};
}
