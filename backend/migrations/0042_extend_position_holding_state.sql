-- 0042_extend_position_holding_state.sql
PRAGMA foreign_keys = OFF;

CREATE TABLE position_holding_state_new (
  position_id TEXT PRIMARY KEY,
  strategy_id TEXT NOT NULL,
  entry_timeframe TEXT,
  opened_at INTEGER,
  min_hold_ms INTEGER,
  max_hold_ms INTEGER,
  session_aware INTEGER NOT NULL DEFAULT 0,
  exit_intent_id TEXT,
  exit_priority INTEGER,
  exit_reason TEXT,
  status TEXT NOT NULL DEFAULT 'HOLDING',
  filled_qty REAL NOT NULL DEFAULT 0,
  remaining_qty REAL NOT NULL DEFAULT 0,
  stale INTEGER NOT NULL DEFAULT 0,
  last_checked_at INTEGER,
  closed_at INTEGER,
  realized_pnl REAL,
  fees_paid REAL,
  last_reconciled_at INTEGER,
  composite_identity TEXT NOT NULL,
  category TEXT,
  position_idx INTEGER
);

INSERT INTO position_holding_state_new (
  position_id, strategy_id, entry_timeframe, opened_at, min_hold_ms, max_hold_ms,
  session_aware, exit_intent_id, exit_priority, exit_reason, status, filled_qty,
  remaining_qty, stale, last_checked_at, composite_identity
)
SELECT position_id, strategy_id, entry_timeframe, opened_at, min_hold_ms, max_hold_ms,
  session_aware, exit_intent_id, exit_priority, exit_reason, status, filled_qty,
  remaining_qty, stale, last_checked_at, 'legacy|' || position_id
FROM position_holding_state;

DROP TABLE position_holding_state;
ALTER TABLE position_holding_state_new RENAME TO position_holding_state;

CREATE INDEX IF NOT EXISTS idx_phs_status ON position_holding_state (status);
CREATE INDEX IF NOT EXISTS idx_phs_composite ON position_holding_state (composite_identity);

PRAGMA foreign_keys = ON;
