/**
 * Validation of the studio project state written by PATCH /api/projects/:id (L100.2).
 *
 * Structural limits mirror studio/model.js (64 tracks, 128 clips, 1 hour).
 * Every clip source is checked against the project's ownership policy, so a
 * saved project can never reference another user's media; accepted sources are
 * stored in canonical form (`uploads/<uid>/<file>` or `/api/ai/audio/<id>`).
 */
import { z } from "zod";
import { classifyClipSource, midiBudgetOk, type MixPolicy } from "./projectMix.ts";
import { validateEffects, validateAutomation, usesDSP, assertDSPBudget, activeDSPTracks, type Effects, type Automation } from "../../studio/dsp.js";
import { MIDI_SOURCE, validatePattern, patternDuration, type MidiPattern } from "../../studio/synth.js";
import { validateRouting } from "../../studio/routing.js";

const finite = z.number().finite();
const effects = (master = false) => z.custom<Effects>((v) => { try { validateEffects(v, master); return v !== undefined; } catch { return false; } }, "Invalid effect rack").transform((v) => validateEffects(v, master));
const automation = z.custom<Automation>((v) => { try { validateAutomation(v); return v !== undefined; } catch { return false; } }, "Invalid automation").transform(validateAutomation);
const midiNote = z.object({
  pitch: z.number().int().min(24).max(96), step: z.number().int(), length: z.number().int(), velocity: z.number().int().min(1).max(127),
});
const midi = z.object({
  instrument: z.enum(["keys", "bass", "pluck", "pad"]),
  bpm: z.number().int().min(40).max(240),
  steps: z.union([z.literal(16), z.literal(32), z.literal(64)]),
  notes: z.array(midiNote).max(128),
}).refine((p) => { try { validatePattern(p); return true; } catch { return false; } }, "invalid_midi");
const clip = z.object({
  id: z.string().min(1).max(128),
  src: z.string().min(1).max(2048),
  name: z.string().max(120).optional(),
  startTime: finite.min(0).max(3600).optional(),
  startMs: finite.min(0).max(3_600_000).optional(),
  sourceOffsetSec: finite.min(0).max(3600).optional(),
  durationSec: finite.min(0.01).max(3600).optional(),
  midi: midi.optional(),
});
const bus = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  name: z.string().max(60).optional(),
  gainDb: finite.min(-96).max(18).optional(),
  muted: z.boolean().optional(),
  targetBusId: z.string().max(64).optional(),
});
const track = z.object({
  id: z.string().min(1).max(128),
  busId: z.string().max(64).optional(),
  name: z.string().max(120).optional(),
  color: z.string().max(16).optional(),
  gainDb: finite.min(-96).max(18).optional(),
  pan: finite.min(-1).max(1).optional(),
  muted: z.boolean().optional(),
  solo: z.boolean().optional(),
  effects: effects().optional(),
  automation: automation.optional(),
  clips: z.array(clip).max(128),
});
const schema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  bpm: z.number().int().min(40).max(240).optional(),
  masterGainDb: finite.min(-96).max(18).optional(),
  masterEffects: effects(true).optional(),
  masterAutomation: automation.optional(),
  sampleRate: z.union([z.literal(44100), z.literal(48000), z.literal(96000)]).optional(),
  tracks: z.array(track).max(64),
  buses: z.array(bus).max(32).optional(),
}).superRefine((p, ctx) => {
  // Mix buses: a valid acyclic graph ending at master; not combined with effects/automation (render paths differ).
  if (p.buses?.length) {
    try { validateRouting(p.buses, p.tracks); } catch { ctx.addIssue({ code: "custom", message: "invalid_routing" }); }
    if (usesDSP(p as any)) ctx.addIssue({ code: "custom", message: "buses_dsp_unsupported" });
  } else if (p.tracks.some((t) => t.busId !== undefined)) ctx.addIssue({ code: "custom", message: "invalid_routing" });
  const clips = p.tracks.flatMap((t) => t.clips);
  if (clips.length > 128) ctx.addIssue({ code: "custom", message: "too_many_clips" });
  if (new Set(p.tracks.map((t) => t.id)).size !== p.tracks.length) ctx.addIssue({ code: "custom", message: "duplicate_track_id" });
  if (new Set(clips.map((c) => c.id)).size !== clips.length) ctx.addIssue({ code: "custom", message: "duplicate_clip_id" });
  // Embedded MIDI: source id and pattern must agree, one id = one pattern, trim inside the pattern,
  // and the project-wide synthesis budget holds (the render worker synthesises every clip).
  const bySrc = new Map<string, string>();
  const used: MidiPattern[] = [];
  for (const c of clips) {
    const isMidiSrc = MIDI_SOURCE.test(c.src);
    if (isMidiSrc !== !!c.midi) { ctx.addIssue({ code: "custom", message: "midi_source_mismatch" }); continue; }
    if (!c.midi) continue;
    let pat: MidiPattern;
    try { pat = validatePattern(c.midi); } catch { ctx.addIssue({ code: "custom", message: "invalid_midi" }); continue; }
    used.push(pat);
    const key = c.src.toLowerCase(), val = JSON.stringify(pat);
    if (bySrc.has(key) && bySrc.get(key) !== val) ctx.addIssue({ code: "custom", message: "midi_source_collision" });
    bySrc.set(key, val);
    if (c.durationSec === undefined || (c.sourceOffsetSec ?? 0) + c.durationSec > patternDuration(pat) + 0.001)
      ctx.addIssue({ code: "custom", message: "midi_trim_out_of_range" });
  }
  if (!midiBudgetOk(used)) ctx.addIssue({ code: "custom", message: "midi_budget" });
  // DSP arrangements (effects/automation) need explicit durations and must fit the bounded render budget.
  if (usesDSP(p as any)) {
    const dspClips = activeDSPTracks(p as any).flatMap((t: any) => t.clips);
    if (dspClips.some((c: any) => c.durationSec === undefined)) ctx.addIssue({ code: "custom", message: "dsp_duration_required" });
    else {
      try {
        assertDSPBudget(p as any, dspClips.reduce((end: number, c: any) => Math.max(end, (c.startTime ?? (c.startMs ?? 0) / 1000) + (c.durationSec ?? 0)), 0));
      } catch { ctx.addIssue({ code: "custom", message: "dsp_budget" }); }
    }
  }
  for (const c of clips) {
    const start = c.startTime ?? (c.startMs ?? 0) / 1000;
    if (start + (c.durationSec ?? 0) > 3600.001 || (c.sourceOffsetSec ?? 0) + (c.durationSec ?? 0) > 3600.001)
      ctx.addIssue({ code: "custom", message: "clip_out_of_bounds" });
  }
});

export type StudioStateResult =
  | { ok: true; state: Record<string, unknown> }
  | { ok: false; error: "invalid_mix" | "ungranted_media" };

export function validateStudioState(raw: unknown, policy: MixPolicy): StudioStateResult {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "invalid_mix" };
  const out = structuredClone(parsed.data) as any;
  for (const t of out.tracks) {
    for (const c of t.clips) {
      if (c.midi) { c.src = c.src.toLowerCase(); c.midi = validatePattern(c.midi); if (c.startTime === undefined) c.startTime = (c.startMs ?? 0) / 1000; delete c.startMs; continue; }
      const ref = classifyClipSource(c.src, policy);
      if (!ref) return { ok: false, error: "ungranted_media" };
      c.src = ref.kind === "ai" ? `/api/ai/audio/${ref.id}` : ref.key;
      if (c.startTime === undefined) c.startTime = (c.startMs ?? 0) / 1000;
      delete c.startMs;
    }
  }
  return { ok: true, state: out };
}
