import type { FastifyReply, FastifyRequest } from "fastify";
import { getClientIp } from "./ipAcl";

export interface RateLimitOptions {
  scope: string;
  max: number;
  windowMs: number;
  message?: string;
  alwaysEnforce?: boolean;
}

interface BucketEntry {
  timestamps: number[];
  expiresAt: number;
}

const buckets = new Map<string, BucketEntry>();
let lastSweepAt = 0;

function sweepExpired(now: number): void {
  if (now - lastSweepAt < 60_000) return;
  lastSweepAt = now;
  for (const [key, entry] of buckets.entries()) {
    if (entry.expiresAt <= now) {
      buckets.delete(key);
    }
  }
}

export function resetRateLimiterState(): void {
  buckets.clear();
  lastSweepAt = 0;
}

export function createRateLimiter(options: RateLimitOptions) {
  const {
    scope,
    max,
    windowMs,
    message = "请求过于频繁，请稍后再试",
    alwaysEnforce = false,
  } = options;

  return async function rateLimitHook(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    if (
      !alwaysEnforce &&
      process.env.NODE_ENV === "test" &&
      process.env.ENFORCE_RATE_LIMIT_IN_TEST !== "true"
    ) {
      return;
    }

    const now = Date.now();
    sweepExpired(now);

    const ip = getClientIp(request) || "unknown";
    const key = `${scope}:${ip}`;
    const windowStart = now - windowMs;

    let entry = buckets.get(key);
    if (!entry) {
      entry = { timestamps: [], expiresAt: now + windowMs };
      buckets.set(key, entry);
    }

    entry.timestamps = entry.timestamps.filter((ts) => ts > windowStart);
    if (entry.timestamps.length >= max) {
      const oldestInWindow = entry.timestamps[0] ?? now;
      const retryAfterSec = Math.max(
        1,
        Math.ceil((oldestInWindow + windowMs - now) / 1000),
      );
      reply.header("Retry-After", String(retryAfterSec));
      return reply.code(429).send({ error: message });
    }

    entry.timestamps.push(now);
    entry.expiresAt = now + windowMs;
  };
}
