# L102.6 — buses work with effects and automation
Before: a session could hold buses or effects/automation, not both. The editor still accepted the effect, then playback and export refused to run.
Now: they combine. Order per track: clips -> effects/automation -> fader/pan -> bus chain -> master effects -> output.
- Browser playback and export: `studio/engine.js` uses one shared bus stage for the plain and the effects graph.
- Cloud render: `src/audio/dspRender.ts` applies `busPathGains()` (`studio/routing.js`) to each processed track. Buses are pure gain, so this equals summing bus by bus.
- Server save, backup and restore accept the combination. Loop, unknown-bus and depth checks still apply.
- UI: "Add bus" is no longer blocked when effects are on.
Also fixed: phone header overflow (the layout picker, which only applies from 851 px, is hidden below that), patch bay running past its dialog, return-to-start icon wrapping, stale footer version.
Tests: worklet graph wiring, path gains, cloud render vs a bus-by-bus reference mix with effects + automation + mastering, save and backup acceptance, Chromium export with buses + effects.
Not included: effects or pan on a bus itself. Existing DSP limits (16 active tracks, 180 s) still apply when effects are on.
Rollback: revert the commit. Older versions refuse to play or save sessions that use both.
