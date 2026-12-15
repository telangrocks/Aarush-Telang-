-- Migration 0038: Permanent per-user Risk Management preferences (Phase 1B)
-- Stores saved user risk preferences independently from active TradingBot Durable Object session snapshots.
CREATE TABLE IF NOT EXISTS user_risk_preferences (
  user_id TEXT PRIMARY KEY,
  risk_mode TEXT NOT NULL DEFAULT 'PERCENTAGE' CHECK (risk_mode IN ('PERCENTAGE', 'ATR')),
  stop_loss_percent REAL NOT NULL DEFAULT 1.5,
  take_profit_percent REAL NOT NULL DEFAULT 3.0,
  atr_stop_loss_multiplier REAL NOT NULL DEFAULT 1.5,
  atr_take_profit_multiplier REAL NOT NULL DEFAULT 2.0,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
