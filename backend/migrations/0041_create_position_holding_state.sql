CREATE TABLE IF NOT EXISTS position_holding_state (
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
  composite_identity TEXT NOT NULL DEFAULT '',
  category TEXT,
  position_idx INTEGER
);

CREATE TABLE IF NOT EXISTS position_holding_stats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  position_id TEXT NOT NULL,
  strategy_id TEXT NOT NULL,
  entry_timeframe TEXT,
  holding_duration_ms INTEGER NOT NULL,
  exit_reason TEXT NOT NULL,
  realized_pnl REAL,
  fees REAL,
  fees_unknown INTEGER NOT NULL DEFAULT 0,
  partial_fill_count INTEGER NOT NULL DEFAULT 0,
  entry_ts INTEGER NOT NULL,
  exit_ts INTEGER NOT NULL,
  closed_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_phs_status ON position_holding_state (status);
CREATE INDEX IF NOT EXISTS idx_phs_composite ON position_holding_state (composite_identity);
