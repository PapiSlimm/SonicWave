// SonicWave L100.8 — deterministic, stateful stereo DSP used in AudioWorklet
// and server-side PCM rendering. No external samples or plug-in dependencies.
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
const gain=d=>10**(d/20);
const num=(v,a,b,label)=>{if(typeof v!=='number'||!Number.isFinite(v)||v<a||v>b)throw Error('Invalid '+label);return v;};
const bool=(v,label)=>{if(typeof v!=='boolean')throw Error('Invalid '+label);return v;};
export const DSP_LIMITS=Object.freeze({maxTracks:16,maxBuses:8,maxSeconds:180,maxFrames:50000000,tailSeconds:4,maxPoints:64});
export const LANES=Object.freeze({gainDb:{min:-60,max:12,label:'Volume (dB)'},delayMix:{min:0,max:1,label:'Delay wet mix'},reverbMix:{min:0,max:1,label:'Reverb wet mix'}});
export function defaultEffects(master=false){return {
 eq:{enabled:false,lowHz:120,lowDb:0,midHz:1100,midDb:0,midQ:1,highHz:6500,highDb:0},
 compressor:{enabled:false,thresholdDb:-18,ratio:3,attackMs:10,releaseMs:100,makeupDb:0},
 delay:{enabled:false,timeMs:250,feedback:.3,mix:.18},
 reverb:{enabled:false,decaySec:1.2,mix:.15},
 limiter:{enabled:master,ceilingDb:-1,releaseMs:80}
};}
const SHAPES={
 eq:{lowHz:[40,400],lowDb:[-18,18],midHz:[80,12000],midDb:[-18,18],midQ:[.2,8],highHz:[2000,18000],highDb:[-18,18]},
 compressor:{thresholdDb:[-60,0],ratio:[1,20],attackMs:[1,100],releaseMs:[20,1000],makeupDb:[-12,18]},
 delay:{timeMs:[40,800],feedback:[0,.65],mix:[0,1]},
 reverb:{decaySec:[.2,2.5],mix:[0,1]},
 limiter:{ceilingDb:[-12,0],releaseMs:[20,300]}
};
export function validateEffects(raw,master=false){
 const d=defaultEffects(master);if(raw===undefined)return d;
 if(!raw||typeof raw!=='object'||Array.isArray(raw))throw Error('Invalid effects rack');
 for(const name of Object.keys(raw)){if(!Object.hasOwn(SHAPES,name))throw Error('Unknown effect');const obj=raw[name];if(!obj||typeof obj!=='object'||Array.isArray(obj))throw Error('Invalid effect '+name);
  for(const k of Object.keys(obj)){if(k==='enabled')d[name][k]=bool(obj[k],name+'.enabled');else{if(!Object.hasOwn(SHAPES[name],k))throw Error('Unknown effect parameter');const range=SHAPES[name][k];d[name][k]=num(obj[k],range[0],range[1],name+'.'+k);}}
 }return d;
}
export function validateAutomation(raw){
 if(raw===undefined)return {};
 if(!raw||typeof raw!=='object'||Array.isArray(raw))throw Error('Invalid automation');
 const result={};for(const key of Object.keys(raw)){
  if(!Object.hasOwn(LANES,key)||!Array.isArray(raw[key])||raw[key].length>DSP_LIMITS.maxPoints)throw Error('Invalid automation lane');
  let previous=-1;result[key]=raw[key].map(p=>{if(!p||typeof p!=='object'||Array.isArray(p)||Object.keys(p).some(k=>k!=='time'&&k!=='value'))throw Error('Invalid automation point');const t=num(p.time,0,3600,'automation time');if(t<=previous)throw Error('Automation points must have unique increasing times');previous=t;return {time:t,value:num(p.value,LANES[key].min,LANES[key].max,'automation value')};});
 }return result;
}
const processed=c=>c.effects!==undefined||c.automation!==undefined;
export function usesDSP(state){return state.masterEffects!==undefined||state.masterAutomation!==undefined||state.tracks.some(processed)||!!state.buses?.some(processed);}
// Buses that need their own processor. A muted bus is silent, so its rack is skipped.
export function activeDSPBuses(state){return (state.buses||[]).filter(b=>processed(b)&&!b.muted);}
export function activeDSPTracks(state){const solo=state.tracks.some(t=>t.solo&&!t.muted);return state.tracks.filter(t=>!t.muted&&(!solo||t.solo)&&t.clips.length);}
export function effectTail(state){
 if(!usesDSP(state))return 0;
 const racks=[state.masterEffects,...[...activeDSPTracks(state),...activeDSPBuses(state)].map(c=>c.effects)];return racks.some(x=>x?.delay?.enabled||x?.reverb?.enabled)?DSP_LIMITS.tailSeconds:0;
}
export function assertDSPBudget(state,end,rate=state.sampleRate||48000){
 if(!usesDSP(state))return;
 const count=activeDSPTracks(state).length,buses=activeDSPBuses(state).length;
 if(!Number.isFinite(end)||end<0||end>DSP_LIMITS.maxSeconds+.001||count>DSP_LIMITS.maxTracks||buses>DSP_LIMITS.maxBuses||Math.ceil((end+effectTail(state))*rate)*(count+buses+1)>DSP_LIMITS.maxFrames)throw Error('DSP render budget exceeded: limit 16 active tracks, 8 buses with effects, 180 seconds and 50 million stereo bus frames');
}
export function automationValue(points,time,fallback){
 if(!points?.length)return fallback;
 if(time<=points[0].time)return points[0].value;
 for(let i=1;i<points.length;i++)if(time<=points[i].time){const a=points[i-1],b=points[i];return a.value+(b.value-a.value)*(time-a.time)/(b.time-a.time);}
 return points[points.length-1].value;
}
export function setAutomationPoint(raw,lane,time,value){
 const lanes=validateAutomation(raw);if(!Object.hasOwn(LANES,lane))throw Error('Unknown lane');
 time=Math.round(num(time,0,3600,'automation time')*1000)/1000;
 value=num(value,LANES[lane].min,LANES[lane].max,'automation value');
 const next=(lanes[lane]||[]).filter(p=>Math.abs(p.time-time)>.0005);next.push({time,value});next.sort((a,b)=>a.time-b.time);return validateAutomation({...lanes,[lane]:next});
}
// Compile automation once. Keep absolute fractional sample boundaries and
// restart the numeric recurrence on deterministic 128-frame boundaries and
// at every segment transition. No callback-sized allocations or per-sample
// exponentiation on a normal gain ramp; arbitrary chunks use the same clock.
const ANCHOR_FRAMES=128;
// Correct the floating multiplication at exact/near-exact sample boundaries
// against the reference sample clock frame/sr.
function afterTime(time,sr){
 let frame=Math.floor(time*sr);
 if(frame/sr>time)frame--;
 if((frame+1)/sr<=time)frame++;
 return frame+1;
}
class FrameLane {
 constructor(points,sr,exponential){
  this.sr=sr;this.exponential=exponential;this.index=0;this.baseFrame=-Infinity;this.values=new Float64Array(ANCHOR_FRAMES);
  const hold=(until,value)=>({until,start:0,duration:1,base:value,delta:0,step:exponential?1:0});
  this.segments=[hold(afterTime(points[0].time,sr),points[0].value)];
  for(let i=1;i<points.length;i++){
   const a=points[i-1],b=points[i],duration=b.time-a.time,delta=b.value-a.value;
   const slope=delta/(duration*sr);
   // A sub-sample interval can contain at most one sample. Avoid an
   // unbounded multiplier even with extreme, representable input times.
   const step=duration*sr<1?exponential?1:0:exponential?gain(slope):slope;
   this.segments.push({until:afterTime(b.time,sr),start:a.time,duration,base:a.value,delta,step});
  }
  this.segments.push(hold(Infinity,points[points.length-1].value));
 }
 // Fill a fixed, reusable control-rate block, even for a partial host callback.
 // All audio-rate reads are contiguous scalar accesses. Absolute boundaries
 // make output independent of callback partitioning and seek preparation.
 prepare(baseFrame){
  if(this.baseFrame===baseFrame)return;
  this.baseFrame=baseFrame;
  const end=baseFrame+ANCHOR_FRAMES,values=this.values,exp=this.exponential,segments=this.segments;
  let frame=baseFrame;
  while(frame<end){
   while(frame>=segments[this.index].until)this.index++;
   const s=segments[this.index],stop=Math.min(end,s.until);
   const v=s.base+(s.delta===0?0:s.delta*clamp((frame/this.sr-s.start)/s.duration,0,1));
   let value=exp?gain(v):v;
   if(exp){for(;frame<stop;frame++){values[frame-baseFrame]=value;value*=s.step;}}
   else{for(;frame<stop;frame++){values[frame-baseFrame]=clamp(value,0,1);value+=s.step;}}
  }
 }
}
function lane(points,sr,exponential=false){return points?.length?new FrameLane(points,sr,exponential):null;}
function coeff(type,f,db,q,sr){
 const A=10**(db/40),w=2*Math.PI*clamp(f,10,sr*.45)/sr,c=Math.cos(w),s=Math.sin(w);
 let b0,b1,b2,a0,a1,a2;
 if(type==='peak'){const alpha=s/(2*q);b0=1+alpha*A;b1=-2*c;b2=1-alpha*A;a0=1+alpha/A;a1=-2*c;a2=1-alpha/A;}
 else{const alpha=s/Math.SQRT2,beta=2*Math.sqrt(A)*alpha;
  if(type==='low'){b0=A*((A+1)-(A-1)*c+beta);b1=2*A*((A-1)-(A+1)*c);b2=A*((A+1)-(A-1)*c-beta);a0=(A+1)+(A-1)*c+beta;a1=-2*((A-1)+(A+1)*c);a2=(A+1)+(A-1)*c-beta;}
  else{b0=A*((A+1)+(A-1)*c+beta);b1=-2*A*((A-1)+(A+1)*c);b2=A*((A+1)+(A-1)*c-beta);a0=(A+1)-(A-1)*c+beta;a1=2*((A-1)-(A+1)*c);a2=(A+1)-(A-1)*c-beta;}
 }return [b0/a0,b1/a0,b2/a0,a1/a0,a2/a0];
}
class Biquad{
 constructor(c){this.b0=c[0];this.b1=c[1];this.b2=c[2];this.a1=c[3];this.a2=c[4];this.z1=[0,0];this.z2=[0,0];}
 sample(x,ch){const y=this.b0*x+this.z1[ch];this.z1[ch]=this.b1*x-this.a1*y+this.z2[ch];this.z2[ch]=this.b2*x-this.a2*y;return y;}
}
// Delay uses identical left/right ring lengths. Reverb keeps eight distinct
// ring lengths in one preallocated Float32 bank and keeps the original
// Float64 feedback-filter state. No change to arithmetic or impulse response.
class CombBank{
 constructor(sr,decay){
  this.starts=new Int32Array(8);this.ends=new Int32Array(8);this.positions=new Int32Array(8);
  this.filtered=new Float64Array(8);this.feedback=new Float64Array(8);
  const times=[.0297,.0371,.0411,.0437];let total=0;
  for(let ch=0;ch<2;ch++)for(let k=0;k<4;k++){
   const i=ch*4+k,sec=times[k]+ch*.0017;
   this.starts[i]=this.positions[i]=total;total+=Math.max(1,Math.round(sr*sec));this.ends[i]=total;this.feedback[i]=10**(-3*sec/decay);
  }
  this.data=new Float32Array(total);
 }
}
const clean=x=>Number.isFinite(x)?clamp(x,-128,128):0;
export class StereoDSP{
 constructor({sampleRate:sr,effects,automation,gainDb=0,pan=0,master=false,startSeconds=0}){
  this.sr=num(sr,8000,192000,'sample rate');this.fx=validateEffects(effects,master);this.automation=validateAutomation(automation);this.frame=Math.round(num(startSeconds,0,3600,"DSP start position")*sr);this.master=master;
  this.gainLane=lane(this.automation.gainDb,sr,true);this.delayLane=this.fx.delay.enabled?lane(this.automation.delayMix,sr):null;this.reverbLane=this.fx.reverb.enabled?lane(this.automation.reverbMix,sr):null;
  this.fixedGain=gain(gainDb);this.panL=Math.min(1,1-clamp(pan,-1,1));this.panR=Math.min(1,1+clamp(pan,-1,1));
  const e=this.fx.eq;this.filters=e.enabled?[new Biquad(coeff('low',e.lowHz,e.lowDb,1,sr)),new Biquad(coeff('peak',e.midHz,e.midDb,e.midQ,sr)),new Biquad(coeff('high',e.highHz,e.highDb,1,sr))]:[];
  const c=this.fx.compressor;this.compGain=1;this.compThreshold=gain(c.thresholdDb);this.compPower=1-1/c.ratio;this.compAttack=Math.exp(-1/(c.attackMs*.001*sr));this.compRelease=Math.exp(-1/(c.releaseMs*.001*sr));this.makeup=gain(c.makeupDb);
  const delayLength=Math.max(1,Math.round(sr*this.fx.delay.timeMs*.001));
  this.delay=this.fx.delay.enabled?[new Float32Array(delayLength),new Float32Array(delayLength)]:null;this.delayIndex=0;
  const rv=this.fx.reverb;this.combs=rv.enabled?new CombBank(sr,rv.decaySec):null;
  this.limitGain=1;this.ceiling=gain(this.fx.limiter.ceilingDb);this.limitRelease=Math.exp(-1/(this.fx.limiter.releaseMs*.001*sr));
 }
 process(inL,inR,outL,outR,length=outL.length,offset=0){
  if(!Number.isSafeInteger(length)||!Number.isSafeInteger(offset)||length<0||offset<0||offset+length>outL.length||offset+length>outR.length)throw Error("Invalid DSP block");
  // Keep audio-rate state local; the only changing state written back once
  // per call is the monotonic sample clock and the two dynamics envelopes.
  const c=this.fx.compressor,delay=this.fx.delay,lim=this.fx.limiter;
  const compOn=c.enabled,limOn=lim.enabled,filters=this.filters;
  const delayL=this.delay?.[0],delayR=this.delay?.[1],feedback=delay.feedback;
  const comb=this.combs,rvMix=this.fx.reverb.mix;
  const combData=comb?.data,combStarts=comb?.starts,combEnds=comb?.ends,combPositions=comb?.positions,combFiltered=comb?.filtered,combFeedback=comb?.feedback;
  const gainLane=this.gainLane,delayLane=this.delayLane,reverbLane=this.reverbLane;
  const fixedGain=this.fixedGain,panL=this.panL,panR=this.panR,threshold=this.compThreshold,power=this.compPower;
  const attack=this.compAttack,release=this.compRelease,makeup=this.makeup,ceiling=this.ceiling,limitRelease=this.limitRelease;
  let frame=this.frame,compGain=this.compGain,limitGain=this.limitGain,delayIndex=this.delayIndex;
  const hasLanes=gainLane||delayLane||reverbLane,gValues=gainLane?.values,dValues=delayLane?.values,rValues=reverbLane?.values;
  let i=offset,end=offset+length;
  while(i<end){
   const base=Math.floor(frame/ANCHOR_FRAMES)*ANCHOR_FRAMES,controlIndex=frame-base;
   if(gainLane)gainLane.prepare(base);if(delayLane)delayLane.prepare(base);if(reverbLane)reverbLane.prepare(base);
   const stop=hasLanes?Math.min(end,i+ANCHOR_FRAMES-controlIndex):end;
   for(let p=controlIndex;i<stop;i++,p++,frame++){
   const input=inL?.[i]??0;let l=clean(input),r=clean(inR?.[i]??input);
   for(let k=0;k<filters.length;k++){const f=filters[k];l=f.sample(l,0);r=f.sample(r,1);}
   if(compOn){const peak=Math.max(Math.abs(l),Math.abs(r)),target=peak>threshold?(threshold/peak)**power:1;const smooth=target<compGain?attack:release;compGain=target+(compGain-target)*smooth;const g=compGain*makeup;l*=g;r*=g;}
   if(delayL){const wet=dValues?dValues[p]:delay.mix,dl=delayL[delayIndex],dr=delayR[delayIndex];delayL[delayIndex]=l+dl*feedback;delayR[delayIndex]=r+dr*feedback;if(++delayIndex===delayL.length)delayIndex=0;l=l*(1-wet)+dl*wet;r=r*(1-wet)+dr*wet;}
   if(comb){const wet=rValues?rValues[p]:rvMix;let rl=0,rr=0;
    for(let k=0;k<4;k++){
     const right=k+4,li=combPositions[k],ri=combPositions[right],yl=combData[li],yr=combData[ri];
     const fl=.65*yl+.35*combFiltered[k],fr=.65*yr+.35*combFiltered[right];
     combFiltered[k]=fl;combFiltered[right]=fr;combData[li]=l+fl*combFeedback[k];combData[ri]=r+fr*combFeedback[right];
     combPositions[k]=li+1===combEnds[k]?combStarts[k]:li+1;combPositions[right]=ri+1===combEnds[right]?combStarts[right]:ri+1;rl+=yl;rr+=yr;
    }
    l=l*(1-wet)+rl*.25*wet;r=r*(1-wet)+rr*.25*wet;
   }
   const g=gValues?gValues[p]:fixedGain;l*=g*panL;r*=g*panR;
   if(limOn){const peak=Math.max(Math.abs(l),Math.abs(r),1e-12),target=Math.min(1,ceiling/peak);limitGain=target<limitGain?target:target+(limitGain-target)*limitRelease;l*=limitGain;r*=limitGain;l=clamp(l,-ceiling,ceiling);r=clamp(r,-ceiling,ceiling);}
   outL[i]=clean(l);outR[i]=clean(r);
  }
  }
  this.frame=frame;this.compGain=compGain;this.limitGain=limitGain;this.delayIndex=delayIndex;
 }
}
