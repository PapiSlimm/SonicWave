# SonicWave physical audio acceptance protocol

Not executed yet. Synthetic benchmarks (`npm run bench:dsp`, `npm run bench:dsp:compare`) measure offline CPU time per 128-frame block only; they do not measure sound-device latency or underruns.

1. Record the target: OS, browser, driver, audio interface, hardware sample rate and buffer size, SonicWave version (`/health/release`).
2. Round-trip latency: play a click through the interface and record it back with a safe line-level or interface loopback. Measure the sample offset of the captured click against the source. Browser-reported base/output latency is not the round-trip value. Repeat at least 5 takes and report mean and spread.
3. Load: use 1, 4, 8 and 16-track projects with all effects and automation, with normal UI interaction and your usual background apps. Start at low volume to protect hearing and speakers.
4. Stability: play for an agreed interval (for example 30 minutes). Count audible gaps and any driver-reported underruns. Watch CPU and memory. Exercise play, stop, seek, mute, solo, export and reload.
5. Agree pass/fail thresholds per device before testing, and record results next to the exact build.
