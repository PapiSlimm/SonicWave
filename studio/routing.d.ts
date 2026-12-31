export const MASTER: "master";
export const MAX_BUSES: number;
export const MAX_BUS_DEPTH: number;
export function isBusId(value: unknown): boolean;
export function wouldCreateCycle(buses: { id: string; targetBusId?: string }[], busId: string, targetId: string): boolean;
export function validateRouting(
  buses: { id: string; targetBusId?: string | null }[],
  tracks?: { id?: string; busId?: string }[],
): { order: string[]; depth: number };
export function busPathGains(
  buses?: { id: string; gainDb?: number; muted?: boolean; targetBusId?: string }[],
  tracks?: { id?: string; busId?: string }[],
): (busId?: string) => number;
export function panGains(pan: number, law?: "balance" | "constant-power"): { left: number; right: number };
