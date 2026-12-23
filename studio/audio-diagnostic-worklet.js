// Records only an explicitly scheduled, bounded mono window. Outputs silence
// for the entire node lifetime; captured input is never monitored.
class SonicWaveDiagnosticCapture extends AudioWorkletProcessor{
 constructor(options){
  super();const p=options.processorOptions||{},start=p.startFrame,count=p.frames;
  if(!Number.isSafeInteger(start)||start<0||!Number.isSafeInteger(count)||count<=0||count>Math.ceil(sampleRate*6.25))throw Error('Invalid diagnostic window');
  this.start=start;this.end=start+count;this.cursor=start;
  this.data=new Float32Array(count);this.receivedFrames=0;this.missingFrames=0;this.invalidFrames=0;this.gapFrames=0;this.done=false;
  this.port.onmessage=e=>{if(e.data?.type==='cancel'){this.done=true;this.data=null;this.port.onmessage=null;this.port.close();}};
 }
 finish(){
  if(this.done)return;this.done=true;
  const data=this.data;this.data=null;
  this.port.postMessage({type:'capture',data,stats:{receivedFrames:this.receivedFrames,missingFrames:this.missingFrames,invalidFrames:this.invalidFrames,gapFrames:this.gapFrames}},[data.buffer]);
  this.port.onmessage=null;this.port.close();
 }
 process(inputs,outputs){
  // Explicitly write silence even on the final and cancelled callbacks.
  const channels=outputs[0];if(channels)for(let c=0;c<channels.length;c++)channels[c].fill(0);
  if(this.done)return false;
  const input=inputs[0]?.[0],length=channels?.[0]?.length??input?.length??128;
  const from=Math.max(this.start,this.cursor,currentFrame),to=Math.min(this.end,currentFrame+length);
  if(currentFrame>this.cursor&&currentFrame>this.start){const next=Math.min(this.end,currentFrame);this.gapFrames+=Math.max(0,next-this.cursor);this.cursor=next;}
  if(to>from){
   for(let frame=from;frame<to;frame++){const x=input?.[frame-currentFrame];if(x===undefined)this.missingFrames++;else if(!Number.isFinite(x))this.invalidFrames++;else{this.data[frame-this.start]=x;this.receivedFrames++;}}
   this.cursor=to;
  }
  if(currentFrame+length>=this.end){this.finish();return false;}
  return true;
 }
}
registerProcessor('sonicwave-diagnostic-capture',SonicWaveDiagnosticCapture);
