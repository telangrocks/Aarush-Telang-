import { RiskMode, RiskParameters } from './RiskParameters';

export const RISK_LIMITS = {
  PERCENTAGE_SL_MIN: 0.5,
  PERCENTAGE_SL_MAX: 5.0,
  PERCENTAGE_TP_MIN: 1.0,
  PERCENTAGE_TP_MAX: 15.0,
  ATR_SL_MIN: 0.5,
  ATR_SL_MAX: 5.0,
  ATR_TP_MIN: 1.0,
  ATR_TP_MAX: 5.0,
  RECOMMENDED_MIN_RR: 1.5,
  MAX_RISK_PER_TRADE_MIN_USDT: 0.05,
  MAX_RISK_PER_TRADE_MAX_USDT: 100_000,
  DEFAULT_ESTIMATED_FALLBACK_ROUND_TRIP_FEE_RATE: 0.0024, // 0.24% configurable conservative RT fallback
  DEFAULT_ESTIMATED_SLIPPAGE_BUFFER_RATE: 0.0015, // 0.15% configurable estimated slippage buffer
  ESTIMATED_RATE_MAX: 0.05, // 5% upper sanity bound for configurable fee/slippage estimates
} as const;

export const NEW_USER_RISK_DEFAULTS = {
  riskMode: 'PERCENTAGE' as RiskMode,
  stopLossPercent: 1.5,
  takeProfitPercent: 3.0,
  atrStopLossMultiplier: 1.5,
  atrTakeProfitMultiplier: 2.0,
  maxRiskPerTradeUsdt: null as number | null, // Opt-in OFF by default — no default dollar-risk introduced
} as const;

export interface RiskPreferencesRecord {
  riskMode: RiskMode;
  stopLossPercent: number;
  takeProfitPercent: number;
  atrStopLossMultiplier: number;
  atrTakeProfitMultiplier: number;
  maxRiskPerTradeUsdt: number | null;
}

export type RiskValidationResult<T> =
  | { valid: true; value: T; warnings: string[] }
  | { valid: false; code: string; error: string };

export function normalizeRiskMode(raw: unknown): RiskMode | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (typeof raw !== 'string') {
    return null;
  }
  const upper = raw.trim().toUpperCase();
  if (upper === 'ATR') return 'ATR';
  if (upper === 'PERCENTAGE') return 'PERCENTAGE';
  return null;
}

function parseFiniteNumber(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'boolean') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/**
 * Validates execution safety limits in strategy overrides. The legacy mode is
 * retained solely to preserve the percentage-mode stop-noise safety check.
 */
export function validateRiskParametersOverride(
  raw: Record<string, any> | undefined
): RiskValidationResult<Partial<RiskParameters>> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, code: 'INVALID_RISK_CONFIGURATION', error: 'riskParameters must be a valid object.' };
  }

  const warnings: string[] = [];
  const normalized: Partial<RiskParameters> = {};

  if (raw.riskMode !== undefined && raw.riskMode !== null) {
    const mode = normalizeRiskMode(raw.riskMode);
    if (!mode) return { valid: false, code: 'INVALID_RISK_MODE', error: 'Invalid riskMode.' };
    normalized.riskMode = mode;
  }

  // Only execution safety limits remain active in strategy overrides.
  // Optional Phase 1C opt-in maxRiskPerTradeUsdt (strictly null/undefined = OFF by default)
  if (raw.maxRiskPerTradeUsdt !== undefined && raw.maxRiskPerTradeUsdt !== null) {
    const parsedMaxRisk = parseFiniteNumber(raw.maxRiskPerTradeUsdt);
    if (
      parsedMaxRisk === null ||
      parsedMaxRisk < RISK_LIMITS.MAX_RISK_PER_TRADE_MIN_USDT ||
      parsedMaxRisk > RISK_LIMITS.MAX_RISK_PER_TRADE_MAX_USDT
    ) {
      return {
        valid: false,
        code: 'INVALID_MAX_RISK_PER_TRADE_USDT',
        error: `Invalid maxRiskPerTradeUsdt: ${String(raw.maxRiskPerTradeUsdt)}. Must be between $${RISK_LIMITS.MAX_RISK_PER_TRADE_MIN_USDT} and $${RISK_LIMITS.MAX_RISK_PER_TRADE_MAX_USDT} USDT when enabled.`,
      };
    }
    normalized.maxRiskPerTradeUsdt = Math.round(parsedMaxRisk * 100) / 100;
  } else if (raw.maxRiskPerTradeUsdt === null) {
    normalized.maxRiskPerTradeUsdt = null;
  }

  // Optional configurable estimated fallback round-trip fee rate
  if (raw.estimatedFallbackRoundTripFeeRate !== undefined && raw.estimatedFallbackRoundTripFeeRate !== null) {
    const parsedFeeRate = parseFiniteNumber(raw.estimatedFallbackRoundTripFeeRate);
    if (parsedFeeRate === null || parsedFeeRate < 0 || parsedFeeRate > RISK_LIMITS.ESTIMATED_RATE_MAX) {
      return {
        valid: false,
        code: 'INVALID_ESTIMATED_FEE_RATE',
        error: `Invalid estimatedFallbackRoundTripFeeRate: ${String(raw.estimatedFallbackRoundTripFeeRate)}. Must be between 0 and ${RISK_LIMITS.ESTIMATED_RATE_MAX}.`,
      };
    }
    normalized.estimatedFallbackRoundTripFeeRate = parsedFeeRate;
  }

  // Optional configurable estimated slippage buffer rate
  if (raw.estimatedSlippageBufferRate !== undefined && raw.estimatedSlippageBufferRate !== null) {
    const parsedSlipRate = parseFiniteNumber(raw.estimatedSlippageBufferRate);
    if (parsedSlipRate === null || parsedSlipRate < 0 || parsedSlipRate > RISK_LIMITS.ESTIMATED_RATE_MAX) {
      return {
        valid: false,
        code: 'INVALID_ESTIMATED_SLIPPAGE_RATE',
        error: `Invalid estimatedSlippageBufferRate: ${String(raw.estimatedSlippageBufferRate)}. Must be between 0 and ${RISK_LIMITS.ESTIMATED_RATE_MAX}.`,
      };
    }
    normalized.estimatedSlippageBufferRate = parsedSlipRate;
  }

  return { valid: true, value: normalized, warnings };
}

/**
 * Validates a full user risk-preferences payload for PUT /api/user/risk-preferences.
 * Stores both Percentage and ATR values permanently so switching modes preserves user values.
 */
export function validateRiskPreferencesPayload(
  raw: Record<string, any> | undefined
): RiskValidationResult<RiskPreferencesRecord> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, code: 'INVALID_RISK_CONFIGURATION', error: 'Request body must be a JSON object.' };
  }

  const mode = normalizeRiskMode(raw.riskMode);
  if (!mode) {
    return {
      valid: false,
      code: 'INVALID_RISK_MODE',
      error: `Invalid riskMode: ${String(raw.riskMode)}. Must be 'PERCENTAGE' or 'ATR'.`,
    };
  }

  const slPct = parseFiniteNumber(raw.stopLossPercent);
  if (slPct === null || slPct < RISK_LIMITS.PERCENTAGE_SL_MIN || slPct > RISK_LIMITS.PERCENTAGE_SL_MAX) {
    return {
      valid: false,
      code: 'INVALID_STOP_LOSS_PERCENT',
      error: `Invalid stopLossPercent: ${String(raw.stopLossPercent)}. Must be between ${RISK_LIMITS.PERCENTAGE_SL_MIN.toFixed(1)}% and ${RISK_LIMITS.PERCENTAGE_SL_MAX.toFixed(1)}%.`,
    };
  }

  const tpPct = parseFiniteNumber(raw.takeProfitPercent);
  if (tpPct === null || tpPct < RISK_LIMITS.PERCENTAGE_TP_MIN || tpPct > RISK_LIMITS.PERCENTAGE_TP_MAX) {
    return {
      valid: false,
      code: 'INVALID_TAKE_PROFIT_PERCENT',
      error: `Invalid takeProfitPercent: ${String(raw.takeProfitPercent)}. Must be between ${RISK_LIMITS.PERCENTAGE_TP_MIN.toFixed(1)}% and ${RISK_LIMITS.PERCENTAGE_TP_MAX.toFixed(1)}%.`,
    };
  }

  if (tpPct <= slPct) {
    return {
      valid: false,
      code: 'INVALID_PERCENTAGE_RISK_REWARD',
      error: `takeProfitPercent (${tpPct}%) must be strictly greater than stopLossPercent (${slPct}%).`,
    };
  }

  const atrSl = parseFiniteNumber(raw.atrStopLossMultiplier);
  if (atrSl === null || atrSl < RISK_LIMITS.ATR_SL_MIN || atrSl > RISK_LIMITS.ATR_SL_MAX) {
    return {
      valid: false,
      code: 'INVALID_ATR_STOP_LOSS',
      error: `Invalid atrStopLossMultiplier: ${String(raw.atrStopLossMultiplier)}. Must be between ${RISK_LIMITS.ATR_SL_MIN.toFixed(1)} and ${RISK_LIMITS.ATR_SL_MAX.toFixed(1)}.`,
    };
  }

  const atrTp = parseFiniteNumber(raw.atrTakeProfitMultiplier);
  if (atrTp === null || atrTp < RISK_LIMITS.ATR_TP_MIN || atrTp > RISK_LIMITS.ATR_TP_MAX) {
    return {
      valid: false,
      code: 'INVALID_ATR_TAKE_PROFIT',
      error: `Invalid atrTakeProfitMultiplier: ${String(raw.atrTakeProfitMultiplier)}. Must be between ${RISK_LIMITS.ATR_TP_MIN.toFixed(1)} and ${RISK_LIMITS.ATR_TP_MAX.toFixed(1)}.`,
    };
  }

  let maxRiskPerTradeUsdt: number | null = null;
  if (raw.maxRiskPerTradeUsdt !== undefined && raw.maxRiskPerTradeUsdt !== null) {
    const parsedMaxRisk = parseFiniteNumber(raw.maxRiskPerTradeUsdt);
    if (
      parsedMaxRisk === null ||
      parsedMaxRisk < RISK_LIMITS.MAX_RISK_PER_TRADE_MIN_USDT ||
      parsedMaxRisk > RISK_LIMITS.MAX_RISK_PER_TRADE_MAX_USDT
    ) {
      return {
        valid: false,
        code: 'INVALID_MAX_RISK_PER_TRADE_USDT',
        error: `Invalid maxRiskPerTradeUsdt: ${String(raw.maxRiskPerTradeUsdt)}. Must be between $${RISK_LIMITS.MAX_RISK_PER_TRADE_MIN_USDT} and $${RISK_LIMITS.MAX_RISK_PER_TRADE_MAX_USDT} USDT when enabled.`,
      };
    }
    maxRiskPerTradeUsdt = Math.round(parsedMaxRisk * 100) / 100;
  }

  const warnings: string[] = [];
  if (mode === 'PERCENTAGE') {
    const rr = tpPct / slPct;
    if (rr < RISK_LIMITS.RECOMMENDED_MIN_RR) {
      warnings.push(
        `Risk:Reward ratio (${rr.toFixed(2)}:1) is below recommended 1.5:1.`
      );
    }
  }

  return {
    valid: true,
    value: {
      riskMode: mode,
      stopLossPercent: Math.round(slPct * 100) / 100,
      takeProfitPercent: Math.round(tpPct * 100) / 100,
      atrStopLossMultiplier: Math.round(atrSl * 100) / 100,
      atrTakeProfitMultiplier: Math.round(atrTp * 100) / 100,
      maxRiskPerTradeUsdt,
    },
    warnings,
  };
}
