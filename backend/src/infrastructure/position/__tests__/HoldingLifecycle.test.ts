import { describe, it, expect } from "vitest";
import {
  normalizeHoldingStrategyId,
  getStrategyMaxHoldMs,
  parseTimeToMs,
  getIstEodBoundaryMs,
  getEodEntryBlock,
  deriveCloseReason,
  markHoldingPositionClosed,
  evaluateHoldingTimeLimits,
} from "../HoldingLifecycle";

const MIN = 60_000;
const HOUR = 3_600_000;
// 2026-12-16T15:30:00Z == 21:00 IST; 2026-12-16T18:00:00Z == 23:30 IST
const T_2100_IST = Date.UTC(2026, 11, 16, 15, 30, 0);
const T_2330_IST = Date.UTC(2026, 11, 16, 18, 0, 0);
const T_2329_IST = Date.UTC(2026, 11, 16, 17, 59, 0);

describe("strategy max-hold ceilings", () => {
  it("maps each strategy to the approved ceiling and strips _NEW", () => {
    expect(getStrategyMaxHoldMs("ScalperV2")).toBe(15 * MIN);
    expect(getStrategyMaxHoldMs("ScalperV2_NEW")).toBe(15 * MIN);
    expect(getStrategyMaxHoldMs("Momentum_NEW")).toBe(3 * HOUR);
    expect(getStrategyMaxHoldMs("meanreversion")).toBe(2 * HOUR);
    expect(getStrategyMaxHoldMs("VWAP")).toBe(2 * HOUR);
    expect(getStrategyMaxHoldMs("Breakout")).toBe(3 * HOUR);
    expect(getStrategyMaxHoldMs("UnknownThing")).toBeNull();
    expect(normalizeHoldingStrategyId(" momentum_new ")).toBe("Momentum");
  });
});

describe("IST EOD boundary", () => {
  it("computes 23:30 IST as 18:00 UTC on the IST date", () => {
    expect(getIstEodBoundaryMs(T_2100_IST)).toBe(T_2330_IST);
    // 2026-12-17T01:00Z == 06:30 IST next day -> boundary is that IST date 23:30
    expect(getIstEodBoundaryMs(Date.UTC(2026, 11, 17, 1, 0, 0))).toBe(Date.UTC(2026, 11, 17, 18, 0, 0));
  });

  it("parses numeric and ISO open times, rejects garbage", () => {
    expect(parseTimeToMs(1234)).toBe(1234);
    expect(parseTimeToMs("2026-12-16T03:36:31.350Z")).toBe(Date.parse("2026-12-16T03:36:31.350Z"));
    expect(parseTimeToMs("nope")).toBeNull();
    expect(parseTimeToMs(null)).toBeNull();
  });
});

describe("getEodEntryBlock (correction 2)", () => {
  const warn = { HOLDING_TIME_LIMIT_MODE: "warn" };
  it("allows entries well before EOD whose max hold fits", () => {
    expect(getEodEntryBlock(warn, "ScalperV2", T_2100_IST).blocked).toBe(false);
  });
  it("blocks entries whose max hold would pass 23:30 IST", () => {
    const block = getEodEntryBlock(warn, "Momentum_NEW", T_2100_IST); // 21:00 + 3h = 00:00 > 23:30
    expect(block).toMatchObject({ blocked: true, scope: "MAX_HOLD_PAST_EOD", maxHoldMs: 3 * HOUR });
  });
  it("blocks all entries at/after 23:30 IST", () => {
    expect(getEodEntryBlock(warn, "ScalperV2", T_2330_IST)).toMatchObject({ blocked: true, scope: "AFTER_EOD" });
    const just = getEodEntryBlock(warn, "ScalperV2", T_2329_IST); // 23:29 + 15m > 23:30
    expect(just).toMatchObject({ blocked: true, scope: "MAX_HOLD_PAST_EOD" });
  });
  it("never blocks when mode is off/unset, and blocks unknown strategies only after EOD", () => {
    expect(getEodEntryBlock({}, "Momentum", T_2330_IST).blocked).toBe(false);
    expect(getEodEntryBlock({ HOLDING_TIME_LIMIT_MODE: "off" }, "Momentum", T_2330_IST).blocked).toBe(false);
    expect(getEodEntryBlock(warn, "UnknownThing", T_2100_IST).blocked).toBe(false);
    expect(getEodEntryBlock(warn, "UnknownThing", T_2330_IST).blocked).toBe(true);
  });
});

describe("deriveCloseReason (Bybit data first, order-id fallback, MANUAL last)", () => {
  const pos = { sl_exchange_order_id: "sl-1", tp_exchange_order_id: "tp-1" };
  it("uses stopOrderType first", () => {
    expect(deriveCloseReason([{ qty: 0.001, stopOrderType: "StopLoss" }], pos)).toBe("STOP_LOSS");
    expect(deriveCloseReason([{ qty: 0.001, stopOrderType: "TakeProfit" }], pos)).toBe("TAKE_PROFIT");
    expect(deriveCloseReason([{ qty: 0.001, stopOrderType: "PartialTakeProfit" }], pos)).toBe("TAKE_PROFIT");
  });
  it("uses execType when stopOrderType is absent, before order-id matching", () => {
    expect(deriveCloseReason([{ qty: 1, execType: "StopLoss", orderId: "tp-1" }], pos)).toBe("STOP_LOSS");
  });
  it("falls back to SL/TP order-id matching", () => {
    expect(deriveCloseReason([{ qty: 1, orderId: "sl-1" }], pos)).toBe("STOP_LOSS");
    expect(deriveCloseReason([{ qty: 1, orderId: "tp-1" }], pos)).toBe("TAKE_PROFIT");
  });
  it("picks the dominant fill by qty and defaults to MANUAL", () => {
    expect(deriveCloseReason([{ qty: 0.6, stopOrderType: "StopLoss" }, { qty: 0.4, orderId: "manual-9" }], pos)).toBe("STOP_LOSS");
    expect(deriveCloseReason([{ qty: 0.001, orderId: "31e4beeb-x", execType: "Trade" }], pos)).toBe("MANUAL");
    expect(deriveCloseReason([], pos)).toBe("MANUAL");
  });
});

function makeFakeDb(exists = true) {
  const statements: string[] = [];
  const binds: any[][] = [];
  let updateCount = 0;
  const stmt: any = {
    run: async () => ({ meta: { changes: exists ? ++updateCount : 0 } }),
    all: async () => ({ results: [] }),
    first: async () =>
      exists
        ? { strategy_id: "Momentum_NEW", entry_timeframe: "5m", opened_at: "2026-12-16T02:00:00.000Z" }
        : null,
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

describe("markHoldingPositionClosed", () => {
  it("transitions HOLDING -> CLOSED and writes stats with duration", async () => {
    const db = makeFakeDb();
    const ok1 = await markHoldingPositionClosed(db, {
      positionId: "7eaf65bb-4c67-4982-abf2-45c1b0fb3cbf",
      closeReason: "MANUAL",
      realizedPnl: 0.4946,
      filledCount: 1,
      closedAtIso: "2026-12-16T03:36:31.350Z",
    });
    expect(ok1).toBe(true);
    expect(db.statements.some((s) => s.includes("SET status = 'CLOSED'"))).toBe(true);
    expect(db.statements.some((s) => s.includes("AND status != 'CLOSED'"))).toBe(true);
    expect(db.statements.some((s) => s.includes("INSERT INTO position_holding_stats"))).toBe(true);
    // stats bind: duration = 96m31.35s from 02:00 opened_at
    const statsBind = db.binds.find((b) => b[0] === "7eaf65bb-4c67-4982-abf2-45c1b0fb3cbf" && b[1] === "Momentum_NEW");
    expect(statsBind?.[3]).toBe(Date.parse("2026-12-16T03:36:31.350Z") - Date.parse("2026-12-16T02:00:00.000Z"));
  });

  it("does not write stats when no row transitioned", async () => {
    const db = makeFakeDb(false);
    const ok = await markHoldingPositionClosed(db, {
      positionId: "missing",
      closeReason: "STOP_LOSS",
      realizedPnl: null,
      filledCount: 1,
      closedAtIso: "2026-12-16T03:36:31.350Z",
    });
    expect(ok).toBe(false);
    expect(db.statements.some((s) => s.includes("INSERT INTO position_holding_stats"))).toBe(false);
  });
});

describe("evaluateHoldingTimeLimits (warn-only)", () => {
  function makeDeps() {
    const emitted: any[] = [];
    const store = new Map<string, number>();
    return {
      emitted,
      emit(input: any) {
        emitted.push(input);
      },
      async getLastEmittedAt(key: string) {
        return store.get(key) ?? null;
      },
      async putEmittedAt(key: string, ts: number) {
        store.set(key, ts);
      },
    };
  }

  it("warns when held past ceiling and at EOD, using enteredAt/timeframe fields", async () => {
    const deps = makeDeps();
    const opened = T_2100_IST - 20 * MIN; // ScalperV2 ceiling 15m
    await evaluateHoldingTimeLimits({
      env: { HOLDING_TIME_LIMIT_MODE: "warn" },
      deps,
      activePositions: [{ id: "p1", symbol: "BTC/USDT", side: "SELL", strategy: "ScalperV2_NEW", timeframe: "1m", enteredAt: opened }],
      nowMs: T_2100_IST,
    });
    expect(deps.emitted.map((e) => e.eventType)).toEqual(["TIME_LIMIT_REACHED"]);
    expect(deps.emitted[0].outputSummary).toMatchObject({ strategyId: "ScalperV2", timeframe: "1m", heldMinutes: 20, maxHoldMinutes: 15, side: "short" });

    const deps2 = makeDeps();
    await evaluateHoldingTimeLimits({
      env: { HOLDING_TIME_LIMIT_MODE: "warn" },
      deps: deps2,
      activePositions: [{ id: "p2", symbol: "ETH/USDT", side: "BUY", strategy: "Momentum", timeframe: "5m", enteredAt: new Date(T_2330_IST - HOUR).toISOString() }],
      nowMs: T_2330_IST,
    });
    expect(deps2.emitted.map((e) => e.eventType)).toEqual(["EOD_LIMIT_REACHED"]);
  });

  it("does nothing when mode is off", async () => {
    const deps = makeDeps();
    await evaluateHoldingTimeLimits({
      env: {},
      deps,
      activePositions: [{ id: "p1", strategy: "ScalperV2", enteredAt: 1 }],
      nowMs: T_2330_IST,
    });
    expect(deps.emitted.length).toBe(0);
  });
});
