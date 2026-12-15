-- Migration: create_chat_rate_limits
-- D1-backed counters for AI chat rate limiting (per-user daily, global daily, global per-minute).
-- scope_key encodes the window, e.g. 'user:<userId>:<dayStartMs>', 'global_day:<dayStartMs>', 'global_min:<minuteStartMs>'.

CREATE TABLE IF NOT EXISTS chat_rate_limits (
  scope_key TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chat_rate_limits_window_start ON chat_rate_limits(window_start);
