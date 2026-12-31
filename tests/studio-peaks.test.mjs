import {test} from 'node:test';
import assert from 'node:assert/strict';
import {buildPeakPyramid,columnPeaks,selectTier,TIER_SIZES} from '../studio/peaks.js';

const noise=(n,amp=.1)=>Float32Array.from({length:n},(_,i)=>amp*Math.sin(i*.37));
test('pyramid tiers are 64/512/4096/32768 and bounded in size',()=>{
 const p=buildPeakPyramid([noise(500000)]);
 assert.deepEqual(p.tiers.map(t=>t.samplesPerBucket),[...TIER_SIZES]);
 assert.equal(p.tiers[0].peaks.length/2,Math.ceil(500000/64));
});
test('a single-sample spike is never missed at any zoom (legacy drawer sampled ~30 pts/column)',()=>{
 const n=480000,ch=noise(n),spike=123457;ch[spike]=.98;
 const p=buildPeakPyramid([ch]);
 for(const width of [50,400,1600,4096]){
  const {peaks}=columnPeaks(p,[ch],0,n,width);
  let max=0;for(let x=0;x<width;x++)max=Math.max(max,peaks[x*2+1]);
  assert.ok(max>=.98,`width ${width} lost the spike (${max})`);
 }
});
test('uses every channel: a negative spike on the right channel is visible',()=>{
 const n=96000,l=noise(n),r=noise(n);r[40001]=-.9;
 const {peaks}=columnPeaks(buildPeakPyramid([l,r]),[l,r],0,n,300);
 let min=0;for(let x=0;x<300;x++)min=Math.min(min,peaks[x*2]);assert.ok(min<=-.899);
});
test('exact: zoomed past tier 0 reads raw samples and matches brute force',()=>{
 const n=4000,ch=Float32Array.from({length:n},(_,i)=>Math.sin(i*.01)*Math.cos(i*.003));
 const p=buildPeakPyramid([ch]),width=100,{peaks}=columnPeaks(p,[ch],1000,2000,width);
 for(let x=0;x<width;x++){let lo=Infinity,hi=-Infinity;for(let i=1000+x*20;i<1000+(x+1)*20;i++){lo=Math.min(lo,ch[i]);hi=Math.max(hi,ch[i]);}
  assert.equal(peaks[x*2],lo);assert.equal(peaks[x*2+1],hi);}
});
test('work is bounded: ~10-minute stereo clip drawn at 1600px reads O(width) buckets',()=>{
 const n=48000*600,l=new Float32Array(n),p=buildPeakPyramid([l]);
 const {reads}=columnPeaks(p,[l],0,n,1600);
 assert.ok(reads<1600*12,`reads=${reads}`);
});
test('tier selection picks the coarsest tier no wider than a pixel',()=>{
 const p=buildPeakPyramid([noise(70000)]);
 assert.equal(selectTier(p,10),null);assert.equal(selectTier(p,64).samplesPerBucket,64);
 assert.equal(selectTier(p,600).samplesPerBucket,512);assert.equal(selectTier(p,1e9).samplesPerBucket,32768);
});
test('NaN/Infinity samples and empty/degenerate input cannot poison the pyramid or the output',()=>{
 const ch=noise(10000);ch[10]=NaN;ch[5000]=Infinity;
 const p=buildPeakPyramid([ch]);
 for(const t of p.tiers)for(const v of t.peaks)assert.ok(Number.isFinite(v));
 const {peaks}=columnPeaks(p,[ch],0,10000,200);for(const v of peaks)assert.ok(Number.isFinite(v));
 assert.equal(buildPeakPyramid([]).length,0);
 assert.equal(columnPeaks(buildPeakPyramid([]),[],0,0,10).peaks.length,20);
 assert.equal(columnPeaks(p,[ch],0,10000,0).peaks.length,0);
});
test('a window starting past the end or overrunning it stays in range',()=>{
 const ch=noise(5000),p=buildPeakPyramid([ch]);
 for(const [s,l] of [[4900,1000],[9999,10],[-50,100]]){const {peaks}=columnPeaks(p,[ch],s,l,40);for(const v of peaks)assert.ok(Number.isFinite(v)&&Math.abs(v)<=1);}
});
