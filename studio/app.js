import {Api} from './api.js';
import {AudioEngine} from './engine.js';
import * as local from './local.js';
import {blank,newTrack,normalize,History,locate,moveClip,splitClip,trimClip,duplicateClip,clipDuration,projectLength,quantize,formatTime,id,clamp,MAX_CLIPS,MAX_TRACKS,activeTracks} from './model.js';
const $=s=>document.getElementById(s),el=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=text;return n;};
const btn=(text,fn,cls='button compact')=>{const b=el('button',cls,text);b.type='button';b.addEventListener('click',fn);return b;};
const api=new Api(),engine=new AudioEngine(),history=new History();
let session={id:'demo',mode:'local',role:'owner',version:0},state=blank(),dirty=false,saving=false,revision=0,busy=false,loop=false,snap=true,zoom=1,px=52,selectedTrack=null,selectedClip=null,projects=[],socket=null,recording=null,loadToken=0,socketLoading=null,remoteNotice=false;
const names=new Map();
const timeline=$('timeline'),dialog=$('dialog'),content=$('dialog-content');
const message=(text,error=false)=>{$('message').textContent=text;$('message').classList.toggle('error',error);};
function errorText(e){return String(e?.message||e).replaceAll('_',' ');}
function report(e){message(errorText(e),true);}
function syncStatus(){
 const node=$('save-status');node.textContent=saving?'Saving…':dirty?'Unsaved changes':session.mode==='cloud'?'Cloud saved':'Local session';node.classList.toggle('dirty',dirty);
 $('save').disabled=saving||busy;$('undo').disabled=!history.past.length||busy;$('redo').disabled=!history.future.length||busy;
 $('account-label').textContent=api.user?(api.user.email||'Cloud account'):'Local workspace';$('connection-label').textContent=session.mode==='cloud'?'Cloud project':'Local audio engine';$('connection-detail').textContent=session.mode==='cloud'?(socket?.connected?'Live update channel':'Cloud API • live channel offline'):'Audio stays on this device';$('engine-mode').textContent=session.mode==='cloud'?'Cloud + browser':'Browser';
}
function guardSwitch(){return !recording&&!busy&&!saving&&(!dirty||confirm('Discard unsaved changes to this session?'));}
async function withBusy(work){if(busy)return;busy=true;syncStatus();try{await work();}catch(e){report(e);}finally{busy=false;syncStatus();}}
function setState(next,{historyRecord=true}={}){
 if(historyRecord)history.record(state);
 const playing=engine.playing,position=engine.time();engine.pause();
 state=next;dirty=true;revision++;if(!state.tracks.some(t=>t.id===selectedTrack))selectedTrack=state.tracks[0]?.id??null;
 if(!locate(state,selectedClip))selectedClip=null;render();
 if(playing)start(position).catch(report);
}
function updateTrack(tid,patch){const next=structuredClone(state);const t=next.tracks.find(v=>v.id===tid);if(!t)return;Object.assign(t,patch);setState(next);}
function addTrack(){if(state.tracks.length>=MAX_TRACKS)return report(Error('Track limit reached'));const next=structuredClone(state);const t=newTrack('Audio '+(state.tracks.length+1),state.tracks.length);next.tracks.push(t);selectedTrack=t.id;selectedClip=null;setState(next);}
function select(tid,cid=null){selectedTrack=tid;selectedClip=cid;render();}
function ensureSelectedTrack(next){let t=next.tracks.find(t=>t.id===selectedTrack);if(!t){if(next.tracks.length>=MAX_TRACKS)throw Error('Track limit reached');t=newTrack('Audio '+(next.tracks.length+1),next.tracks.length);next.tracks.push(t);}selectedTrack=t.id;return t;}
function addClip(key,name,buffer,at=null){
 const next=structuredClone(state);if(next.tracks.reduce((n,t)=>n+t.clips.length,0)>=MAX_CLIPS)throw Error('Clip limit reached');
 const t=ensureSelectedTrack(next);const position=at??(t.clips.length?Math.max(...t.clips.map(c=>c.startTime+clipDuration(c,engine.buffers.get(c.src)))):engine.time());
 const clip={id:id(),src:key,name:String(name).slice(0,120),startTime:clamp(quantize(position,state.bpm,snap),0,3600-buffer.duration),sourceOffsetSec:0,durationSec:buffer.duration};
 t.clips.push(clip);selectedClip=clip.id;names.set(key,clip.name);setState(next);
}
async function importFile(file,at=null){
 if(file.size>100*1024**2)throw Error('Studio import limit is 100 MB');
 message('Decoding '+file.name+'…');const buffer=await engine.decode(file);let key;
 if(session.mode==='cloud'){
  if(!api.token)throw Error('Sign in to upload');message('Uploading '+file.name+'…');const type=file.type.split(';')[0]||mimeFor(file.name);
  const normalizedFile=new File([file],file.name,{type});const r=await api.upload(session.id,normalizedFile);key=r.objectName;
 }else{key='local:'+id();await local.putAsset(key,file);}
 engine.add(key,buffer);addClip(key,file.name.replace(/\.[^.]+$/,''),buffer,at);message('Imported '+file.name);
}
function mimeFor(name){const ext=name.split('.').pop().toLowerCase();return ({wav:'audio/wav',mp3:'audio/mpeg',m4a:'audio/mp4',flac:'audio/flac',ogg:'audio/ogg',webm:'audio/webm'})[ext]||'application/octet-stream';}
async function files(list){await withBusy(async()=>{for(const file of list)await importFile(file);});}
function drawWave(canvas,clip,buffer,color){
 const rect=canvas.getBoundingClientRect();const w=Math.max(1,Math.min(1600,Math.round(rect.width*devicePixelRatio))),h=Math.max(1,Math.round(rect.height*devicePixelRatio));canvas.width=w;canvas.height=h;
 const ctx=canvas.getContext('2d');ctx.clearRect(0,0,w,h);ctx.fillStyle=color;
 if(!buffer){ctx.fillStyle='#946375';ctx.fillText('Audio unavailable',5,h/2);return;}
 const data=buffer.getChannelData(0);const start=Math.floor(clip.sourceOffsetSec*buffer.sampleRate),len=Math.floor(clipDuration(clip,buffer)*buffer.sampleRate);
 if(!len)return;const mid=h/2;ctx.globalAlpha=.85;ctx.fillRect(0,mid,w,1);
 for(let x=0;x<w;x++){let a=0,b=0;const from=start+Math.floor(x*len/w),to=Math.min(data.length,start+Math.max(Math.floor((x+1)*len/w),Math.floor(x*len/w)+1));const stride=Math.max(1,Math.floor((to-from)/30));for(let i=from;i<to;i+=stride){const s=data[i];if(s>a)a=s;if(s<b)b=s;}ctx.fillRect(x,mid-a*mid,1,Math.max(1,(a-b)*mid));}
}
function seek(sec){const pos=clamp(sec,0,Math.max(0,projectLength(state,engine.buffers)));const was=engine.playing;engine.pause();engine.position=pos;if(was)start(pos).catch(report);updateTransport();}
function renderTimeline(){
 const left=timeline.parentElement.scrollLeft,top=timeline.parentElement.scrollTop;
 timeline.replaceChildren();const duration=Math.max(18,projectLength(state,engine.buffers)+4);px=52*zoom;const trackHead=parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--track-head'))||170;
 const width=Math.max(Math.ceil(duration*px),Math.max(0,timeline.parentElement.clientWidth-trackHead));timeline.style.width=(width+trackHead)+'px';timeline.style.setProperty('--grid-size',(px*60/state.bpm)+'px');
 const rulerRow=el('div','ruler-row'),label=el('div','ruler-label','TRACK / CHANNEL'),ruler=el('div','ruler');ruler.style.width=width+'px';
 const beat=60/state.bpm,step=beat*4*Math.max(1,Math.ceil(duration/beat/4/100));for(let t=0;t<=width/px;t+=step){const marker=el('span','ruler-tick major',String(Math.floor(t/(beat*4))+1));marker.style.left=t*px+'px';ruler.append(marker);if(step*px>100){for(let j=1;j<4;j++){let x=t+j*step/4;if(x<=width/px){const st=el('span','ruler-tick');st.style.left=x*px+'px';ruler.append(st);}}}}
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
   const title=el('div','clip-label',c.name);const canvas=el('canvas');clip.append(title,canvas);lane.append(clip);waveDraw.push([canvas,c,b,t.color]);clip.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();select(t.id,c.id);}});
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
 for(const t of [...state.tracks,{id:'master',name:'Master',color:'#4bd4c7',gainDb:state.masterGainDb,pan:0}]){
  const channel=el('div','channel'+(t.id==='master'?' master':''));const title=el('div','channel-top');const color=el('span','track-color');color.style.background=t.color;title.append(color,el('span','',t.name));channel.append(title);
  const pan=el('div','pan-wrap');if(t.id!=='master')pan.append(el('small','','L'),slider('Balance '+t.name,-1,1,.05,t.pan,v=>updateTrack(t.id,{pan:v})),el('small','','R'));else pan.append(el('small','','STEREO OUT'));channel.append(pan);
  const value=el('output','db-value',t.gainDb.toFixed(1)+' dB'),control=el('div','channel-controls');
  const fader=slider('Gain '+t.name,-60,12,.5,Math.max(-60,t.gainDb),v=>{if(t.id==='master')setState({...state,masterGainDb:v});else updateTrack(t.id,{gainDb:v});});fader.className='fader';fader.addEventListener('input',()=>{value.textContent=Number(fader.value).toFixed(1)+' dB';});control.append(fader);channel.append(control,value);
  if(t.id!=='master'){const toggles=el('div','mixer-toggles');const m=btn('M',()=>updateTrack(t.id,{muted:!t.muted}),t.muted?'on-mute':'');m.setAttribute('aria-label','Mixer mute '+t.name);const s=btn('S',()=>updateTrack(t.id,{solo:!t.solo}),t.solo?'on-solo':'');s.setAttribute('aria-label','Mixer solo '+t.name);toggles.append(m,s);channel.append(toggles);}
  mixer.append(channel);
 }mixer.scrollLeft=scroll;
}
function field(label,value,type,onchange,opts={}){
 const f=el('div','field'),l=el('label','',label),input=el('input');input.type=type;input.value=value;input.setAttribute('aria-label',label);for(const [k,v] of Object.entries(opts))input[k]=v;
 input.addEventListener('change',()=>{try{onchange(type==='number'?Number(input.value):input.value);}catch(e){report(e);renderInspector();}});l.append(input);f.append(l);return f;
}
function renderInspector(){
 const box=$('inspector-body');box.replaceChildren();const f=locate(state,selectedClip),t=state.tracks.find(t=>t.id===selectedTrack);$('inspector-type').textContent=f?'Audio clip':t?'Track':'Session';
 if(f){const b=engine.buffers.get(f.clip.src),c=f.clip;const card=el('div','inspector-clip');card.append(el('strong','',c.name),el('small','',b?'Decoded audio · '+b.numberOfChannels+' ch':'Missing audio source'));box.append(card);
  box.append(field('Clip name',c.name,'text',value=>{const next=structuredClone(state);locate(next,c.id).clip.name=String(value).slice(0,120);setState(next);},{maxLength:120}),field('Start (seconds)',c.startTime.toFixed(3),'number',v=>setState(moveClip(state,c.id,v,t.id,b,false)),{min:0,max:3600,step:.01}),
   field('Source offset (seconds)',c.sourceOffsetSec.toFixed(3),'number',v=>setState(trimClip(state,c.id,v,clipDuration(c,b),b)),{min:0,max:3600,step:.01}),
   field('Duration (seconds)',clipDuration(c,b).toFixed(3),'number',v=>setState(trimClip(state,c.id,c.sourceOffsetSec,v,b)),{min:.01,max:3600,step:.01}));
  box.append(el('p','inspector-note','Trim is non-destructive. Drag the clip to move it; split at the playhead.'));
 }else box.append(el('p','inspector-note','Select an audio clip to view its timing and trim settings.'));
 if(t){box.append(el('div','inspector-section','CHANNEL'),field('Track name',t.name,'text',v=>updateTrack(t.id,{name:v.slice(0,120)||'Audio track'}),{maxLength:120}),
 field('Track gain (dB)',t.gainDb,'number',v=>updateTrack(t.id,{gainDb:clamp(v,-96,18)}),{min:-96,max:18,step:.5}),field('Stereo balance',t.pan,'number',v=>updateTrack(t.id,{pan:clamp(v,-1,1)}),{min:-1,max:1,step:.05}));
 box.append(btn('Remove track',()=>{if(confirm('Remove this track and its clips?')){setState({...state,tracks:state.tracks.filter(x=>x.id!==t.id)});}},'button compact danger-hover'));}
}
function renderLibrary(){
 const list=$('library-list');list.replaceChildren();const unique=new Map();for(const t of state.tracks)for(const c of t.clips)unique.set(c.src,c.name);
 for(const [key,name] of unique){const b=engine.buffers.get(key),a=el('div','asset');const info=el('div');info.append(el('strong','',name),el('small','',b?b.duration.toFixed(1)+' s · audio':'Unavailable'));const add=btn('+',()=>{try{if(!b)throw Error('Audio missing');addClip(key,name,b);}catch(e){report(e);}},'');add.setAttribute('aria-label','Add '+name+' to track');a.append(el('span','wave-icon','≋'),info,add);list.append(a);}
}
function renderProjectList(){
 const list=$('sidebar-projects');list.replaceChildren();for(const p of projects.slice(0,5)){const box=btn('',()=>{if(guardSwitch())withBusy(()=>openProject(p));},'project-side'+(p.id===session.id&&p.mode===session.mode?' current':''));box.append(el('strong','',p.name),el('small','',p.mode==='cloud'?'Cloud · '+(p.role||'owner'):'Local'));list.append(box);}
}
function render(){
 $('session-name').value=state.name;$('bpm').value=state.bpm;{const tn=state.tracks.length,cn=state.tracks.reduce((n,t)=>n+t.clips.length,0);$('track-summary').textContent=tn+(tn===1?' track · ':' tracks · ')+cn+(cn===1?' clip':' clips');}
 $('zoom-label').textContent=Math.round(zoom*100)+'%';$('split').disabled=!selectedClip;$('duplicate').disabled=!selectedClip;$('delete-clip').disabled=!selectedClip;
 renderTimeline();renderMixer();renderInspector();renderLibrary();renderProjectList();syncStatus();updateTransport();
}
function updateTransport(){const pos=engine.time(),head=$('playhead');$('time').value=formatTime(pos);if(head)head.style.left=((parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--track-head'))||170)+pos*px)+'px';
 $('play').textContent=engine.playing?'Ⅱ':'▶';$('play').setAttribute('aria-label',engine.playing?'Pause':'Play');$('master-peak').style.width=(engine.meter()*100)+'%';}
function missingActive(){return activeTracks(state).some(t=>t.clips.some(c=>!engine.buffers.has(c.src)));}
async function start(pos=engine.position){
 if(missingActive())throw Error('Some active clips are unavailable; reload or mute affected tracks');
 const end=projectLength(state,engine.buffers);if(pos>=end-.01)pos=0;
 if(!await engine.play(state,pos))message('No audible clips at this position');else message('Playing session');updateTransport();
}
let loopPending=false;function tick(){
 if(engine.playing){const end=projectLength(state,engine.buffers);if(engine.time()>=end){engine.pause();engine.position=end;if(loop&&!loopPending){loopPending=true;start(0).catch(report).finally(()=>{loopPending=false;});}else message('Playback complete');}}
 updateTransport();requestAnimationFrame(tick);
}
async function refreshProjects(){
 const locals=await local.getLocalProjects().catch(()=>[]);const rows=locals.map(p=>({...p,mode:'local',role:'owner'}));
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
async function openProject(p,quiet=false){
 const token=++loadToken;closeSocket();engine.clear();names.clear();history.reset();selectedTrack=null;selectedClip=null;remoteNotice=false;message('Opening session…');let entry;
 if(p.mode==='cloud'){entry=await api.project(p.id);session={id:p.id,mode:'cloud',version:entry.version,role:entry.role||p.role||'owner'};}
 else{entry=await local.getProject(p.id);if(!entry&&p.id==='demo')entry=await local.createDemo(engine);if(!entry)throw Error('Local project not found');session={id:p.id,mode:'local',version:0,role:'owner'};}
 state=normalize(entry.state||{},entry.name,entry.bpm);selectedTrack=state.tracks[0]?.id??null;selectedClip=state.tracks[0]?.clips[0]?.id??null;dirty=false;revision++;
 const unique=[...new Set(state.tracks.flatMap(t=>t.clips.map(c=>c.src)))];let missing=0;for(const key of unique){if(token!==loadToken)return;if(engine.buffers.has(key))continue;try{const b=session.mode==='cloud'?await engine.decode(await api.audio(session.id,key)):await local.loadLocalAudio(key,engine);if(token!==loadToken)return;engine.add(key,b);}catch{missing++;}}
 render();if(!quiet)await refreshProjects().catch(report);message(missing?missing+' audio sources unavailable; re-import or remove them.':'Session ready · press Play to listen',missing>0);connectSocket();
}
async function saveProject(){
 if(saving)return false;saving=true;syncStatus();const rev=revision,snapshot=structuredClone(state),pid=session.id;
 try{
  if(session.mode==='cloud'){
   if(remoteNotice)throw Error('A newer cloud version exists. Reopen the project before saving.');
   const r=await api.save(pid,session.version,snapshot);if(pid===session.id)session.version=r.version;
  }else await local.putProject({id:pid,name:snapshot.name,state:snapshot,updatedAt:Date.now()});
  if(revision===rev&&pid===session.id)dirty=false;message('Session saved');await refreshProjects().catch(()=>{});return true;
 }catch(e){if(e.status===409){remoteNotice=true;message('Save conflict — another editor saved. Download session JSON before reopening.',true);}else report(e);return false;}finally{saving=false;syncStatus();}
}
function download(blob,name){const url=URL.createObjectURL(blob),a=el('a');a.href=url;a.download=name;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),3000);}
function showDialog(title,...nodes){$('dialog-title').textContent=title;content.replaceChildren(...nodes);if(!dialog.open)dialog.showModal();}
function dialogError(text){let e=content.querySelector('.dialog-error');if(!e){e=el('p','dialog-error');content.append(e);}e.textContent=text;}
function accountDialog(){
 if(api.user){const note=el('p','dialog-note','Signed in as '+api.user.email+'. Cloud projects use the configured SonicWave server. Local sessions and files are not uploaded automatically.');
 showDialog('Cloud account',note,btn('Projects',openProjectsDialog,'button'),btn('Sign out',()=>{if(busy||saving||recording)return;if(session.mode==='cloud'&&!guardSwitch())return;const wasCloud=session.mode==='cloud';api.signOut();closeSocket();dialog.close();withBusy(async()=>{if(wasCloud)await openProject({id:'demo',mode:'local'});else await refreshProjects();});},'button'));return;}
 const note=el('p','dialog-note','Sign in to open cloud projects, upload audio, generate AI tracks and share sessions. You can continue working locally without an account.');
 const form=el('form','form-grid'),email=el('input'),pass=el('input');email.type='email';email.required=true;email.autocomplete='email';email.placeholder='you@example.com';pass.type='password';pass.required=true;pass.minLength=8;pass.autocomplete='current-password';pass.placeholder='At least 8 characters';const l1=el('label','','Email');l1.append(email);const l2=el('label','','Password');l2.append(pass);let register=false;const submit=el('button','button primary','Sign in');submit.type='submit';const toggle=btn('Create an account',()=>{register=!register;submit.textContent=register?'Create account':'Sign in';toggle.textContent=register?'Already registered? Sign in':'Create an account';pass.autocomplete=register?'new-password':'current-password';},'button');
 form.append(l1,l2,submit,toggle);form.addEventListener('submit',async e=>{e.preventDefault();submit.disabled=true;try{await api.authenticate(email.value,pass.value,register);await refreshProjects();syncStatus();message('Signed in; select or create a cloud project');openProjectsDialog();}catch(e){dialogError(errorText(e));}finally{submit.disabled=false;}});showDialog('Connect to SonicWave',note,form);
}
async function openProjectsDialog(){
 showDialog('Projects',el('p','dialog-note','Open a session or create a new one. Local projects remain in this browser.'));
 try{await refreshProjects();}catch(e){dialogError(errorText(e));}
 const form=el('form','form-grid'),input=el('input');input.placeholder='New session name';input.required=true;input.maxLength=100;const mode=el('select');for(const [value,text] of [['local','Local project'],...(api.token?[['cloud','Cloud project']]:[])]){const opt=el('option','',text);opt.value=value;mode.append(opt);}if(api.token)mode.value='cloud';const create=el('button','button primary','Create session');create.type='submit';form.append(input,mode,create);form.addEventListener('submit',e=>{e.preventDefault();if(!guardSwitch())return;dialog.close();withBusy(async()=>{const name=input.value.trim();if(!name)throw Error('Enter a name');if(mode.value==='cloud'){const record=await api.create(name);await openProject({id:record.id,mode:'cloud'});}else{const record={id:id(),name,state:blank(name),updatedAt:Date.now()};await local.putProject(record);await openProject({id:record.id,mode:'local'});}});});content.append(form);
 for(const p of projects){const card=el('div','project-card'),info=el('div');info.append(el('strong','',p.name),el('small','',p.mode==='cloud'?'Cloud · '+(p.role||'owner'):'Local'));card.append(info,btn('Open',()=>{if(!guardSwitch())return;dialog.close();withBusy(()=>openProject(p));}));if(p.id!=='demo'&&p.role==='owner'){card.append(btn('Delete',async()=>{if(!confirm('Permanently delete this session?'))return;try{if(p.mode==='cloud')await api.remove(p.id);else await local.deleteProject(p.id);if(session.id===p.id){dialog.close();await withBusy(()=>openProject({id:'demo',mode:'local'}));}else openProjectsDialog();}catch(e){dialogError(errorText(e));}},'button compact danger-hover'));}content.append(card);}
 if(!api.user)content.append(btn('Sign in for cloud projects',accountDialog,'button'));
 content.append(btn('Download current session JSON',()=>download(new Blob([JSON.stringify(state,null,2)],{type:'application/json'}),state.name+'.json'),'button'));
}
function exportDialog(){
 const note=el('p','dialog-note','Browser export renders the current arrangement as stereo 16-bit PCM WAV. Cloud render uses the saved project and the server’s 24-bit WAV pipeline.');
 const status=el('p','dialog-note'),localButton=btn('Export on this device',async()=>{localButton.disabled=true;status.textContent='Rendering…';try{if(missingActive())throw Error('Some active audio is missing');const result=await engine.export(state);download(result,state.name+'.wav');status.textContent='WAV generated · '+(result.size/1048576).toFixed(2)+' MB';message('WAV exported');}catch(e){status.textContent=errorText(e);}finally{localButton.disabled=false;}},'button primary');showDialog('Export audio',note,localButton,status);
 if(session.mode==='cloud'){const cloud=btn('Queue cloud render',async()=>{cloud.disabled=true;try{if(dirty&&!await saveProject())throw Error('Save the project before rendering');const r=await api.render(session.id,session.version);status.textContent='Queued job '+r.jobId;const progress=el('progress','dialog-progress');progress.max=100;progress.value=0;content.append(progress);
 for(let i=0;i<150&&dialog.open;i++){await new Promise(resolve=>setTimeout(resolve,2000));const job=await api.job(r.jobId);progress.value=typeof job.progress==='number'?job.progress:0;status.textContent='Cloud render: '+job.state+' ('+progress.value+'%)';if(job.state==='failed')throw Error('Cloud render failed');if(job.state==='completed'&&job.result?.url){const a=el('a','button primary','Download rendered WAV');a.href=job.result.url;a.target='_blank';a.rel='noopener noreferrer';content.append(a);status.textContent='Cloud WAV ready';return;}}
 status.textContent='Render continues on the server; job ID: '+r.jobId;
 }catch(e){status.textContent=errorText(e);}finally{cloud.disabled=false;}},'button');content.append(cloud);}
}
function aiDialog(){
 if(session.mode!=='cloud'){showDialog('AI Music',el('p','dialog-note','AI generation requires a cloud project, configured MiniMax service and an eligible subscription. Sign in and open or create a cloud project.'),btn(api.user?'Open projects':'Sign in',api.user?openProjectsDialog:accountDialog,'button primary'));return;}
 const form=el('form','form-grid'),style=el('textarea'),lyrics=el('textarea'),check=el('input');style.required=true;style.maxLength=2000;style.placeholder='Describe the mood, instruments and production style';lyrics.maxLength=5000;lyrics.placeholder='Optional lyrics';check.type='checkbox';check.checked=true;const l1=el('label','','Production prompt');l1.append(style);const l2=el('label','dialog-check','');l2.append(check,el('span','','Instrumental only'));const l3=el('label','','Lyrics');l3.append(lyrics);lyrics.disabled=true;check.addEventListener('change',()=>lyrics.disabled=check.checked);const gen=el('button','button primary','Generate track · uses AI quota');gen.type='submit';form.append(l1,l2,l3,gen);const status=el('p','dialog-note','Generated audio is added to the saved cloud project when successful.');
 form.addEventListener('submit',async e=>{e.preventDefault();gen.disabled=true;try{if(dirty&&!await saveProject())throw Error('Save before generation');status.textContent='Generating audio. This can take several minutes…';const result=await api.generate(session.id,style.value,lyrics.value,check.checked);if(result.addedToProject){await openProject({id:session.id,mode:'cloud'});status.textContent='Track generated and added';message('AI track added');}else status.textContent='Generated track saved, but timeline append failed. Track ID: '+result.trackId;}catch(e){status.textContent='Generation failed: '+errorText(e);}finally{gen.disabled=false;}});showDialog('AI Music generator',status,form);
}
async function shareDialog(){
 if(session.mode!=='cloud'){showDialog('Collaborate',el('p','dialog-note','Create or open a cloud session to grant an existing SonicWave account editor access. Local audio files are not shared.'),btn(api.user?'Open projects':'Sign in',api.user?openProjectsDialog:accountDialog,'button primary'));return;}
 if(session.role!=='owner'){showDialog('Collaborate',el('p','dialog-note','You have editor access. Only the owner can manage sharing. Saves refresh clean peers; conflicting edits require reloading the latest version.'));return;}
 showDialog('Manage collaborators',el('p','dialog-note','Grant an existing SonicWave account editor access by email. Edits use version-checked saves; conflicting unsaved changes are not overwritten.'));
 const form=el('form','form-grid'),input=el('input');input.type='email';input.required=true;input.placeholder='Collaborator email address';const grant=el('button','button primary','Grant editor access');grant.type='submit';form.append(input,grant);form.addEventListener('submit',async e=>{e.preventDefault();try{await api.grant(session.id,input.value);shareDialog();}catch(e){dialogError(errorText(e));}});content.append(form);
 try{const people=await api.collaborators(session.id);for(const user of people){const card=el('div','project-card'),info=el('div');info.append(el('strong','',user.email),el('small','','Editor'));card.append(info,btn('Revoke',async()=>{if(!confirm('Revoke this editor’s access?'))return;try{await api.revoke(session.id,user.id);shareDialog();}catch(e){dialogError(errorText(e));}}));content.append(card);}if(!people.length)content.append(el('p','dialog-note','No collaborators yet.'));}catch(e){dialogError(errorText(e));}
}
async function record(){
 if(recording){recording.recorder.stop();return;}
 if(!navigator.mediaDevices?.getUserMedia||!window.MediaRecorder)throw Error('Microphone recording requires HTTPS or localhost and a supported browser');
 engine.pause();const position=engine.position,stream=await navigator.mediaDevices.getUserMedia({audio:true});let recorder;
 try{recorder=new MediaRecorder(stream);}catch(e){stream.getTracks().forEach(t=>t.stop());throw e;}const chunks=[];recorder.ondataavailable=e=>{if(e.data.size)chunks.push(e.data);};const timer=setTimeout(()=>{if(recorder.state==='recording')recorder.stop();},60000);
 recording={recorder,stream};$('record').classList.add('recording');$('record').setAttribute('aria-label','Stop microphone recording');message('Recording microphone · click Record again to stop (60s limit)');
 recorder.onstop=()=>{clearTimeout(timer);stream.getTracks().forEach(t=>t.stop());recording=null;$('record').classList.remove('recording');$('record').setAttribute('aria-label','Record microphone');const type=(recorder.mimeType||'audio/webm').split(';')[0];const ext=type.includes('mp4')?'m4a':type.includes('ogg')?'ogg':'webm';const blob=new File(chunks,'Recording-'+Date.now()+'.'+ext,{type});if(blob.size)withBusy(()=>importFile(blob,position));else message('No microphone audio captured',true);};recorder.onerror=()=>{stream.getTracks().forEach(t=>t.stop());clearTimeout(timer);recording=null;$('record').classList.remove('recording');report(Error('Microphone recording failed'));};recorder.start();
}
$('play').onclick=()=>{if(engine.playing){engine.pause();message('Paused');updateTransport();}else start().catch(report);};$('stop').onclick=()=>{engine.stop();message('Stopped');updateTransport();};$('back').onclick=()=>seek(0);$('loop').onclick=()=>{loop=!loop;$('loop').setAttribute('aria-pressed',String(loop));message(loop?'Loop session enabled':'Loop disabled');};$('record').onclick=()=>record().catch(report);
$('bpm').onchange=()=>setState({...state,bpm:Math.round(clamp(Number($('bpm').value)||120,40,240))});$('session-name').onchange=()=>setState({...state,name:$('session-name').value.trim().slice(0,100)||'Untitled session'});
$('save').onclick=()=>saveProject();$('account').onclick=accountDialog;$('export').onclick=exportDialog;$('nav-projects').onclick=$('projects-main').onclick=openProjectsDialog;$('new-project').onclick=openProjectsDialog;$('nav-arrange').onclick=()=>{timeline.parentElement.focus();message('Arrangement');};$('nav-ai').onclick=aiDialog;$('nav-share').onclick=shareDialog;
$('dialog-close').onclick=()=>dialog.close();$('add-track').onclick=addTrack;$('snap').onclick=()=>{snap=!snap;$('snap').classList.toggle('active',snap);$('snap').setAttribute('aria-pressed',String(snap));};$('zoom-out').onclick=()=>{zoom=clamp(zoom/1.25,.25,4);render();};$('zoom-in').onclick=()=>{zoom=clamp(zoom*1.25,.25,4);render();};
$('split').onclick=()=>{try{const c=locate(state,selectedClip);if(c)setState(splitClip(state,c.clip.id,engine.time(),engine.buffers.get(c.clip.src)));}catch(e){report(e);}};$('duplicate').onclick=()=>{try{const c=locate(state,selectedClip);if(c)setState(duplicateClip(state,c.clip.id,engine.buffers.get(c.clip.src)));}catch(e){report(e);}};$('delete-clip').onclick=()=>{const n=structuredClone(state),f=locate(n,selectedClip);if(f){f.track.clips=f.track.clips.filter(c=>c.id!==selectedClip);selectedClip=null;setState(n);}};
$('undo').onclick=()=>{const next=history.undo(state);if(next)setState(next,{historyRecord:false});};$('redo').onclick=()=>{const next=history.redo(state);if(next)setState(next,{historyRecord:false});};
$('toggle-mixer').onclick=()=>{const panel=document.querySelector('.mixer-panel');const collapsed=panel.classList.toggle('collapsed');$('toggle-mixer').textContent=collapsed?'Expand':'Collapse';$('toggle-mixer').setAttribute('aria-expanded',String(!collapsed));};
$('import-main').onclick=$('import-side').onclick=$('dropzone').onclick=()=>$('file-input').click();$('file-input').onchange=e=>{files([...e.target.files]);e.target.value='';};
$('dropzone').addEventListener('dragover',e=>{e.preventDefault();$('dropzone').classList.add('dragging');});$('dropzone').addEventListener('dragleave',()=>$('dropzone').classList.remove('dragging'));$('dropzone').addEventListener('drop',e=>{e.preventDefault();$('dropzone').classList.remove('dragging');files([...e.dataTransfer.files]);});
window.addEventListener('keydown',e=>{
 if(e.ctrlKey||e.metaKey){if(e.key.toLowerCase()==='s'){e.preventDefault();saveProject();return;}if(e.key.toLowerCase()==='z'&&!['INPUT','TEXTAREA'].includes(document.activeElement?.tagName)){e.preventDefault();(e.shiftKey?$('redo'):$('undo')).click();}return;}
 if(dialog.open||['INPUT','TEXTAREA','SELECT','BUTTON'].includes(document.activeElement?.tagName))return;
 if(e.code==='Space'){e.preventDefault();$('play').click();}else if(e.key.toLowerCase()==='s')$('split').click();else if(e.key==='Delete')$('delete-clip').click();
});
window.addEventListener('beforeunload',e=>{if(dirty){e.preventDefault();e.returnValue='';}});window.addEventListener('resize',()=>renderTimeline());
withBusy(async()=>{await openProject({id:'demo',mode:'local'});requestAnimationFrame(tick);});
