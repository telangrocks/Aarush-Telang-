import { describe, it, expect, vi } from "vitest";
import { D1PositionHoldingRepository } from "../PositionHoldingRepository";

class FakeD1 {
  state: any[] = [];
  stats: any[] = [];
  shouldFail = false;
  prepare(sql: string) {
    const self = this;
    return {
      bind(...args: any[]) {
        return {
          async run() {
            if (self.shouldFail) throw new Error("db fail");
            if (sql.includes("INSERT INTO position_holding_state") && sql.includes("ON CONFLICT")) {
              const [id] = args;
              const idx = self.state.findIndex((r) => r.position_id === id);
              const row = {
                position_id: args[0], strategy_id: args[1], entry_timeframe: args[2],
                opened_at: args[3], min_hold_ms: args[4], max_hold_ms: args[5],
                session_aware: args[6], exit_intent_id: args[7], exit_priority: args[8],
                exit_reason: args[9], status: args[10], filled_qty: args[11],
                remaining_qty: args[12], stale: args[13], last_checked_at: args[14],
                composite_identity: args[15], category: args[16], position_idx: args[17],
              };
              if (idx >= 0) self.state[idx] = { ...self.state[idx], ...row }; else self.state.push(row);
              return { meta: { changes: 1 } };
            }
            if (sql.includes("INSERT OR IGNORE INTO position_holding_state")) {
              const [id] = args;
              if (!self.state.find((r) => r.position_id === id)) {
                self.state.push({ position_id: args[0], strategy_id: args[1], opened_at: args[2], status: "ORPHAN_OPEN" });
              }
              return { meta: { changes: 1 } };
            }
            if (sql.includes("UPDATE position_holding_state") && sql.includes("status='EXIT_REQUESTED'")) {
              const [exitPriority, exitReason, exitIntentId, now, positionId, prio] = args;
              const row = self.state.find((r) => r.position_id === positionId);
              if (row && ["OPEN","HOLDING","PARTIALLY_CLOSED"].includes(row.status) && (row.exit_priority === null || row.exit_priority > prio)) {
                row.status = "EXIT_REQUESTED"; row.exit_priority = exitPriority; row.exit_reason = exitReason; row.exit_intent_id = exitIntentId; row.last_checked_at = now;
                return { meta: { changes: 1 } };
              }
              return { meta: { changes: 0 } };
            }
            if (sql.includes("UPDATE position_holding_state SET status=")) {
              const [status, now, id] = args;
              const row = self.state.find((r) => r.position_id === id);
              if (row) { row.status = status; row.last_checked_at = now; }
              return { meta: { changes: row ? 1 : 0 } };
            }
            if (sql.includes("UPDATE position_holding_state SET filled_qty=")) {
              const [filled, remaining, now, id] = args;
              const row = self.state.find((r) => r.position_id === id);
              if (row) { row.filled_qty = filled; row.remaining_qty = remaining; row.last_checked_at = now; }
              return { meta: { changes: row ? 1 : 0 } };
            }
            if (sql.includes("UPDATE position_holding_state SET stale=")) {
              const [stale, now, id] = args;
              const row = self.state.find((r) => r.position_id === id);
              if (row) { row.stale = stale; row.last_checked_at = now; }
              return { meta: { changes: row ? 1 : 0 } };
            }
            if (sql.includes("INSERT INTO position_holding_stats")) {
              self.stats.push({ position_id: args[0], strategy_id: args[1] });
              return { meta: { changes: 1 } };
            }
            return { meta: { changes: 0 } };
          },
          async first() {
            if (self.shouldFail) throw new Error("db fail");
            if (sql.includes("SELECT * FROM position_holding_state WHERE position_id")) {
              return self.state.find((r) => r.position_id === args[0]) || null;
            }
            return null;
          },
          async all() {
            if (self.shouldFail) throw new Error("db fail");
            if (sql.includes("WHERE status IN")) {
              return { results: self.state.filter((r) => ["OPEN","HOLDING","PARTIALLY_CLOSED","EXIT_REQUESTED","CLOSING","STALE"].includes(r.status)) };
            }
            return { results: [] };
          },
        };
      },
    };
  }
}

describe("D1PositionHoldingRepository", () => {
  it("upserts and retrieves", async () => {
    const db = new FakeD1() as any;
    const repo = new D1PositionHoldingRepository(db);
    await repo.upsertState({ id: "p1", strategyId: "s", entryTimeframe: "1h", openedAt: 100, filledQty: 1, remainingQty: 1, status: "HOLDING", exitPriority: null, exitReason: null, exitIntentId: null, clientOrderId: null, stale: false } as any);
    const r = await repo.getState("p1");
    expect(r?.id).toBe("p1");
  });
  it("duplicate upsert idempotent", async () => {
    const db = new FakeD1() as any;
    const repo = new D1PositionHoldingRepository(db);
    const rec = { id: "p1", strategyId: "s", entryTimeframe: "1h", openedAt: 100, filledQty: 1, remainingQty: 1, status: "HOLDING", exitPriority: null, exitReason: null, exitIntentId: null, clientOrderId: null, stale: false } as any;
    await repo.upsertState(rec);
    await repo.upsertState(rec);
    expect(db.state.length).toBe(1);
  });
  it("concurrent claim: only one wins", async () => {
    const db = new FakeD1() as any;
    db.state.push({ position_id: "p1", status: "HOLDING", exit_priority: null });
    const repo = new D1PositionHoldingRepository(db);
    const [a, b] = await Promise.all([
      repo.claimExit("p1", 6, "TIME_HOLD", "exit-p1-TIME_HOLD"),
      repo.claimExit("p1", 6, "TIME_HOLD", "exit-p1-TIME_HOLD"),
    ]);
    expect([a, b].filter(Boolean).length).toBe(1);
  });
  it("updates quantities", async () => {
    const db = new FakeD1() as any;
    db.state.push({ position_id: "p1", status: "HOLDING", filled_qty: 1, remaining_qty: 1 });
    const repo = new D1PositionHoldingRepository(db);
    await repo.updateQuantities("p1", 2, 0.5);
    expect(db.state[0].filled_qty).toBe(2);
    expect(db.state[0].remaining_qty).toBe(0.5);
  });
  it("marks stale", async () => {
    const db = new FakeD1() as any;
    db.state.push({ position_id: "p1", status: "HOLDING", stale: 0 });
    const repo = new D1PositionHoldingRepository(db);
    await repo.markStale("p1", true);
    expect(db.state[0].stale).toBe(1);
  });
  it("inserts orphan idempotently", async () => {
    const db = new FakeD1() as any;
    const repo = new D1PositionHoldingRepository(db);
    await repo.insertOrphan("p1", "s");
    await repo.insertOrphan("p1", "s");
    expect(db.state.length).toBe(1);
  });
  it("records stats", async () => {
    const db = new FakeD1() as any;
    const repo = new D1PositionHoldingRepository(db);
    await repo.recordStats({ positionId: "p1", strategyId: "s", entryTimeframe: "1h", holdingDurationMs: 10, exitReason: "TIME_HOLD", realizedPnl: 1, fees: 0.1, feesUnknown: false, partialFillCount: 0, entryTs: 1, exitTs: 2 } as any);
    expect(db.stats.length).toBe(1);
  });
  it("throws on db failure", async () => {
    const db = new FakeD1() as any;
    db.shouldFail = true;
    const repo = new D1PositionHoldingRepository(db);
    await expect(repo.upsertState({ id: "p1", strategyId: "s", entryTimeframe: null, openedAt: null, filledQty: 0, remainingQty: 0, status: "HOLDING", exitPriority: null, exitReason: null, exitIntentId: null, clientOrderId: null, stale: false } as any)).rejects.toThrow();
  });
  it("persists two open positions as two rows with distinct composite_identity values", async () => {
    const db = new FakeD1() as any;
    const repo = new D1PositionHoldingRepository(db);
    const base = { strategyId: "s", entryTimeframe: null, openedAt: null, filledQty: 1, remainingQty: 1, status: "HOLDING" as const, exitPriority: null, exitReason: null, exitIntentId: null, clientOrderId: null, stale: false };
    await repo.upsertState({ ...base, id: "pos-btc", symbol: "BTC/USDT", side: "long", category: "linear", positionIdx: 0 } as any);
    await repo.upsertState({ ...base, id: "pos-eth", symbol: "ETH/USDT", side: "short", category: "linear", positionIdx: 0 } as any);
    expect(db.state.length).toBe(2);
    const composites = db.state.map((r: any) => r.composite_identity);
    expect(new Set(composites).size).toBe(2);
    expect(composites).toContain("linear|BTC/USDT|long|0");
    expect(composites).toContain("linear|ETH/USDT|short|0");
    expect(db.state.map((r: any) => r.position_id).sort()).toEqual(["pos-btc", "pos-eth"]);
  });
});


