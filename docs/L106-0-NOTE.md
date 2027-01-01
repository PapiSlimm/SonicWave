# L106.0 — security
- A password reset now ends every earlier sign-in, including open live-editing connections. Before, a stolen sign-in kept working for up to 7 days. Migration 013 adds `users.session_version`; existing sign-ins stay valid until a reset.
- Removed `GET /api/ecosystem/feed/inbox`: it returned stored messages from other V12 apps to anyone, with no sign-in.
- Browser protections (HTTPS only, no framing, no type guessing, strict content policy) on every API answer.
- The container no longer runs as root. It can write only to `/app/data` and the temp folder.
- Daily upload ceiling per address (300 files), on top of the per-minute one.
- New GitHub checks: dependency audit, leaked-key scan of the full history, and code scanning; on each change and weekly.
- If the database is unreachable, a sign-in check answers 503 (retry) instead of 401 (signed out).
- Not covered: two-step sign-in, a per-member storage quota, an outside penetration test.
- Rollback: safe. Older versions ignore the new column.
