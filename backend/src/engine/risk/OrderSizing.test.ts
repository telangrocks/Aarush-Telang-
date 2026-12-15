import { describe, it, expect } from 'vitest';
import { OrderSizing } from './OrderSizing';
import {
  RISK_LIMITS,
  NEW_USER_RISK_DEFAULTS,
  validateRiskParametersOverride,
  validateRiskPreferencesPayload,
} from './RiskConfigValidator';

describe('Phase 1C: OrderSizing.calculateRiskCappedNotional & RiskConfigValidator', () => {
  it('preserves legacy OrderSizing.calculateSize behavior unchanged', () => {
    const size = OrderSizing.calculateSize(1000, 1.5, 100, {
      accountRiskPercent: 1.0,
      maxExposureLimit: 50,
      atrStopLossMultiplier: 1.5,
      atrTakeProfitMultiplier: 2.0,
    });
    // 1% of 1000 = $10 risk; SL = 1.5% -> $666.67, capped by maxExposureLimit 50% = $500
    expect(size).toBeCloseTo(500, 6);
  });

  it('defaults NEW_USER_RISK_DEFAULTS.maxRiskPerTradeUsdt to null (strictly OFF by default)', () => {
    expect(NEW_USER_RISK_DEFAULTS.maxRiskPerTradeUsdt).toBeNull();
  });

  it('sizes XRPUSDT down from $25 budget to satisfy $0.25 max risk including estimated fee and slippage', () => {
    const res = OrderSizing.calculateRiskCappedNotional({
      entryPrice: 0.765,
      stopLossPrice: 0.765 * (1 - 0.015), // 1.5% SL
      maxRiskPerTradeUsdt: 0.25,
      configuredBudgetUsdt: 25,
      estimatedRoundTripFeeRate: 0.0012, // 0.12% Bybit taker RT
      estimatedSlippageBufferRate: 0.0015, // 0.15% est slippage
      qtyStep: 0.1,
      minOrderQty: 0.1,
      minNotional: 5,
    });

    expect(res.isEligible).toBe(true);
    expect(res.wasReducedByRiskSizing).toBe(true);
    // 0.25 / (0.015 + 0.0012 + 0.0015) = 0.25 / 0.0177 = $14.1243
    expect(res.riskCappedNotional).toBeCloseTo(14.1243, 3);
    // floor(14.1243 / 0.765 / 0.1) * 0.1 = 18.4 XRP -> $14.076
    expect(res.quantizedQty).toBeCloseTo(18.4, 6);
    expect(res.postRoundingNotional).toBeLessThanOrEqual(25);
    expect(res.postRoundingNotional).toBeGreaterThanOrEqual(5);
    expect(res.estimatedWorstCaseRiskUsdt).toBeLessThanOrEqual(0.25 + 1e-9);
    expect(res.estimatedRoundTripFeeRateUsed).toBe(0.0012);
    expect(res.estimatedSlippageBufferRateUsed).toBe(0.0015);
  });

  it('fails closed on ETHUSDT (0.01 minOrderQty = $14.50) at $0.25 max risk rather than rounding up', () => {
    const res = OrderSizing.calculateRiskCappedNotional({
      entryPrice: 1450,
      stopLossPrice: 1450 * (1 - 0.015), // 1.5% SL
      maxRiskPerTradeUsdt: 0.25,
      configuredBudgetUsdt: 25,
      estimatedRoundTripFeeRate: 0.0012,
      estimatedSlippageBufferRate: 0.0015,
      qtyStep: 0.01,
      minOrderQty: 0.01,
      minNotional: 5,
    });

    // $14.1243 / 1450 = 0.00974 ETH -> floors to 0 (< 0.01 minOrderQty) -> MUST reject!
    expect(res.isEligible).toBe(false);
    expect(res.rejectionCode).toBe('RISK_QTY_BELOW_MIN_ORDER_QTY');
    expect(res.quantizedQty).toBe(0);
  });

  it('passes ETHUSDT (0.01 minOrderQty = $14.50) when $0.35 max risk comfortably covers worst-case risk', () => {
    const res = OrderSizing.calculateRiskCappedNotional({
      entryPrice: 1450,
      stopLossPrice: 1450 * (1 - 0.015),
      maxRiskPerTradeUsdt: 0.35,
      configuredBudgetUsdt: 25,
      estimatedRoundTripFeeRate: 0.0012,
      estimatedSlippageBufferRate: 0.0015,
      qtyStep: 0.01,
      minOrderQty: 0.01,
      minNotional: 5,
    });

    expect(res.isEligible).toBe(true);
    expect(res.quantizedQty).toBe(0.01);
    expect(res.postRoundingNotional).toBeCloseTo(14.5, 4);
    // 14.50 * (0.015 + 0.0012 + 0.0015) = $0.25665 <= $0.35
    expect(res.estimatedWorstCaseRiskUsdt).toBeCloseTo(0.25665, 4);
    expect(res.estimatedWorstCaseRiskUsdt).toBeLessThanOrEqual(0.35);
    expect(res.postRoundingNotional).toBeLessThanOrEqual(25);
  });

  it('accounts for conservative 0.24% double-fee fallback (POWERUSDT / ATUSDT) cleanly', () => {
    const res = OrderSizing.calculateRiskCappedNotional({
      entryPrice: 0.15,
      stopLossPrice: 0.15 * (1 - 0.015),
      maxRiskPerTradeUsdt: 0.25,
      configuredBudgetUsdt: 25,
      // Omit estimatedRoundTripFeeRate & estimatedSlippageBufferRate -> uses defaults 0.0024 + 0.0015
      qtyStep: 1,
      minOrderQty: 1,
      minNotional: 5,
    });

    expect(res.isEligible).toBe(true);
    expect(res.estimatedRoundTripFeeRateUsed).toBe(RISK_LIMITS.DEFAULT_ESTIMATED_FALLBACK_ROUND_TRIP_FEE_RATE);
    expect(res.estimatedSlippageBufferRateUsed).toBe(RISK_LIMITS.DEFAULT_ESTIMATED_SLIPPAGE_BUFFER_RATE);
    // 0.25 / (0.015 + 0.0024 + 0.0015) = 0.25 / 0.0189 = $13.2275 -> floor(13.2275 / 0.15) = 88 qty ($13.20)
    expect(res.quantizedQty).toBe(88);
    expect(res.postRoundingNotional).toBeCloseTo(13.2, 6);
    expect(res.estimatedWorstCaseRiskUsdt).toBeLessThanOrEqual(0.25);
  });

  it('enforces configuredBudgetUsdt as an absolute hard upper limit even when maxRiskPerTradeUsdt is large', () => {
    const res = OrderSizing.calculateRiskCappedNotional({
      entryPrice: 0.5,
      stopLossPrice: 0.5 * (1 - 0.015),
      maxRiskPerTradeUsdt: 10.0, // Would allow ~$529 notional
      configuredBudgetUsdt: 25.0, // Hard upper cap!
      qtyStep: 1,
      minOrderQty: 1,
      minNotional: 5,
    });

    expect(res.isEligible).toBe(true);
    expect(res.wasReducedByRiskSizing).toBe(false);
    expect(res.riskCappedNotional).toBe(25);
    expect(res.postRoundingNotional).toBeLessThanOrEqual(25);
    expect(res.quantizedQty).toBe(50);
  });

  it('respects maxExposureUsdt cap when remaining exposure headroom is tighter than configured budget', () => {
    const res = OrderSizing.calculateRiskCappedNotional({
      entryPrice: 1.0,
      stopLossPrice: 0.985,
      maxRiskPerTradeUsdt: 5.0,
      configuredBudgetUsdt: 25.0,
      maxExposureUsdt: 12.0,
      qtyStep: 1,
      minOrderQty: 1,
      minNotional: 5,
    });

    expect(res.isEligible).toBe(true);
    expect(res.postRoundingNotional).toBeLessThanOrEqual(12);
    expect(res.quantizedQty).toBe(12);
  });

  it('rejects with RISK_NOTIONAL_BELOW_MIN_NOTIONAL when risk-capped notional falls under exchange $5 minimum', () => {
    const res = OrderSizing.calculateRiskCappedNotional({
      entryPrice: 0.5,
      stopLossPrice: 0.5 * (1 - 0.02),
      maxRiskPerTradeUsdt: 0.05, // 0.05 / 0.0239 = ~$2.09 < $5
      configuredBudgetUsdt: 25,
      qtyStep: 1,
      minOrderQty: 1,
      minNotional: 5,
    });

    expect(res.isEligible).toBe(false);
    expect(res.rejectionCode).toBe('RISK_NOTIONAL_BELOW_MIN_NOTIONAL');
  });

  it('rejects with STOP_LOSS_EXCEEDS_SAFE_LEVERAGE_MARGIN when SL reaches >= 70% of nominal liquidation distance', () => {
    // 50x leverage -> nominal liq at 2.0%, 70% safety margin = 1.4% -> 1.5% SL must fail closed
    const unsafe = OrderSizing.calculateRiskCappedNotional({
      entryPrice: 100,
      stopLossPrice: 98.5, // 1.5% SL
      maxRiskPerTradeUsdt: 1.0,
      configuredBudgetUsdt: 25,
      leverage: 50,
      qtyStep: 0.01,
      minOrderQty: 0.01,
      minNotional: 5,
    });
    expect(unsafe.isEligible).toBe(false);
    expect(unsafe.rejectionCode).toBe('STOP_LOSS_EXCEEDS_SAFE_LEVERAGE_MARGIN');

    // 10x leverage -> 70% safety margin = 7.0% -> 1.5% SL passes cleanly
    const safe = OrderSizing.calculateRiskCappedNotional({
      entryPrice: 100,
      stopLossPrice: 98.5,
      maxRiskPerTradeUsdt: 1.0,
      configuredBudgetUsdt: 25,
      leverage: 10,
      qtyStep: 0.01,
      minOrderQty: 0.01,
      minNotional: 5,
    });
    expect(safe.isEligible).toBe(true);
  });

  it('validates optional maxRiskPerTradeUsdt and configurable estimated fee/slippage rates in RiskConfigValidator', () => {
    // Null / omitted -> valid and OFF
    const offRes = validateRiskPreferencesPayload({
      riskMode: 'PERCENTAGE',
      stopLossPercent: 1.5,
      takeProfitPercent: 3.0,
      atrStopLossMultiplier: 1.5,
      atrTakeProfitMultiplier: 2.0,
    });
    expect(offRes.valid).toBe(true);
    if (offRes.valid) {
      expect(offRes.value.maxRiskPerTradeUsdt).toBeNull();
    }

    // Valid opt-in dollar risk
    const onRes = validateRiskPreferencesPayload({
      riskMode: 'PERCENTAGE',
      stopLossPercent: 1.5,
      takeProfitPercent: 3.0,
      atrStopLossMultiplier: 1.5,
      atrTakeProfitMultiplier: 2.0,
      maxRiskPerTradeUsdt: 0.356,
    });
    expect(onRes.valid).toBe(true);
    if (onRes.valid) {
      expect(onRes.value.maxRiskPerTradeUsdt).toBe(0.36);
    }

    // Invalid dollar risk values fail closed
    for (const bad of [0, -1, 0.01, 100_001, 'abc', Number.NaN]) {
      const r = validateRiskParametersOverride({
        riskMode: 'PERCENTAGE',
        stopLossPercent: 1.5,
        takeProfitPercent: 3.0,
        maxRiskPerTradeUsdt: bad,
      });
      expect(r.valid).toBe(false);
      if (!r.valid) expect(r.code).toBe('INVALID_MAX_RISK_PER_TRADE_USDT');
    }

    // Configurable fee & slippage rates validate within [0..0.05]
    const customRates = validateRiskParametersOverride({
      riskMode: 'PERCENTAGE',
      stopLossPercent: 1.5,
      takeProfitPercent: 3.0,
      maxRiskPerTradeUsdt: 0.5,
      estimatedFallbackRoundTripFeeRate: 0.0012,
      estimatedSlippageBufferRate: 0.002,
    });
    expect(customRates.valid).toBe(true);
    if (customRates.valid) {
      expect(customRates.value.estimatedFallbackRoundTripFeeRate).toBe(0.0012);
      expect(customRates.value.estimatedSlippageBufferRate).toBe(0.002);
    }

    const badFee = validateRiskParametersOverride({
      riskMode: 'PERCENTAGE',
      stopLossPercent: 1.5,
      takeProfitPercent: 3.0,
      estimatedFallbackRoundTripFeeRate: 0.1, // > 5% sanity bound
    });
    expect(badFee.valid).toBe(false);
    if (!badFee.valid) expect(badFee.code).toBe('INVALID_ESTIMATED_FEE_RATE');
  });
});
