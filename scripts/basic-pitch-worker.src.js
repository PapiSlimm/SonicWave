// Source of studio/vendor/basic-pitch/worker.js. One job per worker: the page terminates it afterwards,
// which also frees every tensor. Audio never leaves the device.
import {BasicPitch} from '@spotify/basic-pitch/esm/inference.js';
import {outputToNotesPoly,noteFramesToTime} from '@spotify/basic-pitch/esm/toMidi.js';
import * as tf from '@tensorflow/tfjs';
// Software "GPUs" are far slower than the plain CPU path and can stall for minutes.
function realGpu(){try{const gl=new OffscreenCanvas(1,1).getContext('webgl2')||new OffscreenCanvas(1,1).getContext('webgl');if(!gl)return false;
 const info=gl.getExtension('WEBGL_debug_renderer_info'),name=String(gl.getParameter(info?info.UNMASKED_RENDERER_WEBGL:gl.RENDERER));
 return !/swiftshader|llvmpipe|softpipe|software|basic render/i.test(name);}catch{return false;}}
self.onmessage=async({data})=>{try{
 let backend='cpu';
 if(!data.forceCpu&&realGpu())try{if(await tf.setBackend('webgl'))backend='webgl';}catch{/* no GPU in this worker */}
 if(backend==='cpu')await tf.setBackend('cpu');
 await tf.ready();self.postMessage({type:'backend',backend});
 const frames=[],onsets=[],model=new BasicPitch(new URL('model.json',self.location.href).href);
 await model.evaluateModel(data.audio,(f,o)=>{for(const x of f)frames.push(x);for(const x of o)onsets.push(x);},p=>self.postMessage({type:'progress',value:p}));
 // Spotify's defaults: onset 0.5, frame 0.3, shortest note 11 frames (about 130 ms).
 const notes=noteFramesToTime(outputToNotesPoly(frames,onsets,.5,.3,data.minFrames||11)).map(n=>({start:n.startTimeSeconds,duration:n.durationSeconds,pitch:n.pitchMidi,amplitude:n.amplitude}));
 self.postMessage({type:'done',notes});
}catch(e){self.postMessage({type:'error',error:String(e?.message||e)});}};
