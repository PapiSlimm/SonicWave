export type Effects={eq:{enabled:boolean;lowHz:number;lowDb:number;midHz:number;midDb:number;midQ:number;highHz:number;highDb:number};compressor:{enabled:boolean;thresholdDb:number;ratio:number;attackMs:number;releaseMs:number;makeupDb:number};delay:{enabled:boolean;timeMs:number;feedback:number;mix:number};reverb:{enabled:boolean;decaySec:number;mix:number};limiter:{enabled:boolean;ceilingDb:number;releaseMs:number}};
export type Automation=Partial<Record<"gainDb"|"delayMix"|"reverbMix",{time:number;value:number}[]>>;
export type DSPTrack={muted?:boolean;solo?:boolean;clips:unknown[];effects?:Effects;automation?:Automation};
export type DSPBus={id:string;muted?:boolean;effects?:Effects;automation?:Automation};
export type DSPProject={tracks:DSPTrack[];buses?:DSPBus[];sampleRate?:number;masterEffects?:Effects;masterAutomation?:Automation};
export const DSP_LIMITS:Readonly<{maxTracks:number;maxBuses:number;maxSeconds:number;maxFrames:number;tailSeconds:number;maxPoints:number}>;
export const LANES:Readonly<Record<string,{min:number;max:number;label:string}>>;
export function defaultEffects(master?:boolean):Effects;
export function validateEffects(raw:unknown,master?:boolean):Effects;
export function validateAutomation(raw:unknown):Automation;
export function usesDSP(state:DSPProject):boolean;
export function effectTail(state:DSPProject):number;
export function activeDSPTracks<T extends DSPTrack>(state:{tracks:T[]}):T[];
export function activeDSPBuses<T extends DSPBus>(state:{buses?:T[]}):T[];
export function assertDSPBudget(state:DSPProject,end:number,rate?:number):void;
export function automationValue(points:{time:number;value:number}[]|undefined,time:number,fallback:number):number;
export function setAutomationPoint(raw:unknown,lane:string,time:number,value:number):Automation;
export class StereoDSP{constructor(opts:{sampleRate:number;effects?:Effects;automation?:Automation;gainDb?:number;pan?:number;master?:boolean;startSeconds?:number});process(inL:Float32Array|null,inR:Float32Array|null,outL:Float32Array,outR:Float32Array,length?:number,offset?:number):void;}
