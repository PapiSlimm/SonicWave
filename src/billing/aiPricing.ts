/**
 * What a member pays for a pay-per-use AI service: our provider cost plus 60%
 * (operating cost, card processing and profit). Applies to pay-per-use AI
 * services only; subscription plans and their included songs are unaffected.
 *
 * All amounts are integer micro-dollars. Rounding is always up, so the markup is
 * never less than 60%.
 */
export const AI_MARKUP_PERCENT = 60;
export const MICROS_PER_CENT = 10_000;

export function withMarkup(costMicros: number): number {
  if (!Number.isSafeInteger(costMicros) || costMicros <= 0) throw new Error("Invalid AI cost");
  return Math.ceil((costMicros * (100 + AI_MARKUP_PERCENT)) / 100);
}

/** ACE-Step 1.5 on fal.ai: $0.0003 per second of audio, doubled in the high-quality ("thinking") mode. */
export const ACE_COST_MICROS_PER_SECOND = 300;
export const ACE_MIN_SECONDS = 10;
export const ACE_MAX_SECONDS = 240;

export function acePrice(seconds: number, highQuality: boolean): { costMicros: number; priceMicros: number } {
  if (!Number.isInteger(seconds) || seconds < ACE_MIN_SECONDS || seconds > ACE_MAX_SECONDS) throw new Error("Invalid song length");
  const costMicros = seconds * ACE_COST_MICROS_PER_SECOND * (highQuality ? 2 : 1);
  return { costMicros, priceMicros: withMarkup(costMicros) };
}

/**
 * Prepaid credit packs in cents. Songs cost a few cents, less than a card charge's own fee, so they draw on credit.
 * Shown in this order, the first one highlighted: the fixed part of the card fee weighs least on the larger packs.
 */
export const CREDIT_PACKS_CENTS: readonly number[] = [1000, 2500, 500];
