import { execFileSync } from "node:child_process";
/**
 * Real audio render — the fix for the simulated worker + "WAV data would be
 * here" download placeholder.
 *
 * `buildMixArgs` turns a project's tracks/clips into a concrete ffmpeg argument
 * vector that mixes every clip at its start offset, applies per-track gain, and
 * writes a mastered WAV. It is a PURE function so the exact filtergraph is
 * unit-tested without spawning ffmpeg. The worker (renderWorker.ts) runs it.
 */

import type { Effects, Automation } from "../../studio/dsp.js";
import type { MidiPattern } from "../../studio/synth.js";
import { validateRouting, MASTER } from "../../studio/routing.js";

export interface Clip {
  id: string;
  src: string; // absolute path or storage-fetched local path
  startTime: number; // seconds
  sourceOffsetSec?:number;
  durationSec?:number;
  midi?:MidiPattern;
}
export interface Track {
  id: string;
  gainDb?: number; // per-track gain in dB (default 0)
  muted?: boolean;
  solo?:boolean;
  pan?:number; // stereo balance, -1 left, +1 right
  busId?:string; // destination bus (absent = master)
  effects?:Effects;
  automation?:Automation;
  clips: Clip[];
}
export interface Bus {
  id: string;
  gainDb?: number;
  muted?: boolean;
  targetBusId?: string; // absent = master
  effects?: Effects;
  automation?: Automation;
}
export interface ProjectMix {
  tracks: Track[];
  buses?: Bus[]; // optional mix buses (schema v2)
  sampleRate?: number; // default 48000
  masterGainDb?: number; // default 0
  masterEffects?:Effects;
  masterAutomation?:Automation;
}

export interface MixPlan {
  inputs: string[]; // ordered input file paths
  args: string[]; // full ffmpeg argument vector (excluding the leading "ffmpeg")
  outputPath: string;
}

/**
 * Build an ffmpeg command that:
 *  - loads each non-muted clip as an input,
 *  - delays it to its startTime with `adelay`,
 *  - applies per-track gain with `volume`,
 *  - sums everything with `amix`,
 *  - applies master gain and a limiter, and
 *  - writes a 24-bit WAV at the target sample rate.
 */
let limiterLatency: boolean | undefined;
export function limiterLatencySupported(): boolean {
  if (limiterLatency !== undefined) return limiterLatency;
  const forced = process.env.SW_LIMITER_LATENCY;
  if (forced === "0" || forced === "1") return (limiterLatency = forced === "1");
  try {
    const out = execFileSync(process.env.FFMPEG_PATH || "ffmpeg", ["-hide_banner", "-h", "filter=alimiter"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000,
    });
    limiterLatency = /\blatency\b/.test(out);
  } catch {
    limiterLatency = true; // no ffmpeg to probe (unit tests of the command string): assume current
  }
  return limiterLatency;
}

export function buildMixArgs(project: ProjectMix, outputPath: string): MixPlan {
  const sampleRate = project.sampleRate ?? 48000;
  const masterGainDb = project.masterGainDb ?? 0;

  const inputs: string[] = [];
  const filters: string[] = [];
  const mixLabels: string[] = [];
  const byDest = new Map<string, string[]>(); // bus id (or master) -> clip labels routed there
  const buses = project.buses ?? [];
  const { order } = validateRouting(buses.map((b) => ({ id: b.id, targetBusId: b.targetBusId })), project.tracks.map((t) => ({ id: t.id, busId: t.busId })));

  const soloed=project.tracks.some(t=>t.solo&&!t.muted);
  for (const track of project.tracks) {
    if (track.muted || (soloed&&!track.solo)) continue;
    const gainDb = track.gainDb ?? 0;
    for (const clip of track.clips) {
      const idx = inputs.length;
      inputs.push(clip.src);
      const delayMs = Math.max(0, Math.round(clip.startTime * 1000));
      const label = `a${idx}`;
      // adelay needs a per-channel list; "all=1" applies to every channel.
      const parts = [`[${idx}:a]`];
      const chain: string[] = [];
      const offset=clip.sourceOffsetSec??0;
      if (offset>0||clip.durationSec!==undefined) {
        chain.push(`atrim=start=${offset}${clip.durationSec===undefined?"":":duration="+clip.durationSec}`,"asetpts=PTS-STARTPTS");
      }
      if(clip.midi)chain.push("pan=stereo|c0=c0|c1=c0");
      else chain.push("aformat=channel_layouts=stereo");
      const pan=track.pan??0;
      if(pan!==0)chain.push(`pan=stereo|c0=${Math.min(1,1-pan)}*c0|c1=${Math.min(1,1+pan)}*c1`);
      if (delayMs > 0) chain.push(`adelay=${delayMs}:all=1`);
      if (gainDb !== 0) chain.push(`volume=${gainDb}dB`);
      if (chain.length === 0) chain.push("anull");
      filters.push(`${parts.join("")}${chain.join(",")}[${label}]`);
      const dest = track.busId ?? MASTER;
      byDest.set(dest, [...(byDest.get(dest) ?? []), `[${label}]`]);
    }
  }

  // Buses, leaves first (validateRouting order): sum everything routed to a bus, apply its gain
  // (muted = silence, which keeps every filter pad connected), and hand the result to its target.
  const busById = new Map(buses.map((b) => [b.id, b]));
  for (const id of order) {
    if (id === MASTER) continue;
    const ins = byDest.get(id);
    if (!ins?.length) continue;
    const bus = busById.get(id)!;
    const out = `bus_${id.replace(/[^A-Za-z0-9_]/g, "_")}_${filters.length}`;
    const gain = bus.muted ? "volume=0" : (bus.gainDb ?? 0) !== 0 ? `volume=${bus.gainDb}dB` : "anull";
    filters.push(`${ins.join("")}amix=inputs=${ins.length}:normalize=0,${gain}[${out}]`);
    const dest = bus.targetBusId ?? MASTER;
    byDest.set(dest, [...(byDest.get(dest) ?? []), `[${out}]`]);
  }
  mixLabels.push(...(byDest.get(MASTER) ?? []));

  if (inputs.length === 0) {
    // Nothing to render — produce a short silent file rather than a fake string.
    const args = [
      "-f", "lavfi", "-t", "1", "-i", `anullsrc=r=${sampleRate}:cl=stereo`,
      "-c:a", "pcm_s24le", "-y", outputPath,
    ];
    return { inputs: [], args, outputPath };
  }

  const inputArgs = inputs.flatMap((p) => ["-protocol_whitelist","file,pipe","-format_whitelist","wav,mp3,flac,ogg,aiff,mov,matroska,webm,aac","-i",p]);
  const masterChain = [
    `amix=inputs=${mixLabels.length}:normalize=0`,
    ...(masterGainDb !== 0 ? [`volume=${masterGainDb}dB`] : []),
    // Brickwall to prevent clipping. `latency=1` removes the look-ahead delay but only exists
    // in newer ffmpeg builds, so it is used only when the installed ffmpeg advertises it.
    limiterLatencySupported() ? "alimiter=limit=0.98:level=0:latency=1" : "alimiter=limit=0.98:level=0",
    `aresample=${sampleRate}`,
  ].join(",");
  const filtergraph = `${filters.join(";")};${mixLabels.join("")}${masterChain}[out]`;

  const args = [
    ...inputArgs,
    "-filter_complex", filtergraph,
    "-map", "[out]",
    "-t", "3600",
    "-c:a", "pcm_s24le",
    "-ac", "2", "-ar", String(sampleRate),
    "-y", outputPath,
  ];
  return { inputs, args, outputPath };
}

/** Dry stereo bus for the shared DSP path. No gain, pan, limiter or effects
 * here: those run exactly once in StereoDSP after clip summing. */
export function buildDryStemArgs(track:Track,rate:number,end:number,outputPath:string):MixPlan{
  if(!track.clips.length)throw new Error("Dry stem requires audio");
  const inputs=track.clips.map(c=>c.src),labels:string[]=[],chains:string[]=[];
  for(const [i,c] of track.clips.entries()){
    if(c.durationSec===undefined)throw new Error("DSP requires explicit clip duration");
    const offset=Math.round((c.sourceOffsetSec??0)*rate),len=Math.max(1,Math.round(c.durationSec*rate)),delay=Math.round(c.startTime*rate);
    const chain=[`aresample=${rate}`,`atrim=start_sample=${offset}:end_sample=${offset+len}`,"asetpts=PTS-STARTPTS"];
    if(c.midi)chain.push("pan=stereo|c0=c0|c1=c0");else chain.push("aformat=channel_layouts=stereo");
    if(delay>0)chain.push(`adelay=${delay}S:all=1`);
    const label=`[stem${i}]`;chains.push(`[${i}:a]${chain.join(",")}${label}`);labels.push(label);
  }
  const fg=chains.join(";")+";"+labels.join("")+`amix=inputs=${labels.length}:normalize=0[out]`;
  const inputArgs=inputs.flatMap(p=>["-protocol_whitelist","file,pipe","-format_whitelist","wav,mp3,flac,ogg,aiff,mov,matroska,webm,aac","-i",p]);
  return {inputs,outputPath,args:[...inputArgs,"-filter_complex",fg,"-map","[out]","-t",String(end),"-f","f32le","-c:a","pcm_f32le","-ar",String(rate),"-ac","2","-y",outputPath]};
}
