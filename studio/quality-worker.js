import {StereoQuality} from './quality.js';
let meter;
self.onmessage=({data})=>{try{
 if(data.type==='start'){meter=new StereoQuality(data.rate);self.postMessage({ok:true});}
 else if(data.type==='chunk'){if(!meter)throw Error('No active meter');meter.push(data.left,data.right);self.postMessage({ok:true});}
 else if(data.type==='finish'){if(!meter)throw Error('No active meter');const result=meter.result();meter=null;self.postMessage({ok:true,result});}
 else throw Error('Invalid analysis request');
}catch(e){meter=null;self.postMessage({ok:false,error:String(e.message||e)});}};
