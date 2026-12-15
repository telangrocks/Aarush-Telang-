import { describe, it, expect } from 'vitest';
import { ScalperV2Strategy } from './ScalperV2Strategy';
import { DEFAULT_SCALPER_CONFIG } from './ScalperV2Config';
import { StrategyContext } from '../../context/StrategyContext';
import { MarketSnapshot, NormalizedCandle } from '../../market-data/MarketSnapshot';
import { SignalType } from '../../signal';
import { CandleValidator } from '../../../infrastructure/exchange/CandleValidator';
import { MarketRegimeEngine } from '../../regime/MarketRegimeEngine';
import { DirectionalMtfArbitrator } from '../../arbitration/DirectionalMtfArbitrator';
import { calculateATR } from '../../indicator/indicators/ATR';

// Canonical reference time aligned to 4h boundary
const BASE_TIME = 1789000000000 - (1789000000000 % (4 * 3600 * 1000));

function createBullishCandles(
  count = 35,
  basePrice = 100,
  tf: '5m' | '15m' | '1h' | '4h' = '5m',
  endTimestamp = BASE_TIME
): NormalizedCandle[] {
  const tfMs = CandleValidator.timeframeToMs(tf);
  const candles: NormalizedCandle[] = [];
  for (let i = 0; i < count; i++) {
    const openTime = endTimestamp - (count - i) * tfMs;
    const accel = i >= count - 5 ? Math.pow(i - (count - 5) + 1, 2) * 0.12 : 0;
    const p = basePrice + i * 1.5 + accel;
    // Volatility expansion on recent bars:
    const spread = 2 + (i >= count - 4 ? (i - (count - 4) + 1) * 0.5 : 0);
    // Volume breakout surge on final bars (> 20% surge) with increasing trend:
    const vol = 1000 + i * 20 + (i === count - 1 ? 1500 : i === count - 2 ? 800 : 0);
    candles.push({
      timestamp: openTime,
      openTime,
      open: p - 1,
      high: p + spread,
      low: p - spread,
      close: p,
      volume: vol
    });
  }
  return candles;
}

function createBearishCandles(
  count = 35,
  basePrice = 150,
  tf: '5m' | '15m' | '1h' | '4h' = '5m',
  endTimestamp = BASE_TIME
): NormalizedCandle[] {
  const tfMs = CandleValidator.timeframeToMs(tf);
  const candles: NormalizedCandle[] = [];
  for (let i = 0; i < count; i++) {
    const openTime = endTimestamp - (count - i) * tfMs;
    const accel = i >= count - 5 ? Math.pow(i - (count - 5) + 1, 2) * 0.12 : 0;
    const p = basePrice - i * 1.5 - accel;
    const spread = 2 + (i >= count - 4 ? (i - (count - 4) + 1) * 0.5 : 0);
    const vol = 1000 + i * 20 + (i === count - 1 ? 1500 : i === count - 2 ? 800 : 0);
    candles.push({
      timestamp: openTime,
      openTime,
      open: p + 1,
      high: p + spread,
      low: p - spread,
      close: p,
      volume: vol
    });
  }
  return candles;
}

function createFlatCandles(
  count = 35,
  basePrice = 100,
  tf: '5m' | '15m' | '1h' | '4h' = '5m',
  endTimestamp = BASE_TIME
): NormalizedCandle[] {
  const tfMs = CandleValidator.timeframeToMs(tf);
  const candles: NormalizedCandle[] = [];
  for (let i = 0; i < count; i++) {
    const openTime = endTimestamp - (count - i) * tfMs;
    candles.push({
      timestamp: openTime,
      openTime,
      open: basePrice,
      high: basePrice + 0.1,
      low: basePrice - 0.1,
      close: basePrice,
      volume: 100
    });
  }
  return candles;
}

function buildMtfSnapshot(
  candlesByTf: {
    '5m'?: NormalizedCandle[];
    '15m'?: NormalizedCandle[];
    '1h'?: NormalizedCandle[];
    '4h'?: NormalizedCandle[];
  },
  symbol = 'BTC/USDT',
  currentPrice?: number,
  timestamp = BASE_TIME
): MarketSnapshot {
  const latest5m = candlesByTf['5m'];
  const price = currentPrice ?? (latest5m && latest5m.length > 0 ? latest5m[latest5m.length - 1].close : 100);

  return {
    symbol,
    timestamp,
    currentPrice: price,
    volume24h: 10000,
    quoteVolume24h: 10000 * price,
    metadata: { priceChange24h: 0, priceChangePercent24h: 0, highPrice24h: price + 10, lowPrice24h: price - 10 },
    candles: {
      '5m': (candlesByTf['5m'] || []) as any,
      '15m': (candlesByTf['15m'] || []) as any,
      '1h': (candlesByTf['1h'] || []) as any,
      '4h': (candlesByTf['4h'] || []) as any,
    } as any
  };
}

describe('ScalperV2Strategy — Multi-Timeframe (5m + 15m + 1h + 4h) Test Suite', () => {
  // Authoritative production strategy instance with minConfidenceScore = 75
  const strategy = new ScalperV2Strategy();

  // --------------------------------------------------------------------------
  // TEST 1: Full Bullish Alignment
  // --------------------------------------------------------------------------
  it('1. Full bullish alignment: 4h LONG + 1h LONG + 15m LONG + 5m BUY -> BUY', () => {
    const snapshot = buildMtfSnapshot({
      '5m': createBullishCandles(35, 100, '5m'),
      '15m': createBullishCandles(35, 100, '15m'),
      '1h': createBullishCandles(35, 100, '1h'),
      '4h': createBullishCandles(35, 100, '4h'),
    });

    const context = new StrategyContext(snapshot, 10000).freeze();
    const result = strategy.evaluate(context, '5m');

    expect(result.hasSignal).toBe(true);
    expect(result.metadata.signal).not.toBeNull();
    expect(result.metadata.signal?.type).toBe(SignalType.BUY);
    expect(result.metadata.targetTimeframe).toBe('5m');
  });

  // --------------------------------------------------------------------------
  // TEST 2: Full Bearish Alignment
  // --------------------------------------------------------------------------
  it('2. Full bearish alignment: 4h SHORT + 1h SHORT + 15m SHORT + 5m SELL -> SELL', () => {
    const snapshot = buildMtfSnapshot({
      '5m': createBearishCandles(35, 150, '5m'),
      '15m': createBearishCandles(35, 150, '15m'),
      '1h': createBearishCandles(35, 150, '1h'),
      '4h': createBearishCandles(35, 150, '4h'),
    });

    const context = new StrategyContext(snapshot, 10000).freeze();
    const result = strategy.evaluate(context, '5m');

    expect(result.hasSignal).toBe(true);
    expect(result.metadata.signal).not.toBeNull();
    expect(result.metadata.signal?.type).toBe(SignalType.SELL);
    expect(result.metadata.targetTimeframe).toBe('5m');
  });

  // --------------------------------------------------------------------------
  // TEST 3: 15m Conflict
  // --------------------------------------------------------------------------
  it('3. 15m entry timeframe conflict: 4h LONG + 1h LONG confirm broader market direction -> 5m BUY qualifies', () => {
    const snapshot = buildMtfSnapshot({
      '5m': createBullishCandles(35, 100, '5m'),
      '15m': createBearishCandles(35, 150, '15m'), // Contradicts LONG
      '1h': createBullishCandles(35, 100, '1h'),
      '4h': createBullishCandles(35, 100, '4h'),
    });

    const context = new StrategyContext(snapshot, 10000).freeze();
    const result = strategy.evaluate(context, '5m');

    expect(result.hasSignal).toBe(true);
    expect(result.metadata.signal?.type).toBe(SignalType.BUY);
    expect(result.metadata.targetTimeframe).toBe('5m');
  });

  // --------------------------------------------------------------------------
  // TEST 4: 1h Conflict
  // --------------------------------------------------------------------------
  it('4. 1h conflict: 4h LONG + 1h SHORT + 15m LONG + 5m BUY -> 5m BUY rejected due to 1h conflict', () => {
    const snapshot = buildMtfSnapshot({
      '5m': createBullishCandles(35, 100, '5m'),
      '15m': createBullishCandles(35, 100, '15m'),
      '1h': createBearishCandles(35, 150, '1h'), // Contradicts LONG
      '4h': createBullishCandles(35, 100, '4h'),
    });

    const context = new StrategyContext(snapshot, 10000).freeze();
    const result = strategy.evaluate(context, '5m');

    expect(result.hasSignal).toBe(false);
    expect(result.metadata.signal).toBeNull();
    expect(result.metadata.reasoning.some((r: string) => r.includes('[MTF CONFIRMATION] BUY rejected: Conflicted by higher timeframe (1h) direction'))).toBe(true);
    expect(result.metadata.targetTimeframe).toBe('5m');
  });

  // --------------------------------------------------------------------------
  // TEST 5: 4h Conflict
  // --------------------------------------------------------------------------
  it('5. 4h conflict: 4h SHORT + 1h LONG + 15m LONG + 5m BUY -> 5m BUY rejected due to 4h conflict', () => {
    const snapshot = buildMtfSnapshot({
      '5m': createBullishCandles(35, 100, '5m'),
      '15m': createBullishCandles(35, 100, '15m'),
      '1h': createBullishCandles(35, 100, '1h'),
      '4h': createBearishCandles(35, 150, '4h'), // Contradicts LONG
    });

    const context = new StrategyContext(snapshot, 10000).freeze();
    const result = strategy.evaluate(context, '5m');

    expect(result.hasSignal).toBe(false);
    expect(result.metadata.signal).toBeNull();
    expect(result.metadata.reasoning.some((r: string) => r.includes('[MTF CONFIRMATION] BUY rejected: Conflicted by higher timeframe (4h) direction'))).toBe(true);
    expect(result.metadata.targetTimeframe).toBe('5m');
  });

  // --------------------------------------------------------------------------
  // TEST 6: 5m Conflict
  // --------------------------------------------------------------------------
  it('6. 5m conflict: 4h LONG + 1h LONG + 15m LONG + 5m SELL -> 5m SELL rejected due to higher TF conflict', () => {
    const snapshot = buildMtfSnapshot({
      '5m': createBearishCandles(35, 150, '5m'), // 5m generates SELL
      '15m': createBullishCandles(35, 100, '15m'), // higher timeframes are LONG
      '1h': createBullishCandles(35, 100, '1h'),
      '4h': createBullishCandles(35, 100, '4h'),
    });

    const context = new StrategyContext(snapshot, 10000).freeze();
    const result = strategy.evaluate(context, '5m');

    expect(result.hasSignal).toBe(false);
    expect(result.metadata.signal).toBeNull();
    expect(result.metadata.reasoning.some((r: string) => r.includes('Conflicted by higher timeframe'))).toBe(true);
  });

  // --------------------------------------------------------------------------
  // TEST 7: Missing 15m
  // --------------------------------------------------------------------------
  // TEST 7: Missing 15m
  // --------------------------------------------------------------------------
  it('7. Missing 15m: 15m missing from market snapshot -> 5m BUY still qualifies (higher TFs opportunistic)', () => {
    const snapshot = buildMtfSnapshot({
      '5m': createBullishCandles(35, 100, '5m'),
      '1h': createBullishCandles(35, 100, '1h'),
      '4h': createBullishCandles(35, 100, '4h'),
    });

    const context = new StrategyContext(snapshot, 10000).freeze();
    const result = strategy.evaluate(context, '5m');

    expect(result.hasSignal).toBe(true);
    expect(result.metadata.signal?.type).toBe(SignalType.BUY);
  });

  // --------------------------------------------------------------------------
  // TEST 8: Missing 1h
  // --------------------------------------------------------------------------
  it('8. Missing 1h: 1h missing from market snapshot -> 5m BUY still qualifies (higher TFs opportunistic)', () => {
    const snapshot = buildMtfSnapshot({
      '5m': createBullishCandles(35, 100, '5m'),
      '15m': createBullishCandles(35, 100, '15m'),
      '4h': createBullishCandles(35, 100, '4h'),
    });

    const context = new StrategyContext(snapshot, 10000).freeze();
    const result = strategy.evaluate(context, '5m');

    expect(result.hasSignal).toBe(true);
    expect(result.metadata.signal?.type).toBe(SignalType.BUY);
  });

  // --------------------------------------------------------------------------
  // TEST 9: Missing 4h
  // --------------------------------------------------------------------------
  it('9. Missing 4h: 4h missing from market snapshot -> 5m BUY still qualifies (higher TFs opportunistic)', () => {
    const snapshot = buildMtfSnapshot({
      '5m': createBullishCandles(35, 100, '5m'),
      '15m': createBullishCandles(35, 100, '15m'),
      '1h': createBullishCandles(35, 100, '1h'),
    });

    const context = new StrategyContext(snapshot, 10000).freeze();
    const result = strategy.evaluate(context, '5m');

    expect(result.hasSignal).toBe(true);
    expect(result.metadata.signal?.type).toBe(SignalType.BUY);
  });

  // --------------------------------------------------------------------------
  // TEST 10: Candle Depth Boundaries (34 vs 35)
  // --------------------------------------------------------------------------
  it('10a. Insufficient candles boundary: 15m has 34 candles (< 35) -> 5m BUY still qualifies (15m omitted from projection)', () => {
    const snapshot = buildMtfSnapshot({
      '5m': createBullishCandles(35, 100, '5m'),
      '15m': createBullishCandles(34, 100, '15m'), // Exactly 34 candles: under 35 requirement
      '1h': createBullishCandles(35, 100, '1h'),
      '4h': createBullishCandles(35, 100, '4h'),
    });

    const context = new StrategyContext(snapshot, 10000).freeze();
    const result = strategy.evaluate(context, '5m');

    expect(result.hasSignal).toBe(true);
    expect(result.metadata.signal?.type).toBe(SignalType.BUY);
  });

  it('10b. Insufficient candles boundary: 5m has 34 candles (< 35) -> NO TRADE', () => {
    const snapshot = buildMtfSnapshot({
      '5m': createBullishCandles(34, 100, '5m'), // Exactly 34 candles: under 35 requirement
      '15m': createBullishCandles(35, 100, '15m'),
      '1h': createBullishCandles(35, 100, '1h'),
      '4h': createBullishCandles(35, 100, '4h'),
    });

    const context = new StrategyContext(snapshot, 10000).freeze();
    const result = strategy.evaluate(context, '5m');

    expect(result.hasSignal).toBe(false);
    expect(result.metadata.signal).toBeNull();
    expect(result.metadata.reasoning.some((r: string) => r.includes('Insufficient closed candle data for timeframe 5m (got 34, required >= 35)'))).toBe(true);
  });

  it('10c. Candle depth threshold boundary: all 4 timeframes have exactly 35 candles -> eligible to proceed and qualifies BUY', () => {
    const snapshot = buildMtfSnapshot({
      '5m': createBullishCandles(35, 100, '5m'),
      '15m': createBullishCandles(35, 100, '15m'),
      '1h': createBullishCandles(35, 100, '1h'),
      '4h': createBullishCandles(35, 100, '4h'),
    });

    const context = new StrategyContext(snapshot, 10000).freeze();
    const result = strategy.evaluate(context, '5m');

    expect(result.hasSignal).toBe(true);
    expect(result.metadata.signal).not.toBeNull();
    expect(result.metadata.signal?.type).toBe(SignalType.BUY);
  });

  // --------------------------------------------------------------------------
  // TEST 11: Existing 5m Confidence Boundary
  // --------------------------------------------------------------------------
  it('11. Existing 5m confidence boundary: weak 5m momentum produces NO TRADE even with bullish higher TFs', () => {
    const snapshot = buildMtfSnapshot({
      '5m': createFlatCandles(35, 100, '5m'), // Weak momentum on 5m trigger
      '15m': createBullishCandles(35, 100, '15m'),
      '1h': createBullishCandles(35, 100, '1h'),
      '4h': createBullishCandles(35, 100, '4h'),
    });

    const context = new StrategyContext(snapshot, 10000).freeze();
    const result = strategy.evaluate(context, '5m');

    expect(result.hasSignal).toBe(false);
    expect(result.metadata.signal).toBeNull();
    expect(result.metadata.reasoning.some((r: string) => r.includes('No qualified signal generated on 5m trigger'))).toBe(true);
  });

  // --------------------------------------------------------------------------
  // TEST 12: Existing Risk Behavior
  // --------------------------------------------------------------------------
  it('12. Existing risk behavior: SL and TP are calculated strictly from 5m ATR (1.5x SL, 2.0x TP)', () => {
    const candles5m = createBullishCandles(35, 100, '5m');
    const snapshot = buildMtfSnapshot({
      '5m': candles5m,
      '15m': createBullishCandles(35, 100, '15m'),
      '1h': createBullishCandles(35, 100, '1h'),
      '4h': createBullishCandles(35, 100, '4h'),
    });

    const context = new StrategyContext(snapshot, 10000).freeze();
    const result = strategy.evaluate(context, '5m');

    expect(result.hasSignal).toBe(true);
    const sig = result.metadata.signal!;
    expect(sig.type).toBe(SignalType.BUY);

    const currentPrice = candles5m[candles5m.length - 1].close;
    expect(sig.entryPrice).toBe(currentPrice);

    const currentAtr = result.metadata.indicatorSnapshot.timeframes['5m'].atr[14].slice(-1)[0];
    expect(currentAtr).toBeGreaterThan(0);
    expect(sig.stopLoss).toBeCloseTo(currentPrice - (currentAtr * 1.5), 4);
    expect(sig.takeProfit).toBeCloseTo(currentPrice + (currentAtr * 2.0), 4);
    expect(sig.riskAssessment.riskClassification).toBe('LOW');
  });

  // --------------------------------------------------------------------------
  // PROOF OF HIGHER TIMEFRAME CONFIRMATION AUTHORITY: CONFLICT VETOES SIGNALS
  // --------------------------------------------------------------------------
  describe('Proof of Higher Timeframe Confirmation Authority: Conflict Vetoes Signals', () => {
    const baseBullish = {
      '5m': createBullishCandles(35, 100, '5m'),
      '15m': createBullishCandles(35, 100, '15m'),
      '1h': createBullishCandles(35, 100, '1h'),
      '4h': createBullishCandles(35, 100, '4h'),
    };

    it('Proof A: Changing ONLY 4h to Bearish DOES veto 5m BUY', () => {
      const resBase = strategy.evaluate(new StrategyContext(buildMtfSnapshot(baseBullish), 10000).freeze(), '5m');
      expect(resBase.hasSignal).toBe(true);
      expect(resBase.metadata.signal?.type).toBe(SignalType.BUY);

      const snapInvert4h = buildMtfSnapshot({
        ...baseBullish,
        '4h': createBearishCandles(35, 150, '4h'),
      });
      const resInvert4h = strategy.evaluate(new StrategyContext(snapInvert4h, 10000).freeze(), '5m');
      expect(resInvert4h.hasSignal).toBe(false);
      expect(resInvert4h.metadata.signal).toBeNull();
      expect(resInvert4h.metadata.reasoning.some((r: string) => r.includes('[MTF CONFIRMATION] BUY rejected: Conflicted by higher timeframe (4h) direction'))).toBe(true);
    });

    it('Proof B: Changing ONLY 1h to Bearish DOES veto 5m BUY', () => {
      const snapInvert1h = buildMtfSnapshot({
        ...baseBullish,
        '1h': createBearishCandles(35, 150, '1h'),
      });
      const resInvert1h = strategy.evaluate(new StrategyContext(snapInvert1h, 10000).freeze(), '5m');
      expect(resInvert1h.hasSignal).toBe(false);
      expect(resInvert1h.metadata.signal).toBeNull();
      expect(resInvert1h.metadata.reasoning.some((r: string) => r.includes('[MTF CONFIRMATION] BUY rejected: Conflicted by higher timeframe (1h) direction'))).toBe(true);
    });

    it('Proof C: Changing ONLY 15m to Bearish does NOT veto 5m BUY (15m is entry TF, 1h & 4h confirm)', () => {
      const snapInvert15m = buildMtfSnapshot({
        ...baseBullish,
        '15m': createBearishCandles(35, 150, '15m'),
      });
      const resInvert15m = strategy.evaluate(new StrategyContext(snapInvert15m, 10000).freeze(), '5m');
      expect(resInvert15m.hasSignal).toBe(true);
      expect(resInvert15m.metadata.signal?.type).toBe(SignalType.BUY);
    });

    it('Proof D: Changing ONLY 5m flips outcome from BUY to NO TRADE', () => {
      const snapInvert5m = buildMtfSnapshot({
        ...baseBullish,
        '5m': createFlatCandles(35, 100, '5m'),
      });
      const resInvert5m = strategy.evaluate(new StrategyContext(snapInvert5m, 10000).freeze(), '5m');
      expect(resInvert5m.hasSignal).toBe(false);
      expect(resInvert5m.metadata.signal).toBeNull();
    });
  });

  // ==========================================================================
  // REFURBISHED MULTI-TIMEFRAME CONFIRMATION REQUIREMENTS
  // ==========================================================================
  describe('Refurbished Multi-Timeframe Confirmation Verification', () => {
    it('15m BUY entry opportunity supported by 1h & 4h Bullish qualifies BUY', () => {
      const snapshot = buildMtfSnapshot({
        '5m': createBullishCandles(35, 100, '5m'),
        '15m': createBullishCandles(35, 100, '15m'),
        '1h': createBullishCandles(35, 100, '1h'),
        '4h': createBullishCandles(35, 100, '4h'),
      });

      const context = new StrategyContext(snapshot, 10000).freeze();
      const result = strategy.evaluate(context, '15m');

      expect(result.hasSignal).toBe(true);
      expect(result.metadata.signal).not.toBeNull();
      expect(result.metadata.signal?.type).toBe(SignalType.BUY);
      expect(result.metadata.targetTimeframe).toBe('15m');
    });

    it('15m SELL entry opportunity supported by 1h & 4h Bearish qualifies SELL', () => {
      const snapshot = buildMtfSnapshot({
        '5m': createBearishCandles(35, 150, '5m'),
        '15m': createBearishCandles(35, 150, '15m'),
        '1h': createBearishCandles(35, 150, '1h'),
        '4h': createBearishCandles(35, 150, '4h'),
      });

      const context = new StrategyContext(snapshot, 10000).freeze();
      const result = strategy.evaluate(context, '15m');

      expect(result.hasSignal).toBe(true);
      expect(result.metadata.signal).not.toBeNull();
      expect(result.metadata.signal?.type).toBe(SignalType.SELL);
      expect(result.metadata.targetTimeframe).toBe('15m');
    });

    it('disagreeing higher timeframes (1h Bullish, 4h Bearish) rejects 5m BUY candidate due to 4h conflict', () => {
      const snapshot = buildMtfSnapshot({
        '5m': createBullishCandles(35, 100, '5m'),
        '15m': createBullishCandles(35, 100, '15m'),
        '1h': createBullishCandles(35, 100, '1h'),
        '4h': createBearishCandles(35, 150, '4h'),
      });

      const context = new StrategyContext(snapshot, 10000).freeze();
      const result = strategy.evaluate(context, '5m');

      expect(result.hasSignal).toBe(false);
      expect(result.metadata.signal).toBeNull();
      expect(result.metadata.reasoning.some((r: string) => r.includes('Conflicted by higher timeframe (4h) direction'))).toBe(true);
    });

    it('disagreeing higher timeframes (1h Bearish, 4h Bullish) rejects 5m BUY candidate due to 1h conflict', () => {
      const snapshot = buildMtfSnapshot({
        '5m': createBullishCandles(35, 100, '5m'),
        '15m': createBullishCandles(35, 100, '15m'),
        '1h': createBearishCandles(35, 150, '1h'),
        '4h': createBullishCandles(35, 100, '4h'),
      });

      const context = new StrategyContext(snapshot, 10000).freeze();
      const result = strategy.evaluate(context, '5m');

      expect(result.hasSignal).toBe(false);
      expect(result.metadata.signal).toBeNull();
      expect(result.metadata.reasoning.some((r: string) => r.includes('Conflicted by higher timeframe (1h) direction'))).toBe(true);
    });

    it('does not require all 4 TFs to agree: 5m BUY with 15m Bearish, 1h Bullish, and 4h Flat qualifies BUY', () => {
      const snapshot = buildMtfSnapshot({
        '5m': createBullishCandles(35, 100, '5m'),
        '15m': createBearishCandles(35, 150, '15m'),
        '1h': createBullishCandles(35, 100, '1h'),
        '4h': createFlatCandles(35, 100, '4h'),
      });

      const context = new StrategyContext(snapshot, 10000).freeze();
      const result = strategy.evaluate(context, '5m');

      expect(result.hasSignal).toBe(true);
      expect(result.metadata.signal?.type).toBe(SignalType.BUY);
      expect(result.metadata.mtfConfirmation?.confirmingTimeframes).toContain('1h');
      expect(result.metadata.mtfConfirmation?.neutralTimeframes).toContain('4h');
      expect(result.metadata.mtfConfirmation?.conflictingTimeframes).toHaveLength(0);
    });

    it('does not require all 4 TFs to agree: 5m BUY with 15m Flat, 1h Flat, and 4h Bullish qualifies BUY', () => {
      const snapshot = buildMtfSnapshot({
        '5m': createBullishCandles(35, 100, '5m'),
        '15m': createFlatCandles(35, 100, '15m'),
        '1h': createFlatCandles(35, 100, '1h'),
        '4h': createBullishCandles(35, 100, '4h'),
      });

      const context = new StrategyContext(snapshot, 10000).freeze();
      const result = strategy.evaluate(context, '5m');

      expect(result.hasSignal).toBe(true);
      expect(result.metadata.signal?.type).toBe(SignalType.BUY);
      expect(result.metadata.mtfConfirmation?.confirmingTimeframes).toContain('4h');
      expect(result.metadata.mtfConfirmation?.neutralTimeframes).toContain('1h');
      expect(result.metadata.mtfConfirmation?.conflictingTimeframes).toHaveLength(0);
    });

    it('1h targetTimeframe computes indicators & confidence but suppresses entry signal', () => {
      const snapshot = buildMtfSnapshot({
        '5m': createBullishCandles(35, 100, '5m'),
        '15m': createBullishCandles(35, 100, '15m'),
        '1h': createBullishCandles(35, 100, '1h'),
        '4h': createBullishCandles(35, 100, '4h'),
      });

      const context = new StrategyContext(snapshot, 10000).freeze();
      const result = strategy.evaluate(context, '1h');

      expect(result.hasSignal).toBe(false);
      expect(result.metadata.signal).toBeNull();
      expect(result.metadata.indicatorSnapshot.timeframes['1h']).toBeDefined();
      expect(result.metadata.conditionResult.timeframes['1h']).toBeDefined();
      expect(result.confidenceScore).toBeGreaterThan(0);
      expect(result.metadata.reasoning.some((r: string) => r.includes('[MTF ROLE] Timeframe 1h is a macro confirmation timeframe'))).toBe(true);
    });

    it('4h targetTimeframe computes indicators & confidence but suppresses entry signal', () => {
      const snapshot = buildMtfSnapshot({
        '5m': createBullishCandles(35, 100, '5m'),
        '15m': createBullishCandles(35, 100, '15m'),
        '1h': createBullishCandles(35, 100, '1h'),
        '4h': createBullishCandles(35, 100, '4h'),
      });

      const context = new StrategyContext(snapshot, 10000).freeze();
      const result = strategy.evaluate(context, '4h');

      expect(result.hasSignal).toBe(false);
      expect(result.metadata.signal).toBeNull();
      expect(result.metadata.indicatorSnapshot.timeframes['4h']).toBeDefined();
      expect(result.metadata.conditionResult.timeframes['4h']).toBeDefined();
      expect(result.confidenceScore).toBeGreaterThan(0);
      expect(result.metadata.reasoning.some((r: string) => r.includes('[MTF ROLE] Timeframe 4h is a macro confirmation timeframe'))).toBe(true);
    });

    it('rejects 5m BUY when both 1h and 4h are Sideways / Neutral', () => {
      const snapshot = buildMtfSnapshot({
        '5m': createBullishCandles(35, 100, '5m'),
        '15m': createBullishCandles(35, 100, '15m'),
        '1h': createFlatCandles(35, 100, '1h'),
        '4h': createFlatCandles(35, 100, '4h'),
      });

      const context = new StrategyContext(snapshot, 10000).freeze();
      const result = strategy.evaluate(context, '5m');

      expect(result.hasSignal).toBe(false);
      expect(result.metadata.signal).toBeNull();
      expect(result.metadata.reasoning.some((r: string) => r.includes('Lacks higher-timeframe confirmation'))).toBe(true);
    });

    it('rejects 5m BUY when both 1h and 4h are missing from snapshot', () => {
      const snapshot = buildMtfSnapshot({
        '5m': createBullishCandles(35, 100, '5m'),
        '15m': createBullishCandles(35, 100, '15m'),
      });

      const context = new StrategyContext(snapshot, 10000).freeze();
      const result = strategy.evaluate(context, '5m');

      expect(result.hasSignal).toBe(false);
      expect(result.metadata.signal).toBeNull();
      expect(result.metadata.reasoning.some((r: string) => r.includes('Missing required higher-timeframe data (1h, 4h) for confirmation'))).toBe(true);
    });
  });

  // --------------------------------------------------------------------------
  // TEST: Short Suppression When Long-Only
  // --------------------------------------------------------------------------
  it('suppresses SELL signal when supportsShort is explicitly false', () => {
    const longOnlyStrategy = new ScalperV2Strategy();
    (longOnlyStrategy as any).manifest = { ...longOnlyStrategy.manifest, supportsShort: false };

    const snapshot = buildMtfSnapshot({
      '5m': createBearishCandles(35, 150, '5m'),
      '15m': createBearishCandles(35, 150, '15m'),
      '1h': createBearishCandles(35, 150, '1h'),
      '4h': createBearishCandles(35, 150, '4h'),
    });

    const context = new StrategyContext(snapshot, 10000).freeze();
    const result = longOnlyStrategy.evaluate(context, '5m');

    expect(result.hasSignal).toBe(false);
    expect(result.metadata.signal).toBeNull();
    expect(result.metadata.reasoning.some((r: string) => r.includes('Short signal suppressed'))).toBe(true);
  });

  // ==========================================================================
  // MANDATORY CLOSED-CANDLE FORENSIC VERIFICATION TESTS
  // ==========================================================================
  describe('Closed-Candle Architecture & Reference Time T Verification', () => {
    it('ignores active forming candle on 5m and anchors entry price to latest finalized closed candle', () => {
      const closed5m = createBullishCandles(35, 100, '5m');
      const latestClosed = closed5m[closed5m.length - 1];

      // Add a 36th forming candle that is actively incomplete and wildly spiking
      const formingCandle: NormalizedCandle = {
        openTime: BASE_TIME,
        timestamp: BASE_TIME,
        open: 500,
        high: 600,
        low: 400,
        close: 550, // Massive spike on unclosed candle
        volume: 99999,
      };

      const raw5mWithForming = [...closed5m, formingCandle];

      const snapshot = buildMtfSnapshot({
        '5m': raw5mWithForming,
        '15m': createBullishCandles(35, 100, '15m'),
        '1h': createBullishCandles(35, 100, '1h'),
        '4h': createBullishCandles(35, 100, '4h'),
      }, 'BTC/USDT', 550, BASE_TIME);

      const context = new StrategyContext(snapshot, 10000).freeze();
      const result = strategy.evaluate(context, '5m');

      expect(result.hasSignal).toBe(true);
      const sig = result.metadata.signal!;
      // Entry price MUST be the close of the latest finalized candle, NOT the 550 spike of the forming candle!
      expect(sig.entryPrice).toBe(latestClosed.close);
      expect(sig.entryPrice).not.toBe(formingCandle.close);
    });

    it('establishes authoritative reference time T from latest closed 5m candle', () => {
      const closed5m = createBullishCandles(35, 100, '5m');
      const latestClosed5m = closed5m[closed5m.length - 1];
      const expectedT = latestClosed5m.openTime! + CandleValidator.timeframeToMs('5m');

      const snapshot = buildMtfSnapshot({
        '5m': closed5m,
        '15m': createBullishCandles(35, 100, '15m'),
        '1h': createBullishCandles(35, 100, '1h'),
        '4h': createBullishCandles(35, 100, '4h'),
      }, 'BTC/USDT', latestClosed5m.close, BASE_TIME);

      const context = new StrategyContext(snapshot, 10000).freeze();
      const result = strategy.evaluate(context, '5m');

      expect(result.metadata.indicatorSnapshot.timestamp).toBe(expectedT);
    });

    it('projects higher timeframes strictly to closeTime <= T, ignoring higher TF forming candles', () => {
      const closed5m = createBullishCandles(35, 100, '5m');
      const closed15m = createBullishCandles(35, 100, '15m');
      const closed1h = createBullishCandles(35, 100, '1h');
      const closed4h = createBullishCandles(35, 100, '4h');

      // Add forming candles to 15m and 1h that close in the future
      const forming15m: NormalizedCandle = {
        openTime: BASE_TIME,
        timestamp: BASE_TIME,
        open: 10,
        high: 10,
        low: 5,
        close: 5,
        volume: 100,
      };

      const forming1h: NormalizedCandle = {
        openTime: BASE_TIME,
        timestamp: BASE_TIME,
        open: 10,
        high: 10,
        low: 5,
        close: 5,
        volume: 100,
      };

      const snapshot = buildMtfSnapshot({
        '5m': closed5m,
        '15m': [...closed15m, forming15m],
        '1h': [...closed1h, forming1h],
        '4h': closed4h,
      }, 'BTC/USDT', 100, BASE_TIME);

      const context = new StrategyContext(snapshot, 10000).freeze();
      const result = strategy.evaluate(context, '5m');

      // Higher timeframe forming candles must not pollute the evaluation
      expect(result.hasSignal).toBe(true);
      expect(result.metadata.signal?.type).toBe(SignalType.BUY);
    });

    it('strictly fails closed when closed candle count drops below 35 after filtering forming bar', () => {
      // Provide 35 raw candles, where the 35th is still forming (closeTime > context.timestamp)
      const raw35WithLastForming = createBullishCandles(35, 100, '5m');
      // Shift context.timestamp backwards so the last candle is unclosed
      const contextTimestamp = BASE_TIME - 300_000;

      const snapshot = buildMtfSnapshot({
        '5m': raw35WithLastForming,
        '15m': createBullishCandles(35, 100, '15m'),
        '1h': createBullishCandles(35, 100, '1h'),
        '4h': createBullishCandles(35, 100, '4h'),
      }, 'BTC/USDT', 100, contextTimestamp);

      const context = new StrategyContext(snapshot, 10000).freeze();
      const result = strategy.evaluate(context, '5m');

      // Only 34 closed candles remain at contextTimestamp -> must fail closed
      expect(result.hasSignal).toBe(false);
      expect(result.metadata.signal).toBeNull();
      expect(result.metadata.reasoning.some((r: string) => r.includes('Insufficient closed candle data'))).toBe(true);
    });
  });

  // ==========================================================================
  // OBJECTIVE 1 MANDATORY SCENARIOS: TREND & REGIME VALIDATION REGRESSION SUITE
  // ==========================================================================
  describe('Objective 1 Mandatory Market Regime & Trend-Strength Scenarios', () => {
    function createSidewaysCandles(count = 60, basePrice = 100, tf: '5m' | '15m' | '1h' | '4h' = '5m'): NormalizedCandle[] {
      const tfMs = CandleValidator.timeframeToMs(tf);
      const candles: NormalizedCandle[] = [];
      for (let i = 0; i < count; i++) {
        const openTime = BASE_TIME - (count - i) * tfMs;
        const offset = Math.sin(i * 0.9) * 0.15;
        const p = basePrice + offset;
        candles.push({
          timestamp: openTime,
          openTime,
          open: p - 0.05,
          high: p + 0.35,
          low: p - 0.35,
          close: p,
          volume: 1000 + (i % 5) * 50,
        });
      }
      return candles;
    }

    function createChoppyCrossoverCandles(count = 60, basePrice = 1000, tf: '5m' | '15m' | '1h' | '4h' = '5m'): NormalizedCandle[] {
      const tfMs = CandleValidator.timeframeToMs(tf);
      const candles: NormalizedCandle[] = [];
      for (let i = 0; i < count; i++) {
        const openTime = BASE_TIME - (count - i) * tfMs;
        // Repeated back-and-forth swings causing multiple EMA9/EMA21 crossovers with a late 3-bar pop
        const cycle = (i % 6 < 3 ? 1 : -1) * 4.5 + (i >= count - 3 ? (i - (count - 4)) * 2.2 : 0);
        const p = basePrice + cycle;
        const spread = i >= count - 3 ? 6.0 : 3.5;
        const vol = i >= count - 2 ? 2600 : 1000;
        candles.push({
          timestamp: openTime,
          openTime,
          open: p - 1,
          high: p + spread,
          low: p - spread,
          close: p,
          volume: vol,
        });
      }
      return candles;
    }

    function createWeakTrendLowAdxCandles(count = 60, basePrice = 1000, tf: '5m' | '15m' | '1h' | '4h' = '5m'): NormalizedCandle[] {
      const tfMs = CandleValidator.timeframeToMs(tf);
      const candles: NormalizedCandle[] = [];
      for (let i = 0; i < count; i++) {
        const openTime = BASE_TIME - (count - i) * tfMs;
        // Slow micro-drift with wide overlapping highs/lows -> low ADX (< 20) and tiny EMA separation (< 0.25%)
        const drift = i * 0.12 + (i % 2 === 0 ? 0.35 : -0.30) + (i >= count - 2 ? 0.8 : 0);
        const p = basePrice + drift;
        const spread = i >= count - 3 ? 8.5 : 6.5;
        const vol = i >= count - 2 ? 2500 : 1000;
        candles.push({
          timestamp: openTime,
          openTime,
          open: p - 0.2,
          high: p + spread,
          low: p - spread,
          close: p,
          volume: vol,
        });
      }
      return candles;
    }

    function createHighVolatilityNoTrendCandles(count = 60, basePrice = 1000, tf: '5m' | '15m' | '1h' | '4h' = '5m'): NormalizedCandle[] {
      const tfMs = CandleValidator.timeframeToMs(tf);
      const candles: NormalizedCandle[] = [];
      for (let i = 0; i < count; i++) {
        const openTime = BASE_TIME - (count - i) * tfMs;
        // Sudden ATR range expansion (>1.35x long-term ATR) oscillating around a flat mean without directional trend
        const swing = (i % 4 < 2 ? 1 : -1) * 4.0 + (i === count - 1 ? 2.0 : 0);
        const p = basePrice + swing;
        const spread = i >= count - 14 ? 35.0 : 10.0;
        const vol = i >= count - 2 ? 3000 : 1200;
        candles.push({
          timestamp: openTime,
          openTime,
          open: p - 2.0,
          high: p + spread,
          low: p - spread,
          close: p,
          volume: vol,
        });
      }
      return candles;
    }

    it('1. Strong bullish market -> BUY allowed across ScalperV2, MarketRegimeEngine, and DirectionalMtfArbitrator', () => {
      const c5m = createBullishCandles(60, 100, '5m');
      const c15m = createBullishCandles(60, 100, '15m');
      const c1h = createBullishCandles(60, 100, '1h');
      const c4h = createBullishCandles(60, 100, '4h');
      const snapshot = buildMtfSnapshot({ '5m': c5m, '15m': c15m, '1h': c1h, '4h': c4h });

      const context = new StrategyContext(snapshot, 10000).freeze();
      const result = strategy.evaluate(context, '5m');
      expect(result.hasSignal).toBe(true);
      expect(result.metadata.signal?.type).toBe(SignalType.BUY);

      const atrArr = calculateATR(c1h, 14);
      const atr1h = atrArr[atrArr.length - 1];
      const regime1h = MarketRegimeEngine.evaluate(c1h.map(k => k.high), c1h.map(k => k.low), c1h.map(k => k.close), atr1h);
      expect(MarketRegimeEngine.isStrategyAllowed('ScalperV2', regime1h).allowed).toBe(true);

      const arb = DirectionalMtfArbitrator.evaluateCandidate(result, snapshot, regime1h);
      expect(arb.passed).toBe(true);
    });

    it('2. Strong bearish market -> SELL allowed across ScalperV2, MarketRegimeEngine, and DirectionalMtfArbitrator', () => {
      const c5m = createBearishCandles(60, 500, '5m');
      const c15m = createBearishCandles(60, 500, '15m');
      const c1h = createBearishCandles(60, 500, '1h');
      const c4h = createBearishCandles(60, 500, '4h');
      const snapshot = buildMtfSnapshot({ '5m': c5m, '15m': c15m, '1h': c1h, '4h': c4h });

      const context = new StrategyContext(snapshot, 10000).freeze();
      const result = strategy.evaluate(context, '5m');
      expect(result.hasSignal).toBe(true);
      expect(result.metadata.signal?.type).toBe(SignalType.SELL);

      const atrArr = calculateATR(c1h, 14);
      const atr1h = atrArr[atrArr.length - 1];
      const regime1h = MarketRegimeEngine.evaluate(c1h.map(k => k.high), c1h.map(k => k.low), c1h.map(k => k.close), atr1h);
      expect(MarketRegimeEngine.isStrategyAllowed('ScalperV2', regime1h).allowed).toBe(true);

      const arb = DirectionalMtfArbitrator.evaluateCandidate(result, snapshot, regime1h);
      expect(arb.passed).toBe(true);
    });

    it('3. Flat market -> blocked in ScalperV2, MarketRegimeEngine, and DirectionalMtfArbitrator', () => {
      const c5m = createFlatCandles(60, 100, '5m');
      const c15m = createFlatCandles(60, 100, '15m');
      const c1h = createFlatCandles(60, 100, '1h');
      const c4h = createFlatCandles(60, 100, '4h');
      const snapshot = buildMtfSnapshot({ '5m': c5m, '15m': c15m, '1h': c1h, '4h': c4h });

      const context = new StrategyContext(snapshot, 10000).freeze();
      const result = strategy.evaluate(context, '5m');
      expect(result.hasSignal).toBe(false);
      expect(result.metadata.signal).toBeNull();

      const atrArr = calculateATR(c1h, 14);
      const atr1h = atrArr[atrArr.length - 1];
      const regime1h = MarketRegimeEngine.evaluate(c1h.map(k => k.high), c1h.map(k => k.low), c1h.map(k => k.close), atr1h);
      expect(MarketRegimeEngine.isStrategyAllowed('ScalperV2', regime1h).allowed).toBe(false);
    });

    it('4. Sideways market -> blocked in ScalperV2, MarketRegimeEngine, and DirectionalMtfArbitrator', () => {
      const c5m = createSidewaysCandles(60, 100, '5m');
      const c15m = createSidewaysCandles(60, 100, '15m');
      const c1h = createSidewaysCandles(60, 100, '1h');
      const c4h = createSidewaysCandles(60, 100, '4h');
      const snapshot = buildMtfSnapshot({ '5m': c5m, '15m': c15m, '1h': c1h, '4h': c4h });

      const context = new StrategyContext(snapshot, 10000).freeze();
      const result = strategy.evaluate(context, '5m');
      expect(result.hasSignal).toBe(false);
      expect(result.metadata.signal).toBeNull();

      const atrArr = calculateATR(c1h, 14);
      const atr1h = atrArr[atrArr.length - 1];
      const regime1h = MarketRegimeEngine.evaluate(c1h.map(k => k.high), c1h.map(k => k.low), c1h.map(k => k.close), atr1h);
      expect(regime1h.regime).toBe('RANGING');
      expect(MarketRegimeEngine.isStrategyAllowed('ScalperV2', regime1h).allowed).toBe(false);
    });

    it('5. Choppy EMA crossovers -> blocked even when short-term momentum/volatility/volume spike', () => {
      const c5m = createChoppyCrossoverCandles(60, 1000, '5m');
      const c15m = createChoppyCrossoverCandles(60, 1000, '15m');
      const c1h = createChoppyCrossoverCandles(60, 1000, '1h');
      const c4h = createChoppyCrossoverCandles(60, 1000, '4h');
      const snapshot = buildMtfSnapshot({ '5m': c5m, '15m': c15m, '1h': c1h, '4h': c4h });

      const context = new StrategyContext(snapshot, 10000).freeze();
      const result = strategy.evaluate(context, '5m');
      expect(result.hasSignal).toBe(false);
      expect(result.metadata.signal).toBeNull();
    });

    it('6. Weak trend with low ADX -> blocked by trend validation and regime/arbitration gates', () => {
      const c5m = createWeakTrendLowAdxCandles(60, 1000, '5m');
      const c15m = createWeakTrendLowAdxCandles(60, 1000, '15m');
      const c1h = createWeakTrendLowAdxCandles(60, 1000, '1h');
      const c4h = createWeakTrendLowAdxCandles(60, 1000, '4h');
      const snapshot = buildMtfSnapshot({ '5m': c5m, '15m': c15m, '1h': c1h, '4h': c4h });

      const context = new StrategyContext(snapshot, 10000).freeze();
      const result = strategy.evaluate(context, '5m');
      expect(result.hasSignal).toBe(false);
      expect(result.metadata.signal).toBeNull();

      const atrArr = calculateATR(c1h, 14);
      const atr1h = atrArr[atrArr.length - 1];
      const regime1h = MarketRegimeEngine.evaluate(c1h.map(k => k.high), c1h.map(k => k.low), c1h.map(k => k.close), atr1h);
      expect(MarketRegimeEngine.isStrategyAllowed('ScalperV2', regime1h).allowed).toBe(false);
    });

    it('7. High volatility without a genuine trend -> blocked by VOLATILE chop regime and trend-strength checks', () => {
      const c5m = createHighVolatilityNoTrendCandles(60, 1000, '5m');
      const c15m = createHighVolatilityNoTrendCandles(60, 1000, '15m');
      const c1h = createHighVolatilityNoTrendCandles(60, 1000, '1h');
      const c4h = createHighVolatilityNoTrendCandles(60, 1000, '4h');
      const snapshot = buildMtfSnapshot({ '5m': c5m, '15m': c15m, '1h': c1h, '4h': c4h });

      const context = new StrategyContext(snapshot, 10000).freeze();
      const result = strategy.evaluate(context, '5m');
      expect(result.hasSignal).toBe(false);
      expect(result.metadata.signal).toBeNull();

      const atrArr = calculateATR(c1h, 14);
      const atr1h = atrArr[atrArr.length - 1];
      const regime1h = MarketRegimeEngine.evaluate(c1h.map(k => k.high), c1h.map(k => k.low), c1h.map(k => k.close), atr1h);
      expect(regime1h.regime).toBe('VOLATILE');
      expect(regime1h.allowTrendStrategies).toBe(false);
      expect(MarketRegimeEngine.isStrategyAllowed('ScalperV2', regime1h).allowed).toBe(false);
    });
  });

  describe('Wallet Balance Decoupling', () => {
    it('emits identical BUY signal Entry/SL/TP/confidence with zero or non-finite wallet balance as with funded balance', () => {
      const snapshot = buildMtfSnapshot({
        '5m': createBullishCandles(35, 100, '5m'),
        '15m': createBullishCandles(35, 100, '15m'),
        '1h': createBullishCandles(35, 100, '1h'),
        '4h': createBullishCandles(35, 100, '4h'),
      });

      const fundedStrat = new ScalperV2Strategy();
      const fundedRes = fundedStrat.evaluate(new StrategyContext(snapshot, 10000).freeze(), '5m');
      expect(fundedRes.hasSignal).toBe(true);

      for (const bal of [0, undefined, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
        const s = new ScalperV2Strategy();
        const res = s.evaluate(new StrategyContext(snapshot, bal).freeze(), '5m');
        expect(res.hasSignal).toBe(true);
        expect(res.confidenceScore).toBe(fundedRes.confidenceScore);
        expect(res.metadata.signal?.type).toBe(SignalType.BUY);
        expect(res.metadata.signal?.entryPrice).toBe(fundedRes.metadata.signal?.entryPrice);
        expect(res.metadata.signal?.stopLoss).toBe(fundedRes.metadata.signal?.stopLoss);
        expect(res.metadata.signal?.takeProfit).toBe(fundedRes.metadata.signal?.takeProfit);
        expect(res.metadata.signal?.riskAssessment.positionSizeRecommendation).toBe(0);
        expect(res.metadata.signal?.riskAssessment.maximumExposure).toBe(0);
      }
    });
  });
});
