import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {StereoQuality} from '../studio/quality.js';
function fixture(rate,duration=4,frequency=997,amp=.25,phase=.31){
 return Float32Array.from({length:Math.round(rate*duration)},(_,i)=>amp*Math.sin(2*Math.PI*frequency*i/rate+phase));
}
function scan(rate,l,r=l,block=4096){const q=new StereoQuality(rate);for(let i=0;i<l.length;i+=block)q.push(l.subarray(i,i+block),r.subarray(i,i+block));return q.result();}
function reference(rate,l,r){
 const b=Buffer.alloc(l.length*8);for(let i=0;i<l.length;i++){b.writeFloatLE(l[i],i*8);b.writeFloatLE(r[i],i*8+4);}
 const p=spawnSync('ffmpeg',['-hide_banner','-nostats','-f','f32le','-ar',String(rate),'-ac','2','-i','pipe:0','-af','ebur128=peak=sample+true:framelog=verbose','-f','null','-'],{input:b,maxBuffer:1024*1024});assert.equal(p.status,0,p.stderr.toString());const summary=p.stderr.toString().split('Summary:').at(-1);return {integrated:Number(summary.match(/I:\s+(-?[\d.]+) LUFS/)[1]),peak:Number(summary.match(/True peak:\s+Peak:\s+(-?[\d.]+) dBFS/)[1])};
}
test('Quality: silence and sub-400 ms do not fabricate integrated loudness',()=>{
 const zero=new Float32Array(48000);const q=scan(48000,zero);assert.equal(q.integratedLufs,null);assert.equal(q.samplePeakDbfs,null);assert.equal(q.truePeakDbtp,null);
 const short=scan(48000,fixture(48000,.2));assert.equal(short.integratedLufs,null);assert.equal(short.maxMomentaryLufs,null);assert.ok(short.samplePeakDbfs<0);
});
test('Quality: exact chunk invariance, stereo energy, +6 dB gain and clipping',()=>{
 const x=fixture(48000,1),y=Float32Array.from(x,v=>v*2),q=scan(48000,x),q2=scan(48000,y);
 assert.deepEqual(q,scan(48000,x,x,573));assert.ok(Math.abs(q2.integratedLufs-q.integratedLufs-6.0206)<.001);
 const mono=scan(48000,x,new Float32Array(x.length));assert.ok(Math.abs(q.integratedLufs-mono.integratedLufs-3.0103)<.001);
 const overload=scan(48000,fixture(48000,1,997,1.2));assert.ok(overload.overloadFrames>0&&overload.samplePeakDbfs>0);
});
test('Quality: intersample estimate detects peaks above discrete samples',()=>{
 const x=fixture(48000,1,12000,1.15,Math.PI/4);const q=scan(48000,x);assert.ok(q.samplePeakDbfs<0);assert.ok(q.truePeakDbtp>0);assert.ok(q.truePeakDbtp-q.samplePeakDbfs>2);
});
test('Quality: bounded and invalid inputs fail closed',()=>{
 const q=new StereoQuality(48000);assert.throws(()=>q.push(new Float32Array([NaN]),new Float32Array([0])));assert.throws(()=>new StereoQuality(8000));assert.throws(()=>q.push(new Float32Array(2),new Float32Array(1)));
 const done=new StereoQuality(48000);done.result();assert.throws(()=>done.result());assert.throws(()=>done.push(new Float32Array(1),new Float32Array(1)));
});
for(const rate of [44100,48000,96000])test('Quality: '+rate+' Hz K-weighted LUFS and true-peak estimate vs actual FFmpeg',t=>{
 if(spawnSync('ffmpeg',['-version'],{stdio:'ignore'}).status!==0)return t.skip('FFmpeg unavailable');
 const l=fixture(rate,4),r=fixture(rate,4,997,.13,.67),q=scan(rate,l,r),ff=reference(rate,l,r);
 console.log('reference',rate,JSON.stringify({browserLufs:q.integratedLufs,ffmpegLufs:ff.integrated,browserTp:q.truePeakDbtp,ffmpegTp:ff.peak}));
 assert.ok(Math.abs(q.integratedLufs-ff.integrated)<.25);assert.ok(Math.abs(q.truePeakDbtp-ff.peak)<.3);assert.ok(Number.isFinite(q.maxShortTermLufs));
});
test('Quality: absolute and relative gating excludes very quiet regions',()=>{
 const x=fixture(48000,6);for(let i=0;i<96000;i++)x[i]*=.00001;const q=scan(48000,x);
 const pure=scan(48000,x.subarray(96000));assert.ok(Math.abs(q.integratedLufs-pure.integratedLufs)<.35);
});
