import { Context } from "hono";
import { Env } from "../index";
import {
  NEW_USER_RISK_DEFAULTS,
  normalizeRiskMode,
  validateRiskPreferencesPayload,
} from "../engine/risk/RiskConfigValidator";

interface RiskPreferencesRow {
  risk_mode: string;
  stop_loss_percent: number;
  take_profit_percent: number;
  atr_stop_loss_multiplier: number;
  atr_take_profit_multiplier: number;
  max_risk_per_trade_usdt?: number | null;
  updated_at: string;
}

/**
 * GET /api/user/risk-preferences
 * Returns the authenticated user's permanently saved Risk Management preferences,
 * or the standard new-user defaults (PERCENTAGE: 1.5% SL, 3.0% TP, maxRiskPerTradeUsdt: null/OFF) if none saved yet.
 */
export async function handleGetRiskPreferences(
  c: Context<{ Bindings: Env }>
): Promise<Response> {
  try {
    const payload = c.get("jwtPayload") as { sub?: string } | undefined;
    const userId = payload?.sub;
    if (!userId) {
      c.status(401);
      return c.json({
        success: false,
        code: "UNAUTHORIZED",
        error: "Authentication required.",
      });
    }

    const row = await c.env.DB.prepare(
      `SELECT risk_mode, stop_loss_percent, take_profit_percent, atr_stop_loss_multiplier, atr_take_profit_multiplier, max_risk_per_trade_usdt, updated_at
       FROM user_risk_preferences
       WHERE user_id = ?`
    )
      .bind(userId)
      .first<RiskPreferencesRow>();

    if (!row) {
      return c.json({
        success: true,
        isDefault: true,
        riskMode: NEW_USER_RISK_DEFAULTS.riskMode,
        stopLossPercent: NEW_USER_RISK_DEFAULTS.stopLossPercent,
        takeProfitPercent: NEW_USER_RISK_DEFAULTS.takeProfitPercent,
        atrStopLossMultiplier: NEW_USER_RISK_DEFAULTS.atrStopLossMultiplier,
        atrTakeProfitMultiplier: NEW_USER_RISK_DEFAULTS.atrTakeProfitMultiplier,
        maxRiskPerTradeUsdt: NEW_USER_RISK_DEFAULTS.maxRiskPerTradeUsdt,
        updatedAt: null,
      });
    }

    const mode = normalizeRiskMode(row.risk_mode) ?? NEW_USER_RISK_DEFAULTS.riskMode;
    const savedMaxRisk =
      row.max_risk_per_trade_usdt !== undefined && row.max_risk_per_trade_usdt !== null
        ? Number(row.max_risk_per_trade_usdt)
        : null;

    return c.json({
      success: true,
      isDefault: false,
      riskMode: mode,
      stopLossPercent: Number(row.stop_loss_percent),
      takeProfitPercent: Number(row.take_profit_percent),
      atrStopLossMultiplier: Number(row.atr_stop_loss_multiplier),
      atrTakeProfitMultiplier: Number(row.atr_take_profit_multiplier),
      maxRiskPerTradeUsdt: savedMaxRisk !== null && Number.isFinite(savedMaxRisk) && savedMaxRisk > 0 ? savedMaxRisk : null,
      updatedAt: row.updated_at,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[riskPreferences] GET failed:", msg);
    c.status(500);
    return c.json({
      success: false,
      code: "RISK_PREFERENCES_LOAD_ERROR",
      error: "Failed to load risk management preferences.",
    });
  }
}

/**
 * PUT /api/user/risk-preferences
 * Validates and permanently stores the authenticated user's Risk Management preferences in D1.
 *
 * Strictly isolated from active TradingBot Durable Object state:
 * updating saved preferences NEVER mutates an already active bot session or open positions.
 */
export async function handleUpdateRiskPreferences(
  c: Context<{ Bindings: Env }>
): Promise<Response> {
  try {
    const payload = c.get("jwtPayload") as { sub?: string } | undefined;
    const userId = payload?.sub;
    if (!userId) {
      c.status(401);
      return c.json({
        success: false,
        code: "UNAUTHORIZED",
        error: "Authentication required.",
      });
    }

    let body: Record<string, any>;
    try {
      body = await c.req.json<Record<string, any>>();
    } catch {
      c.status(400);
      return c.json({
        success: false,
        code: "INVALID_JSON",
        error: "Request body must be valid JSON.",
      });
    }

    const validation = validateRiskPreferencesPayload(body);
    if (!validation.valid) {
      c.status(400);
      return c.json({
        success: false,
        code: validation.code,
        error: validation.error,
      });
    }

    const prefs = validation.value;
    const updatedAt = new Date().toISOString();

    await c.env.DB.prepare(
      `INSERT INTO user_risk_preferences (
         user_id,
         risk_mode,
         stop_loss_percent,
         take_profit_percent,
         atr_stop_loss_multiplier,
         atr_take_profit_multiplier,
         max_risk_per_trade_usdt,
         updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         risk_mode = excluded.risk_mode,
         stop_loss_percent = excluded.stop_loss_percent,
         take_profit_percent = excluded.take_profit_percent,
         atr_stop_loss_multiplier = excluded.atr_stop_loss_multiplier,
         atr_take_profit_multiplier = excluded.atr_take_profit_multiplier,
         max_risk_per_trade_usdt = excluded.max_risk_per_trade_usdt,
         updated_at = excluded.updated_at`
    )
      .bind(
        userId,
        prefs.riskMode,
        prefs.stopLossPercent,
        prefs.takeProfitPercent,
        prefs.atrStopLossMultiplier,
        prefs.atrTakeProfitMultiplier,
        prefs.maxRiskPerTradeUsdt,
        updatedAt
      )
      .run();

    return c.json({
      success: true,
      isDefault: false,
      riskMode: prefs.riskMode,
      stopLossPercent: prefs.stopLossPercent,
      takeProfitPercent: prefs.takeProfitPercent,
      atrStopLossMultiplier: prefs.atrStopLossMultiplier,
      atrTakeProfitMultiplier: prefs.atrTakeProfitMultiplier,
      maxRiskPerTradeUsdt: prefs.maxRiskPerTradeUsdt,
      warnings: validation.warnings,
      updatedAt,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[riskPreferences] PUT failed:", msg);
    c.status(500);
    return c.json({
      success: false,
      code: "RISK_PREFERENCES_SAVE_ERROR",
      error: "Failed to save risk management preferences.",
    });
  }
}
