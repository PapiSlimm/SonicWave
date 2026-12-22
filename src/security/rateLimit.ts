/**
 * Fixed-window rate limiter (L100.1, P1: "missing rate limiting").
 *
 * Counters live in Redis so the limit holds across instances. The store is an
 * interface so the logic is unit-tested without Redis.
 *
 * Failure policy: if the store is unreachable the request is ALLOWED and the
 * error is logged (an outage of the limiter must not become an outage of login).
 */
import type { Request, Response, NextFunction, RequestHandler } from "express";

export interface RateStore {
  /** Increment the counter for `key`; the window starts on the first hit. */
  hit(key: string, windowSec: number): Promise<{ count: number; ttlSec: number }>;
}

export interface RateLimitOptions {
  /** Short name, used in the Redis key and log lines. */
  name: string;
  windowSec: number;
  max: number;
  /** Extra key material (e.g. the account being attacked). */
  key?: (req: Request) => string;
  /** Include the client IP in the key (default true). Set false to throttle a key across ALL IPs. */
  perIp?: boolean;
}

export interface RateLogger {
  warn: (o: Record<string, unknown>, m?: string) => void;
}

export function rateLimit(store: RateStore, opts: RateLimitOptions, log?: RateLogger): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    const extra = opts.key?.(req) ?? "";
    const ip = opts.perIp === false && extra ? "" : (req.ip ?? "unknown");
    const who = `${ip}${ip && extra ? "|" : ""}${extra}`;
    const key = `rl:${opts.name}:${who}`;
    try {
      const { count, ttlSec } = await store.hit(key, opts.windowSec);
      res.setHeader("RateLimit-Limit", String(opts.max));
      res.setHeader("RateLimit-Remaining", String(Math.max(0, opts.max - count)));
      if (count > opts.max) {
        const retry = Math.max(1, ttlSec);
        res.setHeader("Retry-After", String(retry));
        res.status(429).json({ error: "rate_limited", retryAfterSec: retry });
        return;
      }
    } catch (err: any) {
      log?.warn({ err: err?.message, limiter: opts.name }, "rate limiter store error — allowing request");
    }
    next();
  };
}

/** Redis-backed store (ioredis). INCR + TTL in one round trip; sets the expiry on first hit. */
export function redisRateStore(redis: {
  multi(): { incr(k: string): any; ttl(k: string): any; exec(): Promise<Array<[Error | null, unknown]> | null> };
  expire(k: string, s: number): Promise<unknown>;
}): RateStore {
  return {
    async hit(key, windowSec) {
      const res = await redis.multi().incr(key).ttl(key).exec();
      const count = Number(res?.[0]?.[1] ?? 0);
      let ttl = Number(res?.[1]?.[1] ?? -1);
      if (ttl < 0) {
        // First hit, or a key that lost its expiry: (re)arm the window.
        await redis.expire(key, windowSec);
        ttl = windowSec;
      }
      return { count, ttlSec: ttl };
    },
  };
}

/** In-memory store for tests and single-process dev. */
export function memoryRateStore(now: () => number = Date.now): RateStore {
  const m = new Map<string, { count: number; resetAt: number }>();
  return {
    async hit(key, windowSec) {
      const t = now();
      let e = m.get(key);
      if (!e || e.resetAt <= t) {
        e = { count: 0, resetAt: t + windowSec * 1000 };
        m.set(key, e);
      }
      e.count += 1;
      return { count: e.count, ttlSec: Math.ceil((e.resetAt - t) / 1000) };
    },
  };
}
