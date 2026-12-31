# L103.0 — ACE-Step pay-per-song AI music
- Price to the member = provider cost + 60% (`src/billing/aiPricing.ts`, `AI_MARKUP_PERCENT`). ACE-Step costs $0.0003 per second (fal.ai, 31 Dec 2026), so a 3-minute song costs us 5.4c and the member 8.64c. Higher quality doubles both. Plans and included MiniMax songs are unchanged.
- Paid from prepaid credit ($10 highlighted, then $25, then $5, through Stripe Checkout; larger packs lose less to the card fee) because a card fee on a single song would exceed its price. Stripe's own fee on a pack comes out of the 60%.
- `migrations/012_ai_credits.sql`: append-only ledger in integer micro-dollars; cost and price stored on each generation. Additive only.
- Safety: price confirmed before charging; per-user lock (no overspend in parallel); full refund on failure; abandoned holds refunded after 20 minutes; duplicate Stripe events credited once; Stripe refunds take the credit back; key stays on the server; only fal hosts are followed; audio is re-encoded and verified before it is stored.
- Off until `FAL_KEY` is set on the service. Until then the studio looks as before and no credit is sold.
- To switch on: set `FAL_KEY`; in Stripe, the webhook endpoint must send `checkout.session.completed`, `checkout.session.async_payment_succeeded` and `charge.refunded`.
- If fal.ai changes its price, update `ACE_COST_MICROS_PER_SECOND`. The markup follows.
- Not verified: a real fal.ai song and a real Stripe payment (tests use local stand-ins).
Tests: `tests/ai-credits.test.ts`. Rollback: revert the code but keep migration 012 in the release, since the runner refuses to start if an applied migration file is missing.

## Stripe connection (31 Dec 2026)
- Finding: the live Stripe account had no webhook endpoint for SonicWave, so a paid plan would never have been switched on. No purchases existed.
- Fix: endpoint `we_1UsskxFsYwBnWZ3tm8CyzQsh` -> `https://api.v12sonicwave.com/api/webhooks/stripe` (checkout completed / async succeeded, subscription created / updated / deleted, charge refunded); `STRIPE_WEBHOOK_SECRET` replaced on Render.
- The Stripe account is shared by every V12 app, so SonicWave now ignores events tagged for another app, and untagged checkouts. Before this it could have linked another app's customer to a SonicWave plan.
- Not verified yet: a real payment arriving end to end.
