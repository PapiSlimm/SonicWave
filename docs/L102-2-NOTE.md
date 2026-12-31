# L102.2 — mix buses (schema v2, optional)
State: `buses:[{id,name,gainDb,muted,targetBusId?}]` (max 32, depth <= 8, acyclic) and `track.busId?`. Absent = master, so every existing project is unchanged.
Wired: client normalize + edit helpers (`studio/model.js`), Web Audio graph (`engine.js`), ffmpeg render (`renderCommand.ts`, `projectMix.ts`), server schema (`studioState.ts`: `invalid_routing`, `buses_dsp_unsupported`), backup validation, Inspector UI.
Parity test: real ffmpeg render of bus gain/chain/mute matches the Web Audio gain graph (`tests/studio-buses.test.ts`, `tests/studio-engine-buses.test.mjs`).
Known limit (removed in L102.6): buses cannot be combined with effects/automation (that path renders through the worklet / StereoDSP and has no bus stage). Both client and server refuse the combination instead of rendering something different from playback.
Bus pan and per-bus effects are not included.
Tests: 192/192, `tsc` clean, esbuild build OK, browser smoke (waveforms drawn, bus editor works, loop targets hidden, no console errors).
