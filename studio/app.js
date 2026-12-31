import {Api} from './api.js';
import {AudioEngine,wavBytes} from './engine.js';
import {runDeviceDiagnostic} from './audio-diagnostic-session.js';
import {INSTRUMENTS,MIDI_SOURCE,validatePattern,patternDuration,patternWork,midiBuffer} from './synth.js';
import {createBackup,readBackup} from './backup.js';
import {defaultEffects,validateEffects,validateAutomation,usesDSP,assertDSPBudget,activeDSPTracks,LANES,automationValue,setAutomationPoint} from './dsp.js';
import * as local from './local.js';
import {barTicks,addBus,updateBus,removeBus,setTrackBus,blank,newTrack,normalize,History,locate,moveClip,splitClip,trimClip,duplicateClip,clipDuration,projectLength,quantize,formatTime,id,clamp,MAX_CLIPS,MAX_TRACKS,activeTracks} from './model.js';
import {pyramidFor,columnPeaks} from './peaks.js';
import {createAudioCache} from './opfs-cache.js';
import {wouldCreateCycle,MAX_BUSES} from './routing.js';
import {connectMidiInputs,MidiRecorder,mergeNotes} from './webmidi.js';
import {mountPatcher} from './patcher.js';
import {clipAudio,transcribe,notesToPatterns,midiRoom,MAX_TRANSCRIBE_SECONDS} from './transcribe.js';
import {projectStats} from './stats.js';
import {LAYOUTS,normalizeLayout,loadLayout,saveLayout,clampPanel} from './workspaces.js';
const audioCache=createAudioCache();
const cloudAudio=(pid,key)=>api.user?.id?audioCache.through(api.user.id,pid+'\n'+key,()=>api.audio(pid,key)):api.audio(pid,key);
const $=s=>document.getElementById(s),el=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=text;return n;};
const btn=(text,fn,cls='button compact')=>{const b=el('button',cls,text);b.type='button';b.addEventListener('click',fn);return b;};
const api=new Api(),engine=new AudioEngine(),history=new History();
let session={id:'demo',mode:'local',role:'owner',version:0},state=blank(),dirty=false,saving=false,revision=0,busy=false,loop=false,snap=true,zoom=1,px=52,selectedTrack=null,selectedClip=null,projects=[],socket=null,recording=null,loadToken=0,socketLoading=null,remoteNotice=false;
const names=new Map();let draftStored=false;let recordPending=false;let audioSettings={deviceId:'',compensation:0,overdub:true};
const timeline=$('timeline'),dialog=$('dialog'),content=$('dialog-content');
const message=(text,error=false)=>{$('message').textContent=text;$('message').classList.toggle('error',error);};
function errorText(e){return String(e?.message||e).replaceAll('_',' ');}
function report(e){message(errorText(e),true);}
function syncStatus(){
 $('engine-rate').textContent=(engine.ctx?.sampleRate||48000)/1000+' kHz';
 const node=$('save-status');node.textContent=saving?'Saving…':dirty?(session.mode==='local'&&draftStored?'Recovery saved':'Unsaved changes'):session.mode==='cloud'?'Cloud saved':'Local session';node.classList.toggle('dirty',dirty);
 $('save').disabled=saving||busy;$('undo').disabled=!history.past.length||busy;$('redo').disabled=!history.future.length||busy;
 $('account-label').textContent=api.user?(api.user.email||'Cloud account'):'Local workspace';$('connection-label').textContent=session.mode==='cloud'?'Cloud project':'Local audio engine';$('connection-detail').textContent=session.mode==='cloud'?(socket?.connected?'Live update channel':'Cloud API • live channel offline'):'Audio stays on this device';$('engine-mode').textContent=session.mode==='cloud'?'Cloud + browser':'Browser';
}
function guardSwitch(){if(engine.rendering){message('Wait for the mix render or analysis to finish',true);return false;}return !recording&&!recordPending&&!busy&&!saving&&(!dirty||confirm(session.mode==='local'?'Leave session? A local recovery draft is kept when available.':'Discard unsaved cloud changes?'));}
async function withBusy(work){if(busy||recording||recordPending)return;busy=true;syncStatus();try{await work();}catch(e){report(e);}finally{busy=false;syncStatus();}}
function setState(next,{historyRecord=true}={}){
 if(recording||recordPending){message('Stop recording before editing the arrangement',true);return false;}
 try{
  if(usesDSP(next)){const active=activeDSPTracks(next),clips=active.flatMap(t=>t.clips);
   for(const c of clips)if(!Number.isFinite(c.durationSec)){const b=engine.buffers.get(c.src);if(!b)throw Error('Load all active audio before enabling DSP');c.durationSec=clipDuration(c,b);}
   assertDSPBudget(next,clips.reduce((n,c)=>Math.max(n,c.startTime+c.durationSec),0),next.sampleRate||48000);
  }
  prepareMidi(next);
 }catch(e){report(e);if(dialog.open)dialogError(errorText(e));return false;}
 if(historyRecord)history.record(state);
 const playing=engine.playing,position=engine.time();engine.pause();
 state=next;dirty=true;revision++;if(!state.tracks.some(t=>t.id===selectedTrack))selectedTrack=state.tracks[0]?.id??null;
 if(!locate(state,selectedClip))selectedClip=null;render();queueDraft();
 if(playing)start(position).catch(report);return true;
}
function updateTrack(tid,patch){const next=structuredClone(state);const t=next.tracks.find(v=>v.id===tid);if(!t)return;Object.assign(t,patch);setState(next);}
function addTrack(){if(state.tracks.length>=MAX_TRACKS)return report(Error('Track limit reached'));const next=structuredClone(state);const t=newTrack('Audio '+(state.tracks.length+1),state.tracks.length);next.tracks.push(t);selectedTrack=t.id;selectedClip=null;setState(next);}
function select(tid,cid=null){selectedTrack=tid;selectedClip=cid;render();}
function ensureSelectedTrack(next){let t=next.tracks.find(t=>t.id===selectedTrack);if(!t){if(next.tracks.length>=MAX_TRACKS)throw Error('Track limit reached');t=newTrack('Audio '+(next.tracks.length+1),next.tracks.length);next.tracks.push(t);}selectedTrack=t.id;return t;}
function addClip(key,name,buffer,at=null,precise=false){
 const next=structuredClone(state);if(next.tracks.reduce((n,t)=>n+t.clips.length,0)>=MAX_CLIPS)throw Error('Clip limit reached');
 const t=ensureSelectedTrack(next);const position=at??(t.clips.length?Math.max(...t.clips.map(c=>c.startTime+clipDuration(c,engine.buffers.get(c.src)))):engine.time());
 const clip={id:id(),src:key,name:String(name).slice(0,120),startTime:clamp(quantize(position,state.bpm,!precise&&snap),0,3600-buffer.duration),sourceOffsetSec:0,durationSec:buffer.duration};
 t.clips.push(clip);selectedClip=clip.id;names.set(key,clip.name);if(!setState(next))throw Error('Clip exceeds active DSP or project limits');
}
async function importFile(file,at=null,precise=false){
 if(file.size>100*1024**2)throw Error('Studio import limit is 100 MB');
 message('Decoding '+file.name+'…');const buffer=await engine.decode(file);let key;
 if(session.mode==='cloud'){
  if(!api.token)throw Error('Sign in to upload');message('Uploading '+file.name+'…');const type=file.type.split(';')[0]||mimeFor(file.name);
  const normalizedFile=new File([file],file.name,{type});const r=await api.upload(session.id,normalizedFile);key=r.objectName;
 }else{key='local:'+id();await local.putAsset(key,file);}
 engine.add(key,buffer);addClip(key,file.name.replace(/\.[^.]+$/,''),buffer,at,precise);message('Imported '+file.name);
}
function mimeFor(name){const ext=name.split('.').pop().toLowerCase();return ({wav:'audio/wav',mp3:'audio/mpeg',m4a:'audio/mp4',flac:'audio/flac',ogg:'audio/ogg',webm:'audio/webm'})[ext]||'application/octet-stream';}
async function files(list){await withBusy(async()=>{for(const file of list)await importFile(file);});}
function drawWave(canvas,clip,buffer,color){
 const rect=canvas.getBoundingClientRect();const w=Math.max(1,Math.min(4096,Math.round(rect.width*devicePixelRatio))),h=Math.max(1,Math.round(rect.height*devicePixelRatio));canvas.width=w;canvas.height=h;
 const ctx=canvas.getContext('2d');ctx.clearRect(0,0,w,h);ctx.fillStyle=color;
 if(!buffer){ctx.fillStyle='#946375';ctx.fillText('Audio unavailable',5,h/2);return;}
 // Exact min/max over every channel from a cached peak pyramid (studio/peaks.js): no transient is skipped.
 const start=Math.floor(clip.sourceOffsetSec*buffer.sampleRate),len=Math.floor(clipDuration(clip,buffer)*buffer.sampleRate);
 if(!len)return;const mid=h/2;ctx.globalAlpha=.85;ctx.fillRect(0,mid,w,1);
 const {channels,pyramid}=pyramidFor(buffer),{peaks}=columnPeaks(pyramid,channels,start,len,w);
 for(let x=0;x<w;x++){const lo=Math.min(0,peaks[x*2]),hi=Math.max(0,peaks[x*2+1]);ctx.fillRect(x,mid-Math.min(1,hi)*mid,1,Math.max(1,(Math.min(1,hi)-Math.max(-1,lo))*mid));}
}
function seek(sec){if(recording||recordPending)return;const pos=clamp(sec,0,Math.max(0,engine.duration(state)));const was=engine.playing;engine.pause();engine.position=pos;if(was)start(pos).catch(report);updateTransport();}
function renderTimeline(){
 const left=timeline.parentElement.scrollLeft,top=timeline.parentElement.scrollTop;
 timeline.replaceChildren();const duration=Math.max(18,engine.duration(state)+4);px=52*zoom;const trackHead=parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--track-head'))||170;
 const width=Math.max(Math.ceil(duration*px),Math.max(0,timeline.parentElement.clientWidth-trackHead));timeline.style.width=(width+trackHead)+'px';timeline.style.setProperty('--grid-size',(px*60/state.bpm)+'px');
 const rulerRow=el('div','ruler-row'),label=el('div','ruler-label','TRACK / CHANNEL'),ruler=el('div','ruler');ruler.style.width=width+'px';
 const {step,ticks}=barTicks(state.bpm,duration,width/px);for(const {bar,time:t} of ticks){const marker=el('span','ruler-tick major',String(bar));marker.style.left=t*px+'px';ruler.append(marker);if(step*px>100){for(let j=1;j<4;j++){let x=t+j*step/4;if(x<=width/px){const st=el('span','ruler-tick');st.style.left=x*px+'px';ruler.append(st);}}}}
 ruler.addEventListener('click',e=>seek((e.clientX-ruler.getBoundingClientRect().left)/px));rulerRow.append(label,ruler);timeline.append(rulerRow);
 const waveDraw=[];
 for(const [index,t] of state.tracks.entries()){
  const row=el('div','track-row');row.dataset.trackId=t.id;
  const header=el('div','track-label'+(t.id===selectedTrack?' selected':''));const name=el('div','track-name');const color=el('span','track-color');color.style.background=t.color;name.append(color,el('span','',t.name));
  const controls=el('div','track-controls');const mute=btn('M',e=>{e.stopPropagation();updateTrack(t.id,{muted:!t.muted});},t.muted?'on-mute':'');mute.setAttribute('aria-label','Mute '+t.name);mute.setAttribute('aria-pressed',String(t.muted));
  const solo=btn('S',e=>{e.stopPropagation();updateTrack(t.id,{solo:!t.solo});},t.solo?'on-solo':'');solo.setAttribute('aria-label','Solo '+t.name);solo.setAttribute('aria-pressed',String(t.solo));
  controls.append(mute,solo,el('span','track-number',String(index+1).padStart(2,'0')));header.append(name,controls);header.addEventListener('click',()=>select(t.id));const lane=el('div','track-lane');lane.style.width=width+'px';
  lane.addEventListener('click',e=>{if(e.target===lane||e.target.classList.contains('empty-track')){selectedTrack=t.id;selectedClip=null;seek((e.clientX-lane.getBoundingClientRect().left)/px);render();}});
  lane.addEventListener('dragover',e=>e.preventDefault());lane.addEventListener('drop',e=>{e.preventDefault();selectedTrack=t.id;const at=Math.max(0,(e.clientX-lane.getBoundingClientRect().left)/px);withBusy(async()=>{for(const file of e.dataTransfer.files)await importFile(file,at);});});
  if(!t.clips.length)lane.append($('empty-template').content.cloneNode(true));
  for(const c of t.clips){
   const b=engine.buffers.get(c.src);const clip=el('div','clip'+(c.id===selectedClip?' selected':'')+(!b?' missing':''));clip.setAttribute('role','button');clip.tabIndex=0;clip.dataset.clipId=c.id;clip.setAttribute('aria-label',c.name+' at '+c.startTime.toFixed(2)+' seconds');clip.style.setProperty('--clip-color',t.color);clip.style.left=c.startTime*px+'px';clip.style.width=Math.max(3,clipDuration(c,b)*px)+'px';
   const title=el('div','clip-label',(c.midi?'♫ ':'')+c.name);const canvas=el('canvas');clip.append(title,canvas);lane.append(clip);waveDraw.push([canvas,c,b,t.color]);clip.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();select(t.id,c.id);}});
   clip.addEventListener('pointerdown',e=>{
    if(e.button!==0||busy)return;e.preventDefault();e.stopPropagation();
    const x=e.clientX,y=e.clientY;let moved=false;const oldScroll=timeline.parentElement.scrollLeft;clip.setPointerCapture(e.pointerId);
    const motion=ev=>{const dx=ev.clientX-x+timeline.parentElement.scrollLeft-oldScroll,dy=ev.clientY-y;if(Math.abs(dx)>3||Math.abs(dy)>4)moved=true;if(moved)clip.style.transform='translate('+dx+'px,'+dy+'px)';};
    const finish=ev=>{clip.removeEventListener('pointermove',motion);clip.removeEventListener('pointerup',finish);clip.removeEventListener('pointercancel',cancel);clip.style.transform='';selectedTrack=t.id;selectedClip=c.id;if(moved){const target=[...timeline.querySelectorAll('.track-row')].find(r=>{let rect=r.getBoundingClientRect();return ev.clientY>=rect.top&&ev.clientY<rect.bottom;})?.dataset.trackId||t.id;selectedTrack=target;try{setState(moveClip(state,c.id,c.startTime+(ev.clientX-x+timeline.parentElement.scrollLeft-oldScroll)/px,target,b,snap));}catch(err){report(err);render();}}else render();};
    const cancel=()=>{clip.removeEventListener('pointermove',motion);clip.removeEventListener('pointerup',finish);clip.removeEventListener('pointercancel',cancel);clip.style.transform='';};
    clip.addEventListener('pointermove',motion);clip.addEventListener('pointerup',finish);clip.addEventListener('pointercancel',cancel);
   });
  }
  row.append(header,lane);timeline.append(row);
 }
 if(!state.tracks.length){const empty=el('div','empty-session');empty.append(el('strong','','Start with an audio track'),el('span','','Import a sound or add a track to build your session.'),btn('Add audio track',addTrack,'button primary'));timeline.append(empty);}
 const head=el('div','playhead');head.id='playhead';timeline.append(head);timeline.parentElement.scrollLeft=left;timeline.parentElement.scrollTop=top;for(const args of waveDraw)drawWave(...args);updateTransport();
}
function slider(label,min,max,step,value,fn){const input=el('input');input.type='range';input.min=min;input.max=max;input.step=step;input.value=value;input.setAttribute('aria-label',label);input.addEventListener('change',()=>fn(Number(input.value)));return input;}
function renderMixer(){
 const mixer=$('mixer');const scroll=mixer.scrollLeft;mixer.replaceChildren();
 for(const t of [...state.tracks,...(state.buses||[]).map(b=>({...b,id:'bus:'+b.id,busId:b.id,isBus:true,color:'#8c75ff'})),{id:'master',name:'Master',color:'#4bd4c7',gainDb:state.masterGainDb,pan:0}]){
  const channel=el('div','channel'+(t.id==='master'?' master':t.isBus?' bus':''));const title=el('div','channel-top');const color=el('span','track-color');color.style.background=t.color;title.append(color,el('span','',t.name));const bus=dspTarget(t.id),fxBtn=btn('FX',()=>effectsDialog(t.id),'channel-fx'+(bus?.effects||bus?.automation?' fx-active':''));fxBtn.setAttribute('aria-label','Effects '+t.name);title.append(fxBtn);channel.append(title);
  const pan=el('div','pan-wrap');if(t.isBus)pan.append(el('small','','BUS → '+((state.buses||[]).find(b=>b.id===t.targetBusId)?.name||'Master')));else if(t.id!=='master')pan.append(el('small','','L'),slider('Balance '+t.name,-1,1,.05,t.pan,v=>updateTrack(t.id,{pan:v})),el('small','','R'));else pan.append(el('small','','STEREO OUT'));channel.append(pan);
  const value=el('output','db-value',t.gainDb.toFixed(1)+' dB'+(bus?.automation?.gainDb?.length?' AUTO':'')),control=el('div','channel-controls');
  const fader=slider('Gain '+t.name,-60,12,.5,Math.max(-60,t.gainDb),v=>{if(t.id==='master')setState({...state,masterGainDb:v});else if(t.isBus)setState(updateBus(state,t.busId,{gainDb:v}));else updateTrack(t.id,{gainDb:v});});fader.className='fader';fader.addEventListener('input',()=>{value.textContent=Number(fader.value).toFixed(1)+' dB';});control.append(fader);channel.append(control,value);
  if(t.isBus){const toggles=el('div','mixer-toggles'),m=btn('M',()=>setState(updateBus(state,t.busId,{muted:!t.muted})),t.muted?'on-mute':'');m.setAttribute('aria-label','Mixer mute '+t.name);m.setAttribute('aria-pressed',String(!!t.muted));toggles.append(m);channel.append(toggles);}
  else if(t.id!=='master'){const toggles=el('div','mixer-toggles');const m=btn('M',()=>updateTrack(t.id,{muted:!t.muted}),t.muted?'on-mute':'');m.setAttribute('aria-label','Mixer mute '+t.name);const s=btn('S',()=>updateTrack(t.id,{solo:!t.solo}),t.solo?'on-solo':'');s.setAttribute('aria-label','Mixer solo '+t.name);toggles.append(m,s);channel.append(toggles);}
  mixer.append(channel);
 }mixer.scrollLeft=scroll;
}
function field(label,value,type,onchange,opts={}){
 const f=el('div','field'),l=el('label','',label),input=el('input');input.type=type;input.value=value;input.setAttribute('aria-label',label);for(const [k,v] of Object.entries(opts))input[k]=v;
 input.addEventListener('change',()=>{try{onchange(type==='number'?Number(input.value):input.value);}catch(e){report(e);renderInspector();}});l.append(input);f.append(l);return f;
}
function renderInspector(){
 const box=$('inspector-body');box.replaceChildren();const f=locate(state,selectedClip),t=state.tracks.find(t=>t.id===selectedTrack);$('inspector-type').textContent=f?(f.clip.midi?'MIDI clip':'Audio clip'):t?'Track':'Session';
 if(f){const b=engine.buffers.get(f.clip.src),c=f.clip;const card=el('div','inspector-clip');card.append(el('strong','',c.name),el('small','',c.midi?'MIDI · '+c.midi.instrument+' · '+c.midi.notes.length+' notes':b?'Decoded audio · '+b.numberOfChannels+' ch':'Missing audio source'));box.append(card);
  if(c.midi)box.append(btn('Edit MIDI pattern',()=>midiDialog(),'button primary'));
  else if(b)box.append(btn('Convert to MIDI',()=>transcribeDialog(c.id),'button'));
  box.append(field('Clip name',c.name,'text',value=>{const next=structuredClone(state);locate(next,c.id).clip.name=String(value).slice(0,120);setState(next);},{maxLength:120}),field('Start (seconds)',c.startTime.toFixed(3),'number',v=>setState(moveClip(state,c.id,v,t.id,b,false)),{min:0,max:3600,step:.01}),
   field('Source offset (seconds)',c.sourceOffsetSec.toFixed(3),'number',v=>setState(trimClip(state,c.id,v,clipDuration(c,b),b)),{min:0,max:3600,step:.01}),
   field('Duration (seconds)',clipDuration(c,b).toFixed(3),'number',v=>setState(trimClip(state,c.id,c.sourceOffsetSec,v,b)),{min:.01,max:3600,step:.01}));
  box.append(el('p','inspector-note','Trim is non-destructive. Drag the clip to move it; split at the playhead.'));
 }else box.append(el('p','inspector-note','Select an audio clip to view its timing and trim settings.'));
 if(t){box.append(el('div','inspector-section','CHANNEL'),field('Track name',t.name,'text',v=>updateTrack(t.id,{name:v.slice(0,120)||'Audio track'}),{maxLength:120}),
 field('Track gain (dB)',t.gainDb,'number',v=>updateTrack(t.id,{gainDb:clamp(v,-96,18)}),{min:-96,max:18,step:.5}),field('Stereo balance',t.pan,'number',v=>updateTrack(t.id,{pan:clamp(v,-1,1)}),{min:-1,max:1,step:.05}));
 box.append(btn('Channel effects',()=>effectsDialog(t.id),'button'),btn('Channel automation',()=>automationDialog(t.id),'button'));
 box.append(btn('Remove track',()=>{if(confirm('Remove this track and its clips?')){setState({...state,tracks:state.tracks.filter(x=>x.id!==t.id)});}},'button compact danger-hover'));}
 if(!f)box.append(busPanel(t));
}
let patchView=null;
function patchDialog(){
 const host=el('div','patch-host'),bar=el('div','fx-actions');
 const add=btn('Add bus',()=>{try{setState(addBus(state,'Bus '+((state.buses||[]).length+1)));}catch(e){report(e);}},'button compact');
 const sync=()=>{const full=(state.buses||[]).length>=MAX_BUSES;add.disabled=full;add.title=full?'Bus limit reached':'';};
 bar.append(add);showDialog('Patch bay',bar,host);dialog.classList.add('patch-dialog');
 patchView=mountPatcher(host,{getState:()=>state,apply:next=>{setState(next);},report});sync();
 patchView.sync=sync;
 dialog.addEventListener('close',()=>{patchView?.destroy();patchView=null;},{once:true});
}
function statsDialog(){
 const s=projectStats(state,engine.buffers),box=el('div','stats-box'),grid=el('dl','stats-grid');
 const kv=[['Tracks',s.tracks],['Clips',s.clips+' ('+s.midiClips+' MIDI)'],['Buses',s.buses],['Length',formatTime(s.lengthSec)+' · '+s.bars.toFixed(1)+' bars at '+s.bpm+' BPM'],['Audio sources',s.sources],['Busiest moment',s.maxConcurrentClips+' clips at once'],['Sample rate',(s.sampleRate/1000)+' kHz'],['WAV export (16-bit)','about '+(s.wavBytes16/1048576).toFixed(1)+' MB']];
 for(const [k,v] of kv){grid.append(el('dt','',k),el('dd','',String(v)));}
 const table=el('table','stats-table'),head=el('tr');for(const h of ['Track','Clips','Time','Gain','Peak out'])head.append(el('th','',h));table.append(head);
 for(const t of s.perTrack){const r=el('tr',t.hot?'hot':'');r.append(el('td','',t.name+(t.muted?' (muted)':'')+(t.solo?' (solo)':'')),el('td','',String(t.clips)),el('td','',formatTime(t.seconds)),el('td','',t.gainDb.toFixed(1)+' dB'),el('td','',t.unknownPeak?'not loaded':t.peakDb===null?'silent':t.peakDb.toFixed(1)+' dB'));table.append(r);}
 const hints=el('ul','stats-hints');
 if(s.mayClip)hints.append(el('li','','If every unmuted track peaked at once, the master would reach '+s.worstCasePeakDb.toFixed(1)+' dBFS. Peaks rarely line up, so check the master meter before you export.'));
 for(const t of s.perTrack){if(t.hot)hints.append(el('li','',t.name+' peaks above 0 dBFS after its gain.'));if(t.empty)hints.append(el('li','',t.name+' has no clips.'));}
 if(s.missingAudio)hints.append(el('li','',s.missingAudio+' clip(s) have audio that is not loaded, so their peaks are not counted.'));
 if(!hints.children.length)hints.append(el('li','','No problems found.'));
 const wrap=el('div','stats-scroll');wrap.append(table);box.append(grid,wrap,hints);showDialog('Project stats',box);dialog.classList.add('stats-dialog');
}
const store=(()=>{try{return window.localStorage;}catch{return null;}})();let floatPos=loadLayout(store).pos;
function placeFloat(){const p=document.querySelector('.inspector');if(!p||document.body.dataset.layout!=='float')return;const r=p.getBoundingClientRect();floatPos=clampPanel(floatPos,{width:innerWidth,height:innerHeight},{width:r.width||262,height:Math.min(r.height||400,innerHeight*.7)});p.style.left=floatPos.x+'px';p.style.top=floatPos.y+'px';p.style.right='auto';p.style.bottom='auto';}
function applyLayout(name,persist){const n=normalizeLayout(name);document.body.dataset.layout=n;const sel=$('layout');if(sel)sel.value=n;const p=document.querySelector('.inspector');if(n==='float')placeFloat();else if(p){p.style.left=p.style.top=p.style.right=p.style.bottom='';}if(persist)saveLayout(store,n,floatPos);}
function initLayout(){const sel=$('layout');if(!sel)return;for(const [k,v] of Object.entries(LAYOUTS)){const o=el('option','',v);o.value=k;sel.append(o);}sel.onchange=()=>applyLayout(sel.value,true);
 const head=document.querySelector('.inspector-head');let drag=null;
 head.addEventListener('pointerdown',e=>{if(document.body.dataset.layout!=='float'||e.button!==0)return;const p=document.querySelector('.inspector').getBoundingClientRect();drag={dx:e.clientX-p.left,dy:e.clientY-p.top};head.setPointerCapture(e.pointerId);e.preventDefault();});
 head.addEventListener('pointermove',e=>{if(!drag)return;floatPos={x:e.clientX-drag.dx,y:e.clientY-drag.dy};placeFloat();});
 const end=()=>{if(!drag)return;drag=null;saveLayout(store,'float',floatPos);};head.addEventListener('pointerup',end);head.addEventListener('pointercancel',end);
 addEventListener('resize',placeFloat);applyLayout(loadLayout(store).name,false);}
function busPanel(t){
 const wrap=el('div','bus-panel'),buses=state.buses||[],act=fn=>{try{setState(fn());}catch(e){report(e);renderInspector();}};
 const select=(label,value,options,onchange)=>{const f=el('div','field'),l=el('label','',label),sel=el('select');sel.setAttribute('aria-label',label);for(const [v,text] of options){const o=el('option','',text);o.value=v;sel.append(o);}sel.value=value;sel.addEventListener('change',()=>onchange(sel.value));l.append(sel);f.append(l);return f;};
 wrap.append(el('div','inspector-section','BUSES'));
 if(t)wrap.append(select('Track output',t.busId||'master',[['master','Master'],...buses.map(b=>[b.id,b.name])],v=>act(()=>setTrackBus(state,t.id,v))));
 for(const b of buses){
  const row=el('div','bus-row');
  row.append(field('Bus name',b.name,'text',v=>act(()=>updateBus(state,b.id,{name:v})),{maxLength:60}),
   field('Bus gain (dB)',b.gainDb,'number',v=>act(()=>updateBus(state,b.id,{gainDb:v})),{min:-96,max:18,step:.5}),
   select('Bus output',b.targetBusId||'master',[['master','Master'],...buses.filter(o=>o.id!==b.id&&!wouldCreateCycle(buses,b.id,o.id)).map(o=>[o.id,o.name])],v=>act(()=>updateBus(state,b.id,{targetBusId:v}))));
  const mute=btn('M',()=>act(()=>updateBus(state,b.id,{muted:!b.muted})),b.muted?'on-mute':'');mute.setAttribute('aria-label','Mute '+b.name);mute.setAttribute('aria-pressed',String(!!b.muted));
  const del=btn('Remove bus',()=>act(()=>removeBus(state,b.id)),'button compact danger-hover');
  const fx=btn('Bus effects',()=>effectsDialog('bus:'+b.id),'button compact'+(b.effects||b.automation?' fx-active':''));fx.setAttribute('aria-label','Effects for '+b.name);
  row.append(fx,mute,del);wrap.append(row);
 }
 const add=btn('Add bus',()=>act(()=>addBus(state,'Bus '+(buses.length+1))),'button compact');
 if(buses.length>=MAX_BUSES){add.disabled=true;add.title='Bus limit reached';}
 wrap.append(add,btn('Open patch bay',()=>patchDialog(),'button compact'));
 return wrap;
}
function renderLibrary(){
 const list=$('library-list');list.replaceChildren();const unique=new Map();for(const t of state.tracks)for(const c of t.clips)if(!c.midi)unique.set(c.src,c.name);
 for(const [key,name] of unique){const b=engine.buffers.get(key),a=el('div','asset');const info=el('div');info.append(el('strong','',name),el('small','',b?b.duration.toFixed(1)+' s · audio':'Unavailable'));const add=btn('+',()=>{try{if(!b)throw Error('Audio missing');addClip(key,name,b);}catch(e){report(e);}},'');add.setAttribute('aria-label','Add '+name+' to track');a.append(el('span','wave-icon','≋'),info,add);list.append(a);}
}
function renderProjectList(){
 const list=$('sidebar-projects');list.replaceChildren();for(const p of projects.slice(0,5)){const box=btn('',()=>{if(guardSwitch())withBusy(()=>openProject(p));},'project-side'+(p.id===session.id&&p.mode===session.mode?' current':''));box.append(el('strong','',p.name),el('small','',p.mode==='cloud'?'Cloud · '+(p.role||'owner'):'Local'));list.append(box);}
}
function render(){
 $('session-name').value=state.name;$('bpm').value=state.bpm;{const tn=state.tracks.length,cn=state.tracks.reduce((n,t)=>n+t.clips.length,0);$('track-summary').textContent=tn+(tn===1?' track · ':' tracks · ')+cn+(cn===1?' clip':' clips');}
 $('zoom-label').textContent=Math.round(zoom*100)+'%';$('split').disabled=!selectedClip;$('duplicate').disabled=!selectedClip;$('delete-clip').disabled=!selectedClip;
 renderTimeline();renderMixer();renderInspector();renderLibrary();renderProjectList();syncStatus();updateTransport();if(patchView){patchView.refresh();patchView.sync?.();}
}
function updateTransport(){const pos=engine.time(),head=$('playhead');$('time').value=formatTime(pos);if(head)head.style.left=((parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--track-head'))||170)+pos*px)+'px';
 $('play').textContent=engine.playing?'Ⅱ':'▶';$('play').setAttribute('aria-label',engine.playing?'Pause':'Play');$('master-peak').style.width=(engine.meter()*100)+'%';}
function missingActive(){return activeTracks(state).some(t=>t.clips.some(c=>!engine.buffers.has(c.src)));}
async function start(pos=engine.position){
 if(missingActive())throw Error('Some active clips are unavailable; reload or mute affected tracks');
 const end=engine.duration(state);if(pos>=end-.01)pos=0;
 if(!await engine.play(state,pos))message('No audible clips at this position');else message('Playing session');updateTransport();
}
let loopPending=false;function tick(){
 if(engine.playing){if(engine.dspError){const e=engine.dspError;engine.pause();report(e);}const end=engine.duration(state);if(engine.time()>=end){engine.pause();engine.position=end;if(loop&&!loopPending&&!recording){loopPending=true;start(0).catch(report).finally(()=>{loopPending=false;});}else message('Playback complete');}}
 updateTransport();requestAnimationFrame(tick);
}
async function refreshProjects(){
 const locals=await local.getLocalProjects().catch(()=>[]),drafts=await local.getDrafts().catch(()=>[]);const projectMap=new Map(locals.map(p=>[p.id,p]));for(const d of drafts)if(!projectMap.has(d.id)||d.updatedAt>=projectMap.get(d.id).updatedAt)projectMap.set(d.id,d);const rows=[...projectMap.values()].map(p=>({...p,mode:'local',role:'owner'}));
 if(!rows.some(p=>p.id==='demo'))rows.unshift({id:'demo',name:'Neon afterhours',mode:'local',role:'owner'});
 if(api.token){const cloud=await api.projects();projects=[...cloud.map(p=>({...p,mode:'cloud'})),...rows];}else projects=rows;
 renderProjectList();
}
function closeSocket(){socket?.disconnect();socket=null;syncStatus();}
async function connectSocket(){
 closeSocket();if(session.mode!=='cloud'||!api.token)return;const projectId=session.id;
 try{
  if(!window.io){socketLoading??=new Promise((resolve,reject)=>{const s=el('script');s.src='/socket.io/socket.io.js';s.onload=resolve;s.onerror=reject;document.head.append(s);});await socketLoading;}
  if(session.id!==projectId||!api.token||!window.io)return;
  socket=window.io({auth:{token:api.token},query:{projectId}});
  socket.on('connect',()=>{syncStatus();message('Live project update channel connected');});
  socket.on('disconnect',()=>syncStatus());socket.on('connect_error',()=>syncStatus());
  socket.on('project_saved',notice=>{
   if(session.id!==projectId||saving||notice.version===session.version)return;
   remoteNotice=true;
   if(dirty||busy||recording){message('Another editor saved. Your unsaved version is protected; reload before saving.',true);return;}
   withBusy(async()=>{await openProject({id:projectId,mode:'cloud'},true);message('Updated to latest saved project');});
  });
 }catch{message('Live channel unavailable; use Save / reload for cloud edits');}
}
// Durable recovery snapshots are local only; explicit Save still commits the project.
function queueDraft(){
 if(session.mode!=='local')return;const pid=session.id,rev=revision,snapshot=structuredClone(state);draftStored=false;syncStatus();
 local.putDraft({id:pid,name:snapshot.name,state:snapshot,updatedAt:Date.now()}).then(()=>{if(session.id===pid&&revision===rev&&dirty){draftStored=true;syncStatus();}}).catch(()=>{if(session.id===pid&&revision===rev){draftStored=false;message('Recovery storage unavailable — export a backup or save manually',true);}});
}
async function openProject(p,quiet=false){
 const token=++loadToken;message('Opening session…');let entry,recovered=false;
 if(p.mode==='cloud')entry=await api.project(p.id);
 else{entry=await local.getProject(p.id);const draft=await local.getDraft(p.id);if(draft&&(!entry||draft.updatedAt>=entry.updatedAt)){entry=draft;recovered=true;}if(!entry&&p.id!=='demo')throw Error('Local project not found');}
 if(token!==loadToken)return;closeSocket();engine.clear();midiAssets.clear();names.clear();history.reset();selectedTrack=null;selectedClip=null;remoteNotice=false;
 if(p.mode==='cloud')session={id:p.id,mode:'cloud',version:entry.version,role:entry.role||p.role||'owner'};
 else{if(!entry)entry=await local.createDemo(engine);session={id:p.id,mode:'local',version:0,role:'owner'};try{localStorage.setItem('sw-last-local-project',p.id);}catch{}}
 state=normalize(entry.state||{},entry.name,entry.bpm);selectedTrack=state.tracks[0]?.id??null;selectedClip=state.tracks[0]?.clips[0]?.id??null;dirty=recovered;draftStored=recovered;revision++;
 prepareMidi(state);const unique=[...new Set(state.tracks.flatMap(t=>t.clips.filter(c=>!c.midi).map(c=>c.src)))];let missing=0;for(const key of unique){if(token!==loadToken)return;if(engine.buffers.has(key))continue;try{const b=session.mode==='cloud'?await engine.decode(await cloudAudio(session.id,key)):await local.loadLocalAudio(key,engine);if(token!==loadToken)return;engine.add(key,b);}catch{missing++;}}
 render();if(!quiet)await refreshProjects().catch(report);message(missing?missing+' audio sources unavailable; re-import or remove them.':recovered?'Recovered local unsaved draft · Save to commit':'Session ready · press Play to listen',missing>0);connectSocket();
}
async function saveProject(){
 if(saving||busy||recording||recordPending)return false;saving=true;syncStatus();const rev=revision,snapshot=structuredClone(state),pid=session.id;
 try{
  if(session.mode==='cloud'){
   if(remoteNotice)throw Error('A newer cloud version exists. Reopen the project before saving.');
   const r=await api.save(pid,session.version,snapshot);if(pid===session.id)session.version=r.version;
  }else await local.putProject({id:pid,name:snapshot.name,state:snapshot,updatedAt:Date.now()});
  if(revision===rev&&pid===session.id){dirty=false;draftStored=false;}message('Session saved');await refreshProjects().catch(()=>{});return true;
 }catch(e){if(e.status===409){remoteNotice=true;message('Save conflict — another editor saved. Download session JSON before reopening.',true);}else report(e);return false;}finally{saving=false;syncStatus();}
}
function download(blob,name){const url=URL.createObjectURL(blob),a=el('a');a.href=url;a.download=name;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),3000);}
function showDialog(title,...nodes){stopPreview();dialog.classList.remove('midi-dialog','fx-dialog','patch-dialog','stats-dialog');$('dialog-title').textContent=title;content.replaceChildren(...nodes);if(!dialog.open)dialog.showModal();}
function dialogError(text){let e=content.querySelector('.dialog-error');if(!e){e=el('p','dialog-error');content.append(e);}e.textContent=text;}
// MIDI patterns are immutable sources: editing creates a new source key so split,
// duplicate, undo and redo never accidentally change another clip.
const midiAssets=new Map();
function prepareMidi(next){
 const wanted=new Map();let notes=0,seconds=0,work=0;
 for(const t of next.tracks)for(const c of t.clips){if(!c.midi)continue;const p=validatePattern(c.midi),sig=JSON.stringify(p);if(!MIDI_SOURCE.test(c.src)||!Number.isFinite(c.durationSec)||c.durationSec<.01||c.sourceOffsetSec<0||c.sourceOffsetSec+c.durationSec>patternDuration(p)+.001||wanted.has(c.src)&&wanted.get(c.src).sig!==sig)throw Error('Invalid MIDI clip');notes+=p.notes.length;seconds+=patternDuration(p);work+=patternWork(p);wanted.set(c.src,{p,sig});}
 if(notes>512||seconds>300||work>240)throw Error('MIDI session synthesis budget exceeded');
 const prepared=new Map();let bytes=[...engine.buffers].filter(([key])=>!MIDI_SOURCE.test(key)).reduce((n,[,b])=>n+b.length*b.numberOfChannels*4,0);
 for(const [key,{p,sig}] of wanted){const b=midiAssets.get(key)===sig&&engine.buffers.get(key)||midiBuffer(engine.context(),p);bytes+=b.length*4;if(bytes>256*1024**2)throw Error('Decoded audio memory limit reached');prepared.set(key,b);}
 for(const key of engine.buffers.keys())if(MIDI_SOURCE.test(key))engine.buffers.delete(key);
 midiAssets.clear();for(const [key,b] of prepared){engine.buffers.set(key,b);midiAssets.set(key,wanted.get(key).sig);}
}
let previewSource=null;
function stopPreview(){if(previewSource){try{previewSource.stop();previewSource.disconnect();}catch{}previewSource=null;}}
function transcribeDialog(clipId){
 if(busy||recording||recordPending)return;const found=locate(state,clipId),buffer=found&&engine.buffers.get(found.clip.src);if(!buffer||found.clip.midi)return;
 engine.pause();updateTransport();
 const clip=structuredClone(found.clip),length=clipDuration(clip,buffer),sid=session.id,room=midiRoom(state),most=Math.floor(Math.min(MAX_TRANSCRIBE_SECONDS,room.seconds));
 const note=el('p','dialog-note','Finds the notes in “'+clip.name+'” and adds them as a new MIDI track you can edit. It works best on one instrument or voice, not on drums or a full mix. The audio stays on this device.'),status=el('p','dialog-note'),actions=el('div','dialog-actions');status.setAttribute('role','status');
 let controller=null;const cancel=btn('Cancel',()=>dialog.close(),'button');
 const go=btn('Convert to MIDI',async()=>{
  go.disabled=true;const mine=controller=new AbortController();status.textContent='Loading the note detector…';
  try{
   const found=await transcribe(await clipAudio(buffer,clip.sourceOffsetSec,length),{signal:mine.signal,onProgress:p=>{status.textContent='Listening… '+Math.round(p*100)+'%';}});
   if(session.id!==sid||!locate(state,clip.id))throw Error('The project changed. Open the clip and try again');
   const left=midiRoom(state),{patterns,notes,dropped}=notesToPatterns(found,{bpm:state.bpm,duration:length,maxNotes:Math.max(0,left.notes),maxWork:Math.max(0,left.work)});
   if(!patterns.length)throw Error(found.length?'This project has no room for more MIDI notes':'No clear notes were found in this clip');
   const next=structuredClone(state),source=locate(next,clip.id);
   if(next.tracks.length>=MAX_TRACKS)throw Error('Track limit reached');if(next.tracks.reduce((n,t)=>n+t.clips.length,0)+patterns.length>MAX_CLIPS)throw Error('Clip limit reached');
   const track=newTrack((source.track.name.slice(0,112)+' (MIDI)'),next.tracks.length);
   track.clips=patterns.map(({offsetSec,pattern})=>({id:id(),src:'midi:'+id(),name:'MIDI · '+clip.name.slice(0,100),startTime:source.clip.startTime+offsetSec,sourceOffsetSec:0,durationSec:patternDuration(pattern),midi:pattern}));
   next.tracks.splice(next.tracks.indexOf(source.track)+1,0,track);
   if(!setState(next))return;selectedTrack=track.id;selectedClip=track.clips[0].id;render();dialog.close();
   message(notes+' notes added as MIDI'+(dropped?' · '+dropped+' left out (quietest or out of range)':'')+'. Mute the original to hear only the MIDI.');
  }catch(e){if(!mine.signal.aborted)status.textContent=errorText(e);}finally{go.disabled=false;}
 },'button primary');
 if(length>most){go.disabled=true;status.textContent=most<1?'This project has no room for more MIDI.':'This clip is '+Math.round(length)+' seconds long. Split it into parts of at most '+most+' seconds first.';}
 actions.append(go,cancel);showDialog('Convert audio to MIDI',note,status,actions);
 dialog.addEventListener('close',()=>controller?.abort(new DOMException('Cancelled','AbortError')),{once:true});
}
function midiDialog(forceNew=false){
 if(busy||recording)return;engine.pause();updateTransport();stopPreview();
 const selected=forceNew?null:locate(state,selectedClip),editing=selected?.clip?.midi?selected:null;
 let pattern=editing?structuredClone(editing.clip.midi):{instrument:'keys',bpm:state.bpm,steps:16,notes:[]};
 const title=editing?'Edit MIDI pattern':'Create MIDI pattern';
 const controls=el('div','midi-controls'),gridHost=el('div','piano-scroll'),status=el('p','dialog-note'),labels=el('div','midi-actions');
 const selectControl=(label,values,current,change)=>{const wrap=el('label','midi-control',label),input=el('select');input.setAttribute('aria-label',label);for(const [value,name] of values){const opt=el('option','',name);opt.value=value;input.append(opt);}input.value=String(current);input.onchange=()=>change(input.value);wrap.append(input);controls.append(wrap);return input;};
 let pitchBase=48,noteLength=2,velocity=96;
 const instrument=selectControl('Instrument',INSTRUMENTS.map(x=>[x,x[0].toUpperCase()+x.slice(1)]),pattern.instrument,v=>{pattern.instrument=v;});
 selectControl('Pattern steps',[[16,'1 bar'],[32,'2 bars'],[64,'4 bars']],pattern.steps,v=>{pattern.steps=Number(v);pattern.notes=pattern.notes.filter(n=>n.step<pattern.steps).map(n=>({...n,length:Math.min(n.length,pattern.steps-n.step)}));draw();});
 selectControl('Octave range',[[24,'C1–B2'],[36,'C2–B3'],[48,'C3–B4'],[60,'C4–B5'],[72,'C5–B6']],pitchBase,v=>{pitchBase=Number(v);draw();});
 selectControl('Note length',[[1,'1/16'],[2,'1/8'],[4,'1/4'],[8,'1/2'],[16,'1 bar']],noteLength,v=>{noteLength=Number(v);});
 const tempo=el('input');tempo.type='number';tempo.min=40;tempo.max=240;tempo.value=pattern.bpm;tempo.setAttribute('aria-label','Pattern tempo');const tempoLabel=el('label','midi-control','Pattern BPM');tempoLabel.append(tempo);controls.append(tempoLabel);
 tempo.onchange=()=>{pattern.bpm=Math.round(clamp(Number(tempo.value)||120,40,240));tempo.value=pattern.bpm;draw();};
 const vel=el('input');vel.type='number';vel.min=1;vel.max=127;vel.value=velocity;vel.setAttribute('aria-label','Note velocity');vel.onchange=()=>{velocity=Math.round(clamp(Number(vel.value)||96,1,127));vel.value=velocity;};const vl=el('label','midi-control','Velocity');vl.append(vel);controls.append(vl);
 const pitches=['C','C♯','D','D♯','E','F','F♯','G','G♯','A','A♯','B'];
 const noteName=p=>pitches[p%12]+(Math.floor(p/12)-1);
 function draw(){
  const scrollLeft=gridHost.scrollLeft,scrollTop=gridHost.scrollTop;gridHost.replaceChildren();const grid=el('div','piano-grid');grid.style.gridTemplateColumns='62px repeat('+pattern.steps+', minmax(25px, 1fr))';grid.append(el('div','piano-corner','PITCH'));
  for(let step=0;step<pattern.steps;step++)grid.append(el('div','piano-beat'+(step%4===0?' beat':''),step%4===0?String(step/4+1):''));
  for(let pitch=pitchBase+23;pitch>=pitchBase;pitch--){
   const black=[1,3,6,8,10].includes(pitch%12),key=el('div','piano-key'+(black?' black':''),noteName(pitch));grid.append(key);
   for(let step=0;step<pattern.steps;step++){const n=pattern.notes.find(n=>n.pitch===pitch&&step>=n.step&&step<n.step+n.length),cell=btn('',()=>{if(n){pattern.notes=pattern.notes.filter(x=>x!==n);}else{if(pattern.notes.length>=128){status.textContent='Pattern note limit reached';return;}pattern.notes.push({pitch,step,length:Math.min(noteLength,pattern.steps-step),velocity});}draw();},'piano-cell'+(black?' black':'')+(step%4===0?' beat':'')+(n?' note-on':'')+(n?.step===step?' note-start':''));cell.setAttribute('aria-label',noteName(pitch)+' step '+(step+1));cell.setAttribute('aria-pressed',String(!!n));grid.append(cell);}
  }
  gridHost.append(grid);gridHost.scrollLeft=scrollLeft;gridHost.scrollTop=scrollTop;status.textContent=pattern.notes.length+' notes · '+patternDuration(pattern).toFixed(2)+' seconds · click cells to add/remove notes';
 }
 labels.append(btn('Fill example',()=>{pattern.notes=[0,4,8,12].map((step,i)=>({pitch:[60,64,67,69][i],step,length:Math.min(3,pattern.steps-step),velocity:95}));draw();},'button'),btn('Clear notes',()=>{pattern.notes=[];draw();},'button'),btn('Preview',async()=>{try{stopPreview();const ctx=engine.context();await ctx.resume();if(!dialog.open||!dialog.classList.contains('midi-dialog'))return;const source=ctx.createBufferSource();source.buffer=midiBuffer(ctx,pattern);source.connect(ctx.destination);source.onended=()=>{source.disconnect();if(previewSource===source)previewSource=null;};previewSource=source;source.start();}catch(e){dialogError(errorText(e));}},'button'),btn('Stop preview',stopPreview,'button'),btn(editing?'Apply changes':'Add MIDI clip',()=>{
  try{
   const p=validatePattern(pattern);if(!p.notes.length)throw Error('Add at least one note');const next=structuredClone(state);
   if(editing){const c=locate(next,editing.clip.id)?.clip;if(!c)throw Error('Clip no longer exists');const oldDuration=patternDuration(c.midi);const whole=c.sourceOffsetSec===0&&Math.abs(c.durationSec-oldDuration)<.002;c.src='midi:'+id();c.midi=p;c.sourceOffsetSec=whole?0:Math.min(c.sourceOffsetSec,Math.max(0,patternDuration(p)-.01));c.durationSec=Math.min(whole?patternDuration(p):c.durationSec,patternDuration(p)-c.sourceOffsetSec,3600-c.startTime);if(c.durationSec<.01)throw Error('Pattern does not fit the timeline');}
   else{if(next.tracks.length>=MAX_TRACKS||next.tracks.reduce((n,t)=>n+t.clips.length,0)>=MAX_CLIPS)throw Error('Track or clip limit reached');const t=newTrack(p.instrument[0].toUpperCase()+p.instrument.slice(1)+' MIDI',next.tracks.length),durationSec=patternDuration(p),clip={id:id(),src:'midi:'+id(),name:'MIDI pattern',midi:p,startTime:clamp(quantize(engine.time(),state.bpm,snap),0,3600-durationSec),sourceOffsetSec:0,durationSec};t.clips.push(clip);next.tracks.push(t);selectedTrack=t.id;selectedClip=clip.id;}
   stopPreview();if(setState(next)){dialog.close();message('MIDI pattern saved to arrangement');}
  }catch(e){dialogError(errorText(e));}
 },'button primary'));
 // MIDI keyboard: play the instrument live and record into the pattern (quantised to the step grid).
 const keys=el('div','midi-actions');let connection=null,recorder=null,clickTimer=null,recordBtn=null;
 const monitor=(pitch,vel)=>{try{const ctx=engine.context();ctx.resume();const src=ctx.createBufferSource();src.buffer=midiBuffer(ctx,{instrument:pattern.instrument,bpm:pattern.bpm,steps:16,notes:[{pitch,step:0,length:2,velocity:vel}]});const g=ctx.createGain();g.gain.value=.8;src.connect(g);g.connect(ctx.destination);src.start();}catch{}};
 const click=()=>{try{const ctx=engine.context(),o=ctx.createOscillator(),g=ctx.createGain();o.frequency.value=1500;g.gain.setValueAtTime(.12,ctx.currentTime);g.gain.exponentialRampToValueAtTime(.001,ctx.currentTime+.05);o.connect(g);g.connect(ctx.destination);o.start();o.stop(ctx.currentTime+.06);}catch{}};
 const stopRecording=()=>{
  clearInterval(clickTimer);clickTimer=null;if(!recorder)return;
  const recorded=recorder.finish(performance.now());recorder=null;if(recordBtn)recordBtn.textContent='Record';
  if(!recorded.length){status.textContent='No notes recorded';return;}
  try{const merged=validatePattern({...pattern,notes:mergeNotes(pattern.notes,recorded)});pattern.notes=merged.notes;draw();status.textContent=recorded.length+' notes recorded · '+pattern.notes.length+' in pattern';}
  catch(e){status.textContent='Recording not added: '+errorText(e);}
 };
 keys.append(btn('Connect MIDI keyboard',async e=>{
  const button=e.currentTarget;
  try{
   if(connection){connection.close();connection=null;button.textContent='Connect MIDI keyboard';if(recordBtn){recordBtn.remove();recordBtn=null;}stopRecording();status.textContent='MIDI keyboard disconnected';return;}
   connection=await connectMidiInputs((m,time)=>{
    if(!dialog.open)return;
    if(m.type==='on'){monitor(m.pitch,m.velocity);recorder?.noteOn(m.pitch,m.velocity,time);}else recorder?.noteOff(m.pitch,time);
   },{onDevices:names=>{status.textContent=names.length?'MIDI input: '+names.join(', '):'No MIDI keyboard found. Plug one in.';}});
   button.textContent='Disconnect keyboard';
   recordBtn=btn('Record',()=>{
    if(recorder){stopRecording();return;}
    try{recorder=new MidiRecorder({bpm:pattern.bpm,steps:pattern.steps});}catch(err){status.textContent=errorText(err);return;}
    stopPreview();engine.context().resume();recorder.start(performance.now());recordBtn.textContent='Stop recording';
    status.textContent='Recording: play your keyboard. The pattern is '+patternDuration(pattern).toFixed(1)+' s and loops; press Stop to add the notes.';
    click();clickTimer=setInterval(click,60000/pattern.bpm);
   },'button');keys.append(recordBtn);
  }catch(err){status.textContent=errorText(err);}
 },'button'));
 dialog.addEventListener('close',()=>{clearInterval(clickTimer);clickTimer=null;recorder=null;connection?.close();connection=null;},{once:true});
 showDialog(title,controls,gridHost,status,labels,keys);dialog.classList.add('midi-dialog');draw();
}

// Effects targets: 'master', a track id, or 'bus:' + a bus id.
const channelIn=(s,target)=>target.startsWith('bus:')?(s.buses||[]).find(b=>'bus:'+b.id===target):s.tracks.find(t=>t.id===target);
function dspTarget(target){
 if(target==='master')return {name:'Master',effects:state.masterEffects,automation:state.masterAutomation,gainDb:state.masterGainDb,master:true};
 const t=channelIn(state,target);return t?{...t,master:false}:null;
}
function selectedBus(){return state.tracks.some(t=>t.id===selectedTrack)?selectedTrack:'master';}
function busSelector(target,onchange){
 const wrap=el('label','fx-bus','Channel'),select=el('select');select.setAttribute('aria-label','Processing channel');
 for(const [key,name] of [['master','Master output'],...state.tracks.map(t=>[t.id,t.name]),...(state.buses||[]).map(b=>['bus:'+b.id,'Bus · '+b.name])]){const opt=el('option','',name);opt.value=key;select.append(opt);}select.value=target;select.onchange=()=>onchange(select.value,select);wrap.append(select);return wrap;
}
function applyBus(target,patch){
 const next=structuredClone(state),t=target==='master'?next:channelIn(next,target);if(!t)throw Error('Channel unavailable');
 for(const [key,value] of Object.entries(patch)){const k=target==='master'?'master'+key[0].toUpperCase()+key.slice(1):key;if(value===undefined)delete t[k];else t[k]=value;}
 return setState(next);
}
const effectDefs=[
 ['eq','Three-band parametric EQ','Tonal balance · low and high shelves, bell mid band',[
  ['lowHz','Low shelf frequency (Hz)',40,400,5],['lowDb','Low shelf gain (dB)',-18,18,.5],['midHz','Mid frequency (Hz)',80,12000,10],['midDb','Mid gain (dB)',-18,18,.5],['midQ','Mid Q',.2,8,.1],['highHz','High shelf frequency (Hz)',2000,18000,100],['highDb','High shelf gain (dB)',-18,18,.5]]],
 ['compressor','Compressor','Stereo-linked dynamics',[
  ['thresholdDb','Threshold (dB)',-60,0,.5],['ratio','Ratio',1,20,.1],['attackMs','Attack (ms)',1,100,1],['releaseMs','Release (ms)',20,1000,5],['makeupDb','Makeup gain (dB)',-12,18,.5]]],
 ['delay','Feedback delay','Stereo echoes',[
  ['timeMs','Delay time (ms)',40,800,5],['feedback','Feedback',0,.65,.01],['mix','Delay wet mix',0,1,.01]]],
 ['reverb','Room reverb','Damped stereo reflections',[
  ['decaySec','Decay (seconds)',.2,2.5,.1],['mix','Reverb wet mix',0,1,.01]]],
 ['limiter','Peak limiter','Stereo-linked sample peak ceiling',[
  ['ceilingDb','Ceiling (dBFS)',-12,0,.1],['releaseMs','Limiter release (ms)',20,300,5]]]
];
function effectsDialog(target=selectedBus()){
 if(recording||recordPending||busy)return;const bus=dspTarget(target);if(!bus)return;
 let draft=validateEffects(bus.effects,bus.master),changed=false;
 const grid=el('div','fx-grid'),actions=el('div','fx-actions'),top=el('div','fx-top');
 top.append(busSelector(target,(value,select)=>{if(changed&&!confirm('Discard unapplied rack edits?')){select.value=target;return;}effectsDialog(value);}),btn('Automation',()=>{if(!changed||confirm('Discard unapplied rack edits?'))automationDialog(target);},'button'));
 const status=el('p','dialog-note','Effects process the channel bus in order: EQ → compressor → delay → reverb → fader/balance → limiter. Existing clips remain untouched.');
 function draw(){grid.replaceChildren();for(const [key,name,description,fields] of effectDefs){
  const card=el('section','fx-card'),heading=el('div','fx-card-head'),title=el('div'),toggle=el('input');toggle.type='checkbox';toggle.checked=draft[key].enabled;toggle.setAttribute('aria-label','Enable '+name);const switchLabel=el('label','fx-switch','On');switchLabel.prepend(toggle);title.append(el('h3','',name),el('small','',description));heading.append(title,switchLabel);card.append(heading);
  const controls=el('div','fx-controls');for(const [prop,label,min,max,step] of fields){
   const wrap=el('label','fx-control',label),input=el('input');input.type='number';input.min=min;input.max=max;input.step=step;input.value=draft[key][prop];input.setAttribute('aria-label',label);input.disabled=!draft[key].enabled;input.onchange=()=>{draft[key][prop]=clamp(Number(input.value)||0,min,max);input.value=draft[key][prop];changed=true;};wrap.append(input);controls.append(wrap);
  }toggle.onchange=()=>{draft[key].enabled=toggle.checked;changed=true;draw();};card.append(controls);grid.append(card);
 }}
 actions.append(btn('Reset rack',()=>{draft=defaultEffects(bus.master);changed=true;draw();},'button'),btn('Remove rack',()=>{if(applyBus(target,{effects:undefined})){dialog.close();message('Effect rack removed');}},'button'),btn('Apply effects',()=>{try{if(applyBus(target,{effects:validateEffects(draft,bus.master)})){dialog.close();message('Effects applied to '+bus.name);}}catch(e){dialogError(errorText(e));}},'button primary'));
 showDialog(bus.master?'Mastering effects':target.startsWith('bus:')?'Bus effects':'Channel effects',top,status,grid,actions);dialog.classList.add('fx-dialog');draw();
}
function automationDialog(target=selectedBus()){
 if(recording||recordPending||busy)return;const bus=dspTarget(target);if(!bus)return;
 let draft=validateAutomation(bus.automation),lane='gainDb',changed=false;
 const top=el('div','fx-top'),selector=el('select');selector.setAttribute('aria-label','Automation lane');
 for(const [key,v] of Object.entries(LANES)){const o=el('option','',v.label);o.value=key;selector.append(o);}const ll=el('label','fx-bus','Parameter');ll.append(selector);
 top.append(busSelector(target,(value,select)=>{if(changed&&!confirm('Discard unapplied automation edits?')){select.value=target;return;}automationDialog(value);}),ll,btn('Effects',()=>{if(!changed||confirm('Discard unapplied automation edits?'))effectsDialog(target);},'button'));
 const graph=el('canvas','automation-canvas');graph.setAttribute('aria-label','Automation value over time');graph.width=900;graph.height=200;
 const edit=el('div','automation-edit'),time=el('input'),value=el('input');time.type=value.type='number';time.min=0;time.max=3600;time.step=.001;time.value=engine.time().toFixed(3);time.setAttribute('aria-label','Automation time (seconds)');value.setAttribute('aria-label','Automation value');
 const timeLabel=el('label','fx-control','Time (seconds)'),valueLabel=el('label','fx-control','Value');timeLabel.append(time);valueLabel.append(value);
 const rows=el('div','automation-points'),status=el('p','dialog-note'),actions=el('div','fx-actions');
 function fallback(){return lane==='gainDb'?bus.gainDb:lane==='delayMix'?validateEffects(bus.effects,bus.master).delay.mix:validateEffects(bus.effects,bus.master).reverb.mix;}
 function draw(){
  const points=draft[lane]||[],range=LANES[lane];value.min=range.min;value.max=range.max;value.step=lane==='gainDb'?.5:.01;
  const t=Math.max(0,Number(time.value)||0);value.value=clamp(automationValue(points,t,fallback()),range.min,range.max).toFixed(lane==='gainDb'?1:2);
  rows.replaceChildren();for(const p of points){const row=el('div','automation-point');row.append(el('span','',p.time.toFixed(3)+' s'),el('span','',p.value.toFixed(lane==='gainDb'?1:2)+(lane==='gainDb'?' dB':'')),btn('Edit',()=>{time.value=p.time;value.value=p.value;time.focus();},'button compact'),btn('Delete',()=>{draft[lane]=points.filter(x=>x!==p);changed=true;draw();},'button compact danger-hover'));rows.append(row);}
  if(!points.length)rows.append(el('p','dialog-note','No points · channel uses its static value'));
  const c=graph.getContext('2d'),w=graph.width,h=graph.height,left=48,right=20,topY=15,bottom=28,span=Math.max(1,projectLength(state,engine.buffers),...points.map(p=>p.time));
  const x=t=>left+(w-left-right)*t/span,y=v=>topY+(h-topY-bottom)*(1-(clamp(v,range.min,range.max)-range.min)/(range.max-range.min));
  c.fillStyle='#101622';c.fillRect(0,0,w,h);c.strokeStyle='#293446';c.lineWidth=1;c.font='12px system-ui';c.fillStyle='#92a4bb';
  for(let i=0;i<=4;i++){const v=range.min+(range.max-range.min)*i/4,yy=y(v);c.beginPath();c.moveTo(left,yy);c.lineTo(w-right,yy);c.stroke();c.fillText(v.toFixed(lane==='gainDb'?0:2),4,yy+4);const xx=x(span*i/4);c.beginPath();c.moveTo(xx,topY);c.lineTo(xx,h-bottom);c.stroke();c.fillText((span*i/4).toFixed(1)+'s',xx-12,h-7);}
  c.beginPath();c.strokeStyle='#a28aff';c.lineWidth=2.5;c.moveTo(x(0),y(automationValue(points,0,fallback())));for(const p of points)c.lineTo(x(p.time),y(p.value));c.lineTo(x(span),y(automationValue(points,span,fallback())));c.stroke();
  c.fillStyle='#5eead4';for(const p of points){c.beginPath();c.arc(x(p.time),y(p.value),4.5,0,2*Math.PI);c.fill();}
  status.textContent=points.length+' points · linear interpolation, held before first and after last point. Volume points override the static fader. Applying wet-mix points enables that effect if off.';
 }
 selector.onchange=()=>{lane=selector.value;draw();};
 edit.append(timeLabel,valueLabel,btn('Use playhead',()=>{time.value=engine.time().toFixed(3);draw();},'button'),btn('Add / update point',()=>{try{draft=setAutomationPoint(draft,lane,Number(time.value),Number(value.value));changed=true;draw();}catch(e){dialogError(errorText(e));}},'button primary'));
 graph.onclick=e=>{const rect=graph.getBoundingClientRect(),px=(e.clientX-rect.left)*graph.width/rect.width,py=(e.clientY-rect.top)*graph.height/rect.height,span=Math.max(1,projectLength(state,engine.buffers),...(draft[lane]||[]).map(p=>p.time)),range=LANES[lane];time.value=(clamp((px-48)/(graph.width-68),0,1)*span).toFixed(3);value.value=(range.max-clamp((py-15)/(graph.height-43),0,1)*(range.max-range.min)).toFixed(lane==='gainDb'?1:2);};
 actions.append(btn('Clear lane',()=>{draft[lane]=[];changed=true;draw();},'button'),btn('Apply automation',()=>{try{
  const next=Object.fromEntries(Object.entries(validateAutomation(draft)).filter(([,points])=>points.length));const patch={automation:Object.keys(next).length?next:undefined};
  if(next.delayMix?.length||next.reverbMix?.length){const fx=validateEffects(bus.effects,bus.master);if(next.delayMix?.length)fx.delay.enabled=true;if(next.reverbMix?.length)fx.reverb.enabled=true;patch.effects=fx;}
  if(applyBus(target,patch)){dialog.close();message('Automation applied to '+bus.name);}
 }catch(e){dialogError(errorText(e));}},'button primary'));
 showDialog('Automation lanes',top,graph,edit,rows,status,actions);dialog.classList.add('fx-dialog');draw();
}

function accountDialog(register=false){
 if(api.user){const note=el('p','dialog-note','Signed in as '+api.user.email+'. Cloud projects use the configured SonicWave server. Local sessions and files are not uploaded automatically.');
 const again=api.user.emailConfirmed===false?btn('Email my confirmation link',async()=>{again.disabled=true;try{const r=await api.resendConfirmation();message(r.confirmed?'Your email is already confirmed':'Sent to '+api.user.email+'. Check spam too.');}catch(e){dialogError(errorText(e));again.disabled=false;}},'button'):'';
 showDialog('Cloud account',note,btn('Projects',openProjectsDialog,'button'),again,btn('Sign out',()=>{if(busy||saving||recording)return;if(session.mode==='cloud'&&!guardSwitch())return;const wasCloud=session.mode==='cloud';audioCache.clear();api.signOut();closeSocket();dialog.close();withBusy(async()=>{if(wasCloud)await openProject({id:'demo',mode:'local'});else await refreshProjects();});},'button'));return;}
 const note=el('p','dialog-note','Sign in to open cloud projects, upload audio, generate AI tracks and share sessions. You can continue working locally without an account.');
 const form=el('form','form-grid'),email=el('input'),pass=el('input');email.type='email';email.required=true;email.autocomplete='email';email.placeholder='you@example.com';pass.type='password';pass.required=true;pass.minLength=8;pass.autocomplete='current-password';pass.placeholder='At least 8 characters';const l1=el('label','','Email');l1.append(email);const l2=el('label','','Password');l2.append(pass);register=register===true;const submit=el('button','button primary');submit.type='submit';const label=()=>{submit.textContent=register?'Create account':'Sign in';toggle.textContent=register?'Already registered? Sign in':'Create an account';pass.autocomplete=register?'new-password':'current-password';};const toggle=btn('',()=>{register=!register;label();},'button');label();
 const forgot=btn('Forgot your password?',async()=>{if(!email.value||!email.checkValidity()){dialogError('Type your email first, then press this again.');return;}forgot.disabled=true;try{await api.forgot(email.value);message('If '+email.value+' has an account, a link is on its way. Check spam too.');}catch(e){dialogError(errorText(e));}finally{forgot.disabled=false;}},'button');
 form.append(l1,l2,submit,toggle,forgot);form.addEventListener('submit',async e=>{e.preventDefault();submit.disabled=true;try{const joined=await api.authenticate(email.value,pass.value,register);await refreshProjects();syncStatus();message((joined?.founder?'Welcome! You are one of the first 200, so SonicWave is free for you.':register?'Welcome to SonicWave!':'Signed in; select or create a cloud project')+(register?' We sent a link to confirm your email.':''));openProjectsDialog();}catch(e){dialogError(errorText(e));}finally{submit.disabled=false;}});showDialog('Connect to SonicWave',note,form);
}
function resetDialog(token){
 const form=el('form','form-grid'),pass=el('input');pass.type='password';pass.required=true;pass.minLength=8;pass.autocomplete='new-password';pass.placeholder='At least 8 characters';const l=el('label','','New password');l.append(pass);const submit=el('button','button primary','Save password');submit.type='submit';form.append(l,submit);
 form.addEventListener('submit',async e=>{e.preventDefault();submit.disabled=true;try{await api.reset(token,pass.value);api.signOut();syncStatus();accountDialog();message('Password changed. Sign in with the new one.');}catch(e){dialogError(errorText(e));}finally{submit.disabled=false;}});
 showDialog('Choose a new password',form);
}
async function openProjectsDialog(){
 showDialog('Projects',el('p','dialog-note','Open a session or create a new one. Local projects remain in this browser.'));
 try{await refreshProjects();}catch(e){dialogError(errorText(e));}
 const form=el('form','form-grid'),input=el('input');input.placeholder='New session name';input.required=true;input.maxLength=100;const mode=el('select');for(const [value,text] of [['local','Local project'],...(api.token?[['cloud','Cloud project']]:[])]){const opt=el('option','',text);opt.value=value;mode.append(opt);}if(api.token)mode.value='cloud';const create=el('button','button primary','Create session');create.type='submit';form.append(input,mode,create);form.addEventListener('submit',e=>{e.preventDefault();if(!guardSwitch())return;dialog.close();withBusy(async()=>{const name=input.value.trim();if(!name)throw Error('Enter a name');if(mode.value==='cloud'){const record=await api.create(name);await openProject({id:record.id,mode:'cloud'});}else{const record={id:id(),name,state:blank(name),updatedAt:Date.now()};await local.putProject(record);await openProject({id:record.id,mode:'local'});}});});content.append(form);
 for(const p of projects){const card=el('div','project-card'),info=el('div');info.append(el('strong','',p.name),el('small','',p.mode==='cloud'?'Cloud · '+(p.role||'owner'):'Local'));card.append(info,btn('Open',()=>{if(!guardSwitch())return;dialog.close();withBusy(()=>openProject(p));}));if(p.id!=='demo'&&p.role==='owner'){card.append(btn('Delete',async()=>{if(!confirm('Permanently delete this session?'))return;try{if(p.mode==='cloud')await api.remove(p.id);else await local.deleteProject(p.id);if(session.id===p.id){dialog.close();await withBusy(()=>openProject({id:'demo',mode:'local'}));}else openProjectsDialog();}catch(e){dialogError(errorText(e));}},'button compact danger-hover'));}content.append(card);}
 if(!api.user)content.append(btn('Sign in for cloud projects',()=>accountDialog(),'button'));
 content.append(btn('Download portable backup',backupCurrent,'button primary'),btn('Restore portable backup',()=>$('backup-input').click(),'button'));
 content.append(btn('Download current session JSON',()=>download(new Blob([JSON.stringify(state,null,2)],{type:'application/json'}),state.name+'.json'),'button'));
}
async function backupCurrent(){
 try{
  if(busy||recording||recordPending)throw Error('Finish the current operation first');
  const snapshot=structuredClone(state),mode=session.mode,pid=session.id;
  for(const t of snapshot.tracks)for(const c of t.clips)if(!Number.isFinite(c.durationSec)){const b=engine.buffers.get(c.src);if(!b)throw Error('Missing audio source: '+c.name);c.durationSec=clipDuration(c,b);}
  await withBusy(async()=>{
   message('Building portable project backup…');
   const backup=await createBackup(snapshot,async key=>{
    if(mode==='cloud')return cloudAudio(pid,key);
    if(key.startsWith('demo:')){const b=engine.buffers.get(key);if(!b)throw Error('Demo source unavailable');return new Blob([wavBytes(b)],{type:'audio/wav'});}
    return local.getAsset(key);
   });
   download(backup,snapshot.name.replace(/[\\/:*?"<>|]/g,'_')+'.swproject');message('Portable backup downloaded');
  });
 }catch(e){report(e);}
}
async function restoreFile(file){
 if(!file||!guardSwitch())return;
 await withBusy(async()=>{
  message('Validating portable backup…');const {state:restored,assets}=await readBackup(file);let decodedBytes=0;const durations=new Map();
  for(const [key,blob] of assets){const b=await engine.decode(blob);decodedBytes+=b.length*b.numberOfChannels*4;if(decodedBytes>256*1024**2)throw Error('Backup exceeds decoded audio memory limit');durations.set(key,b.duration);}
  for(const t of restored.tracks)for(const c of t.clips)if(!c.midi&&c.sourceOffsetSec+c.durationSec>(durations.get(c.src)??0)+.025)throw Error('Clip trim exceeds restored source');
  const entry={id:id(),name:restored.name,state:restored,updatedAt:Date.now()};await local.restoreProject(entry,assets);dialog.close();await openProject({id:entry.id,mode:'local'});message('Portable project restored as a new local session');
 });
}
async function audioSetup(){
 if(recording||recordPending||busy||engine.rendering){message('Finish the current audio operation first',true);return;}
 const section=el('div','form-grid'),info=el('p','dialog-note'),ctx=engine.context();
 const device=el('select'),defaultOpt=el('option','','System default microphone');defaultOpt.value='';device.append(defaultOpt);
 const label=el('label','','Input device');label.append(device);section.append(label);
 try{for(const d of await navigator.mediaDevices?.enumerateDevices?.()||[])if(d.kind==='audioinput'&&d.deviceId&&d.deviceId!=='default'){const o=el('option','',d.label||'Microphone '+device.options.length);o.value=d.deviceId;device.append(o);}}catch{}
 device.value=audioSettings.deviceId;if(!device.value)audioSettings.deviceId='';
 device.onchange=()=>audioSettings.deviceId=device.value;
 const comp=el('input');comp.type='number';comp.min=-500;comp.max=500;comp.step=5;comp.value=audioSettings.compensation;comp.setAttribute('aria-label','Recording compensation (ms)');const cl=el('label','','Recording compensation (ms)');cl.append(comp);section.append(cl);comp.onchange=()=>{audioSettings.compensation=clamp(Number(comp.value)||0,-500,500);comp.value=audioSettings.compensation;};
 const check=el('input');check.type='checkbox';check.checked=audioSettings.overdub;check.onchange=()=>audioSettings.overdub=check.checked;const checkLabel=el('label','dialog-check');checkLabel.append(check,el('span','','Play arrangement while recording (overdub)'));section.append(checkLabel);
 const ms=v=>Number.isFinite(v)&&v>=0?Math.round(v*1000)+' ms':'not reported';
 info.textContent='Audio context '+ctx.sampleRate+' Hz · reported base latency '+ms(ctx.baseLatency)+' · output latency '+ms(ctx.outputLatency)+'. Positive compensation moves a recorded clip earlier; verify timing with a test take. Input is not monitored.';
 const diagnostic=el('section','audio-diagnostic-panel');diagnostic.setAttribute('aria-label','Audio device diagnostics');
 const path=el('select');for(const [value,text] of [['interface-loopback','Audio interface loopback'],['acoustic-path','Speaker-to-microphone path']]){const option=el('option','',text);option.value=value;path.append(option);}
 path.setAttribute('aria-label','Diagnostic measurement path');
 const pathLabel=el('label','','Measurement path');pathLabel.append(path);
 const consent=el('input');consent.type='checkbox';const consentLabel=el('label','dialog-check');consentLabel.append(consent,el('span','','I prepared the selected path and set playback volume low.'));
 const resultSlot=el('div','audio-diagnostic-result'),status=el('p','dialog-note','No test run yet.');status.setAttribute('role','status');status.setAttribute('aria-live','polite');
 let controller=null;
 const cancel=btn('Cancel test',()=>controller?.abort(new DOMException('Diagnostic cancelled','AbortError')),'button');cancel.disabled=true;
 const run=btn('Run loopback test',async()=>{
  if(!consent.checked||controller||busy||recording||recordPending||engine.rendering)return;
  const current=new AbortController();controller=current;busy=true;syncStatus();engine.pause();updateTransport();
  run.disabled=true;cancel.disabled=false;path.disabled=device.disabled=consent.disabled=true;resultSlot.replaceChildren();
  status.textContent='Preparing local audio test…';
  try{
   const result=await runDeviceDiagnostic({deviceId:audioSettings.deviceId,path:path.value,signal:current.signal,onPhase:text=>status.textContent=text});
   if(current.signal.aborted||!dialog.open)return;
   status.textContent=result.status==='measured'?'All markers measured.':result.status==='partial'?'Partial measurement — review the reported flags.':'No reliable latency estimate — check the selected path and signal.';
   const summary=el('div','quality-metrics');
   for(const [label,value] of [['Round-trip median',result.estimate?result.estimate.medianMs+' ms':'—'],['Marker spread',result.estimate?result.estimate.spreadMs+' ms':'—'],['Markers',result.detectedMarkers+'/'+result.expectedMarkers]]){
    const metric=el('div','quality-tile');metric.append(el('span','',label),el('strong','',value));summary.append(metric);
   }
   resultSlot.append(summary,el('p','dialog-note','Capture gaps: '+(result.capture.gapFrames??'unknown')+' frames · missing input: '+(result.capture.missingFrames??'unknown')+' frames · clipped: '+result.clippedFrames+' frames.'));
   if(result.flags.length)resultSlot.append(el('p','quality-warning',result.flags.map(x=>x.replaceAll('_',' ')).join(' · ')));
   resultSlot.append(el('p','dialog-note','This measures the selected round-trip path, not MediaRecorder placement or physical underrun counts. Compensation is unchanged.'),btn('Download diagnostic report',()=>download(new Blob([JSON.stringify(result,null,2)],{type:'application/json'}),'SonicWave-audio-diagnostic.json'),'button'));
  }catch(e){status.textContent=current.signal.aborted?'Diagnostic cancelled.':errorText(e);}
  finally{if(controller===current)controller=null;busy=false;syncStatus();cancel.disabled=true;path.disabled=device.disabled=consent.disabled=false;run.disabled=!consent.checked;}
 },'button primary');
 run.disabled=true;consent.onchange=()=>run.disabled=!consent.checked||!!controller;
 diagnostic.append(el('strong','quality-heading','Loopback latency'),el('p','dialog-note','Use your interface’s supported loopback or a quiet speaker-to-microphone path. Disable direct input monitoring to prevent feedback. Six quiet markers play over about 6 seconds. Delays up to 750 ms are searched; microphone audio is processed locally, never saved or uploaded.'),pathLabel,consentLabel,el('div','dialog-actions'),status,resultSlot);
 diagnostic.querySelector('.dialog-actions').append(run,cancel);
 dialog.addEventListener('close',()=>controller?.abort(new DOMException('Diagnostic cancelled','AbortError')),{once:true});
 showDialog('Audio setup',info,section,el('p','dialog-note','Device labels may be unavailable until permission is granted. Browser-reported delays are not end-to-end measurements.'),diagnostic,btn('Done',()=>dialog.close(),'button primary'));
}

function qualityPanel(q){
 const box=el('section','quality-results');box.setAttribute('aria-label','Mix quality results');
 if(!q){box.append(el('p','dialog-note','Master measurement unavailable for this render.'));return box;}
 const browser=q.method==='browser-float-4x-estimate';
 box.append(el('h3','quality-heading',browser?'Browser mix analysis':'Encoded cloud WAV analysis'));
 const metrics=el('div','quality-metrics');
 const field=(name,value,unit)=>{const tile=el('div','quality-tile');tile.append(el('span','',name),el('strong','',Number.isFinite(value)?value.toFixed(1):'—'),el('small','',unit));metrics.append(tile);};
 field('Integrated',q.integratedLufs,'LUFS');field('Sample peak',q.samplePeakDbfs,'dBFS');field(browser?'Est. true peak':'True peak',q.truePeakDbtp,'dBTP');box.append(metrics);
 const details=el('p','dialog-note');
 details.textContent=browser?'Pre-quantization float mix · '+q.durationSeconds.toFixed(2)+' s · '+q.overloadFrames.toLocaleString()+' overloaded frames. Four-times intersample estimate; no normalization applied.':'Scan of the actual 24-bit WAV · FFmpeg EBU R128 filter. No normalization applied.';
 box.append(details);
 if(browser){const extra=el('p','dialog-note');extra.textContent='Max momentary: '+(Number.isFinite(q.maxMomentaryLufs)?q.maxMomentaryLufs.toFixed(1)+' LUFS':'—')+' · Max short-term: '+(Number.isFinite(q.maxShortTermLufs)?q.maxShortTermLufs.toFixed(1)+' LUFS':'—');box.append(extra);}
 if(q.integratedLufs===null)box.append(el('p','dialog-note','Integrated loudness unavailable: signal below gate or too short.'));
 if((q.overloadFrames||0)>0||q.truePeakDbtp>0)box.append(el('p','quality-warning','Overload risk detected. Reduce master gain or limiter ceiling and re-analyze before export.'));
 else if(Number.isFinite(q.truePeakDbtp)&&q.truePeakDbtp> -1)box.append(el('p','quality-warning','Limited peak headroom. Review your destination’s delivery requirements.'));
 return box;
}
function exportDialog(){
 const note=el('p','dialog-note','Browser export renders the current arrangement as stereo 16-bit PCM WAV. Cloud render uses the saved project and the server’s 24-bit WAV pipeline.');
 const status=el('p','dialog-note'),results=el('div','quality-result-slot');
 const localButton=btn('Export on this device',async()=>{localButton.disabled=analyzeButton.disabled=true;status.textContent='Rendering…';try{if(missingActive())throw Error('Some active audio is missing');const snapshot=structuredClone(state),result=await engine.export(snapshot);download(result,snapshot.name+'.wav');status.textContent='WAV generated · '+(result.size/1048576).toFixed(2)+' MB';message('WAV exported');}catch(e){status.textContent=errorText(e);}finally{localButton.disabled=analyzeButton.disabled=false;}},'button primary');
 const analyzeButton=btn('Analyze mix',async()=>{analyzeButton.disabled=localButton.disabled=true;results.replaceChildren();status.textContent='Rendering mix for analysis…';const snapshot=structuredClone(state),rev=revision,project=session.id;try{if(missingActive())throw Error('Some active audio is missing');const q=await engine.analyze(snapshot,p=>{status.textContent='Analyzing mix · '+Math.round(p*100)+'%';});if(revision!==rev||session.id!==project){status.textContent='Arrangement changed during analysis. Analyze again.';return;}results.replaceChildren(qualityPanel(q));status.textContent='Analysis complete · '+snapshot.name;}catch(e){status.textContent=errorText(e);}finally{localButton.disabled=analyzeButton.disabled=false;}},'button');
 const actions=el('div','dialog-actions');actions.append(localButton,analyzeButton);showDialog('Export & analyze audio',note,actions,status,results);
 if(session.mode==='cloud'){const cloud=btn('Queue cloud render',async()=>{cloud.disabled=true;try{if(dirty&&!await saveProject())throw Error('Save the project before rendering');const r=await api.render(session.id,session.version);status.textContent='Queued job '+r.jobId;const progress=el('progress','dialog-progress');progress.max=100;progress.value=0;content.append(progress);
 for(let i=0;i<100&&dialog.open;i++){await new Promise(resolve=>setTimeout(resolve,3000));const job=await api.job(r.jobId);progress.value=typeof job.progress==='number'?job.progress:0;status.textContent='Cloud render: '+job.state+' ('+progress.value+'%)';if(job.state==='failed')throw Error('Cloud render failed');if(job.state==='completed'&&job.result?.url){const a=el('a','button primary','Download rendered WAV');a.href=job.result.url;a.target='_blank';a.rel='noopener noreferrer';content.append(a);results.replaceChildren(qualityPanel(job.result.quality));status.textContent='Cloud WAV ready';return;}}
 status.textContent='Render continues on the server; job ID: '+r.jobId;
 }catch(e){status.textContent=errorText(e);}finally{cloud.disabled=false;}},'button');
 const historyBox=el('div','render-history'),recent=btn('Recent cloud renders',async()=>{recent.disabled=true;historyBox.replaceChildren(el('p','dialog-note','Loading completed renders…'));try{
  const rows=await api.renderHistory(session.id);historyBox.replaceChildren(el('h3','quality-heading','Completed renders'));
  if(!rows.length){historyBox.append(el('p','dialog-note','No completed cloud renders for your account in this project.'));return;}
  for(const row of rows){const card=el('div','project-card'),summary=el('div');const date=new Date(row.completedAt);summary.append(el('strong','','Version '+(row.version??'—')+' · '+(row.bytes/1048576).toFixed(2)+' MB'),el('small','',Number.isFinite(date.getTime())?date.toLocaleString():'Saved render'));const open=btn('Get WAV link',async()=>{open.disabled=true;try{
   const job=await api.job(row.jobId);if(job.state!=='completed'||!job.result?.url)throw Error('Render unavailable');const link=el('a','button primary','Download WAV');link.href=job.result.url;link.target='_blank';link.rel='noopener noreferrer';open.replaceWith(link);results.replaceChildren(qualityPanel(job.result.quality));status.textContent='Cloud WAV ready';
  }catch(e){status.textContent=errorText(e);open.disabled=false;}},'button compact');card.append(summary,open);historyBox.append(card);}
 }catch(e){historyBox.replaceChildren(el('p','dialog-error',errorText(e)));}finally{recent.disabled=false;}},'button');
 const cloudActions=el('div','dialog-actions');cloudActions.append(cloud,recent);content.append(cloudActions,historyBox);}
}
const money=micros=>{const c=micros/10000;return c>=100||c<0?'$'+(c/100).toFixed(2):(Math.round(c*100)/100)+'¢';};
function aiDialog(){
 if(session.mode!=='cloud'){showDialog('AI Music',el('p','dialog-note','AI generation requires a cloud project. Sign in and open or create a cloud project.'),btn(api.user?'Open projects':'Sign in',api.user?openProjectsDialog:accountDialog,'button primary'));return;}
 const form=el('form','form-grid'),style=el('textarea'),lyrics=el('textarea'),check=el('input');style.required=true;style.maxLength=2000;style.placeholder='Describe the mood, instruments and production style';lyrics.maxLength=5000;lyrics.placeholder='Optional lyrics';check.type='checkbox';check.checked=true;const l1=el('label','','Production prompt');l1.append(style);const l2=el('label','dialog-check','');l2.append(check,el('span','','Instrumental only'));const l3=el('label','','Lyrics');l3.append(lyrics);lyrics.disabled=true;check.addEventListener('change',()=>lyrics.disabled=check.checked);
 const gen=el('button','button primary','Generate track · uses AI quota');gen.type='submit';
 // Engine picker and pay-per-song controls appear only when the server offers ACE-Step.
 const engineSel=el('select'),le=el('label','','AI engine');le.append(engineSel);le.hidden=true;
 const secs=el('input'),ls=el('label','','Length (seconds)');secs.type='number';secs.step=1;secs.value=120;ls.append(secs);
 const hq=el('input'),lh=el('label','dialog-check','');hq.type='checkbox';lh.append(hq,el('span','','Higher quality (2× price, slower)'));
 const credit=el('p','dialog-note'),packs=el('div','dialog-actions'),pay=el('div','form-grid');pay.append(ls,lh,credit,packs);pay.hidden=true;
 const status=el('p','dialog-note','Generated audio is added to the saved cloud project when successful.');
 let options=null;const ace=()=>engineSel.value==='ace';
 const seconds=()=>Math.round(clamp(Number(secs.value)||120,options.ace.minSeconds,options.ace.maxSeconds)),price=()=>Math.ceil(seconds()*options.ace.priceMicrosPerSecond*(hq.checked?options.ace.highQualityMultiplier:1));
 const sync=()=>{pay.hidden=!ace();style.maxLength=ace()?512:2000;lyrics.maxLength=ace()?4096:5000;if(!ace()){gen.textContent='Generate track · uses AI quota';return;}
  gen.textContent='Generate track · '+money(price());credit.textContent='Your AI credit: '+money(options.credit.balanceMicros)+'. A song that fails is refunded in full.';};
 const loadOptions=async()=>{try{options=await api.aiOptions();}catch{return;}if(!options.ace.available)return;
  const was=engineSel.value;engineSel.replaceChildren();for(const [v,t,on] of [['minimax','MiniMax Music (songs included in your plan)',options.minimax.available],['ace','ACE-Step (pay per song)',true]])if(on){const o=el('option','',t);o.value=v;engineSel.append(o);}if(was)engineSel.value=was;
  secs.min=options.ace.minSeconds;secs.max=options.ace.maxSeconds;packs.replaceChildren();
  for(const [i,cents] of options.credit.packsCents.entries())packs.append(btn('Add $'+cents/100+' · about '+Math.floor(cents*10000/(180*options.ace.priceMicrosPerSecond)).toLocaleString()+' songs',async e=>{const b=e.currentTarget;b.disabled=true;try{if(dirty&&!await saveProject())throw Error('Save before adding credit');location.assign((await api.buyCredit(cents)).url);}catch(err){status.textContent='Could not open checkout: '+errorText(err);b.disabled=false;}},i?'button compact':'button compact primary'));
  if(options.credit.packsCents.length)packs.append(el('small','dialog-note','Song counts are for 3-minute songs at standard quality.'));
  le.hidden=false;sync();};
 engineSel.addEventListener('change',sync);hq.addEventListener('change',sync);secs.addEventListener('input',sync);secs.addEventListener('change',()=>{secs.value=seconds();sync();});
 form.append(le,l1,l2,l3,pay,gen);
 form.addEventListener('submit',async e=>{e.preventDefault();gen.disabled=true;try{if(dirty&&!await saveProject())throw Error('Save before generation');
  if(ace()&&style.value.length>512)throw Error('ACE-Step prompts can be at most 512 characters');if(ace()&&!check.checked&&lyrics.value.length>4096)throw Error('ACE-Step lyrics can be at most 4,096 characters');
  status.textContent='Generating audio. This can take several minutes…';const result=ace()?await api.generateAce(session.id,{style:style.value,lyrics:check.checked?'':lyrics.value,instrumental:check.checked,seconds:seconds(),highQuality:hq.checked,priceMicros:price()}):await api.generate(session.id,style.value,lyrics.value,check.checked);
  if(result.addedToProject){await openProject({id:session.id,mode:'cloud'});status.textContent='Track generated and added'+(result.priceMicros?' · charged '+money(result.priceMicros):'');message('AI track added');}else status.textContent='Generated track saved, but timeline append failed. Track ID: '+result.trackId;}
  catch(e){status.textContent=({not_enough_credit:'Not enough AI credit for this song. Add credit and try again.',generation_failed_refunded:'The song could not be generated. Your credit was refunded.',price_changed:'The price changed. Reload the page to see the new price.'})[e.message]||'Generation failed: '+errorText(e);}finally{gen.disabled=false;if(ace())await loadOptions();}});
 showDialog('AI Music generator',status,form);loadOptions();
}
async function shareDialog(){
 if(session.mode!=='cloud'){showDialog('Collaborate',el('p','dialog-note','Create or open a cloud session to grant an existing SonicWave account editor access. Local audio files are not shared.'),btn(api.user?'Open projects':'Sign in',api.user?openProjectsDialog:accountDialog,'button primary'));return;}
 if(session.role!=='owner'){showDialog('Collaborate',el('p','dialog-note','You have editor access. Only the owner can manage sharing. Saves refresh clean peers; conflicting edits require reloading the latest version.'));return;}
 showDialog('Manage collaborators',el('p','dialog-note','Grant an existing SonicWave account editor access by email. Edits use version-checked saves; conflicting unsaved changes are not overwritten.'));
 const form=el('form','form-grid'),input=el('input');input.type='email';input.required=true;input.placeholder='Collaborator email address';const grant=el('button','button primary','Grant editor access');grant.type='submit';form.append(input,grant);form.addEventListener('submit',async e=>{e.preventDefault();try{await api.grant(session.id,input.value);shareDialog();}catch(e){dialogError(errorText(e));}});content.append(form);
 try{const people=await api.collaborators(session.id);for(const user of people){const card=el('div','project-card'),info=el('div');info.append(el('strong','',user.email),el('small','','Editor'));card.append(info,btn('Revoke',async()=>{if(!confirm('Revoke this editor’s access?'))return;try{await api.revoke(session.id,user.id);shareDialog();}catch(e){dialogError(errorText(e));}}));content.append(card);}if(!people.length)content.append(el('p','dialog-note','No collaborators yet.'));}catch(e){dialogError(errorText(e));}
}
async function record(){
 if(recording){if(recording.recorder.state!=='inactive')recording.recorder.stop();return;}
 if(busy||saving||recordPending)return;
 if(!navigator.mediaDevices?.getUserMedia||!window.MediaRecorder)throw Error('Microphone recording requires HTTPS or localhost and a supported browser');
 recordPending=true;const pid=session.id,mode=session.mode,trackId=selectedTrack;engine.pause();const position=engine.position;let stream;
 try{
  const constraints=audioSettings.deviceId?{audio:{deviceId:{exact:audioSettings.deviceId},echoCancellation:false,noiseSuppression:false,autoGainControl:false}}:{audio:{echoCancellation:false,noiseSuppression:false,autoGainControl:false}};
  stream=await navigator.mediaDevices.getUserMedia(constraints);
  if(session.id!==pid||session.mode!==mode)throw Error('Project changed before recording');
  const recorder=new MediaRecorder(stream),chunks=[],compensation=audioSettings.compensation,overdub=audioSettings.overdub;
  await engine.context().resume();recorder.ondataavailable=e=>{if(e.data.size)chunks.push(e.data);};
  const timer=setTimeout(()=>{if(recorder.state==='recording')recorder.stop();},60000);
  function cleanup(){clearTimeout(timer);stream.getTracks().forEach(t=>t.stop());recording=null;engine.pause();$('record').classList.remove('recording');$('record').setAttribute('aria-label','Record microphone');updateTransport();}
  recorder.onerror=()=>{cleanup();report(Error('Microphone recording failed'));};
  recorder.onstop=()=>{cleanup();const type=(recorder.mimeType||'audio/webm').split(';')[0];const ext=type.includes('mp4')?'m4a':type.includes('ogg')?'ogg':'webm';const blob=new File(chunks,'Recording-'+Date.now()+'.'+ext,{type});
   if(session.id!==pid||session.mode!==mode){message('Recording ended after project switch',true);return;}
   if(blob.size){selectedTrack=trackId;withBusy(()=>importFile(blob,Math.max(0,position-compensation/1000),true));}else message('No microphone audio captured',true);
  };
  recording={recorder,stream};recorder.start(250);recordPending=false;$('record').classList.add('recording');$('record').setAttribute('aria-label','Stop microphone recording');
  if(overdub&&!missingActive()&&projectLength(state,engine.buffers)>position){try{await engine.play(state,position);}catch{message('Playback unavailable; microphone recording continues',true);}}
  message(overdub?'Recording overdub · click Record again to stop (60s limit)':'Recording microphone · click Record again to stop (60s limit)');
 }catch(e){stream?.getTracks().forEach(t=>t.stop());recording=null;throw e;}finally{recordPending=false;}
}
$('play').onclick=()=>{if(recording||recordPending)return;if(engine.playing){engine.pause();message('Paused');updateTransport();}else start().catch(report);};$('stop').onclick=()=>{if(recording){recording.recorder.stop();return;}if(recordPending)return;engine.stop();message('Stopped');updateTransport();};$('back').onclick=()=>seek(0);$('loop').onclick=()=>{loop=!loop;$('loop').setAttribute('aria-pressed',String(loop));message(loop?'Loop session enabled':'Loop disabled');};$('record').onclick=()=>record().catch(report);
$('bpm').onchange=()=>setState({...state,bpm:Math.round(clamp(Number($('bpm').value)||120,40,240))});$('session-name').onchange=()=>setState({...state,name:$('session-name').value.trim().slice(0,100)||'Untitled session'});
$('save').onclick=()=>saveProject();$('account').onclick=()=>accountDialog();$('export').onclick=exportDialog;$('nav-projects').onclick=$('projects-main').onclick=openProjectsDialog;$('new-project').onclick=openProjectsDialog;$('nav-arrange').onclick=()=>{timeline.parentElement.focus();message('Arrangement');};$('nav-ai').onclick=aiDialog;$('nav-share').onclick=shareDialog;
$('dialog-close').onclick=()=>dialog.close();$('nav-stats').onclick=statsDialog;initLayout();dialog.addEventListener('close',stopPreview);$('add-midi').onclick=()=>midiDialog(true);$('nav-midi').onclick=()=>midiDialog();$('nav-setup').onclick=audioSetup;$('nav-effects').onclick=()=>effectsDialog();$('mixer-effects').onclick=()=>effectsDialog();$('mixer-automation').onclick=()=>automationDialog();$('add-track').onclick=addTrack;$('snap').onclick=()=>{snap=!snap;$('snap').classList.toggle('active',snap);$('snap').setAttribute('aria-pressed',String(snap));};$('zoom-out').onclick=()=>{zoom=clamp(zoom/1.25,.25,4);render();};$('zoom-in').onclick=()=>{zoom=clamp(zoom*1.25,.25,4);render();};
$('split').onclick=()=>{try{const c=locate(state,selectedClip);if(c)setState(splitClip(state,c.clip.id,engine.time(),engine.buffers.get(c.clip.src)));}catch(e){report(e);}};$('duplicate').onclick=()=>{try{const c=locate(state,selectedClip);if(c)setState(duplicateClip(state,c.clip.id,engine.buffers.get(c.clip.src)));}catch(e){report(e);}};$('delete-clip').onclick=()=>{const n=structuredClone(state),f=locate(n,selectedClip);if(f){f.track.clips=f.track.clips.filter(c=>c.id!==selectedClip);selectedClip=null;setState(n);}};
$('undo').onclick=()=>{const next=history.undo(state);if(next)setState(next,{historyRecord:false});};$('redo').onclick=()=>{const next=history.redo(state);if(next)setState(next,{historyRecord:false});};
$('toggle-mixer').onclick=()=>{const panel=document.querySelector('.mixer-panel');const collapsed=panel.classList.toggle('collapsed');$('toggle-mixer').textContent=collapsed?'Expand':'Collapse';$('toggle-mixer').setAttribute('aria-expanded',String(!collapsed));};
$('backup-input').onchange=e=>{const file=e.target.files?.[0];e.target.value='';restoreFile(file);};
$('import-main').onclick=$('import-side').onclick=$('dropzone').onclick=()=>$('file-input').click();$('file-input').onchange=e=>{files([...e.target.files]);e.target.value='';};
$('dropzone').addEventListener('dragover',e=>{e.preventDefault();$('dropzone').classList.add('dragging');});$('dropzone').addEventListener('dragleave',()=>$('dropzone').classList.remove('dragging'));$('dropzone').addEventListener('drop',e=>{e.preventDefault();$('dropzone').classList.remove('dragging');files([...e.dataTransfer.files]);});
window.addEventListener('keydown',e=>{
 if(e.ctrlKey||e.metaKey){if(e.key.toLowerCase()==='s'){e.preventDefault();saveProject();return;}if(e.key.toLowerCase()==='z'&&!['INPUT','TEXTAREA'].includes(document.activeElement?.tagName)){e.preventDefault();(e.shiftKey?$('redo'):$('undo')).click();}return;}
 if(dialog.open||['INPUT','TEXTAREA','SELECT','BUTTON'].includes(document.activeElement?.tagName))return;
 if(e.code==='Space'){e.preventDefault();$('play').click();}else if(e.key.toLowerCase()==='s')$('split').click();else if(e.key==='Delete')$('delete-clip').click();
});
window.addEventListener('beforeunload',e=>{if(dirty&&(session.mode==='cloud'||!draftStored)){e.preventDefault();e.returnValue='';}});window.addEventListener('resize',()=>renderTimeline());
// Opened from SonicStream: the one-time pass travels in the #fragment, which browsers never send to a server, and is wiped at once.
const door=location.hash;if(door==='#signup'||door==='#signin'){window.history.replaceState(null,'',location.pathname+location.search);}
const letter=door==='#confirmed'||door==='#confirm-failed',reset=new URLSearchParams(door.slice(1)).get('reset');if(letter||reset)window.history.replaceState(null,'',location.pathname+location.search);
// Back from the AI credit checkout. Stripe confirms the payment to the server; this only tells the member where to look.
const creditBack=new URLSearchParams(location.search).get('credit');if(creditBack)window.history.replaceState(null,'',location.pathname+location.hash);
const pass=new URLSearchParams(location.hash.slice(1)).get('v12_sso');if(pass)window.history.replaceState(null,'',location.pathname+location.search);
withBusy(async()=>{let key='demo';try{key=localStorage.getItem('sw-last-local-project')||'demo';}catch{}try{await openProject({id:key,mode:'local'});}catch(e){if(key==='demo')throw e;await openProject({id:'demo',mode:'local'});}requestAnimationFrame(tick);if(!pass&&await api.resume()){await refreshProjects().catch(()=>{});syncStatus();}if(door==='#signup'||door==='#signin'){if(!api.user)accountDialog(door==='#signup');}if(reset)resetDialog(reset);if(creditBack)message(creditBack==='added'?'Thank you. Your AI credit shows under AI Music once the payment is confirmed.':'Checkout cancelled. No credit was added.');if(letter)message(door==='#confirmed'?'Thank you. Your email is confirmed.':'That link has expired. Sign in and ask for a new one.',door!=='#confirmed');if(pass)try{await api.handoff(pass);await refreshProjects();syncStatus();message('Signed in as '+api.user.email);}catch(e){message(errorText(e),true);}});
