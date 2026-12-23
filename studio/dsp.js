// SonicWave L100.4 — deterministic, stateful stereo DSP used in AudioWorklet
// and server-side PCM rendering. No external samples or plug-in dependencies.
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
const gain=d=>10**(d/20);
const num=(v,a,b,label)=>{if(typeof v!=='number'||!Number.isFinite(v)||v<a||v>b)throw Error('Invalid '+label);return v;};
const bool=(v,label)=>{if(typeof v!=='boolean')throw Error('Invalid '+label);return v;};
export const DSP_LIMITS=Object.freeze({maxTracks:16,maxSeconds:180,maxFrames:50000000,tailSeconds:4,maxPoints:64});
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
export function usesDSP(state){return state.masterEffects!==undefined||state.masterAutomation!==undefined||state.tracks.some(t=>t.effects!==undefined||t.automation!==undefined);}
export function activeDSPTracks(state){const solo=state.tracks.some(t=>t.solo&&!t.muted);return state.tracks.filter(t=>!t.muted&&(!solo||t.solo)&&t.clips.length);}
export function effectTail(state){
 if(!usesDSP(state))return 0;
 const racks=[state.masterEffects,...activeDSPTracks(state).map(t=>t.effects)];return racks.some(x=>x?.delay?.enabled||x?.reverb?.enabled)?DSP_LIMITS.tailSeconds:0;
}
export function assertDSPBudget(state,end,rate=state.sampleRate||48000){
 if(!usesDSP(state))return;
 const count=activeDSPTracks(state).length;
 if(!Number.isFinite(end)||end<0||end>DSP_LIMITS.maxSeconds+.001||count>DSP_LIMITS.maxTracks||Math.ceil((end+effectTail(state))*rate)*(count+1)>DSP_LIMITS.maxFrames)throw Error('DSP render budget exceeded: limit 16 active tracks, 180 seconds and 50 million stereo bus frames');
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
function cursor(points,def){
 let idx=0;return t=>{if(!points?.length)return def;if(t<=points[0].time)return points[0].value;
 while(idx+1<points.length&&t>points[idx+1].time)idx++;
 if(idx+1>=points.length)return points[idx].value;
 const a=points[idx],b=points[idx+1];return a.value+(b.value-a.value)*(t-a.time)/(b.time-a.time);};
}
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
class Ring{
 constructor(n){this.data=new Float32Array(Math.max(1,n));this.i=0;this.filtered=0;}
 delay(x,feedback){const y=this.data[this.i];this.data[this.i]=x+y*feedback;if(++this.i===this.data.length)this.i=0;return y;}
 comb(x,feedback){const y=this.data[this.i];this.filtered=.65*y+.35*this.filtered;this.data[this.i]=x+this.filtered*feedback;if(++this.i===this.data.length)this.i=0;return y;}
}
const clean=x=>Number.isFinite(x)?clamp(x,-128,128):0;
export class StereoDSP{
 constructor({sampleRate:sr,effects,automation,gainDb=0,pan=0,master=false,startSeconds=0}){
  this.sr=num(sr,8000,192000,'sample rate');this.fx=validateEffects(effects,master);this.automation=validateAutomation(automation);this.frame=Math.round(startSeconds*sr);this.master=master;
  this.gainAt=cursor(this.automation.gainDb,gainDb);this.delayAt=cursor(this.automation.delayMix,this.fx.delay.mix);this.reverbAt=cursor(this.automation.reverbMix,this.fx.reverb.mix);
  this.fixedGain=gain(gainDb);this.panL=Math.min(1,1-clamp(pan,-1,1));this.panR=Math.min(1,1+clamp(pan,-1,1));
  const e=this.fx.eq;this.filters=e.enabled?[new Biquad(coeff('low',e.lowHz,e.lowDb,1,sr)),new Biquad(coeff('peak',e.midHz,e.midDb,e.midQ,sr)),new Biquad(coeff('high',e.highHz,e.highDb,1,sr))]:[];
  const c=this.fx.compressor;this.compGain=1;this.compThreshold=gain(c.thresholdDb);this.compPower=1-1/c.ratio;this.compAttack=Math.exp(-1/(c.attackMs*.001*sr));this.compRelease=Math.exp(-1/(c.releaseMs*.001*sr));this.makeup=gain(c.makeupDb);
  this.delay=this.fx.delay.enabled?[new Ring(Math.round(sr*this.fx.delay.timeMs*.001)),new Ring(Math.round(sr*this.fx.delay.timeMs*.001))]:null;
  const rv=this.fx.reverb;this.combs=rv.enabled?[0,1].map(ch=>[.0297,.0371,.0411,.0437].map(s=>{const sec=s+ch*.0017;return {ring:new Ring(Math.round(sr*sec)),feedback:10**(-3*sec/rv.decaySec)};})):null;
  this.limitGain=1;this.ceiling=gain(this.fx.limiter.ceilingDb);this.limitRelease=Math.exp(-1/(this.fx.limiter.releaseMs*.001*sr));
 }
 process(inL,inR,outL,outR,length=outL.length,offset=0){
  const c=this.fx.compressor,delay=this.fx.delay,lim=this.fx.limiter;
  for(let j=0;j<length;j++){const i=offset+j,t=this.frame++/this.sr;let l=clean(inL?.[i]??0),r=clean(inR?.[i]??inL?.[i]??0);
   for(let k=0;k<this.filters.length;k++){const f=this.filters[k];l=f.sample(l,0);r=f.sample(r,1);}
   if(c.enabled){const peak=Math.max(Math.abs(l),Math.abs(r)),target=peak>this.compThreshold?(this.compThreshold/peak)**this.compPower:1;const smooth=target<this.compGain?this.compAttack:this.compRelease;this.compGain=target+(this.compGain-target)*smooth;const g=this.compGain*this.makeup;l*=g;r*=g;}
   if(this.delay){const wet=this.delayAt(t),dl=this.delay[0].delay(l,delay.feedback),dr=this.delay[1].delay(r,delay.feedback);l=l*(1-wet)+dl*wet;r=r*(1-wet)+dr*wet;}
   if(this.combs){const wet=this.reverbAt(t);let rl=0,rr=0;for(let k=0;k<4;k++){const a=this.combs[0][k],b=this.combs[1][k];rl+=a.ring.comb(l,a.feedback);rr+=b.ring.comb(r,b.feedback);}l=l*(1-wet)+rl*.25*wet;r=r*(1-wet)+rr*.25*wet;}
   const g=this.automation.gainDb?.length?gain(this.gainAt(t)):this.fixedGain;l*=g*this.panL;r*=g*this.panR;
   if(lim.enabled){const peak=Math.max(Math.abs(l),Math.abs(r),1e-12),target=Math.min(1,this.ceiling/peak);this.limitGain=target<this.limitGain?target:target+(this.limitGain-target)*this.limitRelease;l*=this.limitGain;r*=this.limitGain;l=clamp(l,-this.ceiling,this.ceiling);r=clamp(r,-this.ceiling,this.ceiling);}
   outL[i]=clean(l);outR[i]=clean(r);
  }
 }
}
