CREATE TABLE IF NOT EXISTS position_holding_state (
  position_id TEXT PRIMARY KEY,
  strategy_id TEXT NOT NULL,
  entry_timeframe TEXT,
  opened_at INTEGER NOT NULL,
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
  last_checked_at INTEGER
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