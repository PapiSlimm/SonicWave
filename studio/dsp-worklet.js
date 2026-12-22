import {StereoDSP} from './dsp.js';
class SonicWaveDSP extends AudioWorkletProcessor{
 constructor(options){super();const p=options.processorOptions||{};this.anchor=p.anchorFrame||0;this.dsp=new StereoDSP({...p,sampleRate});}
 process(inputs,outputs){const input=inputs[0]||[],out=outputs[0];if(!out?.[0]||!out?.[1])return true;
  const skip=Math.max(0,Math.min(out[0].length,this.anchor-currentFrame));out[0].fill(0,0,skip);out[1].fill(0,0,skip);
  if(skip<out[0].length)this.dsp.process(input[0]||null,input[1]||null,out[0],out[1],out[0].length-skip,skip);return true;
 }
}
registerProcessor('sonicwave-dsp',SonicWaveDSP);
