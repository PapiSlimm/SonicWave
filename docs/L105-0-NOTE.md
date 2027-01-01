# L105.0 — Convert audio to MIDI
- Select an audio clip, then Inspector -> "Convert to MIDI". Adds a new editable MIDI track in time with the clip, in blocks of up to 4 bars. No server cost: it runs in the member's own browser and the audio is never uploaded.
- Engine: Spotify Basic Pitch 1.0.1 (Apache 2.0, commercial use allowed). It replaces the Muscriptor idea, whose model is licensed for non-commercial use only.
- Files: `studio/transcribe.js`, `studio/vendor/basic-pitch/` (worker about 208 KB gzipped, model 0.9 MB, loaded only on first use, with LICENSE and NOTICE). Rebuild with `scripts/build-basic-pitch.mjs`.
- Speed: uses the graphics chip when there is a real one, otherwise the processor (about 1.4 seconds of work per second of audio on a small 2-core machine). A stalled graphics driver falls back by itself after 25 s.
- Limits: clips up to 120 s, and the project's MIDI limits (512 notes, 300 s). When full, the quietest notes are left out and the count is shown. Notes snap to 1/16. Best on one instrument or voice; not for drums or full mixes.
- Tests: conversion rules, limits, fallback, cancel, licence files, no `eval` under the studio CSP, and a Chromium run on a known melody and chord (11 of 11 notes right, 1 extra).
- Not verified: speed on a real graphics chip, Safari and Firefox, real recordings.
- Also fixed: missing page icon (404 on every studio load); MIDI clips were tagged "Audio clip" in the Inspector.
