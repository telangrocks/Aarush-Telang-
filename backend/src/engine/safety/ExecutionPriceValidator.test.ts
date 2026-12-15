import { describe, it, expect } from 'vitest';
import BigNumber from 'bignumber.js';
import {
  ExecutionPriceValidator,
  DEFAULT_EXECUTION_PRICE_THRESHOLDS,
} from './ExecutionPriceValidator';

describe('Phase 1D Option 2A: ExecutionPriceValidator', () => {
  describe('resolveExecutableBookPrice', () => {
    it('uses ask for BUY and bid for SELL with BigNumber support, falling back to last', () => {
      const ticker = {
        bid: new BigNumber('99.95'),
        ask: new BigNumber('100.05'),
        last: new BigNumber('100.00'),
      };

      expect(ExecutionPriceValidator.resolveExecutableBookPrice(ticker, 'BUY')).toEqual({
        price: 100.05,
        source: 'ASK',
      });
      expect(ExecutionPriceValidator.resolveExecutableBookPrice(ticker, 'SELL')).toEqual({
        price: 99.95,
        source: 'BID',
      });

      // Fallback to last when ask/bid absent
      expect(ExecutionPriceValidator.resolveExecutableBookPrice({ last: 50.25 }, 'BUY')).toEqual({
        price: 50.25,
        source: 'LAST',
      });
      expect(ExecutionPriceValidator.resolveExecutableBookPrice({ last: 50.25 }, 'SELL')).toEqual({
        price: 50.25,
        source: 'LAST',
      });
    });
  });

  describe('Order Type Scoping', () => {
    it('bypasses drift validation for LIMIT and TRIGGER orders', () => {
      const limitRes = ExecutionPriceValidator.validate({
        side: 'BUY',
        orderType: 'LIMIT',
        intendedEntryPrice: 100,
        stopLoss: 98.5,
        takeProfit: 103,
        liveExecutablePrice: 101.5, // Would fail MARKET drift checks
      });
      expect(limitRes.isValid).toBe(true);
      expect(limitRes.skippedReason).toBe('NON_MARKET_ORDER');

      const triggerRes = ExecutionPriceValidator.validate({
        side: 'SELL',
        orderType: 'TRIGGER',
        intendedEntryPrice: 100,
        stopLoss: 101.5,
        takeProfit: 97,
        liveExecutablePrice: 98.0,
      });
      expect(triggerRes.isValid).toBe(true);
      expect(triggerRes.skippedReason).toBe('NON_MARKET_ORDER');
    });
  });

  describe('MARKET Order Threshold Enforcement (15% R:R / 15% SL Expansion / 70% Breathing Room)', () => {
    it('has approved default thresholds (0.15, 0.15, 0.70)', () => {
      expect(DEFAULT_EXECUTION_PRICE_THRESHOLDS).toEqual({
        maxRrDegradationRatio: 0.15,
        maxSlExpansionRatio: 0.15,
        minSlBreathingRoomRatio: 0.70,
      });
    });

    it('passes clean MARKET BUY and SELL within all approved thresholds', () => {
      const buyRes = ExecutionPriceValidator.validate({
        side: 'BUY',
        orderType: 'MARKET',
        intendedEntryPrice: 100,
        stopLoss: 98.5, // SL dist = 1.5
        takeProfit: 103.0, // TP dist = 3.0 -> R:R = 2.0
        liveExecutablePrice: 100.1, // +6.67% SL expansion (1.6 vs 1.5), R:R = 2.9/1.6 = 1.8125 (90.6% retained)
        livePriceSource: 'ASK',
      });
      expect(buyRes.isValid).toBe(true);
      expect(buyRes.metrics?.livePriceSource).toBe('ASK');
      expect(buyRes.metrics?.intendedRR).toBeCloseTo(2.0, 4);
      expect(buyRes.metrics?.liveEffectiveRR).toBeCloseTo(1.8125, 4);

      const sellRes = ExecutionPriceValidator.validate({
        side: 'SELL',
        orderType: 'MARKET',
        intendedEntryPrice: 100,
        stopLoss: 101.5, // SL dist = 1.5
        takeProfit: 97.0, // TP dist = 3.0 -> R:R = 2.0
        liveExecutablePrice: 99.9, // +6.67% SL expansion for SELL
        livePriceSource: 'BID',
      });
      expect(sellRes.isValid).toBe(true);
      expect(sellRes.metrics?.livePriceSource).toBe('BID');
      expect(sellRes.metrics?.liveEffectiveRR).toBeCloseTo(1.8125, 4);
    });

    it('rejects MARKET BUY and SELL when SL distance expands by >15%', () => {
      // BUY: intended SL dist = 1.5, live price = 100.25 -> live SL dist = 1.75 (+16.7% > 15%)
      const buyRes = ExecutionPriceValidator.validate({
        side: 'BUY',
        orderType: 'MARKET',
        intendedEntryPrice: 100,
        stopLoss: 98.5,
        takeProfit: 103.0,
        liveExecutablePrice: 100.25,
        livePriceSource: 'ASK',
      });
      expect(buyRes.isValid).toBe(false);
      expect(buyRes.code).toBe('EXECUTION_SL_EXPANSION_EXCEEDED');
      expect(buyRes.metrics?.slDistanceRatio).toBeGreaterThan(1.15);

      // SELL: intended SL dist = 1.5, live price = 99.75 -> live SL dist = 1.75 (+16.7% > 15%)
      const sellRes = ExecutionPriceValidator.validate({
        side: 'SELL',
        orderType: 'MARKET',
        intendedEntryPrice: 100,
        stopLoss: 101.5,
        takeProfit: 97.0,
        liveExecutablePrice: 99.75,
        livePriceSource: 'BID',
      });
      expect(sellRes.isValid).toBe(false);
      expect(sellRes.code).toBe('EXECUTION_SL_EXPANSION_EXCEEDED');
    });

    it('rejects MARKET BUY and SELL when remaining SL breathing room drops below 70%', () => {
      // BUY: intended SL dist = 1.5, 70% = 1.05 -> live price 99.50 gives live SL dist = 1.00 (66.7% < 70%)
      const buyRes = ExecutionPriceValidator.validate({
        side: 'BUY',
        orderType: 'MARKET',
        intendedEntryPrice: 100,
        stopLoss: 98.5,
        takeProfit: 103.0,
        liveExecutablePrice: 99.5,
        livePriceSource: 'ASK',
      });
      expect(buyRes.isValid).toBe(false);
      expect(buyRes.code).toBe('EXECUTION_SL_BREATHING_ROOM_LOW');
      expect(buyRes.metrics?.slDistanceRatio).toBeLessThan(0.7);

      // SELL: intended SL dist = 1.5, live price = 100.50 -> live SL dist = 1.00 (66.7% < 70%)
      const sellRes = ExecutionPriceValidator.validate({
        side: 'SELL',
        orderType: 'MARKET',
        intendedEntryPrice: 100,
        stopLoss: 101.5,
        takeProfit: 97.0,
        liveExecutablePrice: 100.5,
        livePriceSource: 'BID',
      });
      expect(sellRes.isValid).toBe(false);
      expect(sellRes.code).toBe('EXECUTION_SL_BREATHING_ROOM_LOW');
    });

    it('rejects MARKET order when effective R:R degrades by >15% even while SL expansion is <=15%', () => {
      // Intended: entry=100, SL=98.5 (dist 1.5), TP=102.25 (dist 2.25) -> R:R = 1.50
      // Live price = 100.18:
      //   liveSlDist = 1.68 -> slDistanceRatio = 1.12 (+12% <= 15% OK!)
      //   liveTpDist = 2.07 -> liveRR = 2.07 / 1.68 = 1.2321 -> retention = 82.14% (degraded 17.86% > 15%!)
      const res = ExecutionPriceValidator.validate({
        side: 'BUY',
        orderType: 'MARKET',
        intendedEntryPrice: 100,
        stopLoss: 98.5,
        takeProfit: 102.25,
        liveExecutablePrice: 100.18,
        livePriceSource: 'ASK',
      });
      expect(res.isValid).toBe(false);
      expect(res.code).toBe('EFFECTIVE_RR_DEGRADED');
      expect(res.metrics?.slDistanceRatio).toBeLessThanOrEqual(1.15);
      expect(res.metrics?.rrRetentionRatio).toBeLessThan(0.85);
    });

    it('rejects MARKET order when opt-in Phase 1C maxRiskPerTradeUsdt would be exceeded at live price', () => {
      // Alert sized tightly at $0.25 max risk: entry=100, SL=98.5 (1.5%), TP=104 (R:R 2.67), qty=0.132
      // At entry=100: risk = 0.132 * (1.5 + 100 * 0.0039) = 0.132 * 1.89 = $0.24948 <= $0.25
      // Live ask ticks up to 100.10 (+6.67% SL expansion, R:R retention > 90%, so SL/RR checks pass)
      // Live risk = 0.132 * (1.60 + 100.10 * 0.0039) = 0.132 * 1.99039 = $0.26273 > $0.25!
      const res = ExecutionPriceValidator.validate({
        side: 'BUY',
        orderType: 'MARKET',
        intendedEntryPrice: 100,
        stopLoss: 98.5,
        takeProfit: 104.0,
        liveExecutablePrice: 100.1,
        livePriceSource: 'ASK',
        approvedQuantity: 0.132,
        maxRiskPerTradeUsdt: 0.25,
        estimatedRoundTripFeeRate: 0.0024,
        estimatedSlippageBufferRate: 0.0015,
      });

      expect(res.isValid).toBe(false);
      expect(res.code).toBe('EXECUTION_DOLLAR_RISK_EXCEEDED');
      expect(res.metrics?.liveEstimatedWorstCaseRiskUsdt).toBeGreaterThan(0.25);
    });

    it('rejects immediately if live price breached SL or TP (defense-in-depth)', () => {
      const slBreach = ExecutionPriceValidator.validate({
        side: 'BUY',
        orderType: 'MARKET',
        intendedEntryPrice: 100,
        stopLoss: 98.5,
        takeProfit: 103.0,
        liveExecutablePrice: 98.4,
      });
      expect(slBreach.isValid).toBe(false);
      expect(slBreach.code).toBe('PRICE_BREACHED_STOP_LOSS');

      const tpBreach = ExecutionPriceValidator.validate({
        side: 'BUY',
        orderType: 'MARKET',
        intendedEntryPrice: 100,
        stopLoss: 98.5,
        takeProfit: 103.0,
        liveExecutablePrice: 103.1,
      });
      expect(tpBreach.isValid).toBe(false);
      expect(tpBreach.code).toBe('PRICE_BREACHED_TAKE_PROFIT');
    });
  });

  describe('computePostFillSlippageAudit (Read-Only Telemetry)', () => {
    it('accurately computes adverse slippage, favorable price improvement, and effective fill R:R', () => {
      // BUY with adverse fill slippage: alert entry 100, filled at 100.20 (+20 bps)
      const adverseBuy = ExecutionPriceValidator.computePostFillSlippageAudit({
        side: 'BUY',
        alertEntryPrice: 100,
        actualFillPrice: 100.2,
        stopLoss: 98.5,
        takeProfit: 103.0,
        quantity: 0.25,
        maxRiskPerTradeUsdt: 0.5,
      });
      expect(adverseBuy).not.toBeNull();
      expect(adverseBuy!.slippageBps).toBeCloseTo(20, 2);
      expect(adverseBuy!.intendedRR).toBeCloseTo(2.0, 4);
      // actualSlDist = 1.70, actualTpDist = 2.80 -> effectiveFillRR = 1.6471
      expect(adverseBuy!.effectiveFillRR).toBeCloseTo(1.6471, 3);
      expect(adverseBuy!.rrDegradationPct).toBeCloseTo(17.65, 1);
      expect(adverseBuy!.slExpansionPct).toBeCloseTo(13.33, 1);
      expect(adverseBuy!.actualPriceBreachedSl).toBe(false);
      expect(adverseBuy!.estimatedActualSlLossUsdt).toBeCloseTo(0.25 * 1.7, 5);

      // SELL with favorable price improvement: alert entry 100, filled higher at 100.10 (-10 bps)
      const improvedSell = ExecutionPriceValidator.computePostFillSlippageAudit({
        side: 'SELL',
        alertEntryPrice: 100,
        actualFillPrice: 100.1,
        stopLoss: 101.5,
        takeProfit: 97.0,
        quantity: 0.25,
      });
      expect(improvedSell).not.toBeNull();
      expect(improvedSell!.slippageBps).toBeCloseTo(-10, 2);
      expect(improvedSell!.effectiveFillRR).toBeGreaterThan(2.0);
      expect(improvedSell!.rrDegradationPct).toBeLessThan(0);
    });
  });
});
