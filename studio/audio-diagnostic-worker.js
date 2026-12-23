import {analyzeLoopback} from './audio-diagnostic.js';
self.onmessage=e=>{
 try{const {samples,rate,stats}=e.data;self.postMessage({ok:true,result:analyzeLoopback(samples,rate,stats)});}
 catch(error){self.postMessage({ok:false,error:String(error?.message||error)});}
};
