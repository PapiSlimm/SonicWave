import {StereoDSP} from './dsp.js';
class SonicWaveDSP extends AudioWorkletProcessor{
 constructor(options){
  super();const p=options.processorOptions||{};
  this.anchor=p.anchorFrame||0;this.dsp=new StereoDSP({...p,sampleRate});
  this.disposed=false;
  // This is an explicit active-source lifetime termination, not merely a
  // disconnect of the AudioNode. A disconnected processor otherwise can
  // keep returning true and retain its delay/reverb buffers.
  this.port.onmessage=event=>{
   if(event.data?.type!=='dispose'||this.disposed)return;
   this.disposed=true;this.dsp=null;
   this.port.postMessage({type:'disposed'});this.port.onmessage=null;this.port.close();
  };
 }
 process(inputs,outputs){
  if(this.disposed)return false;
  const input=inputs[0],out=outputs[0];
  if(!out?.[0]||!out?.[1])return true;
  const skip=Math.max(0,Math.min(out[0].length,this.anchor-currentFrame));
  if(skip){out[0].fill(0,0,skip);out[1].fill(0,0,skip);}
  if(skip<out[0].length)this.dsp.process(input?.[0]||null,input?.[1]||null,out[0],out[1],out[0].length-skip,skip);
  return true;
 }
}
registerProcessor('sonicwave-dsp',SonicWaveDSP);
