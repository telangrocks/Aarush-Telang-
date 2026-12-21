import type { PositionRecord, PositionStatus } from "./PositionHoldingManager";
import { buildCompositeIdentity } from "./PositionHoldingManager";

export interface PositionHoldingRepository {
  upsertState(record: PositionRecord): Promise<void>;
  getState(positionId: string): Promise<PositionRecord | null>;
  listOpen(): Promise<PositionRecord[]>;
  claimExit(positionId: string, exitPriority: number, exitReason: string, exitIntentId: string): Promise<boolean>;
  updateStatus(positionId: string, status: PositionStatus): Promise<void>;
  updateQuantities(positionId: string, filledQty: number, remainingQty: number): Promise<void>;
  markStale(positionId: string, stale: boolean): Promise<void>;
  insertOrphan(positionId: string, strategyId: string): Promise<void>;
  recordStats(stats: {
    positionId: string;
    strategyId: string;
    entryTimeframe: string | null;
    holdingDurationMs: number;
    exitReason: string;
    realizedPnl: number | null;
    fees: number | null;
    feesUnknown: boolean;
    partialFillCount: number;
    entryTs: number;
    exitTs: number;
  }): Promise<void>;
}

export class D1PositionHoldingRepository implements PositionHoldingRepository {
  constructor(private db: any) {}

  async upsertState(record: PositionRecord): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO position_holding_state
         (position_id, strategy_id, entry_timeframe, opened_at, min_hold_ms, max_hold_ms, session_aware, exit_intent_id, exit_priority, exit_reason, status, filled_qty, remaining_qty, stale, last_checked_at, composite_identity, category, position_idx)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(position_id) DO UPDATE SET
           strategy_id=excluded.strategy_id, entry_timeframe=excluded.entry_timeframe,
           opened_at=excluded.opened_at, min_hold_ms=excluded.min_hold_ms,
           max_hold_ms=excluded.max_hold_ms, session_aware=excluded.session_aware,
           exit_intent_id=excluded.exit_intent_id, exit_priority=excluded.exit_priority,
           exit_reason=excluded.exit_reason, status=excluded.status,
           filled_qty=excluded.filled_qty, remaining_qty=excluded.remaining_qty,
           stale=excluded.stale, last_checked_at=excluded.last_checked_at,
           composite_identity=excluded.composite_identity, category=excluded.category,
           position_idx=excluded.position_idx`,
      )
      .bind(
        record.id, record.strategyId, record.entryTimeframe, record.openedAt,
        null, null, 0, record.exitIntentId, record.exitPriority, record.exitReason,
        record.status, record.filledQty, record.remainingQty, record.stale ? 1 : 0, Date.now(),
        record.compositeIdentity ?? buildCompositeIdentity(record), record.category ?? null, record.positionIdx ?? null,
      )
      .run();
  }

  async getState(positionId: string): Promise<PositionRecord | null> {
    const row = await this.db
      .prepare("SELECT * FROM position_holding_state WHERE position_id = ?")
      .bind(positionId)
      .first();
    if (!row) return null;
    return {
      id: row.position_id,
      strategyId: row.strategy_id,
      entryTimeframe: row.entry_timeframe,
      openedAt: row.opened_at,
      filledQty: row.filled_qty,
      remainingQty: row.remaining_qty,
      status: row.status as PositionStatus,
      exitPriority: row.exit_priority,
      exitReason: row.exit_reason,
      exitIntentId: row.exit_intent_id,
      clientOrderId: null,
      stale: row.stale === 1,
    };
  }

  async listOpen(): Promise<PositionRecord[]> {
    const res = await this.db
      .prepare("SELECT * FROM position_holding_state WHERE status IN ('OPEN','HOLDING','PARTIALLY_CLOSED','EXIT_REQUESTED','CLOSING','STALE')")
      .all();
    return (res.results ?? []).map((row: any) => ({
      id: row.position_id,
      strategyId: row.strategy_id,
      entryTimeframe: row.entry_timeframe,
      openedAt: row.opened_at,
      filledQty: row.filled_qty,
      remainingQty: row.remaining_qty,
      status: row.status as PositionStatus,
      exitPriority: row.exit_priority,
      exitReason: row.exit_reason,
      exitIntentId: row.exit_intent_id,
      clientOrderId: null,
      stale: row.stale === 1,
    }));
  }

  async claimExit(positionId: string, exitPriority: number, exitReason: string, exitIntentId: string): Promise<boolean> {
    const res = await this.db
      .prepare(
        `UPDATE position_holding_state
         SET status='EXIT_REQUESTED', exit_priority=?, exit_reason=?, exit_intent_id=?, last_checked_at=?
         WHERE position_id=? AND status IN ('OPEN','HOLDING','PARTIALLY_CLOSED')
           AND (exit_priority IS NULL OR exit_priority > ?)`,
      )
      .bind(exitPriority, exitReason, exitIntentId, Date.now(), positionId, exitPriority)
      .run();
    return (res.meta?.changes ?? 0) > 0;
  }

  async updateStatus(positionId: string, status: PositionStatus): Promise<void> {
    await this.db
      .prepare("UPDATE position_holding_state SET status=?, last_checked_at=? WHERE position_id=?")
      .bind(status, Date.now(), positionId)
      .run();
  }

  async updateQuantities(positionId: string, filledQty: number, remainingQty: number): Promise<void> {
    await this.db
      .prepare("UPDATE position_holding_state SET filled_qty=?, remaining_qty=?, last_checked_at=? WHERE position_id=?")
      .bind(filledQty, remainingQty, Date.now(), positionId)
      .run();
  }

  async markStale(positionId: string, stale: boolean): Promise<void> {
    await this.db
      .prepare("UPDATE position_holding_state SET stale=?, last_checked_at=? WHERE position_id=?")
      .bind(stale ? 1 : 0, Date.now(), positionId)
      .run();
  }

  async insertOrphan(positionId: string, strategyId: string): Promise<void> {
    await this.db
      .prepare(
        `INSERT OR IGNORE INTO position_holding_state (position_id, strategy_id, opened_at, status, composite_identity) VALUES (?,?,?, 'ORPHAN_OPEN', ?)`,
      )
      .bind(positionId, strategyId, Date.now(), positionId)
      .run();
  }

  async recordStats(stats: {
    positionId: string;
    strategyId: string;
    entryTimeframe: string | null;
    holdingDurationMs: number;
    exitReason: string;
    realizedPnl: number | null;
    fees: number | null;
    feesUnknown: boolean;
    partialFillCount: number;
    entryTs: number;
    exitTs: number;
  }): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO position_holding_stats (position_id, strategy_id, entry_timeframe, holding_duration_ms, exit_reason, realized_pnl, fees, fees_unknown, partial_fill_count, entry_ts, exit_ts, closed_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .bind(
        stats.positionId, stats.strategyId, stats.entryTimeframe, stats.holdingDurationMs,
        stats.exitReason, stats.realizedPnl, stats.fees, stats.feesUnknown ? 1 : 0,
        stats.partialFillCount, stats.entryTs, stats.exitTs, Date.now(),
      )
      .run();
  }
}