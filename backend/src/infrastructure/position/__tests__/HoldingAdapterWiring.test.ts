import { describe, it, expect, vi } from "vitest";
import {
  resolveHoldingAdapter,
  createCycleCredentialLoader,
  dedupeActivePositions,
  shouldFetchHoldingPositions,
  HOLDING_FETCH_MIN_INTERVAL_MS,
} from "../HoldingAdapterResolver";
import { reconcileHoldingPositions } from "../PositionReconciliationService";
import { observeHoldingPositions } from "../HoldingObservationHook";
import { recoverHoldingState } from "../HoldingRestartRecovery";
import { checkStagingExchangeEnvironment } from "../../monitoring/PipelineTelemetry";

const ENABLED_ENV = { ENABLE_HOLDING_MANAGER: "true" };
const CREDS = { exchangeName: "bybit", apiKey: "k", secret: "s", environment: "demo" };

function makeFakeDb() {
  const statements: string[] = [];
  const binds: any[][] = [];
  const stmt: any = {
    run: async () => ({ meta: { changes: 1 } }),
    all: async () => ({ results: [] }),
    first: async () => null,
  };
  stmt.bind = (...args: any[]) => {
    binds.push(args);
    return stmt;
  };
  return {
    statements,
    binds,
    prepare(sql: string) {
      statements.push(sql);
      return stmt;
    },
  };
}

describe("resolveHoldingAdapter", () => {
  it("returns null when flag is off and never calls the factory", async () => {
    const factory = vi.fn(async () => ({}));
    const adapter = await resolveHoldingAdapter({
      env: {},
      userId: "u1",
      credentials: CREDS,
      environmentAllowed: true,
      createProvider: factory,
    });
    expect(adapter).toBeNull();
    expect(factory).not.toHaveBeenCalled();
  });

  it("returns a real adapter when flag, credentials and environment are all valid", async () => {
    const fakeAdapter = { fetchPositions: vi.fn(async () => []) };
    const factory = vi.fn(async (..._args: any[]) => fakeAdapter);
    const adapter = await resolveHoldingAdapter({
      env: ENABLED_ENV,
      userId: "u1",
      credentials: CREDS,
      environmentAllowed: true,
      createProvider: factory,
    });
    expect(adapter).toBe(fakeAdapter);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(factory.mock.calls[0]?.[0]).toBe("bybit");
    expect(factory.mock.calls[0]?.[1].environment).toBe("demo");
  });

  it("returns null (fail-safe, no trading action) when credentials are missing", async () => {
    const factory = vi.fn(async () => ({}));
    const adapter = await resolveHoldingAdapter({
      env: ENABLED_ENV,
      userId: "u1",
      credentials: { exchangeName: "bybit", environment: "demo" },
      environmentAllowed: true,
      createProvider: factory,
    });
    expect(adapter).toBeNull();
    expect(factory).not.toHaveBeenCalled();
  });

  it("returns null when the environment is refused (staging guard)", async () => {
    const factory = vi.fn(async () => ({}));
    const adapter = await resolveHoldingAdapter({
      env: ENABLED_ENV,
      userId: "u1",
      credentials: { ...CREDS, environment: "realnet" },
      environmentAllowed: false,
      createProvider: factory,
    });
    expect(adapter).toBeNull();
    expect(factory).not.toHaveBeenCalled();
  });

  it("returns null when the provider factory throws", async () => {
    const factory = vi.fn(async () => {
      throw new Error("boom");
    });
    const adapter = await resolveHoldingAdapter({
      env: ENABLED_ENV,
      userId: "u1",
      credentials: CREDS,
      environmentAllowed: true,
      createProvider: factory,
    });
    expect(adapter).toBeNull();
    expect(factory).toHaveBeenCalledTimes(1);
  });
});

describe("recoverHoldingState adapter usage", () => {
  it("does not call adapter.fetchPositions when a prefetched snapshot is supplied", async () => {
    const fetchPositions = vi.fn(async () => []);
    const env = { ENABLE_HOLDING_MANAGER: "true", DB: makeFakeDb() };
    await recoverHoldingState(env, { fetchPositions }, [], {
      bybitPositions: [],
      paginationComplete: true,
    });
    expect(fetchPositions).not.toHaveBeenCalled();
  });

  it("does not call adapter.fetchPositions when prefetched is explicitly null (throttled)", async () => {
    const fetchPositions = vi.fn(async () => []);
    const env = { ENABLE_HOLDING_MANAGER: "true", DB: makeFakeDb() };
    await recoverHoldingState(env, { fetchPositions }, [], null);
    expect(fetchPositions).not.toHaveBeenCalled();
  });

  it("fetches exactly once when no snapshot is supplied (legacy path)", async () => {
    const fetchPositions = vi.fn(async () => []);
    const env = { ENABLE_HOLDING_MANAGER: "true", DB: makeFakeDb() };
    await recoverHoldingState(env, { fetchPositions }, []);
    expect(fetchPositions).toHaveBeenCalledTimes(1);
    expect(fetchPositions).toHaveBeenCalledWith("linear");
  });

  it("fails safe with a missing adapter (no throw)", async () => {
    const env = { ENABLE_HOLDING_MANAGER: "true", DB: makeFakeDb() };
    await expect(recoverHoldingState(env, null, [])).resolves.toBeUndefined();
  });

  it("fails safe when adapter.fetchPositions throws (no throw propagated)", async () => {
    const fetchPositions = vi.fn(async () => {
      throw new Error("403 WAF_BLOCKED");
    });
    const env = { ENABLE_HOLDING_MANAGER: "true", DB: makeFakeDb() };
    await expect(recoverHoldingState(env, { fetchPositions }, [])).resolves.toBeUndefined();
  });
});

describe("createCycleCredentialLoader retry bound (max 1 retry per alarm)", () => {
  it("retries once after a throw, then caches the success", async () => {
    const creds = { exchangeName: "bybit" };
    const loadFn = vi
      .fn()
      .mockRejectedValueOnce(new Error("transient"))
      .mockResolvedValueOnce(creds);
    const loader = createCycleCredentialLoader(loadFn);
    await expect(loader.load("u1")).resolves.toBeNull();
    await expect(loader.load("u1")).resolves.toBe(creds);
    await expect(loader.load("u1")).resolves.toBe(creds);
    expect(loadFn).toHaveBeenCalledTimes(2);
    expect(loader.peek()).toBe(creds);
  });

  it("stops after 2 failed attempts and does not call loadFn again", async () => {
    const loadFn = vi.fn(async () => null);
    const loader = createCycleCredentialLoader(loadFn);
    await expect(loader.load("u1")).resolves.toBeNull();
    await expect(loader.load("u1")).resolves.toBeNull();
    await expect(loader.load("u1")).resolves.toBeNull();
    await expect(loader.load("u1")).resolves.toBeNull();
    expect(loadFn).toHaveBeenCalledTimes(2);
    expect(loader.peek()).toBeNull();
  });

  it("alarm-order simulation: holding resolver failure does not poison trading credential load", async () => {
    const creds = { exchangeName: "bybit", environment: "demo" };
    const loadFn = vi.fn(async () => creds);
    const loader = createCycleCredentialLoader(loadFn);
    const adapter = await resolveHoldingAdapter({
      env: ENABLED_ENV,
      userId: "u1",
      credentials: CREDS,
      environmentAllowed: true,
      createProvider: async () => {
        throw new Error("provider unavailable");
      },
    });
    expect(adapter).toBeNull();
    await expect(loader.load("u1")).resolves.toBe(creds);
    expect(loadFn).toHaveBeenCalledTimes(1);
  });
});

describe("shouldFetchHoldingPositions throttle", () => {
  it("fetches when there is no previous fetch", () => {
    expect(shouldFetchHoldingPositions(undefined, 1_000_000)).toBe(true);
    expect(shouldFetchHoldingPositions(null, 1_000_000)).toBe(true);
  });

  it("throttles within 60s and allows at/after 60s", () => {
    const now = 1_000_000;
    expect(shouldFetchHoldingPositions(now - 30_000, now)).toBe(false);
    expect(shouldFetchHoldingPositions(now - (HOLDING_FETCH_MIN_INTERVAL_MS - 1), now)).toBe(false);
    expect(shouldFetchHoldingPositions(now - HOLDING_FETCH_MIN_INTERVAL_MS, now)).toBe(true);
    expect(shouldFetchHoldingPositions(now - 120_000, now)).toBe(true);
  });
});

describe("dedupeActivePositions (records-only duplicate fix)", () => {
  it("keeps exactly one entry per id (last wins) and preserves id-less entries", () => {
    const first = { id: "btc-1", entryPrice: 0 };
    const last = { id: "btc-1", entryPrice: 45384.5 };
    const other = { id: "eth-1", entryPrice: 2300 };
    const noId = { entryPrice: 1 };
    expect(dedupeActivePositions([first, other, last, noId])).toEqual([other, last, noId]);
    expect(dedupeActivePositions([])).toEqual([]);
  });
});

describe("reconcileHoldingPositions side normalization (SELL/BUY vs short/long)", () => {
  it("matches internal SELL to exchange short and inserts no orphan", async () => {
    const db = makeFakeDb();
    await reconcileHoldingPositions({
      env: { ENABLE_HOLDING_MANAGER: "true", DB: db },
      activePositions: [
        { id: "7eaf65bb-4c67-4982-abf2-45c1b0fb3cbf", symbol: "BTC/USDT", side: "SELL", quantity: 0.001, remainingQty: 0.001, strategy: "Momentum_NEW" },
      ],
      bybitPositions: [{ symbol: "BTC/USDT", side: "short", category: "linear", positionIdx: 0, size: { toNumber: () => 0.001 } }],
      paginationComplete: true,
    });
    expect(db.statements.some((s) => s.includes("INSERT OR IGNORE"))).toBe(false);
    expect(db.binds.some((args) => args[10] === "HOLDING")).toBe(true);
  });

  it("matches internal BUY to exchange long", async () => {
    const db = makeFakeDb();
    await reconcileHoldingPositions({
      env: { ENABLE_HOLDING_MANAGER: "true", DB: db },
      activePositions: [{ id: "pos-1", symbol: "ETH/USDT", side: "BUY", quantity: 2, remainingQty: 2, strategy: "s1" }],
      bybitPositions: [{ symbol: "ETH/USDT", side: "long", category: "linear", size: { toNumber: () => 2 } }],
      paginationComplete: true,
    });
    expect(db.statements.some((s) => s.includes("INSERT OR IGNORE"))).toBe(false);
    expect(db.binds.some((args) => args[10] === "HOLDING")).toBe(true);
  });
});

describe("observeHoldingPositions field mapping (Phase 0 fix)", () => {
  it("reads timeframe/enteredAt from working-list entries (not entryTimeframe/openedAt)", async () => {
    const db = makeFakeDb();
    const openedMs = Date.parse("2026-12-16T02:00:00.000Z");
    await observeHoldingPositions(
      { ENABLE_HOLDING_MANAGER: "true", DB: db },
      [{ id: "pos-1", symbol: "BTC/USDT", side: "SELL", quantity: 0.001, remainingQty: 0.001, strategy: "Momentum_NEW", timeframe: "5m", enteredAt: openedMs }]
    );
    const upsertBind = db.binds[0];
    expect(upsertBind[2]).toBe("5m");
    expect(upsertBind[3]).toBe(openedMs);
  });

  it("accepts ISO-string enteredAt and falls back to legacy field names", async () => {
    const db = makeFakeDb();
    await observeHoldingPositions(
      { ENABLE_HOLDING_MANAGER: "true", DB: db },
      [{ id: "pos-2", symbol: "ETH/USDT", side: "BUY", quantity: 1, strategy: "Breakout", entryTimeframe: "15m", openedAt: "2026-12-16T01:00:00.000Z" }]
    );
    expect(db.binds[0][2]).toBe("15m");
    expect(db.binds[0][3]).toBe(Date.parse("2026-12-16T01:00:00.000Z"));
  });
});

describe("checkStagingExchangeEnvironment in staging (demo deployment)", () => {
  const stagingEnv: any = { ENVIRONMENT: "demo", STAGING_ISOLATION_MODE: "demo" };

  it("refuses realnet and legacy mainnet aliases", () => {
    const realnet = checkStagingExchangeEnvironment(stagingEnv, "realnet");
    expect(realnet.allowed).toBe(false);
    expect(realnet.code).toBe("STAGING_REALNET_BLOCKED");
    const mainnet = checkStagingExchangeEnvironment(stagingEnv, "mainnet");
    expect(mainnet.allowed).toBe(false);
    expect(mainnet.code).toBe("STAGING_REALNET_BLOCKED");
  });

  it("allows demo", () => {
    expect(checkStagingExchangeEnvironment(stagingEnv, "demo").allowed).toBe(true);
  });

  it("fails closed on missing candidate", () => {
    expect(checkStagingExchangeEnvironment(stagingEnv, undefined).allowed).toBe(false);
    expect(checkStagingExchangeEnvironment(stagingEnv, null).allowed).toBe(false);
  });
});
