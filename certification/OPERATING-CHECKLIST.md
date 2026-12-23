# L101.0 — owner-operated release certification

**This is a candidate, not a certification certificate.** The offline reviewer checks a release-bound evidence manifest, artifact hashes, selected diagnostic math, approved limits and declarations. A complete result is `evidence-complete-review-required`, never an approval to deploy. It does not authenticate people, prove the physical origin of a file, verify the contents of arbitrary human-review attachments, or establish a remote image digest from a local build fingerprint.

## Before measuring

Keep the evidence in a private directory outside source control. Do not include passwords, tokens, private audio, personal identifiers, raw microphone captures or customer records. Use a separate staging environment and disposable test accounts if testing outside localhost. Do not make paid provider calls without explicit cost and credential approval.

1. Unpack the release, install Node 22+ and run `npm ci`.
2. Retain the shipped server bundle (or rebuild and intentionally regenerate the manifest after a build change). Verify `npm run typecheck`, `npm run check:studio`, `npm test`, `npm run build` and installed Chromium browser tests. Use disposable DB/queue/storage for integration; local runs without configured integrations are not a substitute for native acceptance.
3. Open `certification/manifest.blank.json` or generate a fresh template using `node scripts/certification-review.mjs --init`. Save it as `manifest.json` in a private evidence folder, not inside the source tree. On PowerShell use:
   ```powershell
   New-Item -ItemType Directory -Force .\sw-private-evidence
   node scripts/certification-review.mjs --init | Set-Content -Encoding utf8 .\sw-private-evidence\manifest.json
   ```
   Use UTF-8. On macOS/Linux redirect with `> /path/to/private-evidence/manifest.json`. Files referenced by the manifest must live beside it, with simple filenames; no nested paths or symlinks.
4. Enter the actual approver, ISO UTC approval date, exact separate HTTPS staging origin (no trailing slash), and target device configuration records. This plan requires at least one Windows and one macOS configuration; add further browser/interface/sample-rate combinations as needed. Device IDs must be unique. Approve numerical limits **before** collecting evidence: median latency, within-run marker spread (0–10 ms), between-run median spread, maximum absolute placement error, minimum playback minutes **per workload** (1–240), allowed device-measured underruns. Do not weaken limits merely to pass.

## A. Physical device and recording acceptance

Open `/studio/` on localhost or HTTPS using the exact L101.0 version. For a local credential-free studio, run `python -m http.server 8090` from the repository root and open `http://localhost:8090/studio/`. Cloud actions do not work on the static server.

- Record OS version, browser version, driver version, interface model, sample rate, buffer configuration and the actual measurement path. No serial numbers or device identifiers are required.
- Use a documented interface loopback function or safe acoustic path. Start at a low output volume; disable direct monitoring and avoid feedback. Never connect amplified outputs to input ports. If unsure of the interface's safe configuration, use an acoustic path at low volume.
- Stop playback, choose Audio setup → Loopback latency, select the intended input/path, confirm consent, run the test, and download the metrics-only JSON. Repeat three times after allowing each run to finish. Use distinct filenames. Do not edit or synthesize diagnostics. If input processing remains active, clipping occurs, a marker is missing or the result is partial/unreliable, record the failure and investigate rather than overriding evidence.
- Independently measure placement error by recording known repeated references and comparing the recorded clip's timeline alignment with a reference in at least three takes. Retain a sanitized measurement table describing how the reference and sample alignment were established. The loopback number is not itself placement error or a recommended compensation value; verify placement before adjusting compensation. Record the maximum absolute error across takes.
- For each 1-, 4-, 8- and 16-track workload, exercise all applicable effects and automation, seek, play/stop, mute/solo, reload and export; use representative project lengths, a documented background/UI workload and the agreed duration. Record actual device/driver underrun instrumentation and its count, not just meter samples. If a device cannot report real underruns, document the limitation and leave the gate blocked. Retain sanitized logs (no microphone recordings). Also inspect audible behavior, CPU/memory and thermal stability.
- A reviewer must review the matching real device, diagnostic, placement and workload evidence. Record declared reviewer, reviewed time, method and result. The offline tool does not authenticate the reviewer.

For each actual configuration add a record under `hardware` in the manifest. The JSON keys below describe the required shape; placeholders are illustrative, not a passing record. Use real values, distinct filenames, and SHA-256 hashes in lowercase.

```json
{
  "id": "windows-primary",
  "physicalDevice": null,
  "path": "acoustic-path",
  "sampleRate": null,
  "result": null,
  "reviewer": "",
  "method": "",
  "reviewedAt": "",
  "diagnostics": [
    {"file": "windows-loop-1.json", "sha256": ""},
    {"file": "windows-loop-2.json", "sha256": ""},
    {"file": "windows-loop-3.json", "sha256": ""}
  ],
  "placement": {
    "takeCount": null,
    "maxAbsoluteErrorMs": null,
    "artifact": {"file": "windows-placement.txt", "sha256": ""}
  },
  "playback": [
    {"tracks": 1, "minutes": null, "underruns": null, "deviceInstrumented": null, "instrumentation": "", "artifact": {"file": "windows-play-1.txt", "sha256": ""}},
    {"tracks": 4, "minutes": null, "underruns": null, "deviceInstrumented": null, "instrumentation": "", "artifact": {"file": "windows-play-4.txt", "sha256": ""}},
    {"tracks": 8, "minutes": null, "underruns": null, "deviceInstrumented": null, "instrumentation": "", "artifact": {"file": "windows-play-8.txt", "sha256": ""}},
    {"tracks": 16, "minutes": null, "underruns": null, "deviceInstrumented": null, "instrumentation": "", "artifact": {"file": "windows-play-16.txt", "sha256": ""}}
  ]
}
```

The manifest's `physicalDevice` and `deviceInstrumented` may be true only when real tests were performed; results may be `pass` only after the real evidence has been reviewed against approved limits.

## B. Exact authorized staging origin

Use only your approved, separate HTTPS SonicWave staging origin. The collector makes six bounded read-only GET/HEAD requests; checks the SonicWave release ID/version, migration digest, four dependencies, health, untrusted/anonymous access denial and studio headers. It does not create users, access paid providers, provision services, or initiate payments. It rejects an absent approval token, loopback targets for staging, credentials in URLs, routes and redirects.

PowerShell (replace the example, never use it literally):
```powershell
$env:SONICWAVE_PROBE_URL = 'https://your-approved-sonicwave-staging.example'
$env:SONICWAVE_PROBE_CONFIRM = 'authorized-staging-readonly'
node scripts/certification-staging.mjs | Set-Content -Encoding utf8 .\sw-private-evidence\staging-probe.json
if ($LASTEXITCODE -ne 0) { throw 'Staging probe failed; do not use the output as evidence' }
Remove-Item Env:SONICWAVE_PROBE_URL, Env:SONICWAVE_PROBE_CONFIRM
```

macOS/Linux:
```sh
SONICWAVE_PROBE_URL=https://your-approved-sonicwave-staging.example \
SONICWAVE_PROBE_CONFIRM=authorized-staging-readonly \
node scripts/certification-staging.mjs > /path/to/private-evidence/staging-probe.json
```

Check the exit status (nonzero is a failure), record the SHA-256, and set the manifest `staging` field to the file reference. The returned fingerprint includes the **local candidate** bundle's SHA-256; separately verify the actual deployed image digest and rollout provenance. A successful health probe does not certify that image or prove infrastructure security.

## C. Human-reviewed supporting evidence

For each manual gate add a real reviewer record, e.g. `{"result":"pass","reviewer":"Actual reviewer","method":"Specific actual validation method","reviewedAt":"ISO UTC actual time","artifact":{"file":"evidence.txt","sha256":"actual lowercase SHA-256"}}`. No placeholder record is acceptable as actual evidence.

| Gate key | Human reviewer must verify |
|---|---|
| hosted-ci-and-container | Actual hosted CI output, real Docker/MinIO acceptance, image provenance and digest for the candidate |
| managed-restore-rollback | Isolated managed backup/PITR, hashed storage reconciliation, queue/receipt correctness, measured RPO/RTO, tested image rollback, exact environment |
| stripe-test-contract | Approved Stripe test-mode events, actual delivered webhooks, replay/out-of-order/failure/cancellation results and entitlement reconciliation |
| minimax-test-contract | Approved test credentials and cost cap, actual contract, quota, timeouts/failures and privacy controls |
| independent-security-review | Actual reviewer findings, resolved critical/high issues or owner-approved documented exceptions, incident response, alerts and rollback |

Use reviewer-visible evidence files. No reviewer is authenticated by this offline tool.

## D. Integrity review and owner decision

Compute SHA-256 from the exact bytes of each evidence artifact. For Windows PowerShell:
```powershell
(Get-FileHash .\sw-private-evidence\windows-loop-1.json -Algorithm SHA256).Hash.ToLowerInvariant()
node scripts/certification-review.mjs .\sw-private-evidence\manifest.json
```
macOS/Linux: use `shasum -a 256` or `sha256sum`, then `node scripts/certification-review.mjs /path/to/private-evidence/manifest.json`.

Every reference must have a distinct, nonempty, bounded file (32 MiB maximum; JSON capped at 1 MiB). UTF-8 JSON with or without BOM is supported. The verifier rejects mismatched versions/fingerprints/origins, invalid metrics, duplicate bytes or filenames, report reuse, stale/future reports relative to policy approval, review before diagnostic capture, symlinks and traversal. It recomputes marker and repeat statistics against approved limits. It reads local files only and never uploads evidence.

Exit 2 = blocked or incomplete. Exit 1 = malformed/unreadable input or execution error. Exit 0 = evidence-consistent, **human review still required**, not approved. The output always includes `productionApproved: false`. Inspect and authenticate all original evidence before deciding. Obtain explicit owner approval for actual production cutover separately.
