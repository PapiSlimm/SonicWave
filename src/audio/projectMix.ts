/**
 * Project state -> render mix, with MEDIA OWNERSHIP ENFORCED (L100.1, P0).
 *
 * Before this module, the render worker fetched whatever `clip.src` the project
 * JSON contained. Project state is user-controlled, so a user could point a clip
 * at another user's private upload (or any object in the bucket) and receive it
 * mixed into their own export.
 *
 * Rules (fail closed):
 *   - An upload clip must resolve to the canonical key `uploads/<uid>/<file>`
 *     where <uid> is the project owner or an accepted collaborator. The key is
 *     rebuilt from its parts; the caller-supplied URL is never fetched as-is.
 *   - An AI clip must be `/api/ai/audio/<id>` and <id> must belong to a member
 *     of the project (or be attached to this project).
 *   - Anything else, or any clip that fails these checks, aborts the render.
 *
 * It also normalises the two clip dialects (render: `startTime` seconds; AI
 * generator: `startMs`) into the single schema renderCommand.ts consumes.
 */
import type { ProjectMix, Track, Clip } from "./renderCommand.ts";
import { MIDI_SOURCE, validatePattern, patternDuration, patternWork, type MidiPattern } from "../../studio/synth.js";
import { validateEffects, validateAutomation } from "../../studio/dsp.js";

/** Whole-project synthesis budget for embedded MIDI (render CPU is bounded). */
export function midiBudgetOk(patterns: MidiPattern[]): boolean {
  let notes = 0, seconds = 0, work = 0;
  for (const p of patterns) { notes += p.notes.length; seconds += patternDuration(p); work += patternWork(p); }
  return notes <= 512 && seconds <= 300 && work <= 240;
}

export interface MixPolicy {
  /** Project owner + accepted collaborators. */
  memberIds: ReadonlySet<string>;
  /** AI track ids the members are allowed to use (checked against the DB by the caller). */
  allowedAiTrackIds: ReadonlySet<string>;
}

const UUID = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const AI_PATH = new RegExp(`^/api/ai/audio/(${UUID})$`);
// `uploads/<uid>/<file>` anywhere in a path, optionally preceded by one bucket segment.
const UPLOAD_PATH = /^\/?(?:[^/]+\/)?uploads\/([^/]+)\/([^/]+)$/;
const MAX_SRC = 2048;

export class MediaOwnershipError extends Error {
  code = "media_not_permitted";
  constructor(public readonly src: string) {
    super(`clip source is not permitted for this project`);
  }
}

export type ClipSource =
  | { kind: "upload"; key: string }
  | { kind: "ai"; id: string };

/** Pure: decide what a clip `src` refers to, or null if it is not allowed. */
export function classifyClipSource(src: unknown, policy: MixPolicy): ClipSource | null {
  if (typeof src !== "string" || src.length === 0 || src.length > MAX_SRC) return null;
  if (/[\u0000-\u001f\\]/.test(src)) return null;

  const ai = AI_PATH.exec(src);
  if (ai) {
    const id = ai[1]!.toLowerCase();
    return policy.allowedAiTrackIds.has(id) ? { kind: "ai", id } : null;
  }

  let pathname = src;
  if (/^https?:\/\//i.test(src)) {
    try { pathname = decodeURIComponent(new URL(src).pathname); } catch { return null; }
  }
  if (pathname.split("/").includes("..")) return null;

  const m = UPLOAD_PATH.exec(pathname);
  if (!m) return null;
  const [, uid, file] = m;
  if (!uid || !file || file === "." || !policy.memberIds.has(uid)) return null;
  return { kind: "upload", key: `uploads/${uid}/${file}` };
}

/** Every AI track id referenced by a project's clips (so the caller can verify them in one query). */
export function referencedAiTrackIds(state: unknown): string[] {
  const out = new Set<string>();
  for (const t of tracksOf(state)) {
    for (const c of clipsOf(t)) {
      const src = (c as any)?.src;
      const m = typeof src === "string" ? AI_PATH.exec(src) : null;
      if (m) out.add(m[1]!.toLowerCase());
    }
  }
  return [...out];
}

function tracksOf(state: unknown): any[] {
  const t = (state as any)?.tracks;
  return Array.isArray(t) ? t : [];
}
function clipsOf(track: any): any[] {
  return Array.isArray(track?.clips) ? track.clips : [];
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d);
const ALLOWED_RATES = new Set([44100, 48000, 88200, 96000]);

/**
 * Build the ProjectMix. Clip `src` values come back as either a canonical
 * storage key (`uploads/<uid>/<file>`) or `ai:<id>`; the storage adapter knows
 * how to fetch both. Throws MediaOwnershipError on the first disallowed clip.
 */
function safeEffects(v: unknown, master: boolean) {
  try { return validateEffects(v, master); } catch { throw new MediaOwnershipError("invalid effects"); }
}
function safeAutomation(v: unknown) {
  try { return validateAutomation(v); } catch { throw new MediaOwnershipError("invalid automation"); }
}
function dspFields(t: any, master: boolean) {
  return {
    ...(t?.effects !== undefined ? { effects: safeEffects(t.effects, master) } : {}),
    ...(t?.automation !== undefined ? { automation: safeAutomation(t.automation) } : {}),
  };
}

export function buildProjectMix(state: unknown, policy: MixPolicy): ProjectMix {
  const s = (state ?? {}) as any;
  const tracks: Track[] = [];
  const midiPatterns: MidiPattern[] = [];

  for (const [ti, t] of tracksOf(state).entries()) {
    const clips: Clip[] = [];
    for (const [ci, c] of clipsOf(t).entries()) {
      // Embedded MIDI: the pattern travels inside the project and is synthesised at
      // render time. It needs a well-formed source id and a valid, bounded pattern.
      if (c?.midi !== undefined || (typeof c?.src === "string" && MIDI_SOURCE.test(c.src))) {
        if (typeof c?.src !== "string" || !MIDI_SOURCE.test(c.src) || c.midi === undefined) throw new MediaOwnershipError(String(c?.src ?? ""));
        let pattern: MidiPattern;
        try { pattern = validatePattern(c.midi); } catch { throw new MediaOwnershipError(c.src); }
        midiPatterns.push(pattern);
        const start = typeof c?.startTime === "number" ? c.startTime : typeof c?.startMs === "number" ? c.startMs / 1000 : 0;
        clips.push({
          id: String(c?.id ?? `clip_${ti}_${ci}`),
          src: c.src.toLowerCase(),
          midi: pattern,
          startTime: clamp(num(start, 0), 0, 3600),
          sourceOffsetSec: clamp(num(c?.sourceOffsetSec, 0), 0, 3600),
          ...(typeof c?.durationSec === "number" && Number.isFinite(c.durationSec) && c.durationSec > 0
            ? { durationSec: clamp(c.durationSec, 0.01, 3600) } : {}),
        });
        continue;
      }
      const ref = classifyClipSource(c?.src, policy);
      if (!ref) throw new MediaOwnershipError(String(c?.src ?? ""));
      // `startTime` (seconds) is canonical; the AI generator historically wrote `startMs`.
      const startTime = typeof c?.startTime === "number"
        ? c.startTime
        : typeof c?.startMs === "number" ? c.startMs / 1000 : 0;
      clips.push({
        id: String(c?.id ?? `clip_${ti}_${ci}`),
        src: ref.kind === "ai" ? `ai:${ref.id}` : ref.key,
        startTime: clamp(num(startTime, 0), 0, 3600),
        // Non-destructive trim written by the studio (seconds into the source / length played).
        sourceOffsetSec: clamp(num(c?.sourceOffsetSec, 0), 0, 3600),
        ...(typeof c?.durationSec === "number" && Number.isFinite(c.durationSec) && c.durationSec > 0
          ? { durationSec: clamp(c.durationSec, 0.01, 3600) } : {}),
      });
    }
    // Per-track gain: `gainDb` wins; else convert a linear `volume` (AI tracks) to dB.
    let gainDb = 0;
    if (typeof t?.gainDb === "number" && Number.isFinite(t.gainDb)) gainDb = t.gainDb;
    else if (typeof t?.volume === "number" && t.volume > 0) gainDb = 20 * Math.log10(t.volume);
    tracks.push({
      id: String(t?.id ?? `track_${ti}`),
      gainDb: clamp(gainDb, -60, 24),
      muted: t?.muted === true,
      solo: t?.solo === true,
      pan: clamp(num(t?.pan, 0), -1, 1),
      ...(typeof t?.busId === "string" ? { busId: t.busId } : {}),
      ...dspFields(t, false),
      clips,
    });
  }

  if (!midiBudgetOk(midiPatterns)) throw new MediaOwnershipError("midi budget");
  const rate = num(s.sampleRate, 48000);
  const buses = Array.isArray(s.buses) ? s.buses.slice(0, 32).filter((b: any) => b && typeof b.id === "string").map((b: any) => ({
    id: String(b.id),
    gainDb: clamp(num(b.gainDb, 0), -60, 24),
    muted: b.muted === true,
    ...(typeof b.targetBusId === "string" ? { targetBusId: b.targetBusId } : {}),
    ...dspFields(b, false),
  })) : [];
  return {
    tracks,
    ...(buses.length ? { buses } : {}),
    sampleRate: ALLOWED_RATES.has(rate) ? rate : 48000,
    masterGainDb: clamp(num(s.masterGainDb, 0), -60, 12),
    ...(s.masterEffects !== undefined ? { masterEffects: safeEffects(s.masterEffects, true) } : {}),
    ...(s.masterAutomation !== undefined ? { masterAutomation: safeAutomation(s.masterAutomation) } : {}),
  };
}
