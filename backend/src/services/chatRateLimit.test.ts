import { describe, it, expect } from "vitest";
import {
  reserveChatRequest,
  CHAT_USER_DAILY_LIMIT,
  CHAT_GLOBAL_DAILY_LIMIT,
  CHAT_GLOBAL_MINUTE_LIMIT,
} from "./chatRateLimit";

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
// Fixed instant: 2026-12-14T19:30:45.123Z
const NOW = Date.UTC(2026, 11, 14, 19, 30, 45, 123);
const DAY_START = Math.floor(NOW / DAY_MS) * DAY_MS;
const MINUTE_START = Math.floor(NOW / MINUTE_MS) * MINUTE_MS;

interface Row {
  count: number;
  window_start: number;
}

/**
 * In-memory fake implementing the subset of the D1 prepared-statement API
 * used by chatRateLimit, including the conditional-upsert semantics:
 * a single statement either increments (count < limit) or returns no row.
 * Each fake statement runs synchronously, mirroring SQLite statement
 * atomicity; SQL itself is verified against real local D1 separately.
 */
class FakeDb {
  store = new Map<string, Row>();

  seed(key: string, count: number, windowStart: number) {
    this.store.set(key, { count, window_start: windowStart });
  }

  count(key: string): number {
    return this.store.get(key)?.count ?? 0;
  }

  prepare(sql: string) {
    const store = this.store;
    let bound: unknown[] = [];
    const stmt = {
      bind(...args: unknown[]) {
        bound = args;
        return stmt;
      },
      async first<T>(): Promise<T | null> {
        if (sql.includes("INSERT INTO chat_rate_limits")) {
          const [key, windowStart, limit] = bound as [string, number, number];
          const existing = store.get(key);
          if (!existing) {
            store.set(key, { count: 1, window_start: windowStart });
            return { count: 1 } as T;
          }
          if (existing.count < limit) {
            existing.count += 1;
            return { count: existing.count } as T;
          }
          return null;
        }
        throw new Error(`unexpected first() SQL: ${sql}`);
      },
      async all<T>() {
        if (sql.includes("SELECT scope_key, count FROM chat_rate_limits")) {
          const rows = (bound as string[])
            .filter((k) => store.has(k))
            .map((k) => ({ scope_key: k, count: store.get(k)!.count }));
          return { results: rows as T[], success: true, meta: {} };
        }
        throw new Error(`unexpected all() SQL: ${sql}`);
      },
      async run() {
        if (sql.includes("UPDATE chat_rate_limits")) {
          const row = store.get(bound[0] as string);
          if (row && row.count > 0) row.count -= 1;
          return { success: true, meta: { changes: row ? 1 : 0 } };
        }
        if (sql.includes("DELETE FROM chat_rate_limits")) {
          const cutoff = bound[0] as number;
          for (const [k, v] of [...store.entries()]) {
            if (v.window_start < cutoff) store.delete(k);
          }
          return { success: true, meta: { changes: 1 } };
        }
        throw new Error(`unexpected run() SQL: ${sql}`);
      },
    };
    return stmt;
  }
}

const asDb = (fake: FakeDb) => fake as unknown as D1Database;
const userKey = (userId: string, dayStart = DAY_START) => `user:${userId}:${dayStart}`;
const globalDayKey = (dayStart = DAY_START) => `global_day:${dayStart}`;
const globalMinuteKey = (minuteStart = MINUTE_START) => `global_minute:${minuteStart}`;

describe("reserveChatRequest", () => {
  it("allows the first request and reports remaining quota across all scopes", async () => {
    const db = new FakeDb();
    const res = await reserveChatRequest(asDb(db), "user-a", NOW);
    expect(res.allowed).toBe(true);
    if (res.allowed) {
      expect(res.user).toEqual({
        limit: CHAT_USER_DAILY_LIMIT,
        remaining: CHAT_USER_DAILY_LIMIT - 1,
        resetAt: DAY_START + DAY_MS,
      });
      expect(res.globalDay.remaining).toBe(CHAT_GLOBAL_DAILY_LIMIT - 1);
      expect(res.globalMinute.remaining).toBe(CHAT_GLOBAL_MINUTE_LIMIT - 1);
    }
    expect(db.count(userKey("user-a"))).toBe(1);
    expect(db.count(globalDayKey())).toBe(1);
    expect(db.count(globalMinuteKey())).toBe(1);
  });

  it("denies the sixth request by the same user in one UTC day with user_day scope", async () => {
    const db = new FakeDb();
    for (let i = 0; i < CHAT_USER_DAILY_LIMIT; i++) {
      const res = await reserveChatRequest(asDb(db), "user-a", NOW);
      expect(res.allowed).toBe(true);
    }
    const sixth = await reserveChatRequest(asDb(db), "user-a", NOW);
    expect(sixth).toMatchObject({
      allowed: false,
      scope: "user_day",
      limit: CHAT_USER_DAILY_LIMIT,
      resetAt: DAY_START + DAY_MS,
    });
    if (!sixth.allowed) {
      expect(sixth.retryAfterSeconds).toBeGreaterThan(0);
      expect(sixth.retryAfterSeconds).toBeLessThanOrEqual(DAY_MS / 1000);
    }
    // Denied requests must not consume global quota.
    expect(db.count(userKey("user-a"))).toBe(CHAT_USER_DAILY_LIMIT);
    expect(db.count(globalDayKey())).toBe(CHAT_USER_DAILY_LIMIT);
    expect(db.count(globalMinuteKey())).toBe(CHAT_USER_DAILY_LIMIT);
  });

  it("denies the 41st application-wide request in one UTC day with global_day scope", async () => {
    const db = new FakeDb();
    db.seed(globalDayKey(), CHAT_GLOBAL_DAILY_LIMIT, DAY_START);
    const res = await reserveChatRequest(asDb(db), "brand-new-user", NOW);
    expect(res).toMatchObject({
      allowed: false,
      scope: "global_day",
      limit: CHAT_GLOBAL_DAILY_LIMIT,
      resetAt: DAY_START + DAY_MS,
    });
    expect(db.count(userKey("brand-new-user"))).toBe(0);
  });

  it("denies the 11th global request in one minute with global_minute scope", async () => {
    const db = new FakeDb();
    for (let i = 0; i < CHAT_GLOBAL_MINUTE_LIMIT; i++) {
      const res = await reserveChatRequest(asDb(db), `user-${i % 3}`, NOW);
      if (i < CHAT_USER_DAILY_LIMIT) {
        expect(res.allowed).toBe(true);
      }
    }
    expect(db.count(globalMinuteKey())).toBe(CHAT_GLOBAL_MINUTE_LIMIT);
    const res = await reserveChatRequest(asDb(db), "another-user", NOW);
    expect(res).toMatchObject({
      allowed: false,
      scope: "global_minute",
      limit: CHAT_GLOBAL_MINUTE_LIMIT,
      resetAt: MINUTE_START + MINUTE_MS,
    });
    if (!res.allowed) {
      expect(res.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(res.retryAfterSeconds).toBeLessThanOrEqual(60);
    }
  });

  it("resets user and global daily counters on the next UTC day", async () => {
    const db = new FakeDb();
    db.seed(userKey("user-a"), CHAT_USER_DAILY_LIMIT, DAY_START);
    db.seed(globalDayKey(), CHAT_GLOBAL_DAILY_LIMIT, DAY_START);

    const blocked = await reserveChatRequest(asDb(db), "user-a", NOW);
    expect(blocked.allowed).toBe(false);

    const nextDay = NOW + DAY_MS;
    const res = await reserveChatRequest(asDb(db), "user-a", nextDay);
    expect(res.allowed).toBe(true);
    expect(db.count(userKey("user-a", DAY_START + DAY_MS))).toBe(1);
    expect(db.count(globalDayKey(DAY_START + DAY_MS))).toBe(1);
  });

  it("cannot be bypassed by concurrent requests from the same user", async () => {
    const db = new FakeDb();
    const results = await Promise.all(
      Array.from({ length: 20 }, () => reserveChatRequest(asDb(db), "user-a", NOW)),
    );
    const allowed = results.filter((r) => r.allowed);
    const denied = results.filter((r) => !r.allowed);
    expect(allowed).toHaveLength(CHAT_USER_DAILY_LIMIT);
    expect(denied).toHaveLength(20 - CHAT_USER_DAILY_LIMIT);
    for (const d of denied) {
      expect(d).toMatchObject({ allowed: false, scope: "user_day" });
    }
    expect(db.count(userKey("user-a"))).toBe(CHAT_USER_DAILY_LIMIT);
    expect(db.count(globalDayKey())).toBe(CHAT_USER_DAILY_LIMIT);
    expect(db.count(globalMinuteKey())).toBe(CHAT_USER_DAILY_LIMIT);
  });

  it("cannot be bypassed by concurrent requests from distinct users hitting the per-minute cap", async () => {
    const db = new FakeDb();
    const results = await Promise.all(
      Array.from({ length: 25 }, (_, i) => reserveChatRequest(asDb(db), `user-${i}`, NOW)),
    );
    const allowed = results.filter((r) => r.allowed);
    expect(allowed).toHaveLength(CHAT_GLOBAL_MINUTE_LIMIT);
    expect(db.count(globalMinuteKey())).toBe(CHAT_GLOBAL_MINUTE_LIMIT);
    // Compensation returns denied reservations, so only the 10 allowed
    // requests remain counted, and no counter exceeds its own limit.
    expect(db.count(globalDayKey())).toBe(CHAT_GLOBAL_MINUTE_LIMIT);
    for (const [key, row] of db.store.entries()) {
      const limit = key.startsWith("user:")
        ? CHAT_USER_DAILY_LIMIT
        : key.startsWith("global_day:")
          ? CHAT_GLOBAL_DAILY_LIMIT
          : CHAT_GLOBAL_MINUTE_LIMIT;
      expect(row.count).toBeLessThanOrEqual(limit);
    }
  });

  it("propagates database errors so callers can fail closed", async () => {
    const failingDb = {
      prepare() {
        throw new Error("d1 unavailable");
      },
    } as unknown as D1Database;
    await expect(reserveChatRequest(failingDb, "user-a", NOW)).rejects.toThrow(
      "d1 unavailable",
    );
  });
});
