import { eq } from "drizzle-orm";
import { db } from "../db";
import { users } from "../db/schema";

export interface CachedUserAuthRow {
  id: string;
  username: string;
  role: string;
  status: string;
  passwordHash: string;
}

interface CacheEntry {
  user: CachedUserAuthRow | null;
  expiresAt: number;
}

const DEFAULT_TTL_MS = 3_000;
const MAX_CACHE_ENTRIES = 2_000;
const userCache = new Map<string, CacheEntry>();

function isCacheEnabled(): boolean {
  if (
    process.env.NODE_ENV === "test" &&
    process.env.ENABLE_USER_AUTH_CACHE_IN_TEST !== "true"
  ) {
    return false;
  }
  return true;
}

export function invalidateUserAuthCache(userId?: string): void {
  if (!userId) {
    userCache.clear();
    return;
  }
  userCache.delete(userId);
}

export async function getCachedUserAuth(
  userId: string,
): Promise<CachedUserAuthRow | null> {
  if (!userId) return null;

  const useCache = isCacheEnabled();
  const now = Date.now();
  if (useCache) {
    const cached = userCache.get(userId);
    if (cached && cached.expiresAt > now) {
      return cached.user;
    }
  }

  const rows = await db
    .select({
      id: users.id,
      username: users.username,
      role: users.role,
      status: users.status,
      passwordHash: users.passwordHash,
    })
    .from(users)
    .where(eq(users.id, userId));

  const found: CachedUserAuthRow | null = rows.length > 0 ? rows[0] : null;

  if (useCache) {
    if (userCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = userCache.keys().next().value;
      if (oldestKey) userCache.delete(oldestKey);
    }
    userCache.set(userId, {
      user: found,
      expiresAt: now + DEFAULT_TTL_MS,
    });
  }

  return found;
}
