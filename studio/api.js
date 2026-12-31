export class ApiError extends Error{constructor(status,error){super(error||'Request failed');this.status=status;}}
// Staying signed in after a refresh. Storage can be blocked, in which case the sign-in lasts until the page closes.
const KEY='sw-token';
const keep=token=>{try{token?localStorage.setItem(KEY,token):localStorage.removeItem(KEY);}catch{}};
export class Api{
 token=null;user=null;
 async request(path,{method='GET',json,body,headers={},raw=false,signal}={}){
  const response=await fetch(path,{method,headers:{...headers,...(this.token?{Authorization:'Bearer '+this.token}:{}),...(json!==undefined?{'Content-Type':'application/json'}:{})},body:json!==undefined?JSON.stringify(json):body,signal,cache:'no-store'});
  if(!response.ok){let error;try{error=(await response.json()).error;}catch{}throw new ApiError(response.status,error);}
  return raw?response.blob():response.json();
 }
 async authenticate(email,password,register=false){const r=await this.request('/api/auth/'+(register?'register':'login'),{method:'POST',json:{email,password}});this.token=r.token;this.user=r.user;keep(r.token);return{...r.user,founder:r.founder===true};}
 /** Pick up the last sign-in. An expired or refused one is dropped quietly; a network failure keeps it for next time. */
 async resume(){let token=null;try{token=localStorage.getItem(KEY);}catch{}if(!token)return null;this.token=token;try{this.user=await this.request('/api/auth/me');}catch(e){this.token=null;if(e.status===401||e.status===404)keep(null);}return this.user;}
 async handoff(token){const r=await this.request('/api/ecosystem/handoff',{method:'POST',json:{token}});this.token=r.token;this.user=r.user;keep(r.token);return r.user;}
 resendConfirmation(){return this.request('/api/auth/resend-confirmation',{method:'POST',json:{}});}
 forgot(email){return this.request('/api/auth/forgot-password',{method:'POST',json:{email}});}
 reset(token,password){return this.request('/api/auth/reset-password',{method:'POST',json:{token,password}});}
 signOut(){this.token=null;this.user=null;keep(null);}
 projects(){return this.request('/api/projects');}
 create(name){return this.request('/api/projects',{method:'POST',json:{name}});}
 project(id){return this.request('/api/projects/'+encodeURIComponent(id));}
 save(id,version,state){return this.request('/api/projects/'+encodeURIComponent(id),{method:'PATCH',json:{expectedVersion:version,op:{type:'STUDIO_SAVE',nextState:state}}});}
 remove(id){return this.request('/api/projects/'+encodeURIComponent(id),{method:'DELETE'});}
 upload(id,file){return this.request('/api/upload',{method:'POST',body:file,headers:{'Content-Type':file.type||'audio/wav','X-Project-Id':id,'X-File-Name':file.name||'audio.wav'}});}
 audio(id,key){const m=/^uploads\/([^/]+)\/([^/]+)$/.exec(key);if(m)return this.request('/api/projects/'+encodeURIComponent(id)+'/media/'+encodeURIComponent(m[1])+'/'+encodeURIComponent(m[2])+'/content',{raw:true});if(/^\/api\/ai\/audio\/[0-9a-f-]{36}$/i.test(key))return this.request(key,{raw:true});throw Error('Legacy media reference must be re-imported');}
 generate(id,style,lyrics,instrumental){return this.request('/api/ai/generate-track',{method:'POST',json:{projectId:id,style,lyrics,instrumental}});}
 aiOptions(){return this.request('/api/ai/options');}
 generateAce(id,body){return this.request('/api/ai/ace/generate',{method:'POST',json:{projectId:id,...body}});}
 buyCredit(amountCents){return this.request('/api/billing/ai-credits',{method:'POST',json:{amountCents}});}
 collaborators(id){return this.request('/api/projects/'+encodeURIComponent(id)+'/collaborators');}
 grant(id,email){return this.request('/api/projects/'+encodeURIComponent(id)+'/collaborators',{method:'POST',json:{email}});}
 revoke(id,uid){return this.request('/api/projects/'+encodeURIComponent(id)+'/collaborators/'+encodeURIComponent(uid),{method:'DELETE'});}
 render(id,expectedVersion){return this.request('/api/jobs/render',{method:'POST',json:{projectId:id,format:'wav',quality:'high',expectedVersion}});}
 renderHistory(id){return this.request('/api/projects/'+encodeURIComponent(id)+'/renders');}
 job(id){return this.request('/api/jobs/'+encodeURIComponent(id));}
}
