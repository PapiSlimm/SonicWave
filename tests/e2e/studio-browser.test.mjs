import {test} from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {chromium} from 'playwright-core';
import {readFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {wavBytes} from '../../studio/engine.js';
test('Chromium studio: demo playback, edit, persist, import, real WAV download', {timeout:90000}, async()=>{
 const app=express();app.use('/studio',(_req,res,next)=>{res.setHeader("Content-Security-Policy","default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");next();},express.static('studio'));
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
 let browser;
 try{
 browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE||(existsSync(chromium.executablePath())?chromium.executablePath():'/usr/bin/chromium'),headless:true,args:['--no-sandbox','--disable-dev-shm-usage','--disable-gpu','--no-zygote']});
 const page=await browser.newPage({viewport:{width:1440,height:900},acceptDownloads:true});
 const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.goto('http://127.0.0.1:'+server.address().port+'/studio/');
 await page.waitForFunction(()=>document.querySelectorAll('.clip').length===8,{},{timeout:30000});
 assert.equal(await page.locator('.track-row').count(),4);
 if(process.env.STUDIO_SCREENSHOT)await page.screenshot({path:process.env.STUDIO_SCREENSHOT});
 await page.locator('#play').click();await page.waitForFunction(()=>document.querySelector('#time').textContent!=='00:00.0');
 await page.waitForFunction(()=>parseFloat(document.querySelector('#master-peak').style.width)>0);
 await page.locator('#stop').click();
 await page.locator('.clip').first().click({position:{x:20,y:20}});
 await page.locator('.ruler').click({position:{x:105,y:10}});
 await page.locator('#split').click();assert.equal(await page.locator('.clip').count(),9);
 await page.locator('#duplicate').click();assert.equal(await page.locator('.clip').count(),10);
 await page.locator('#undo').click();assert.equal(await page.locator('.clip').count(),9);
 await page.getByLabel('Duration (seconds)',{exact:true}).fill('1.5');await page.getByLabel('Duration (seconds)',{exact:true}).press('Tab');assert.equal(await page.getByLabel('Duration (seconds)',{exact:true}).inputValue(),'1.500');
 await page.getByLabel('Solo Pulse drums',{exact:true}).click();assert.equal(await page.getByLabel('Solo Pulse drums',{exact:true}).getAttribute('aria-pressed'),'true');await page.getByLabel('Solo Pulse drums',{exact:true}).click();
 await page.locator('#session-name').fill('Verified studio test');await page.locator('#session-name').press('Tab');
 await page.locator('#save').click();await page.waitForFunction(()=>document.querySelector('#save-status').textContent==='Local session');
 await page.reload();await page.waitForFunction(()=>document.querySelectorAll('.clip').length===9);
 assert.equal(await page.locator('#session-name').inputValue(),'Verified studio test');
 const samples=new Float32Array(24000);for(let i=0;i<samples.length;i++)samples[i]=Math.sin(i*2*Math.PI*440/48000)*.15;
 const wav=Buffer.from(wavBytes({numberOfChannels:1,length:samples.length,sampleRate:48000,getChannelData:()=>samples}));
 await page.locator('#file-input').setInputFiles({name:'test-tone.wav',mimeType:'audio/wav',buffer:wav});
 await page.waitForFunction(()=>document.querySelectorAll('.clip').length===10);
 await page.locator('#export').click();const downloading=page.waitForEvent('download',{timeout:30000});
 await page.getByRole('button',{name:'Export on this device'}).click();
 const file=await downloading;const data=await readFile(await file.path());
 assert.equal(data.toString('ascii',0,4),'RIFF');assert.equal(data.toString('ascii',8,12),'WAVE');assert.equal(data.readUInt16LE(22),2);assert.ok(data.length>100000);assert.ok(data.subarray(44).some(x=>x!==0));
 assert.deepEqual(errors,[]);
 }finally{await browser?.close();server.close();}
});
test('Chromium MIDI, recovery journal, portable backup restore and simulated microphone overdub', {timeout:90000}, async()=>{
 const app=express();app.use('/studio',(_req,res,next)=>{res.setHeader("Content-Security-Policy","default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");next();},express.static('studio'));
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));let browser;
 try{
 browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE||(existsSync(chromium.executablePath())?chromium.executablePath():'/usr/bin/chromium'),headless:true,args:['--no-sandbox','--disable-dev-shm-usage','--disable-gpu','--no-zygote','--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream']});
 const page=await browser.newPage({viewport:{width:1440,height:900},acceptDownloads:true});
 const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.goto('http://127.0.0.1:'+server.address().port+'/studio/');await page.waitForFunction(()=>document.querySelectorAll('.clip').length===8);
 await page.locator('#nav-projects').click();await page.getByPlaceholder('New session name').fill('Recovery session');await page.getByRole('button',{name:'Create session'}).click();await page.waitForFunction(()=>document.querySelector('#session-name').value==='Recovery session');
 await page.locator('#add-midi').click();await page.getByLabel('Instrument',{exact:true}).selectOption('pluck');await page.getByRole('button',{name:'Fill example'}).click();
 const note=page.getByRole('button',{name:'C4 step 2',exact:true});await note.click(); // toggles example note off
 await page.getByRole('button',{name:'D4 step 2',exact:true}).click();assert.equal(await page.getByRole('button',{name:'D4 step 2',exact:true}).getAttribute('aria-pressed'),'true');
 if(process.env.MIDI_SCREENSHOT)await page.screenshot({path:process.env.MIDI_SCREENSHOT});
 await page.getByRole('button',{name:'Add MIDI clip'}).click();await page.waitForFunction(()=>document.querySelectorAll('.clip').length===1);await page.waitForFunction(()=>document.querySelector('#save-status').textContent==='Recovery saved');
 await page.locator('#play').click();await page.waitForFunction(()=>parseFloat(document.querySelector('#master-peak').style.width)>0);await page.locator('#stop').click();
 await page.reload();await page.waitForFunction(()=>document.querySelectorAll('.clip').length===1&&document.querySelector('#save-status').textContent==='Recovery saved');assert.equal(await page.locator('#session-name').inputValue(),'Recovery session');
 await page.getByRole('button',{name:'Edit MIDI pattern'}).click();assert.equal(await page.getByLabel('Instrument',{exact:true}).inputValue(),'pluck');assert.equal(await page.getByRole('button',{name:'D4 step 2',exact:true}).getAttribute('aria-pressed'),'true');await page.locator('#dialog-close').click();
 const tone=new Float32Array(12000);for(let i=0;i<tone.length;i++)tone[i]=Math.sin(i*2*Math.PI*220/48000)*.12;
 await page.locator('#file-input').setInputFiles({name:'backup-tone.wav',mimeType:'audio/wav',buffer:Buffer.from(wavBytes({numberOfChannels:1,length:tone.length,sampleRate:48000,getChannelData:()=>tone}))});await page.waitForFunction(()=>document.querySelectorAll('.clip').length===2);
 await page.locator('#save').click();await page.waitForFunction(()=>document.querySelector('#save-status').textContent==='Local session');
 await page.locator('#nav-projects').click();const waitBackup=page.waitForEvent('download');await page.getByRole('button',{name:'Download portable backup'}).click();const download=await waitBackup;const bytes=await readFile(await download.path());const json=JSON.parse(bytes.toString());assert.equal(json.format,'sonicwave-project');assert.equal(json.assets.length,1);assert.equal(json.state.tracks[0].clips[0].midi.instrument,'pluck');
 await page.locator('#backup-input').setInputFiles({name:'recovery.swproject',mimeType:'application/json',buffer:bytes});await page.waitForFunction(()=>document.querySelector('#session-name').value==='Recovery session (restored)');assert.equal(await page.locator('.clip').count(),2);
 await page.locator('#export').click();const waitWav=page.waitForEvent('download');await page.getByRole('button',{name:'Export on this device'}).click();const exported=await readFile(await (await waitWav).path());assert.equal(exported.toString('ascii',0,4),'RIFF');assert.ok(exported.subarray(44).some(x=>x!==0));await page.locator('#dialog-close').click();
 await page.locator('#nav-setup').click();await page.getByText('Play arrangement while recording (overdub)').waitFor();await page.getByLabel('Recording compensation (ms)').fill('20');await page.getByLabel('Recording compensation (ms)').press('Tab');await page.getByRole('button',{name:'Done'}).click();
 await page.getByRole('button',{name:'Record microphone',exact:true}).click();await page.getByRole('button',{name:'Stop microphone recording',exact:true}).waitFor();await page.waitForTimeout(650);await page.getByRole('button',{name:'Stop microphone recording',exact:true}).click();await page.waitForFunction(()=>document.querySelectorAll('.clip').length===3,{},{timeout:15000});
 assert.deepEqual(errors,[]);
 }finally{await browser?.close();server.close();}
});
test('Chromium upgrade preserves L100.2 IndexedDB project and original asset', {timeout:60000}, async()=>{
 const app=express();app.get('/legacy',(_req,res)=>res.type('html').send('<!doctype html><title>Legacy storage seed</title>'));app.use('/studio',express.static('studio'));
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));let browser;
 try{
 browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE||(existsSync(chromium.executablePath())?chromium.executablePath():'/usr/bin/chromium'),headless:true,args:['--no-sandbox','--disable-dev-shm-usage','--disable-gpu','--no-zygote']});
 const page=await browser.newPage({viewport:{width:1440,height:900}}),base='http://127.0.0.1:'+server.address().port;
 await page.goto(base+'/legacy');
 const tone=new Float32Array(12000);for(let i=0;i<tone.length;i++)tone[i]=Math.sin(i*2*Math.PI*330/48000)*.1;
 const wav=Array.from(new Uint8Array(wavBytes({numberOfChannels:1,length:tone.length,sampleRate:48000,getChannelData:()=>tone})));
 await page.evaluate(async wav=>{const conn=await new Promise((resolve,reject)=>{const request=indexedDB.open('sonicwave-studio-l1002',1);request.onupgradeneeded=()=>{request.result.createObjectStore('assets');request.result.createObjectStore('projects');};request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});await new Promise((resolve,reject)=>{const tx=conn.transaction(['projects','assets'],'readwrite');tx.objectStore('assets').put(new Blob([new Uint8Array(wav)],{type:'audio/wav'}),'local:legacy');tx.objectStore('projects').put({id:'legacy-project',name:'L100.2 previous session',updatedAt:1,state:{name:'L100.2 previous session',bpm:120,masterGainDb:-3,sampleRate:48000,tracks:[{id:'legacy-track',name:'Legacy',gainDb:0,pan:0,muted:false,solo:false,clips:[{id:'legacy-clip',name:'Legacy sound',src:'local:legacy',startTime:0,sourceOffsetSec:0,durationSec:.25}]}]}},'legacy-project');tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);});conn.close();localStorage.setItem('sw-last-local-project','legacy-project');},wav);
 await page.goto(base+'/studio/');await page.waitForFunction(()=>document.querySelector('#session-name').value==='L100.2 previous session'&&document.querySelectorAll('.clip').length===1);assert.equal(await page.locator('.clip.missing').count(),0);
 await page.locator('#play').click();await page.waitForFunction(()=>parseFloat(document.querySelector('#master-peak').style.width)>0);
 assert.equal(await page.evaluate(async()=>{const d=await new Promise(resolve=>{const r=indexedDB.open('sonicwave-studio-l1002');r.onsuccess=()=>resolve(r.result);});const version=d.version;d.close();return version;}),2);
 }finally{await browser?.close();server.close();}
});
test('Chromium effects rack, automation, AudioWorklet playback and processed WAV export', {timeout:90000}, async()=>{
 const app=express();app.use('/studio',(_req,res,next)=>{res.setHeader("Content-Security-Policy","default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");next();},express.static('studio'));
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));let browser;
 try{
 browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE||(existsSync(chromium.executablePath())?chromium.executablePath():'/usr/bin/chromium'),headless:true,args:['--no-sandbox','--disable-dev-shm-usage','--disable-gpu','--no-zygote']});
 const page=await browser.newPage({viewport:{width:1440,height:900},acceptDownloads:true}),errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.goto('http://127.0.0.1:'+server.address().port+'/studio/');await page.waitForFunction(()=>document.querySelectorAll('.clip').length===8);
 await page.locator('#nav-projects').click();await page.getByPlaceholder('New session name').fill('Processed Mix');await page.getByRole('button',{name:'Create session'}).click();await page.waitForFunction(()=>document.querySelector('#session-name').value==='Processed Mix');
 const samples=Float32Array.from({length:48000},(_,i)=>Math.sin(i*2*Math.PI*440/48000)*.3);
 await page.locator('#file-input').setInputFiles({name:'fx-tone.wav',mimeType:'audio/wav',buffer:Buffer.from(wavBytes({numberOfChannels:2,length:samples.length,sampleRate:48000,getChannelData:()=>samples}))});
 await page.waitForFunction(()=>document.querySelectorAll('.clip').length===1&&document.querySelector('#save-status').textContent==='Recovery saved');
 await page.locator('#mixer-effects').click();
 await page.getByLabel('Enable Three-band parametric EQ',{exact:true}).check();await page.getByLabel('Mid frequency (Hz)',{exact:true}).fill('440');await page.getByLabel('Mid gain (dB)',{exact:true}).fill('6');await page.getByLabel('Mid gain (dB)',{exact:true}).press('Tab');
 await page.getByLabel('Enable Feedback delay',{exact:true}).check();await page.getByLabel('Delay time (ms)',{exact:true}).fill('100');await page.getByLabel('Feedback',{exact:true}).fill('0.4');await page.getByLabel('Delay wet mix',{exact:true}).fill('0.5');await page.getByLabel('Delay wet mix',{exact:true}).press('Tab');
 await page.getByLabel('Enable Room reverb',{exact:true}).check();await page.getByLabel('Reverb wet mix',{exact:true}).fill('0.15');await page.getByLabel('Reverb wet mix',{exact:true}).press('Tab');
 if(process.env.FX_SCREENSHOT)await page.screenshot({path:process.env.FX_SCREENSHOT});
 await page.getByRole('button',{name:'Apply effects'}).click();await page.waitForFunction(()=>!document.querySelector('#dialog').open);
 await page.locator('#mixer-automation').click();
 const time=page.getByLabel('Automation time (seconds)',{exact:true}),value=page.getByLabel('Automation value',{exact:true}),add=page.getByRole('button',{name:'Add / update point',exact:true});
 await time.fill('0');await value.fill('-24');await add.click();await time.fill('1');await value.fill('0');await add.click();assert.equal(await page.locator('.automation-point').count(),2);
 await page.getByLabel('Automation lane',{exact:true}).selectOption('delayMix');await time.fill('0');await value.fill('.1');await add.click();await time.fill('1');await value.fill('.6');await add.click();
 if(process.env.AUTO_SCREENSHOT)await page.screenshot({path:process.env.AUTO_SCREENSHOT});
 await page.getByRole('button',{name:'Apply automation'}).click();await page.waitForFunction(()=>!document.querySelector('#dialog').open);
 await page.getByRole('button',{name:'Effects Master',exact:true}).click();await page.getByLabel('Ceiling (dBFS)',{exact:true}).fill('-12');await page.getByLabel('Ceiling (dBFS)',{exact:true}).press('Tab');await page.getByRole('button',{name:'Apply effects'}).click();await page.waitForFunction(()=>!document.querySelector('#dialog').open);
 await page.locator('#play').click();await page.waitForFunction(()=>parseFloat(document.querySelector('#master-peak').style.width)>0,{},{timeout:15000});await page.locator('#stop').click();
 await page.locator('#save').click();await page.waitForFunction(()=>document.querySelector('#save-status').textContent==='Local session');await page.reload();await page.waitForFunction(()=>document.querySelector('#session-name').value==='Processed Mix'&&document.querySelectorAll('.clip').length===1);
 await page.locator('#mixer-effects').click();assert.equal(await page.getByLabel('Mid gain (dB)',{exact:true}).inputValue(),'6');assert.equal(await page.getByLabel('Delay time (ms)',{exact:true}).inputValue(),'100');await page.locator('#dialog-close').click();
 await page.locator('#export').click();await page.getByRole('button',{name:'Analyze mix',exact:true}).click();
 const quality=page.getByRole('region',{name:'Mix quality results'});await quality.waitFor({timeout:45000});
 assert.match(await quality.innerText(),/Integrated[\s\S]*LUFS/);assert.match(await quality.innerText(),/Est. true peak[\s\S]*dBTP/);assert.match(await quality.innerText(),/5.00 s/);assert.match(await quality.innerText(),/0 overloaded frames/);
 const metrics=await quality.locator('.quality-tile strong').allTextContents();assert.equal(metrics.length,3);assert.ok(metrics.every(v=>Number.isFinite(Number(v))));assert.ok(Number(metrics[1])<=-11.9);if(process.env.QUALITY_SCREENSHOT)await page.screenshot({path:process.env.QUALITY_SCREENSHOT});
 const waitWav=page.waitForEvent('download',{timeout:45000});await page.getByRole('button',{name:'Export on this device'}).click();const data=await readFile(await (await waitWav).path());assert.equal(data.toString('ascii',0,4),'RIFF');const sr=data.readUInt32LE(24),frames=(data.length-44)/4;assert.ok(Math.abs(frames/sr-5)<.025);
 let peak=0,tail=0,early=0,late=0;for(let i=0;i<frames;i++){const s=Math.abs(data.readInt16LE(44+i*4))/32768;peak=Math.max(peak,s);if(i>sr*1.02&&i<sr*1.4)tail+=s;if(i<sr*.2)early+=s;if(i>sr*.8&&i<sr)late+=s;}
 assert.ok(peak>.05&&peak<=10**(-12/20)+.0002,'master ceiling '+peak);assert.ok(tail>1,'expected actual effects tail');assert.ok(late>early*2,'expected actual gain automation');assert.deepEqual(errors,[]);
 }finally{await browser?.close();server.close();}
});
test('Chromium 16-track all-effects AudioWorklet render and repeated playback disposal', {timeout:120000}, async()=>{
 const app=express();
 app.get('/probe',(_req,res)=>res.send('<!doctype html><title>SonicWave test harness</title><button>Run audio test</button>'));
 app.use('/studio',express.static('studio'));
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));let browser;
 try{
  browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE||(existsSync(chromium.executablePath())?chromium.executablePath():'/usr/bin/chromium'),headless:true,args:['--no-sandbox','--disable-dev-shm-usage','--disable-gpu','--no-zygote']});
  const page=await browser.newPage({viewport:{width:1440,height:900}}),errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto('http://127.0.0.1:'+server.address().port+'/probe');
  await page.evaluate(async()=>{
   const {AudioEngine}=await import('/studio/engine.js'),{StereoDSP,defaultEffects}=await import('/studio/dsp.js');
   let created=0,disposed=0,processorErrors=0;
   const NativeNode=window.AudioWorkletNode;
   window.AudioWorkletNode=class extends NativeNode{
    constructor(ctx,...args){super(ctx,...args);if(ctx instanceof AudioContext){
     created++;this.port.addEventListener('message',e=>{if(e.data?.type==='disposed')disposed++;});this.port.start();
     this.addEventListener('processorerror',()=>processorErrors++);
    }}
   };
   const rate=48000,n=28800,frames=n+4*rate,fx=defaultEffects();for(const e of Object.values(fx))e.enabled=true;
   Object.assign(fx.eq,{midHz:440,midDb:4});Object.assign(fx.compressor,{thresholdDb:-25,ratio:4});Object.assign(fx.delay,{timeMs:100,mix:.25});Object.assign(fx.reverb,{mix:.15,decaySec:.8});
   const masterEffects=defaultEffects(true);masterEffects.limiter.ceilingDb=-6;
   const automation={gainDb:[{time:0,value:-16},{time:.6,value:-10}],delayMix:[{time:0,value:.2},{time:.6,value:.4}],reverbMix:[{time:0,value:.1},{time:.6,value:.2}]};
   const state={name:'16 bus acceptance',bpm:120,sampleRate:rate,masterGainDb:-3,masterEffects,tracks:Array.from({length:16},(_,i)=>({id:'t'+i,name:'Bus '+i,gainDb:-12,pan:(i-7.5)/12,muted:false,solo:false,effects:fx,automation,clips:[{id:'c'+i,src:'test:source',name:'Tone',startTime:0,sourceOffsetSec:0,durationSec:n/rate}]}))};
   document.querySelector('button').onclick=()=>{window.probePromise=(async()=>{
    const e=new AudioEngine(),ctx=e.context();await ctx.resume();
    try{
     const b=ctx.createBuffer(2,n,rate),l=b.getChannelData(0),r=b.getChannelData(1);
     for(let i=0;i<n;i++){l[i]=.045*Math.sin(i*2*Math.PI*440/rate);r[i]=.035*Math.sin(i*2*Math.PI*660/rate);}
     e.add('test:source',b);
     const t=performance.now(),actual=await e._renderBuffer(state),renderMs=performance.now()-t;
     if(actual.length!==frames)throw Error('Incorrect 16-track render length: '+actual.length);
     const dryL=new Float32Array(frames),dryR=new Float32Array(frames),sumL=new Float32Array(frames),sumR=new Float32Array(frames),outL=new Float32Array(frames),outR=new Float32Array(frames);
     dryL.set(l);dryR.set(r);
     for(const tr of state.tracks){new StereoDSP({sampleRate:rate,effects:tr.effects,automation:tr.automation,gainDb:tr.gainDb,pan:tr.pan}).process(dryL,dryR,outL,outR);for(let i=0;i<frames;i++){sumL[i]+=outL[i];sumR[i]+=outR[i];}}
     new StereoDSP({sampleRate:rate,effects:masterEffects,gainDb:state.masterGainDb,master:true}).process(sumL,sumR,outL,outR);
     let maxDiff=0,peak=0,tail=0;for(let ch=0;ch<2;ch++){const actualData=actual.getChannelData(ch),ref=ch?outR:outL;for(let i=0;i<frames;i++){const v=actualData[i];if(!Number.isFinite(v))throw Error('Invalid audio');maxDiff=Math.max(maxDiff,Math.abs(v-ref[i]));peak=Math.max(peak,Math.abs(v));if(i>n&&i<n+rate)tail+=Math.abs(v);}}
     if(maxDiff>5e-5||peak<.01||peak>10**(-6/20)+1e-6||tail<1)throw Error('16-track worklet waveform mismatch: '+JSON.stringify({maxDiff,peak,tail}));
     // New real AudioContext graph each cycle; acknowledge every processor
     // before starting the next cycle. Device output not used for validation.
     const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
     for(let cycle=0;cycle<3;cycle++){
      if(!await e.play(state,0))throw Error('Failed play');
      const deadline=performance.now()+10000;
      while(e.meter()<=.001){if(performance.now()>deadline||e.dspError)throw Error('No actual worklet playback output');await sleep(25);}
      e.pause();const stopDeadline=performance.now()+10000,expected=(cycle+1)*17;
      while(disposed!==expected){if(performance.now()>stopDeadline)throw Error('Processor disposal acknowledgements '+disposed+'/'+expected);await sleep(25);}
     }
     if(created!==51||disposed!==51||processorErrors)throw Error('Worklet lifecycle mismatch');
     return {frames,rate,renderMs,maxDiff,peak,tail,created,disposed,processorErrors};
    }finally{e.pause();await ctx.close();window.AudioWorkletNode=NativeNode;}
   })();};
  });
  await page.getByRole('button',{name:'Run audio test'}).click();
  const result=await page.evaluate(()=>window.probePromise);
  console.log('Chromium 16-track worklet diagnostic',JSON.stringify(result));assert.equal(result.created,51);assert.equal(result.disposed,51);assert.deepEqual(errors,[]);
 }finally{await browser?.close();server.close();}
});
test('Chromium actual capture AudioWorklet + analysis Worker measure a known internal 80 ms loop', {timeout:40000}, async()=>{
 const app=express();app.get('/probe',(_req,res)=>res.send('<!doctype html><button>Run loop test</button>'));app.use('/studio',express.static('studio'));
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));let browser;
 try{
  browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE||(existsSync(chromium.executablePath())?chromium.executablePath():'/usr/bin/chromium'),headless:true,args:['--no-sandbox','--disable-dev-shm-usage','--disable-gpu','--no-zygote']});
  const page=await browser.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto('http://127.0.0.1:'+server.address().port+'/probe');
  await page.evaluate(async()=>{
   const {capturePulseTrain,analyzeCaptured}=await import('/studio/audio-diagnostic-session.js');
   document.querySelector('button').onclick=()=>{window.result=(async()=>{
    const ctx=new AudioContext({sampleRate:48000});await ctx.resume();
    const delay=ctx.createDelay(.9),gain=ctx.createGain();delay.delayTime.value=.08;gain.gain.value=-.7;delay.connect(gain);
    try{
     // Internal software path only; no microphone or sound output involved.
     const capture=await capturePulseTrain(ctx,gain,{output:delay});
     const result=await analyzeCaptured(capture);return {...result,rawTransferred:capture.samples.byteLength===0};
    }finally{delay.disconnect();gain.disconnect();await ctx.close();}
   })();};
  });
  await page.getByRole('button',{name:'Run loop test'}).click();
  const r=await page.evaluate(()=>window.result);
  console.log('Chromium internal loop diagnostic',JSON.stringify({rate:r.sampleRate,status:r.status,markers:r.detectedMarkers,estimate:r.estimate,capture:r.capture,rawTransferred:r.rawTransferred}));
  assert.equal(r.status,'measured',JSON.stringify(r));assert.equal(r.detectedMarkers,6);assert.ok(Math.abs(r.estimate.medianMs-80)<=.06);assert.ok(r.readings.every(x=>x.polarity==='inverted'));assert.equal(r.capture.gapFrames,0);assert.equal(r.rawTransferred,true);assert.deepEqual(errors,[]);
 }finally{await browser?.close();server.close();}
});
test('Chromium Audio setup diagnostic: consent, real fake-microphone cancellation, unreliable reading and report privacy',{timeout:65000},async()=>{
 const app=express();app.use('/studio',(_req,res,next)=>{res.setHeader("Content-Security-Policy","default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");next();},express.static('studio'));
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));let browser;
 try{
  browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE||(existsSync(chromium.executablePath())?chromium.executablePath():'/usr/bin/chromium'),headless:true,args:['--no-sandbox','--disable-dev-shm-usage','--disable-gpu','--no-zygote','--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream']});
  const page=await browser.newPage({viewport:{width:1440,height:900},acceptDownloads:true}),errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(()=>{const original=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);window.probeStreams=[];navigator.mediaDevices.getUserMedia=async opts=>{const s=await original(opts);window.probeStreams.push(s);return s;};});
  await page.goto('http://127.0.0.1:'+server.address().port+'/studio/');await page.waitForFunction(()=>document.querySelectorAll('.clip').length===8);
  await page.locator('#nav-setup').click();
  const run=page.getByRole('button',{name:'Run loopback test'}),consent=page.getByLabel('I prepared the selected path and set playback volume low.');
  assert.equal(await run.isDisabled(),true);assert.equal(await page.evaluate(()=>window.probeStreams.length),0);
  await page.getByLabel('Recording compensation (ms)').fill('25');await page.getByLabel('Recording compensation (ms)').press('Tab');await consent.check();await run.click();
  await page.getByText('Capturing six quiet markers…').waitFor();await page.getByRole('button',{name:'Cancel test'}).click();await page.getByText('Diagnostic cancelled.',{exact:true}).waitFor();
  await page.waitForFunction(()=>window.probeStreams.length===1&&window.probeStreams[0].getTracks().every(t=>t.readyState==='ended'));
  // Fake microphone is independent from output: do not manufacture a valid reading.
  await run.click();await page.getByText('No reliable latency estimate — check the selected path and signal.',{exact:true}).waitFor({timeout:25000});
  const wait=page.waitForEvent('download');await page.getByRole('button',{name:'Download diagnostic report'}).click();
  const file=await wait,raw=await readFile(await file.path(),'utf8'),r=JSON.parse(raw);
  assert.equal(r.schema,'sonicwave-audio-diagnostic-v1');assert.equal(r.status,'unreliable');assert.equal(r.estimate,null);assert.equal(r.microphoneAudioStored,false);assert.ok(!('samples' in r));assert.ok(!('deviceId' in r.inputSettings));assert.equal(await page.getByLabel('Recording compensation (ms)').inputValue(),'25');
  await page.waitForFunction(()=>window.probeStreams.length===2&&window.probeStreams.every(s=>s.getTracks().every(t=>t.readyState==='ended')));
  // Closing a running diagnostic also releases the stream.
  await run.click();await page.getByText('Capturing six quiet markers…').waitFor();await page.getByRole('button',{name:'Done',exact:true}).click();
  await page.waitForFunction(()=>window.probeStreams.length===3&&window.probeStreams.every(s=>s.getTracks().every(t=>t.readyState==='ended')));
  assert.equal(await page.locator('.clip').count(),8);assert.deepEqual(errors,[]);
  console.log('Chromium diagnostic UI: consent gate; cancel/close released three streams; fake independent input refused; JSON metrics only; compensation and project unchanged');
 }finally{await browser?.close();server.close();}
});
test('Chromium 30-second wall-clock 16-track realtime AudioContext playback observation',{timeout:85000},async()=>{
 const app=express();app.get('/probe',(_req,res)=>res.send('<!doctype html><button>Run sustained test</button>'));app.use('/studio',express.static('studio'));
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));let browser;
 try{
  browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE||(existsSync(chromium.executablePath())?chromium.executablePath():'/usr/bin/chromium'),headless:true,args:['--no-sandbox','--disable-dev-shm-usage','--disable-gpu','--no-zygote']});
  const page=await browser.newPage({viewport:{width:1440,height:900}}),errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto('http://127.0.0.1:'+server.address().port+'/probe');
  await page.evaluate(async()=>{
   const {AudioEngine}=await import('/studio/engine.js'),{defaultEffects}=await import('/studio/dsp.js');
   const NativeNode=window.AudioWorkletNode;let disposed=0,created=0,processorErrors=0;
   window.AudioWorkletNode=class extends NativeNode{constructor(ctx,...args){super(ctx,...args);created++;this.port.addEventListener('message',e=>{if(e.data?.type==='disposed')disposed++;});this.port.start();this.addEventListener('processorerror',()=>processorErrors++);}};
   document.querySelector('button').onclick=()=>{window.result=(async()=>{
    const e=new AudioEngine(),ctx=e.context();await ctx.resume();
    const rate=ctx.sampleRate,duration=35,n=rate*duration,b=ctx.createBuffer(2,n,rate),l=b.getChannelData(0),r=b.getChannelData(1);
    for(let i=0;i<n;i++){l[i]=.07*Math.sin(i*2*Math.PI*440/rate);r[i]=.05*Math.sin(i*2*Math.PI*660/rate);}
    e.add('test:long',b);
    const fx=defaultEffects();for(const effect of Object.values(fx))effect.enabled=true;fx.delay.timeMs=100;fx.eq.midDb=4;fx.reverb.mix=.12;
    const automation={gainDb:[{time:0,value:-18},{time:35,value:-10}],delayMix:[{time:0,value:.12},{time:35,value:.3}],reverbMix:[{time:0,value:.1},{time:35,value:.19}]};
    const state={name:'Sustained acceptance',sampleRate:rate,bpm:120,masterEffects:defaultEffects(true),masterGainDb:-6,tracks:Array.from({length:16},(_,i)=>({id:'t'+i,name:'Bus '+i,muted:false,solo:false,gainDb:-14,pan:(i-7.5)/15,effects:fx,automation,clips:[{id:'c'+i,src:'test:long',name:'Continuous tone',startTime:0,sourceOffsetSec:0,durationSec:duration}]}))};
    const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
    try{
     if(!await e.play(state,0))throw Error('Failed playback');
     const deadline=performance.now()+10000;while(e.meter()<.001){if(performance.now()>deadline||e.dspError)throw Error('No analyzer output');await wait(30);}
     const begin=performance.now(),before=ctx.currentTime;let samples=0,zero=0,stalls=0,last=before,minMeter=1,maxMeter=0,maxPollGap=0,lastPoll=begin;
     while(performance.now()-begin<30000){
      await wait(250);if(e.dspError||ctx.state!=='running')throw Error('Audio processor/context failed');
      const now=performance.now(),clock=ctx.currentTime,value=e.meter();if(clock<=last)stalls++;last=clock;maxPollGap=Math.max(maxPollGap,now-lastPoll);lastPoll=now;
      samples++;if(value<.001)zero++;minMeter=Math.min(minMeter,value);maxMeter=Math.max(maxMeter,value);
     }
     const wallMs=performance.now()-begin,contextMs=(ctx.currentTime-before)*1000;
     e.pause();const stopDeadline=performance.now()+10000;while(disposed!==17){if(performance.now()>stopDeadline)throw Error('Worklets not disposed');await wait(30);}
     return {sampleRate:rate,wallMs,contextMs,pollSamples:samples,zeroMeterPolls:zero,clockStallPolls:stalls,minMeter,maxMeter,maxPollGapMs:maxPollGap,created,disposed,processorErrors,reportedBaseLatencyMs:Number.isFinite(ctx.baseLatency)?ctx.baseLatency*1000:null,reportedOutputLatencyMs:Number.isFinite(ctx.outputLatency)?ctx.outputLatency*1000:null};
    }finally{e.pause();await ctx.close();window.AudioWorkletNode=NativeNode;}
   })();};
  });
  await page.getByRole('button',{name:'Run sustained test'}).click();const r=await page.evaluate(()=>window.result);
  console.log('Chromium sustained playback observation',JSON.stringify(r));
  assert.ok(r.wallMs>=30000);assert.ok(r.contextMs/r.wallMs>.85&&r.contextMs/r.wallMs<1.15);assert.ok(r.pollSamples>=80);assert.equal(r.zeroMeterPolls,0);assert.equal(r.clockStallPolls,0);assert.equal(r.created,17);assert.equal(r.disposed,17);assert.equal(r.processorErrors,0);assert.deepEqual(errors,[]);
 }finally{await browser?.close();server.close();}
});
