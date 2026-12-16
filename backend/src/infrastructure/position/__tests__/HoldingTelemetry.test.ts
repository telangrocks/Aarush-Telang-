import { describe, it, expect, vi } from "vitest";
import { emitHoldingTelemetry, emitHoldingError, emitTimeLimitReached, emitEodLimitReached, HOLDING_TELEMETRY_THROTTLE_MS } from "../HoldingTelemetry";

function makeDeps() {
  const emitted: any[] = [];
  const store = new Map<string, number>();
  return {
    emitted,
    store,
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

const bn = (v: number) => ({ toNumber: () => v });

const POSITIONS = [
  { id: "pos-btc", symbol: "BTC/USDT", side: "BUY", quantity: 0.001, remainingQty: 0.001, entryPrice: 45000 },
  { id: "pos-eth", symbol: "ETH/USDT", side: "SELL", quantity: 2, remainingQty: 2, entryPrice: 2300 },
];

const BYBIT_OK = [
  { symbol: "BTC/USDT", side: "long", size: bn(0.001), entryPrice: bn(45010), stopLoss: bn(45500), takeProfit: bn(44000) },
  { symbol: "ETH/USDT", side: "short", size: bn(2), entryPrice: bn(2301), stopLoss: bn(2350) },
];

describe("emitHoldingTelemetry", () => {
  it("emits HOLDING_OBSERVED per position with exchange SL/TP and one POSITION_MONITOR_TICK", async () => {
    const deps = makeDeps();
    await emitHoldingTelemetry({ deps, activePositions: POSITIONS, bybitPositions: BYBIT_OK, paginationComplete: true, nowMs: 1_000_000 });
    const observed = deps.emitted.filter((e) => e.eventType === "HOLDING_OBSERVED");
    const ticks = deps.emitted.filter((e) => e.eventType === "POSITION_MONITOR_TICK");
    expect(observed.length).toBe(2);
    expect(observed[0].outputSummary).toMatchObject({
      positionId: "pos-btc",
      symbol: "BTC/USDT",
      side: "long",
      exchangeStopLoss: 45500,
      exchangeTakeProfit: 44000,
      exchangeMatched: true,
    });
    expect(ticks.length).toBe(1);
    expect(ticks[0].outputSummary.openCount).toBe(2);
  });

  it("emits PROTECTION_MISSING at ERROR when exchange TP is absent, and counts it in the tick", async () => {
    const deps = makeDeps();
    await emitHoldingTelemetry({ deps, activePositions: POSITIONS, bybitPositions: BYBIT_OK, paginationComplete: true, nowMs: 1_000_000 });
    const missing = deps.emitted.filter((e) => e.eventType === "PROTECTION_MISSING");
    const tick = deps.emitted.find((e) => e.eventType === "POSITION_MONITOR_TICK");
    expect(missing.length).toBe(1);
    expect(missing[0].severity).toBe("ERROR");
    expect(missing[0].outputSummary).toMatchObject({ positionId: "pos-eth", missingTakeProfit: true, missingStopLoss: false });
    expect(tick.outputSummary.missingSlTpCount).toBe(1);
    expect(tick.status).toBe("WARN");
  });

  it("throttles to once per 60s per position and tick, then re-emits after the window", async () => {
    const deps = makeDeps();
    const t0 = 1_000_000;
    await emitHoldingTelemetry({ deps, activePositions: POSITIONS, bybitPositions: BYBIT_OK, paginationComplete: true, nowMs: t0 });
    const firstCount = deps.emitted.length;
    await emitHoldingTelemetry({ deps, activePositions: POSITIONS, bybitPositions: BYBIT_OK, paginationComplete: true, nowMs: t0 + 30_000 });
    expect(deps.emitted.length).toBe(firstCount);
    await emitHoldingTelemetry({ deps, activePositions: POSITIONS, bybitPositions: BYBIT_OK, paginationComplete: true, nowMs: t0 + HOLDING_TELEMETRY_THROTTLE_MS });
    expect(deps.emitted.length).toBeGreaterThan(firstCount);
  });

  it("does not raise PROTECTION_MISSING on an incomplete snapshot", async () => {
    const deps = makeDeps();
    await emitHoldingTelemetry({ deps, activePositions: POSITIONS, bybitPositions: BYBIT_OK, paginationComplete: false, nowMs: 1_000_000 });
    expect(deps.emitted.some((e) => e.eventType === "PROTECTION_MISSING")).toBe(false);
    const tick = deps.emitted.find((e) => e.eventType === "POSITION_MONITOR_TICK");
    expect(tick.outputSummary.snapshotComplete).toBe(false);
  });

  it("counts distinct positions when the working list contains a duplicate id", async () => {
    const deps = makeDeps();
    const duplicate = { id: "pos-btc", symbol: "BTC/USDT", side: "SELL", quantity: 0.001, remainingQty: 0.001, entryPrice: 0 };
    await emitHoldingTelemetry({
      deps,
      activePositions: [POSITIONS[0], duplicate],
      bybitPositions: [{ symbol: "BTC/USDT", side: "short", size: bn(0.001), entryPrice: bn(45384.5), stopLoss: bn(45970.8), takeProfit: bn(43932.6) }],
      paginationComplete: true,
      nowMs: 1_000_000,
    });
    const observed = deps.emitted.filter((e) => e.eventType === "HOLDING_OBSERVED");
    const tick = deps.emitted.find((e) => e.eventType === "POSITION_MONITOR_TICK");
    expect(observed.length).toBe(1);
    expect(tick.outputSummary).toMatchObject({ openCount: 1, duplicateEntries: 1, exchangeConfirmedCount: 1, unmatchedCount: 0 });
  });

  it("falls back to a positive exchange entry price when internal entryPrice is 0", async () => {
    const deps = makeDeps();
    await emitHoldingTelemetry({
      deps,
      activePositions: [{ id: "pos-btc", symbol: "BTC/USDT", side: "SELL", quantity: 0.001, remainingQty: 0.001, entryPrice: 0 }],
      bybitPositions: [{ symbol: "BTC/USDT", side: "short", size: bn(0.001), entryPrice: bn(45384.5), stopLoss: bn(45970.8), takeProfit: bn(43932.6) }],
      paginationComplete: true,
      nowMs: 1_000_000,
    });
    const observed = deps.emitted.find((e) => e.eventType === "HOLDING_OBSERVED");
    expect(observed.outputSummary.entryPrice).toBe(45384.5);
    expect(observed.outputSummary.side).toBe("short");
  });

  it("emits tick with zero open positions and performs no exchange calls (read-only inputs only)", async () => {
    const deps = makeDeps();
    await emitHoldingTelemetry({ deps, activePositions: [], bybitPositions: [], paginationComplete: true, nowMs: 1_000_000 });
    expect(deps.emitted.length).toBe(1);
    expect(deps.emitted[0].eventType).toBe("POSITION_MONITOR_TICK");
    expect(deps.emitted[0].outputSummary.openCount).toBe(0);
  });

  it("forceTick emits the final openCount=0 tick even inside the throttle window", async () => {
    const deps = makeDeps();
    await emitHoldingTelemetry({ deps, activePositions: [], bybitPositions: [], paginationComplete: true, nowMs: 1_000_000 });
    await emitHoldingTelemetry({ deps, activePositions: [], bybitPositions: [], paginationComplete: false, nowMs: 1_010_000 });
    await emitHoldingTelemetry({ deps, activePositions: [], bybitPositions: [], paginationComplete: false, nowMs: 1_020_000, forceTick: true });
    const ticks = deps.emitted.filter((e) => e.eventType === "POSITION_MONITOR_TICK");
    expect(ticks.length).toBe(2);
    expect(ticks[1].outputSummary).toMatchObject({ openCount: 0, snapshotComplete: false });
  });
});

describe("emitTimeLimitReached / emitEodLimitReached (warn-only)", () => {
  it("emits TIME_LIMIT_REACHED throttled per position", async () => {
    const deps = makeDeps();
    const fields = { positionId: "pos-1", symbol: "BTC/USDT", side: "short", strategyId: "ScalperV2", timeframe: "5m", heldMinutes: 20, maxHoldMinutes: 15, nowMs: 1_000_000 };
    await emitTimeLimitReached(deps, fields);
    await emitTimeLimitReached(deps, { ...fields, nowMs: 1_010_000 });
    await emitTimeLimitReached(deps, { ...fields, positionId: "pos-2", nowMs: 1_010_000 });
    expect(deps.emitted.length).toBe(2);
    expect(deps.emitted[0]).toMatchObject({ eventType: "TIME_LIMIT_REACHED", severity: "WARNING", status: "WARN" });
    expect(deps.emitted[0].outputSummary).toMatchObject({ heldMinutes: 20, maxHoldMinutes: 15, strategyId: "ScalperV2" });
  });

  it("emits EOD_LIMIT_REACHED throttled per position", async () => {
    const deps = makeDeps();
    const fields = { positionId: "pos-1", symbol: "ETH/USDT", side: "long", strategyId: "Momentum", timeframe: "5m", heldMinutes: 200, eodTimeIst: "23:30", nowMs: 2_000_000 };
    await emitEodLimitReached(deps, fields);
    await emitEodLimitReached(deps, { ...fields, nowMs: 2_010_000 });
    expect(deps.emitted.length).toBe(1);
    expect(deps.emitted[0].eventType).toBe("EOD_LIMIT_REACHED");
    expect(deps.emitted[0].outputSummary.eodTimeIst).toBe("23:30");
  });
});

describe("emitHoldingError", () => {
  it("emits HOLDING_ERROR at ERROR level, throttled to once per minute", async () => {
    const deps = makeDeps();
    const emitSpy = vi.spyOn(deps, "emit");
    await emitHoldingError(deps, new Error("db exploded"), 1_000_000);
    await emitHoldingError(deps, new Error("db exploded again"), 1_010_000);
    expect(emitSpy).toHaveBeenCalledTimes(1);
    expect(deps.emitted[0]).toMatchObject({ eventType: "HOLDING_ERROR", severity: "ERROR", status: "FAIL" });
    expect(deps.emitted[0].outputSummary.error).toContain("db exploded");
  });
});
