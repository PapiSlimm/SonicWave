import {makeDiagnosticSignal} from './audio-diagnostic.js';
const modules=new WeakMap();
export function stopDiagnosticStream(stream){for(const track of stream?.getTracks?.()||[])try{track.stop();}catch{}}
export function bounded(promise,signal,ms,onLate){
 return new Promise((resolve,reject)=>{
  let done=false,timer;
  function settle(error,value){if(done){if(!error)onLate?.(value);return;}done=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);error?reject(error):resolve(value);}
  function abort(){settle(signal.reason??new DOMException('Diagnostic cancelled','AbortError'));}
  signal?.addEventListener('abort',abort,{once:true});timer=setTimeout(()=>settle(Error('Audio diagnostic timed out')),ms);
  Promise.resolve(promise).then(value=>settle(null,value),e=>settle(e||Error('Audio diagnostic failed')));
  if(signal?.aborted)abort();
 });
}
export async function requestDiagnosticStream(mediaDevices,deviceId,signal){
 if(signal?.aborted)throw signal.reason;
 if(!mediaDevices?.getUserMedia)throw Error('Microphone permission and HTTPS or localhost are required');
 const audio={echoCancellation:false,noiseSuppression:false,autoGainControl:false,channelCount:1,...(deviceId?{deviceId:{exact:deviceId}}:{})};
 // Permission UI can resolve after cancellation. Stop any late-arriving stream.
 return bounded(mediaDevices.getUserMedia({audio,video:false}),signal,45000,stopDiagnosticStream);
}
export async function capturePulseTrain(ctx,input,{output=ctx.destination,signal}={}){
 if(signal?.aborted)throw signal.reason;
 if(!ctx.audioWorklet||typeof AudioWorkletNode==='undefined')throw Error('Audio diagnostics require AudioWorklet support');
 let module=modules.get(ctx);if(!module){module=ctx.audioWorklet.addModule(new URL('./audio-diagnostic-worklet.js',import.meta.url));modules.set(ctx,module);module.catch(()=>modules.delete(ctx));}
 await bounded(module,signal,10000);
 const {plan,samples}=makeDiagnosticSignal(ctx.sampleRate);
 const buffer=ctx.createBuffer(1,plan.frames,plan.rate);buffer.copyToChannel(samples,0);
 // Use an absolute render-frame schedule in the same clock as the capture.
 const startFrame=Math.ceil((ctx.currentTime+.35)*ctx.sampleRate/128)*128;
 let capture,source;
 const captureController=new AbortController(),cancelCapture=()=>captureController.abort(signal?.reason??new DOMException('Diagnostic cancelled','AbortError'));
 signal?.addEventListener('abort',cancelCapture,{once:true});if(signal?.aborted)cancelCapture();
 try{
  capture=new AudioWorkletNode(ctx,'sonicwave-diagnostic-capture',{numberOfInputs:1,numberOfOutputs:1,outputChannelCount:[1],channelCount:1,channelCountMode:'explicit',channelInterpretation:'speakers',processorOptions:{startFrame,frames:plan.frames}});
  const readout=new Promise((resolve,reject)=>{
   capture.onprocessorerror=()=>reject(Error('Diagnostic capture processor failed'));
   capture.port.onmessage=e=>{if(e.data?.type==='capture')resolve(e.data);};
   capture.port.onmessageerror=()=>reject(Error('Diagnostic capture failed'));
  });
  const result=bounded(readout,captureController.signal,14000);
  // Register the rejection handler before graph changes can fail.
  result.catch(()=>{});
  input.connect(capture);capture.connect(ctx.destination);
  source=ctx.createBufferSource();source.buffer=buffer;source.connect(output);
  if(captureController.signal.aborted)throw captureController.signal.reason;
  if(ctx.currentTime+.05>startFrame/plan.rate)throw Error('Audio graph missed its scheduling window; retry the diagnostic');
  source.start(startFrame/plan.rate);
  const captured=await result;
  if(!(captured.data instanceof Float32Array)||captured.data.length!==plan.frames)throw Error('Unexpected capture result');
  return {samples:captured.data,rate:plan.rate,stats:captured.stats};
 }finally{
  signal?.removeEventListener('abort',cancelCapture);captureController.abort();
  if(source){try{source.stop();}catch{}try{source.disconnect();}catch{}}
  if(capture){try{input.disconnect(capture);}catch{}try{capture.disconnect();}catch{}capture.onprocessorerror=null;capture.port.onmessage=null;capture.port.onmessageerror=null;try{capture.port.postMessage({type:'cancel'});}catch{}capture.port.close();}
 }
}
export async function analyzeCaptured(capture,signal){
 if(signal?.aborted)throw signal.reason;
 const worker=new Worker(new URL('./audio-diagnostic-worker.js',import.meta.url),{type:'module'});
 try{
  const result=new Promise((resolve,reject)=>{worker.onmessage=e=>e.data.ok?resolve(e.data.result):reject(Error(e.data.error||'Diagnostic analysis failed'));worker.onerror=()=>reject(Error('Diagnostic worker failed'));worker.onmessageerror=()=>reject(Error('Invalid diagnostic worker response'));});
  worker.postMessage(capture,[capture.samples.buffer]);return await bounded(result,signal,20000);
 }finally{worker.terminate();}
}
export async function runDeviceDiagnostic({deviceId='',path='interface-loopback',signal,onPhase=()=>{}}={}){
 if(!['interface-loopback','acoustic-path'].includes(path))throw Error('Select the measurement path');
 if(signal?.aborted)throw signal.reason;
 const Context=globalThis.AudioContext||globalThis.webkitAudioContext;
 if(!Context)throw Error('AudioContext is unavailable');
 const ctx=new Context({latencyHint:'interactive'});let stream,input,track;
 const controller=new AbortController(),cancel=()=>controller.abort(signal?.reason??new DOMException('Diagnostic cancelled','AbortError')),ended=()=>controller.abort(Error('Input device disconnected during diagnostic'));
 signal?.addEventListener('abort',cancel,{once:true});if(signal?.aborted)cancel();
 const runSignal=controller.signal;
 try{
  await bounded(ctx.resume(),runSignal,10000);onPhase('Waiting for microphone permission…');
  stream=await requestDiagnosticStream(navigator.mediaDevices,deviceId,runSignal);
  track=stream.getAudioTracks()[0];if(!track||track.readyState==='ended')throw Error('No active audio input');
  track.addEventListener('ended',ended,{once:true});
  const settings=track.getSettings?.()||{};
  input=ctx.createMediaStreamSource(stream);onPhase('Capturing six quiet markers…');
  const capture=await capturePulseTrain(ctx,input,{signal:runSignal});
  // Release microphone promptly; analysis requires only the bounded local array.
  track.removeEventListener('ended',ended);stopDiagnosticStream(stream);stream=null;try{input.disconnect();}catch{}input=null;
  onPhase('Analyzing captured markers locally…');
  const result=await analyzeCaptured(capture,runSignal);
  const ms=v=>Number.isFinite(v)&&v>=0?Math.round(v*100000)/100:null;
  if(settings.echoCancellation===true||settings.noiseSuppression===true||settings.autoGainControl===true){result.flags.push('input_processing_active');if(result.status==='measured')result.status='partial';}
  return {...result,path,recordedAt:new Date().toISOString(),reportedBaseLatencyMs:ms(ctx.baseLatency),reportedOutputLatencyMs:ms(ctx.outputLatency),inputSettings:{sampleRate:Number.isFinite(settings.sampleRate)?settings.sampleRate:null,channelCount:Number.isFinite(settings.channelCount)?settings.channelCount:null,echoCancellation:typeof settings.echoCancellation==='boolean'?settings.echoCancellation:null,noiseSuppression:typeof settings.noiseSuppression==='boolean'?settings.noiseSuppression:null,autoGainControl:typeof settings.autoGainControl==='boolean'?settings.autoGainControl:null},microphoneAudioStored:false};
 }finally{signal?.removeEventListener('abort',cancel);track?.removeEventListener('ended',ended);stopDiagnosticStream(stream);try{input?.disconnect();}catch{}try{await ctx.close();}catch{}}
}
