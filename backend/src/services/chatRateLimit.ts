/**
 * D1-backed chat rate limiting.
 *
 * Protects the shared OpenRouter free-tier quota (20 requests/minute and
 * 50 requests/day across all `:free` models for accounts without purchased
 * credits) with stricter application-level limits:
 *   - 5 requests per authenticated user per UTC day
 *   - 40 requests across the whole application per UTC day
 *   - 10 requests globally per minute
 *
 * Counters live in the `chat_rate_limits` table (migration
 * 0040_create_chat_rate_limits.sql), following the existing login_attempts
 * pattern. Each reservation is performed with a conditional upsert:
 *
 *   INSERT ... ON CONFLICT(scope_key) DO UPDATE SET count = count + 1
 *   WHERE chat_rate_limits.count < ?
 *   RETURNING count
 *
 * SQLite/D1 executes each statement atomically, so concurrent requests can
 * never push a counter past its limit: when the limit is reached the
 * upsert updates nothing and RETURNING yields no row.
 */

export const CHAT_USER_DAILY_LIMIT = 5;
export const CHAT_GLOBAL_DAILY_LIMIT = 40;
export const CHAT_GLOBAL_MINUTE_LIMIT = 10;

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const RETENTION_MS = 48 * 60 * 60 * 1000;

export type ChatRateLimitScope = "user_day" | "global_day" | "global_minute";

export interface ChatRateLimitScopeState {
  limit: number;
  /** Requests remaining in the current window after this reservation. */
  remaining: number;
  /** Epoch ms at which the current window resets (start of the next window). */
  resetAt: number;
}

export interface ChatRateLimitReservation {
  allowed: true;
  user: ChatRateLimitScopeState;
  globalDay: ChatRateLimitScopeState;
  globalMinute: ChatRateLimitScopeState;
}

export interface ChatRateLimitDenial {
  allowed: false;
  scope: ChatRateLimitScope;
  limit: number;
  /** Epoch ms at which the current window resets (start of the next window). */
  resetAt: number;
  retryAfterSeconds: number;
}

export type ChatRateLimitResult = ChatRateLimitReservation | ChatRateLimitDenial;

interface ScopeWindow {
  scope: ChatRateLimitScope;
  key: string;
  limit: number;
  windowStart: number;
  resetAt: number;
}

function denial(scope: ScopeWindow, nowMs: number): ChatRateLimitDenial {
  return {
    allowed: false,
    scope: scope.scope,
    limit: scope.limit,
    resetAt: scope.resetAt,
    retryAfterSeconds: Math.max(1, Math.ceil((scope.resetAt - nowMs) / 1000)),
  };
}

async function reserveScope(
  db: D1Database,
  scope: ScopeWindow,
): Promise<number | null> {
  const row = await db
    .prepare(
      `INSERT INTO chat_rate_limits (scope_key, count, window_start)
       VALUES (?, 1, ?)
       ON CONFLICT(scope_key) DO UPDATE SET count = count + 1
       WHERE chat_rate_limits.count < ?
       RETURNING count`,
    )
    .bind(scope.key, scope.windowStart, scope.limit)
    .first<{ count: number }>();
  return row ? row.count : null;
}

async function releaseScope(db: D1Database, scope: ScopeWindow): Promise<void> {
  await db
    .prepare(
      "UPDATE chat_rate_limits SET count = count - 1 WHERE scope_key = ? AND count > 0",
    )
    .bind(scope.key)
    .run();
}

/**
 * Atomically reserve one chat request against all three limits.
 *
 * Checks run most-specific first (user daily, then global daily, then global
 * per-minute). A cheap read pre-check produces deterministic denials in the
 * common sequential case; the conditional upserts are the authoritative
 * guard under concurrency.
 *
 * Throws on database errors so the caller can fail closed and protect the
 * shared upstream quota.
 */
export async function reserveChatRequest(
  db: D1Database,
  userId: string,
  nowMs: number = Date.now(),
): Promise<ChatRateLimitResult> {
  const dayStart = Math.floor(nowMs / DAY_MS) * DAY_MS;
  const minuteStart = Math.floor(nowMs / MINUTE_MS) * MINUTE_MS;

  const scopes: ScopeWindow[] = [
    {
      scope: "user_day",
      key: `user:${userId}:${dayStart}`,
      limit: CHAT_USER_DAILY_LIMIT,
      windowStart: dayStart,
      resetAt: dayStart + DAY_MS,
    },
    {
      scope: "global_day",
      key: `global_day:${dayStart}`,
      limit: CHAT_GLOBAL_DAILY_LIMIT,
      windowStart: dayStart,
      resetAt: dayStart + DAY_MS,
    },
    {
      scope: "global_minute",
      key: `global_minute:${minuteStart}`,
      limit: CHAT_GLOBAL_MINUTE_LIMIT,
      windowStart: minuteStart,
      resetAt: minuteStart + MINUTE_MS,
    },
  ];

  const existing = await db
    .prepare("SELECT scope_key, count FROM chat_rate_limits WHERE scope_key IN (?, ?, ?)")
    .bind(scopes[0].key, scopes[1].key, scopes[2].key)
    .all<{ scope_key: string; count: number }>();
  const counts = new Map<string, number>();
  for (const row of existing.results ?? []) {
    counts.set(row.scope_key, row.count);
  }
  for (const scope of scopes) {
    if ((counts.get(scope.key) ?? 0) >= scope.limit) {
      return denial(scope, nowMs);
    }
  }

  const states = new Map<ChatRateLimitScope, ChatRateLimitScopeState>();
  const reserved: ScopeWindow[] = [];
  for (const scope of scopes) {
    const countAfter = await reserveScope(db, scope);
    if (countAfter === null) {
      // Lost a race against a concurrent request: compensate any scopes
      // already reserved by this call so denied requests consume no quota.
      for (const taken of reserved) {
        await releaseScope(db, taken).catch(() => undefined);
      }
      return denial(scope, nowMs);
    }
    reserved.push(scope);
    states.set(scope.scope, {
      limit: scope.limit,
      remaining: Math.max(0, scope.limit - countAfter),
      resetAt: scope.resetAt,
    });
  }

  try {
    await db
      .prepare("DELETE FROM chat_rate_limits WHERE window_start < ?")
      .bind(nowMs - RETENTION_MS)
      .run();
  } catch {
    // Best-effort cleanup only; never fail a chat request because of it.
  }

  return {
    allowed: true,
    user: states.get("user_day") as ChatRateLimitScopeState,
    globalDay: states.get("global_day") as ChatRateLimitScopeState,
    globalMinute: states.get("global_minute") as ChatRateLimitScopeState,
  };
}
