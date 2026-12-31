# L104.0 — effects and automation on buses
- A bus can now carry the full rack (EQ, compressor, delay, reverb, limiter) and volume / delay / reverb automation, so one compressor can glue a whole drum group.
- State: `buses[].effects?`, `buses[].automation?` (same format and limits as a track). Absent = unchanged, so existing projects sound the same.
- Order: tracks -> bus sum -> bus rack -> bus fader -> parent bus or master.
- Browser: such a bus is one AudioWorklet (`busGraph` in `studio/engine.js`). Cloud render: one running sum per processed bus, leaves first (`stageRoutes` in `studio/routing.js`, `src/audio/dspRender.ts`).
- UI: buses are strips in the mixer (FX, fader, mute), "Bus effects" in the Inspector, and buses appear in the Channel list of the effects and automation windows.
- Limits: 8 unmuted buses with a rack per project, inside the existing 16 active tracks / 180 s / 50M frame render budget.
- Tests: cloud render against a bus-by-bus reference (nested buses, compressor, reverb, automation, mute), worklet wiring, save, backup, limits, browser export.
- Rollback: older versions drop bus racks when a project is saved, so revert only if needed.
- Not included: pan on a bus, sidechain, sends.
