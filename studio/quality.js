// Streaming stereo mix analysis. K-weighted 400 ms windows at 100 ms hops,
// absolute/relative energy gating, and 4x windowed-sinc intersample estimate.
// This is an engineering meter, not a formally certified BS.1770 instrument.
const db=x=>x>0?20*Math.log10(x):null;
const loudness=x=>x>0?-.691+10*Math.log10(x):null;
const mean=a=>a.reduce((s,v)=>s+v,0)/a.length;
const threshold=10**((-70+.691)/10);
const sinc=x=>Math.abs(x)<1e-12?1:Math.sin(Math.PI*x)/(Math.PI*x);
function filters(rate){
 const shelfK=Math.tan(Math.PI*1681.974450955533/rate),v=10**(3.999843853973347/20),vB=v**.4996667741545416,q=.7071752369554196,k=shelfK,d=1+k/q+k*k;
 const shelf=[(v+vB*k/q+k*k)/d,2*(k*k-v)/d,(v-vB*k/q+k*k)/d,2*(k*k-1)/d,(1-k/q+k*k)/d];
 const h=Math.tan(Math.PI*38.13547087602444/rate),hq=.5003270373238773,hd=1+h/hq+h*h;
 return [shelf,[1,-2,1,2*(h*h-1)/hd,(1-h/hq+h*h)/hd]];
}
class Filter{
 constructor(c){this.c=c;this.z1=0;this.z2=0;}
 sample(x){const c=this.c,y=c[0]*x+this.z1;this.z1=c[1]*x-c[3]*y+this.z2;this.z2=c[2]*x-c[4]*y;return y;}
}
const TAPS=16;
const phases=[.25,.5,.75].map(p=>{
 const a=Array.from({length:TAPS},(_,j)=>{const x=j-(TAPS/2-1+p),u=x/(TAPS/2);return Math.abs(u)<1?sinc(x)*(.42+.5*Math.cos(Math.PI*u)+.08*Math.cos(2*Math.PI*u)):0;});
 const sum=a.reduce((s,v)=>s+v,0);return Float64Array.from(a,v=>v/sum);
});
class Peak{
 constructor(){this.l=new Float64Array(TAPS*2);this.r=new Float64Array(TAPS*2);this.i=0;this.peak=0;}
 sample(l,r){const i=this.i;this.l[i]=this.l[i+TAPS]=l;this.r[i]=this.r[i+TAPS]=r;this.i=(i+1)%TAPS;
  for(const c of phases){let a=0,b=0;for(let j=0;j<TAPS;j++){a+=this.l[this.i+j]*c[j];b+=this.r[this.i+j]*c[j];}this.peak=Math.max(this.peak,Math.abs(a),Math.abs(b));}
 }
}
export class StereoQuality {
 constructor(rate){if(![44100,48000,96000].includes(rate))throw Error('Unsupported analysis sample rate');this.rate=rate;this.hop=rate/10;this.maxFrames=rate*184;this.frames=0;this.energy=0;this.hops=[];this.gates=[];this.momentaryMax=0;this.shortTermMax=0;this.samplePeak=0;this.clippedFrames=0;this.peak=new Peak();this.done=false;this.filters=[0,1].map(()=>filters(rate).map(c=>new Filter(c)));}
 push(left,right){if(this.done||!(left instanceof Float32Array)||!(right instanceof Float32Array)||left.length!==right.length||this.frames+left.length>this.maxFrames)throw Error('Invalid or oversized analysis block');
  for(let i=0;i<left.length;i++){
   const l=left[i],r=right[i];if(!Number.isFinite(l)||!Number.isFinite(r))throw Error('Non-finite PCM sample');
   const p=Math.max(Math.abs(l),Math.abs(r));this.samplePeak=Math.max(this.samplePeak,p);if(p>1)this.clippedFrames++;this.peak.sample(l,r);
   const a=this.filters[0][1].sample(this.filters[0][0].sample(l)),b=this.filters[1][1].sample(this.filters[1][0].sample(r));this.energy+=a*a+b*b;this.frames++;
   if(this.frames%this.hop===0){this.hops.push(this.energy/this.hop);this.energy=0;if(this.hops.length>30)this.hops.shift();
    if(this.hops.length>=4){const m=mean(this.hops.slice(-4));this.momentaryMax=Math.max(this.momentaryMax,m);if(m>=threshold)this.gates.push(m);}
    if(this.hops.length===30)this.shortTermMax=Math.max(this.shortTermMax,mean(this.hops));
   }
  }
 }
 result(){if(this.done)throw Error('Analysis already finalized');this.done=true;
  // Flush delayed intersample reconstruction at the end; do not add loudness frames.
  for(let j=0;j<TAPS;j++)this.peak.sample(0,0);
  const relative=this.gates.length?mean(this.gates)/10:Infinity,accepted=this.gates.filter(x=>x>=relative);
  return {method:'browser-float-4x-estimate',durationSeconds:this.frames/this.rate,integratedLufs:accepted.length?loudness(mean(accepted)):null,samplePeakDbfs:db(this.samplePeak),truePeakDbtp:db(Math.max(this.peak.peak,this.samplePeak)),maxMomentaryLufs:this.frames>=this.hop*4?loudness(this.momentaryMax):null,maxShortTermLufs:this.frames>=this.hop*30?loudness(this.shortTermMax):null,overloadFrames:this.clippedFrames};
 }
}
