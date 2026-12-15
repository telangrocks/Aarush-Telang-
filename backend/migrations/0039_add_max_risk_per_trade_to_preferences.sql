-- Migration 0039: Add optional opt-in max_risk_per_trade_usdt preference column (Phase 1C)
-- Strictly NULL (OFF) by default; no default dollar-risk value is introduced.
ALTER TABLE user_risk_preferences ADD COLUMN max_risk_per_trade_usdt REAL DEFAULT NULL;
