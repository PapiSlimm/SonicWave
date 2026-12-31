# L102.0 — DAW PDF traceability + red-team status

Source: `SONICWAVE_DAW.pdf` (198 pp, AI-chat transcript; contains no "approved" markers, so every proposal in it was traced).
Method: OODA — Observe (read PDF + live `studio/` + server), Orient (red-team, fuzz), Decide (scope below), Act (code + tests).
Baseline 155/155 tests; after L102.0 174/174.

## Red-team status board

| ID | Sev | Finding | Status | Evidence |
|----|-----|---------|--------|----------|
| RT-1 | Med | Client `normalize()` weaker than server schema: clip end up to 7200 s, 64x128 clips, duplicate track/clip ids, non-object entries | FIXED | `studio/model.js`; `tests/studio-redteam.test.mjs` (4 tests) |
| RT-2 | Low | `moveClip`/`splitClip`/`quantize` accepted NaN/Infinity, writing non-finite `startTime` | FIXED | same file (1 test) |
| RT-3 | Low | `schedulePlan` could emit non-finite `when/offset/duration` (would throw in `AudioBufferSourceNode.start`) | FIXED | same file (1 test) |
| RT-4 | Med (perf/accuracy) | `drawWave` sampled ≤30 points per pixel column, channel 0 only, rescanned raw audio on every redraw: transients missed | FIXED | new `studio/peaks.js` pyramid; `tests/studio-peaks.test.mjs` (8 tests) |
| RT-5 | Info | Linear pan law (client = worklet = ffmpeg render). Constant-power would change every saved mix | OPEN by design | `panGains()` offers both laws; switch needs a project-version flag on client + server together |
| RT-6 | Info | DSP engine: NaN/Infinity input does not latch, master ceiling holds at 50x input, denormal tail cost 0.009 ms/block | PASS | fuzz harness (not committed) |
| RT-7 | Info | CSP `script-src 'self'`, no `innerHTML` in `app.js`, media served `application/octet-stream`, ffmpeg protocol/format whitelists | PASS | code review |

## PDF traceability matrix

Legend: DONE = already in production · NEW = delivered in L102.0 · FOUNDATION = tested core, not yet wired to UI/schema · NOT STARTED · DECLINED (reason).

| PDF item | State | Notes |
|----------|-------|-------|
| Hybrid timeline / clip matrix | DONE | multi-track clip timeline, split/trim/duplicate, snap |
| Waveform mipmap tiers 64/512/4096/32768 | NEW | `studio/peaks.js`, wired into `drawWave`, both channels, exact min/max |
| Zero allocation on audio thread | DONE | DSP runs in AudioWorklet over preallocated buffers; denormal flush verified |
| Constant-power pan | FOUNDATION | `routing.js panGains(...,'constant-power')`; not default (RT-5) |
| DAG routing + cycle prevention | NEW (L102.2) | `studio/routing.js` core, now wired end to end: client model, Web Audio graph, ffmpeg render, server zod, backup validation, Inspector UI |
| Topological bus summing | NEW (L102.2) for non-effect projects | Web Audio gain graph + ffmpeg `amix` per bus, leaves first. NOT in the effects/automation (worklet) path: buses + effects are refused with a clear message |
| Node-based patcher UI (`SonicMixerPatcher`) | DONE (L102.4) | Patch bay dialog (`studio/patcher.js`): tracks → buses → master as an SVG node canvas, drag port-to-port, click a cable to unplug; loop and depth rules enforced by the model. List editor kept as the keyboard path. Layout is derived (positions not saved) |
| Floating inspector / HUD / adaptive workspaces | DONE (L102.5) | Layout picker in the header: Arrange, Mix (tall mixer), Focus (timeline only), Floating inspector (draggable, kept on screen). Per-browser only (one localStorage key); bad storage falls back to Arrange; no project or server change |
| CRDT collaboration (Yjs, Redis, row-lock merge) | DONE | `docStore.ts`, Socket.IO redis adapter |
| Instant Studio demo / local workspace | DONE | demo project + IndexedDB local workspace |
| Cloud storage (R2) | DONE | S3-compatible env names, R2 verified in `/health/ready` |
| Direct-to-R2 presigned upload + SHA-256 dedupe | BLOCKED (your step) | needs a CORS rule on the R2 bucket in Cloudflare; uploads keep going through the server until then |
| OPFS cache | NEW (L102.1) | `studio/opfs-cache.js`: per-account namespace, hashed names, LRU 512 MB cap, cleared at sign-out, any failure = miss; wired into cloud audio load + backup export; `tests/studio-opfs-cache.test.mjs` (8 tests) |
| SharedArrayBuffer telemetry | BLOCKED (your call) | needs COOP/COEP headers, which change how cross-origin pop-ups and embeds behave site-wide; current meters work over `postMessage` |
| WebGL/WebGPU timeline renderer | NOT BUILT | the canvas timeline now draws from the peak pyramid and projects are capped at 128 clips; build it when a profile shows a redraw problem |
| Rust/WASM channel strip | DECLINED for now | JS worklet DSP is verified and fast (0.009 ms/block tail); new toolchain, no measured need |
| React/Zustand rewrite | DECLINED | rewrite risk with no user-visible gain; vanilla ES modules pass CSP |
| Marketplace ledger (integer cents, double entry) | BLOCKED (your go) | money code; no payment work without your go (`money.ts` already integer-cents) |
| Stem separation (htdemucs / FastAPI) | DECLINED for now | new service + GPU cost; budget rule |
| AI music generation | DONE | provider + queue |
| LUFS / quality meter | DONE | `quality.js` + worker |
| MIDI synth / piano roll | DONE (synth), piano roll UI partial | `synth.js` |
| Transcode worker | DONE | BullMQ render/transcode queue + ffmpeg |
| WebMIDI keyboard input | NEW (L102.3) | `studio/webmidi.js`; live monitor + quantised recording in the pattern editor; not tested with physical hardware |
| Analytics dashboard | DONE (L102.5) | Project stats dialog (`studio/stats.js`): counts, length/bars, busiest moment, per-track peak after gain, clipping-risk hints, WAV size estimate; read-only, computed on this device |
| Plugin SDK | DECLINED for now | third-party code in the page or worklet conflicts with `script-src 'self'`; needs a security design first |
| Spatial audio (HRTF) | DECLINED for now | the ffmpeg export cannot reproduce HRTF, so what you hear would differ from what you export |
| WebCodecs video | NOT BUILT | a video track type touches schema, storage and render: its own milestone |

## Verified locally
- `npm run check:studio` OK · full suite 174/174 after L102.0 (19 new), 182/182 after L102.1 (8 more).
- Not verified here: browser rendering of the new waveform (no browser in the test container) — open `/studio` after deploy and scroll a long clip.

## Deploy note
Static files only (`studio/`); no server code, schema, env or header changes. Rollback = revert the commit.
