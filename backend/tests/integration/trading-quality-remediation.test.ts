import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ConfidenceEngine } from '../../src/engine/confidence/ConfidenceEngine';
import { MarketRegimeEngine } from '../../src/engine/regime/MarketRegimeEngine';
import { DirectionalMtfArbitrator } from '../../src/engine/arbitration/DirectionalMtfArbitrator';
import { BreakoutStrategy } from '../../src/engine/strategies/breakout/BreakoutStrategy';
import { StrategyContext } from '../../src/engine/context/StrategyContext';
import { calculateVolume } from '../../src/engine/indicator/indicators/VolumeIndicators';
import { evaluateVolume } from '../../src/engine/condition/conditions/VolumeConditions';
import { TradingBot, calculateAtr } from '../../src/trading-bot';
import { ExchangeManager } from '../../src/exchanges';
import { SignalType } from '../../src/engine/signal';
import { MarketSnapshot, NormalizedCandle } from '../../src/engine/market-data/MarketSnapshot';
import { EvaluationResult } from '../../src/engine/dto/EvaluationResult';
import { CandleValidator } from '../../src/infrastructure/exchange/CandleValidator';
import { sendTradeFillNotification } from '../../src/handlers/notifications';
import * as PipelineTelemetry from '../../src/infrastructure/monitoring/PipelineTelemetry';

vi.mock('../../src/crypto', () => ({
  decrypt: vi.fn().mockResolvedValue('mocked_secret_key'),
}));

const BASE_TIME = 1700000000000 - (1700000000000 % (4 * 3600 * 1000));

function makeTrendingCandles(
  count: number,
  tf: '5m' | '15m' | '1h' | '4h',
  direction: 'UP' | 'DOWN' | 'FLAT',
  basePrice = 500,
  step = 1.0,
  spread = 1.5,
  endTs = BASE_TIME
): NormalizedCandle[] {
  const tfMs = CandleValidator.timeframeToMs(tf);
  const out: NormalizedCandle[] = [];
  for (let i = 0; i < count; i++) {
    const openTime = endTs - (count - i) * tfMs;
    const sign = direction === 'UP' ? 1 : direction === 'DOWN' ? -1 : 0;
    const p = basePrice + sign * i * step;
    const open = direction === 'UP' ? p - step * 0.6 : direction === 'DOWN' ? p + step * 0.6 : p;
    out.push({
      openTime,
      timestamp: openTime,
      closeTime: openTime + tfMs,
      open,
      high: p + spread,
      low: Math.max(0.01, p - spread),
      close: p,
      volume: 1000 + i * 10,
    });
  }
  return out;
}

describe('Trading Quality Remediation — End-to-End Regression Suite', () => {
  // --------------------------------------------------------------------------
  // 1. ConfidenceEngine exhaustion penalty (Concern #1)
  // --------------------------------------------------------------------------
  describe('Concern #1: ConfidenceEngine Overbought/Oversold Penalty & BreakoutStrategy Trend Gate', () => {
    it('downgrades OVERBOUGHT BUY and OVERSOLD SELL momentum scores from 100 to 50 and scores 0 without MACD alignment', () => {
      const engine = new ConfidenceEngine({ trend: 40, momentum: 30, volatility: 15, volume: 15 });

      const healthyBuy = engine.evaluate({
        timestamp: BASE_TIME,
        timeframes: {
          '5m': {
            trend: { priceAboveEMA: true, emaCrossoverState: 'BULLISH', trendDirection: 'UP' },
            momentum: { macdDirection: 'BULLISH', rsiState: 'NEUTRAL' },
            volatility: { atrState: 'EXPANDING' },
            volume: { volumeConfirmation: true, volumeTrend: 'INCREASING' },
          },
        },
      });
      expect(healthyBuy.timeframes['5m'].factors.momentumScore).toBe(100);
      expect(healthyBuy.timeframes['5m'].longScore).toBe(100);

      const overboughtBuy = engine.evaluate({
        timestamp: BASE_TIME,
        timeframes: {
          '5m': {
            trend: { priceAboveEMA: true, emaCrossoverState: 'BULLISH', trendDirection: 'UP' },
            momentum: { macdDirection: 'BULLISH', rsiState: 'OVERBOUGHT' },
            volatility: { atrState: 'EXPANDING' },
            volume: { volumeConfirmation: true, volumeTrend: 'INCREASING' },
          },
        },
      });
      expect(overboughtBuy.timeframes['5m'].factors.momentumScore).toBe(50);
      expect(overboughtBuy.timeframes['5m'].longScore).toBe(85);

      const overboughtOnlyNoMacd = engine.evaluate({
        timestamp: BASE_TIME,
        timeframes: {
          '5m': {
            trend: { priceAboveEMA: true, emaCrossoverState: 'NONE', trendDirection: 'UP' },
            momentum: { macdDirection: 'NEUTRAL', rsiState: 'OVERBOUGHT' },
            volatility: { atrState: 'EXPANDING' },
            volume: { volumeConfirmation: true, volumeTrend: 'INCREASING' },
          },
        },
      });
      expect(overboughtOnlyNoMacd.timeframes['5m'].factors.momentumScore).toBe(0);

      const healthySell = engine.evaluate({
        timestamp: BASE_TIME,
        timeframes: {
          '5m': {
            trend: { priceAboveEMA: false, emaCrossoverState: 'BEARISH', trendDirection: 'DOWN' },
            momentum: { macdDirection: 'BEARISH', rsiState: 'NEUTRAL' },
            volatility: { atrState: 'EXPANDING' },
            volume: { volumeConfirmation: true, volumeTrend: 'INCREASING' },
          },
        },
      });
      expect(healthySell.timeframes['5m'].shortScore).toBe(100);

      const oversoldSell = engine.evaluate({
        timestamp: BASE_TIME,
        timeframes: {
          '5m': {
            trend: { priceAboveEMA: false, emaCrossoverState: 'BEARISH', trendDirection: 'DOWN' },
            momentum: { macdDirection: 'BEARISH', rsiState: 'OVERSOLD' },
            volatility: { atrState: 'EXPANDING' },
            volume: { volumeConfirmation: true, volumeTrend: 'INCREASING' },
          },
        },
      });
      expect(oversoldSell.timeframes['5m'].shortScore).toBe(85);
    });

    it('BreakoutStrategy rejects counter-trend BUY when EMA(50) < EMA(200) and counter-trend SELL when EMA(50) > EMA(200)', () => {
      const strategy = new BreakoutStrategy();
      const tfMs = CandleValidator.timeframeToMs('5m');

      // Bearish base (EMA50 < EMA200) with sharp counter-trend rally spike above EMA50
      const bearishBase = makeTrendingCandles(249, '5m', 'DOWN', 1000, 2.0, 2.0, BASE_TIME - tfMs);
      const lastBearClose = bearishBase[bearishBase.length - 1].close;
      const rallyCandle: NormalizedCandle = {
        openTime: BASE_TIME - tfMs,
        timestamp: BASE_TIME - tfMs,
        closeTime: BASE_TIME,
        open: lastBearClose,
        high: lastBearClose + 110,
        low: lastBearClose - 2,
        close: lastBearClose + 100,
        volume: 80000,
      };
      const counterBuySnap: MarketSnapshot = {
        symbol: 'XRP/USDT',
        timestamp: BASE_TIME,
        currentPrice: rallyCandle.close,
        candles: { '5m': [...bearishBase, rallyCandle] },
      };
      const buyRes = strategy.evaluate(new StrategyContext(counterBuySnap, 10000).freeze(), '5m');
      expect(buyRes.hasSignal).toBe(false);
      expect(buyRes.metadata.signal).toBeNull();

      // Bullish base (EMA50 > EMA200) with sharp counter-trend flush candle below EMA50
      const bullishBase = makeTrendingCandles(249, '5m', 'UP', 500, 2.0, 2.0, BASE_TIME - tfMs);
      const lastBullClose = bullishBase[bullishBase.length - 1].close;
      const flushCandle: NormalizedCandle = {
        openTime: BASE_TIME - tfMs,
        timestamp: BASE_TIME - tfMs,
        closeTime: BASE_TIME,
        open: lastBullClose,
        high: lastBullClose + 2,
        low: lastBullClose - 110,
        close: lastBullClose - 100,
        volume: 80000,
      };
      const counterSellSnap: MarketSnapshot = {
        symbol: 'HYPE/USDT',
        timestamp: BASE_TIME,
        currentPrice: flushCandle.close,
        candles: { '5m': [...bullishBase, flushCandle] },
      };
      const sellRes = strategy.evaluate(new StrategyContext(counterSellSnap, 10000).freeze(), '5m');
      expect(sellRes.hasSignal).toBe(false);
      expect(sellRes.metadata.signal).toBeNull();
    });
  });

  // --------------------------------------------------------------------------
  // 2. ATR calculation & MarketRegimeEngine longTermAtr (Concern #2)
  // --------------------------------------------------------------------------
  describe('Concern #2: Recent-Candle Wilder ATR & MarketRegimeEngine longTermAtr', () => {
    it('calculateAtr reflects the most recent candles rather than the oldest 14 candles', () => {
      const highs: number[] = [];
      const lows: number[] = [];
      const closes: number[] = [];

      // First 20 candles wildly volatile (TR = 20), next 180 candles calm (TR = 2)
      for (let i = 0; i < 200; i++) {
        const halfRange = i < 20 ? 10 : 1;
        highs.push(100 + halfRange);
        lows.push(100 - halfRange);
        closes.push(100);
      }
      const calmRecentAtr = calculateAtr(highs, lows, closes, 14);
      expect(calmRecentAtr).toBeCloseTo(2.0, 1);
      expect(calmRecentAtr).toBeLessThan(3.0);

      // Reverse: first 180 calm (TR = 2), latest 20 volatile (TR = 20)
      const highs2: number[] = [];
      const lows2: number[] = [];
      const closes2: number[] = [];
      for (let i = 0; i < 200; i++) {
        const halfRange = i >= 180 ? 10 : 1;
        highs2.push(100 + halfRange);
        lows2.push(100 - halfRange);
        closes2.push(100);
      }
      const spikedRecentAtr = calculateAtr(highs2, lows2, closes2, 14);
      expect(spikedRecentAtr).toBeGreaterThan(15.0);
    });

    it('MarketRegimeEngine classifies recent volatility spikes as VOLATILE and ignores ancient spikes', () => {
      // Case A: Ancient spike (bars 0..20) followed by 180 calm flat bars -> must NOT be VOLATILE
      const highsCalm: number[] = [];
      const lowsCalm: number[] = [];
      const closesCalm: number[] = [];
      for (let i = 0; i < 200; i++) {
        const range = i < 20 ? 25 : 1;
        highsCalm.push(100 + range);
        lowsCalm.push(100 - range);
        closesCalm.push(100);
      }
      const atrCalm = calculateAtr(highsCalm, lowsCalm, closesCalm, 14);
      const regimeCalm = MarketRegimeEngine.evaluate(highsCalm, lowsCalm, closesCalm, atrCalm);
      expect(regimeCalm.regime).not.toBe('VOLATILE');

      // Case B: Calm history (bars 0..185) + sudden massive volatility spike in newest 14 bars -> MUST be VOLATILE
      const highsSpike: number[] = [];
      const lowsSpike: number[] = [];
      const closesSpike: number[] = [];
      for (let i = 0; i < 200; i++) {
        const range = i >= 186 ? 20 : 1;
        highsSpike.push(100 + range);
        lowsSpike.push(100 - range);
        closesSpike.push(100);
      }
      const atrSpike = calculateAtr(highsSpike, lowsSpike, closesSpike, 14);
      const regimeSpike = MarketRegimeEngine.evaluate(highsSpike, lowsSpike, closesSpike, atrSpike);
      expect(regimeSpike.regime).toBe('VOLATILE');
    });
  });

  // --------------------------------------------------------------------------
  // 3. Volume Confirmation vs 20-bar Average (Concern #4)
  // --------------------------------------------------------------------------
  describe('Concern #4: Volume Confirmation Against 20-Bar Average Volume', () => {
    it('rejects low-volume bounce (+100% vs previous bar, but below 20-bar average) and approves >= 1.2x average', () => {
      const baseVolumes = [
        ...Array(18).fill(1000),
        200, // dip bar
        400, // +100% vs prev bar (200), but far below 20-bar avg (~930)
      ];
      const lowBounceCandles: NormalizedCandle[] = baseVolumes.map((v, i) => ({
        openTime: BASE_TIME + i * 300000,
        timestamp: BASE_TIME + i * 300000,
        open: 100,
        high: 101,
        low: 99,
        close: 100.5,
        volume: v,
      }));
      const lowVolSeries = calculateVolume(lowBounceCandles, 20);
      const lastLow = lowVolSeries[lowVolSeries.length - 1];
      expect(lastLow.currentVolume).toBe(400);
      expect(lastLow.volumeChangePercent).toBeLessThan(0);

      const lowEval = evaluateVolume(
        { volume: lowVolSeries } as any,
        {} as any
      );
      expect(lowEval.volumeConfirmation).toBe(false);

      // Now test genuine expansion: 1300 vs ~1015 average (> 1.2x)
      const highVolumes = [...Array(19).fill(1000), 1300];
      const highCandles: NormalizedCandle[] = highVolumes.map((v, i) => ({
        openTime: BASE_TIME + i * 300000,
        timestamp: BASE_TIME + i * 300000,
        open: 100,
        high: 101,
        low: 99,
        close: 100.5,
        volume: v,
      }));
      const highVolSeries = calculateVolume(highCandles, 20);
      const highEval = evaluateVolume(
        { volume: highVolSeries } as any,
        {} as any
      );
      expect(highEval.volumeConfirmation).toBe(true);
    });
  });

  // --------------------------------------------------------------------------
  // 4. Arbitrator Rules 1F (Breakout ADX), 1G (15m Alignment), 1H (HTF Exhaustion)
  // --------------------------------------------------------------------------
  describe('Concerns #3 & #5: Arbitrator Breakout ADX Parity, 15m Alignment & Parabolic Exhaustion', () => {
    const buildCandidate = (strategyId: string, side: 'BUY' | 'SELL', tf: '5m' | '15m' = '5m', price = 560): EvaluationResult => ({
      strategyId,
      timestamp: BASE_TIME,
      confidenceScore: 85,
      hasSignal: true,
      metadata: {
        targetTimeframe: tf,
        reasoning: [],
        signal: {
          symbol: 'RIVER/USDT',
          timeframe: tf,
          type: side === 'BUY' ? SignalType.BUY : SignalType.SELL,
          confidenceScore: 85,
          signalPrice: price,
          entryPrice: price,
          stopLoss: side === 'BUY' ? price * 0.985 : price * 1.015,
          takeProfit: side === 'BUY' ? price * 1.03 : price * 0.97,
          reasoning: [],
          timestamp: BASE_TIME,
          riskAssessment: {
            timestamp: BASE_TIME,
            stopLossDistance: price * 0.015,
            takeProfitDistance: price * 0.03,
            riskRewardRatio: 2.0,
            positionSizeRecommendation: 10,
            maximumExposure: 100,
            riskClassification: 'LOW',
            explanation: [],
          },
        },
      },
    });

    it('Rule 1F: rejects Breakout when entry-TF ADX < 20 and approves when ADX >= 20', () => {
      const choppy5m: NormalizedCandle[] = Array.from({ length: 60 }, (_, i) => {
        const openTime = BASE_TIME - (60 - i) * 300000;
        const p = 500 + (i % 2 === 0 ? 1.5 : -1.5);
        return {
          openTime,
          timestamp: openTime,
          closeTime: openTime + 300000,
          open: 500,
          high: p + 1.5,
          low: p - 1.5,
          close: p,
          volume: 1000,
        };
      });
      const bull15m = makeTrendingCandles(60, '15m', 'UP', 500, 0.8, 1.5);
      const bull1h = makeTrendingCandles(60, '1h', 'UP', 500, 0.8, 1.5);
      const bull4h = makeTrendingCandles(60, '4h', 'UP', 500, 0.8, 1.5);

      const snapshot: MarketSnapshot = {
        symbol: 'BTC/USDT',
        timestamp: BASE_TIME,
        currentPrice: 501.5,
        candles: { '5m': choppy5m, '15m': bull15m, '1h': bull1h, '4h': bull4h },
      };
      const regime = MarketRegimeEngine.evaluate(
        bull1h.map(c => c.high),
        bull1h.map(c => c.low),
        bull1h.map(c => c.close),
        calculateAtr(bull1h.map(c => c.high), bull1h.map(c => c.low), bull1h.map(c => c.close), 14)
      );

      const blocked = DirectionalMtfArbitrator.evaluateCandidate(buildCandidate('Breakout', 'BUY', '5m', 501.5), snapshot, regime);
      expect(blocked.passed).toBe(false);
      expect(blocked.gate).toBe('REGIME_PROHIBITED');
      expect(blocked.reasoning).toContain('Breakout BUY rejected');

      // Now with strong trending 5m candles (ADX >= 20)
      const trending5m = makeTrendingCandles(60, '5m', 'UP', 500, 1.2, 1.5);
      const trendSnap: MarketSnapshot = {
        ...snapshot,
        currentPrice: trending5m[trending5m.length - 1].close,
        candles: { '5m': trending5m, '15m': bull15m, '1h': bull1h, '4h': bull4h },
      };
      const allowed = DirectionalMtfArbitrator.evaluateCandidate(buildCandidate('Breakout', 'BUY', '5m', trendSnap.currentPrice), trendSnap, regime);
      expect(allowed.passed).toBe(true);
    });

    it('Rule 1G: rejects 5m BUY against bearish 15m and rejects 5m SELL against bullish 15m', () => {
      const bull5m = makeTrendingCandles(60, '5m', 'UP', 500, 1.0, 1.5);
      const bear15m = makeTrendingCandles(60, '15m', 'DOWN', 600, 1.0, 1.5);
      const bull1h = makeTrendingCandles(60, '1h', 'UP', 500, 0.8, 1.5);
      const bull4h = makeTrendingCandles(60, '4h', 'UP', 500, 0.8, 1.5);
      const regimeUp = MarketRegimeEngine.evaluate(
        bull1h.map(c => c.high),
        bull1h.map(c => c.low),
        bull1h.map(c => c.close),
        calculateAtr(bull1h.map(c => c.high), bull1h.map(c => c.low), bull1h.map(c => c.close), 14)
      );

      const buyAgainst15m = DirectionalMtfArbitrator.evaluateCandidate(
        buildCandidate('ScalperV2', 'BUY', '5m', bull5m[bull5m.length - 1].close),
        { symbol: 'RIVER/USDT', timestamp: BASE_TIME, currentPrice: 559, candles: { '5m': bull5m, '15m': bear15m, '1h': bull1h, '4h': bull4h } },
        regimeUp
      );
      expect(buyAgainst15m.passed).toBe(false);
      expect(buyAgainst15m.gate).toBe('HTF_CONFLICT');
      expect(buyAgainst15m.reasoning).toContain('Opposing 15m bearish momentum');

      const bear5m = makeTrendingCandles(60, '5m', 'DOWN', 600, 1.0, 1.5);
      const bull15m = makeTrendingCandles(60, '15m', 'UP', 500, 1.0, 1.5);
      const bear1h = makeTrendingCandles(60, '1h', 'DOWN', 600, 0.8, 1.5);
      const bear4h = makeTrendingCandles(60, '4h', 'DOWN', 600, 0.8, 1.5);
      const regimeDown = MarketRegimeEngine.evaluate(
        bear1h.map(c => c.high),
        bear1h.map(c => c.low),
        bear1h.map(c => c.close),
        calculateAtr(bear1h.map(c => c.high), bear1h.map(c => c.low), bear1h.map(c => c.close), 14)
      );

      const sellAgainst15m = DirectionalMtfArbitrator.evaluateCandidate(
        buildCandidate('ScalperV2', 'SELL', '5m', bear5m[bear5m.length - 1].close),
        { symbol: 'XRP/USDT', timestamp: BASE_TIME, currentPrice: 541, candles: { '5m': bear5m, '15m': bull15m, '1h': bear1h, '4h': bear4h } },
        regimeDown
      );
      expect(sellAgainst15m.passed).toBe(false);
      expect(sellAgainst15m.gate).toBe('HTF_CONFLICT');
      expect(sellAgainst15m.reasoning).toContain('Opposing 15m bullish momentum');
    });

    it('Rule 1H: rejects parabolic HTF overbought BUY (RIVER/AT blow-off) and parabolic oversold SELL', () => {
      const bull5m = makeTrendingCandles(60, '5m', 'UP', 100, 0.2, 0.3);
      const bull15m = makeTrendingCandles(60, '15m', 'UP', 100, 0.2, 0.3);
      const bull1h = makeTrendingCandles(60, '1h', 'UP', 100, 0.2, 0.3);

      // Parabolic 4h pump: base around 100 then vertical blow-off to 150 (+35% above EMA20, RSI > 85)
      const tf4h = CandleValidator.timeframeToMs('4h');
      const parabolic4h: NormalizedCandle[] = Array.from({ length: 60 }, (_, i) => {
        const openTime = BASE_TIME - (60 - i) * tf4h;
        const p = i < 45 ? 100 + i * 0.2 : 109 + (i - 44) * 3.5;
        return {
          openTime,
          timestamp: openTime,
          closeTime: openTime + tf4h,
          open: p - 1,
          high: p + 1.5,
          low: p - 1.5,
          close: p,
          volume: 5000,
        };
      });
      const regimeUp = MarketRegimeEngine.evaluate(
        bull1h.map(c => c.high),
        bull1h.map(c => c.low),
        bull1h.map(c => c.close),
        calculateAtr(bull1h.map(c => c.high), bull1h.map(c => c.low), bull1h.map(c => c.close), 14)
      );

      const blowOffRes = DirectionalMtfArbitrator.evaluateCandidate(
        buildCandidate('ScalperV2', 'BUY', '5m', 161.5),
        { symbol: 'AT/USDT', timestamp: BASE_TIME, currentPrice: 161.5, candles: { '5m': bull5m, '15m': bull15m, '1h': bull1h, '4h': parabolic4h } },
        regimeUp
      );
      expect(blowOffRes.passed).toBe(false);
      expect(blowOffRes.gate).toBe('HTF_CONFLICT');
      expect(blowOffRes.reasoning).toContain('parabolic overbought exhaustion');

      // Symmetrical parabolic 4h crash: base 200 then vertical dump to 110 (<-12% below EMA20, RSI < 20)
      const bear5m = makeTrendingCandles(60, '5m', 'DOWN', 200, 0.2, 0.3);
      const bear15m = makeTrendingCandles(60, '15m', 'DOWN', 200, 0.2, 0.3);
      const bear1h = makeTrendingCandles(60, '1h', 'DOWN', 200, 0.2, 0.3);
      const crash4h: NormalizedCandle[] = Array.from({ length: 60 }, (_, i) => {
        const openTime = BASE_TIME - (60 - i) * tf4h;
        const p = i < 45 ? 200 - i * 0.2 : 191 - (i - 44) * 5.0;
        return {
          openTime,
          timestamp: openTime,
          closeTime: openTime + tf4h,
          open: p + 1,
          high: p + 1.5,
          low: p - 1.5,
          close: p,
          volume: 5000,
        };
      });
      const regimeDown = MarketRegimeEngine.evaluate(
        bear1h.map(c => c.high),
        bear1h.map(c => c.low),
        bear1h.map(c => c.close),
        calculateAtr(bear1h.map(c => c.high), bear1h.map(c => c.low), bear1h.map(c => c.close), 14)
      );

      const crashRes = DirectionalMtfArbitrator.evaluateCandidate(
        buildCandidate('ScalperV2', 'SELL', '5m', 116),
        { symbol: 'CRASH/USDT', timestamp: BASE_TIME, currentPrice: 116, candles: { '5m': bear5m, '15m': bear15m, '1h': bear1h, '4h': crash4h } },
        regimeDown
      );
      expect(crashRes.passed).toBe(false);
      expect(crashRes.gate).toBe('HTF_CONFLICT');
      expect(crashRes.reasoning).toContain('parabolic oversold exhaustion');
    });
  });

  // --------------------------------------------------------------------------
  // 5. Concern #6: Live Spread Guard & SL-vs-ATR Noise Guard in TradingBot.alarm()
  // --------------------------------------------------------------------------
  describe('Concern #6: Live Bid-Ask Spread Guard & Percentage-Mode SL-vs-ATR Noise Guard', () => {
    const createBotHarness = (
      candles5m: NormalizedCandle[],
      candles15m: NormalizedCandle[],
      candles1h: NormalizedCandle[],
      candles4h: NormalizedCandle[],
      tickerBid: number,
      tickerAsk: number,
      tickerLast: number
    ) => {
      const storageMap = new Map<string, any>();
      const mockState: any = {
        id: { toString: () => 'do-remediation-test' },
        storage: {
          get: vi.fn(async (k: string) => storageMap.get(k)),
          put: vi.fn(async (k: any, v?: any) => {
            if (typeof k === 'string') storageMap.set(k, v);
            else if (k && typeof k === 'object') Object.entries(k).forEach(([kk, vv]) => storageMap.set(kk, vv));
          }),
          delete: vi.fn(async (k: string) => storageMap.delete(k)),
          list: vi.fn(async () => new Map(storageMap)),
          setAlarm: vi.fn(async () => {}),
          getAlarm: vi.fn(async () => null),
        },
        blockConcurrencyWhile: vi.fn(async (fn: any) => await fn()),
        waitUntil: vi.fn(),
      };

      const d1Runs: Array<{ sql: string; args: any[] }> = [];
      const mockEnv: any = {
        ENVIRONMENT: 'demo',
        GLOBAL_TRADING_HALT: 'false',
        ENCRYPTION_KEY: 'test-encryption-key',
        DB: {
          prepare: vi.fn((sql: string) => ({
            bind: vi.fn((...args: any[]) => ({
              all: vi.fn(async () => ({ results: [] })),
              first: vi.fn(async () => {
                if (sql.includes('FROM users')) {
                  return {
                    exchange_name: 'bybit',
                    exchange_environment: 'demo',
                    exchange_connection_status: 'CONNECTED',
                    exchange_region: 'global',
                    exchange_api_key: 'mock_api_key',
                    exchange_api_secret_encrypted: 'mock_secret',
                    exchange_api_secret_iv: 'mock_iv',
                  };
                }
                return null;
              }),
              run: vi.fn(async () => {
                d1Runs.push({ sql, args });
                return { success: true, meta: { changes: 1 } };
              }),
            })),
            all: vi.fn(async () => ({ results: [] })),
            first: vi.fn(async () => null),
            run: vi.fn(async () => ({ success: true, meta: { changes: 1 } })),
          })),
        },
        BOT_KV: {
          get: vi.fn(async () => null),
          put: vi.fn(async () => {}),
        },
      };

      storageMap.set('isActive', true);
      storageMap.set('coinId', 'BTC/USDT');
      storageMap.set('userId', 'user-remediation');
      storageMap.set('strategy', 'scalper-v2');
      storageMap.set('positionSize', 100);
      storageMap.set('lock:alarmGeneration', 1);
      storageMap.set('approvedCandidateRecord', {
        approvalGeneration: 1,
        userId: 'user-remediation',
        budgetUsdt: 100,
        approvedSymbols: ['BTC', 'BTCUSDT', 'BTC/USDT'],
        approvalState: 'FINAL_APPROVED',
        exchangeName: 'bybit',
        environment: 'demo',
        accountFingerprint: 'bybit:demo',
        orderType: 'ALL',
        approvedAt: Date.now(),
        expiresAt: Date.now() + 3600_000,
        symbolMetadataSnapshot: {},
      });
      storageMap.set('activeSessionAuthorization', {
        state: 'ACTIVE_SESSION_AUTHORIZED',
        approvalGeneration: 1,
        alarmGeneration: 1,
        userId: 'user-remediation',
        budgetUsdt: 100,
        approvedSymbols: ['BTC', 'BTCUSDT', 'BTC/USDT'],
        monitoredSymbols: ['BTC', 'BTC/USDT'],
        exchangeName: 'bybit',
        environment: 'demo',
        accountFingerprint: 'bybit:demo',
        orderType: 'ALL',
        approvedAt: Date.now(),
        activatedAt: Date.now(),
        authorizedAt: Date.now(),
        symbolMetadataSnapshot: {},
      });
      storageMap.set('strategyConfig', {
        riskParameters: {
          riskMode: 'PERCENTAGE',
          stopLossPercent: 1.5,
          takeProfitPercent: 3.0,
        },
      });

      return { storageMap, mockState, mockEnv, d1Runs, candles5m, candles15m, candles1h, candles4h, tickerBid, tickerAsk, tickerLast };
    };

    const makeScalperBullishSeries = (tf: '5m' | '15m' | '1h' | '4h', basePrice: number, step: number, spread: number) => {
      const now = Date.now();
      const tfMs = CandleValidator.timeframeToMs(tf);
      const candles: NormalizedCandle[] = [];
      for (let i = 0; i < 60; i++) {
        const openTime = now - (60 - i) * tfMs;
        const accel = i >= 55 ? (i - 54) * (step * 0.4) : 0;
        const p = basePrice + i * step + accel;
        const vol = 1000 + i * 20 + (i === 59 ? 1500 : i === 58 ? 800 : 0);
        candles.push({
          timestamp: openTime,
          openTime,
          closeTime: openTime + tfMs,
          open: p - step * 0.3,
          high: p + spread,
          low: p - spread,
          close: p,
          volume: vol,
        });
      }
      return candles;
    };

    beforeEach(() => {
      vi.restoreAllMocks();
    });

    it('rejects MARKET alert in PERCENTAGE mode when configured SL is narrower than 1.0x entry-TF ATR (RIVER/USDT noise guard)', async () => {
      // Strong bullish 5m trend with expanding ATR (~1.3% of price) while configured SL is 1.0% -> SL < 1.0x ATR!
      // Higher timeframes (15m/1h/4h) are healthy non-parabolic uptrends aligned with BUY.
      const c5m = makeScalperBullishSeries('5m', 1000, 10, 8);
      const c15m = makeScalperBullishSeries('15m', 1500, 2.0, 1.0);
      const c1h = makeScalperBullishSeries('1h', 1500, 2.0, 1.0);
      const c4h = makeScalperBullishSeries('4h', 1500, 2.0, 1.0);
      const latest = c5m[c5m.length - 1].close;

      const harness = createBotHarness(c5m, c15m, c1h, c4h, latest - 0.1, latest + 0.1, latest);
      harness.storageMap.set('strategyConfig', {
        riskParameters: {
          riskMode: 'PERCENTAGE',
          stopLossPercent: 1.0,
          takeProfitPercent: 2.5,
        },
      });
      const mockProvider: any = {
        fetchKlines: vi.fn(async (_s: string, tf: string) => {
          if (tf === '15m') return c15m;
          if (tf === '1h') return c1h;
          if (tf === '4h') return c4h;
          return c5m;
        }),
        fetchTicker: vi.fn(async () => ({
          symbol: 'BTC/USDT', last: latest, bid: latest - 0.1, ask: latest + 0.1, high: latest + 5, low: latest - 5, volume: 1000, quoteVolume: 1000 * latest,
        })),
        fetchMarket: vi.fn(async () => ({
          id: 'BTCUSDT', symbol: 'BTC/USDT', quote: 'USDT', active: true, category: 'linear',
          precision: { amount: 0.001, price: 0.1 }, limits: { cost: { min: 5 }, amount: { min: 0.001, max: 1000 } },
        })),
        fetchPositions: vi.fn(async () => []),
        fetchOpenOrders: vi.fn(async () => []),
        fetchBalance: vi.fn(async () => ({ USDT: { free: 1000, used: 0, total: 1000 } })),
      };
      const spyProvider = vi.spyOn(ExchangeManager, 'getProvider').mockResolvedValue(mockProvider);
      const logSpy = vi.spyOn(console, 'log');

      try {
        const bot = new TradingBot(harness.mockState, harness.mockEnv);
        await bot.alarm();
        const alerts = harness.storageMap.get('alerts') || [];
        expect(alerts.length).toBe(0);
        const allLogs = logSpy.mock.calls.map(c => c.map(String).join(' ')).join('\n');
        expect(allLogs).toContain('SL_TIGHTER_THAN_ATR_NOISE');
      } finally {
        logSpy.mockRestore();
        spyProvider.mockRestore();
      }
    });

    it('rejects MARKET alert when live bid-ask spread exceeds 0.30% (EXCESSIVE_SPREAD) and allows tight spread with calm ATR', async () => {
      // Price ~50000, spread=15 => 5m ATR ~ 50 (~0.10% of price << 1.5% SL)
      const c5m = makeScalperBullishSeries('5m', 50000, 35, 15);
      const c15m = makeScalperBullishSeries('15m', 50000, 35, 15);
      const c1h = makeScalperBullishSeries('1h', 50000, 35, 15);
      const c4h = makeScalperBullishSeries('4h', 50000, 35, 15);
      const latest = c5m[c5m.length - 1].close;

      // Case 1: Wide spread = 0.50% (> 0.30%) -> MUST reject with EXCESSIVE_SPREAD
      const wideHarness = createBotHarness(c5m, c15m, c1h, c4h, latest - 130, latest + 130, latest);
      const wideProvider: any = {
        fetchKlines: vi.fn(async (_s: string, tf: string) => {
          if (tf === '15m') return c15m;
          if (tf === '1h') return c1h;
          if (tf === '4h') return c4h;
          return c5m;
        }),
        fetchTicker: vi.fn(async () => ({
          symbol: 'BTC/USDT', last: latest, bid: latest - 130, ask: latest + 130, high: latest + 200, low: latest - 200, volume: 1000, quoteVolume: 1000 * latest,
        })),
        fetchMarket: vi.fn(async () => ({
          id: 'BTCUSDT', symbol: 'BTC/USDT', quote: 'USDT', active: true, category: 'linear',
          precision: { amount: 0.001, price: 0.25 }, limits: { cost: { min: 5 }, amount: { min: 0.001, max: 1000 } },
        })),
        fetchPositions: vi.fn(async () => []),
        fetchOpenOrders: vi.fn(async () => []),
        fetchBalance: vi.fn(async () => ({ USDT: { free: 1000, used: 0, total: 1000 } })),
      };
      const spyWide = vi.spyOn(ExchangeManager, 'getProvider').mockResolvedValue(wideProvider);
      const logSpyWide = vi.spyOn(console, 'log');

      try {
        const botWide = new TradingBot(wideHarness.mockState, wideHarness.mockEnv);
        await botWide.alarm();
        expect((wideHarness.storageMap.get('alerts') || []).length).toBe(0);
        const wideLogs = logSpyWide.mock.calls.map(c => c.map(String).join(' ')).join('\n');
        expect(wideLogs).toContain('EXCESSIVE_SPREAD');
      } finally {
        logSpyWide.mockRestore();
        spyWide.mockRestore();
      }

      // Case 2: Healthy tight spread = 0.004% (< 0.30%) & calm ATR -> MUST create alert
      const tightHarness = createBotHarness(c5m, c15m, c1h, c4h, latest - 1, latest + 1, latest);
      const tightProvider: any = {
        fetchKlines: vi.fn(async (_s: string, tf: string) => {
          if (tf === '15m') return c15m;
          if (tf === '1h') return c1h;
          if (tf === '4h') return c4h;
          return c5m;
        }),
        fetchTicker: vi.fn(async () => ({
          symbol: 'BTC/USDT', last: latest, bid: latest - 1, ask: latest + 1, high: latest + 10, low: latest - 10, volume: 1000, quoteVolume: 1000 * latest,
        })),
        fetchMarket: vi.fn(async () => ({
          id: 'BTCUSDT', symbol: 'BTC/USDT', quote: 'USDT', active: true, category: 'linear',
          precision: { amount: 0.001, price: 0.25 }, limits: { cost: { min: 5 }, amount: { min: 0.001, max: 1000 } },
        })),
        fetchPositions: vi.fn(async () => []),
        fetchOpenOrders: vi.fn(async () => []),
        fetchBalance: vi.fn(async () => ({ USDT: { free: 1000, used: 0, total: 1000 } })),
      };
      const spyTight = vi.spyOn(ExchangeManager, 'getProvider').mockResolvedValue(tightProvider);

      try {
        const botTight = new TradingBot(tightHarness.mockState, tightHarness.mockEnv);
        await botTight.alarm();
        const alerts = tightHarness.storageMap.get('alerts') || [];
        expect(alerts.length).toBe(1);
        expect(alerts[0].side).toBe('BUY');
      } finally {
        spyTight.mockRestore();
      }
    });
  });

  // --------------------------------------------------------------------------
  // 6. Accounting & Observability Hygiene
  // --------------------------------------------------------------------------
  describe('Accounting & Observability Hygiene: Deferred PnL Backfill, ISO created_at & Notification Summary', () => {
    it('processPendingPnlBackfills upgrades HISTORICAL_DATA_UNAVAILABLE to VERIFIED_EXCHANGE_RECORD and clears queue', async () => {
      const storageMap = new Map<string, any>();
      storageMap.set('pendingPnlBackfills', [{
        auditId: 'close-pos-river-1',
        positionId: 'pos-river-1',
        userId: 'user-1',
        symbol: 'RIVER/USDT',
        side: 'BUY',
        entryTimeMs: BASE_TIME,
        entryPrice: 3.749,
        posQty: 6.6,
        attempts: 0,
        createdAt: BASE_TIME + 5000,
      }]);

      const mockState: any = {
        id: { toString: () => 'do-backfill' },
        storage: {
          get: vi.fn(async (k: string) => storageMap.get(k)),
          put: vi.fn(async (k: string, v: any) => storageMap.set(k, v)),
          delete: vi.fn(async (k: string) => storageMap.delete(k)),
          list: vi.fn(async () => new Map(storageMap)),
          setAlarm: vi.fn(async () => {}),
          getAlarm: vi.fn(async () => null),
        },
        blockConcurrencyWhile: vi.fn(async (fn: any) => await fn()),
        waitUntil: vi.fn(),
      };

      const executedSql: Array<{ sql: string; args: any[] }> = [];
      const mockEnv: any = {
        ENVIRONMENT: 'demo',
        DB: {
          prepare: vi.fn((sql: string) => ({
            bind: vi.fn((...args: any[]) => ({
              run: vi.fn(async () => {
                executedSql.push({ sql, args });
                return { success: true, meta: { changes: 1 } };
              }),
              first: vi.fn(async () => null),
              all: vi.fn(async () => ({ results: [] })),
            })),
          })),
        },
      };

      const bot = new TradingBot(mockState, mockEnv);
      const mockAdapter = {
        fetchClosedPnl: vi.fn(async () => ([{
          symbol: 'RIVERUSDT',
          closedSize: 6.6,
          avgEntryPrice: 3.749,
          avgExitPrice: 3.693,
          closedPnl: -0.4021,
          updatedTime: BASE_TIME + 12000,
        }])),
      };

      await (bot as any).processPendingPnlBackfills(mockAdapter, 'user-1');

      expect(mockAdapter.fetchClosedPnl).toHaveBeenCalledWith('RIVER/USDT');
      expect(executedSql.length).toBeGreaterThanOrEqual(1);
      const upgradeCall = executedSql.find(c => c.sql.includes('INSERT INTO audit_log'));
      expect(upgradeCall).toBeDefined();
      expect(upgradeCall!.sql).toContain("HISTORICAL_DATA_UNAVAILABLE");
      const metaJson = JSON.parse(upgradeCall!.args[2]);
      expect(metaJson.evidenceStatus).toBe('VERIFIED_EXCHANGE_RECORD');
      expect(metaJson.realizedPnl).toBeCloseTo(-0.4021, 4);
      expect(metaJson.closeReason).toBe('exchange_closed_pnl');
      // Queue drained (deleted from DO storage) after successful backfill
      expect(storageMap.get('pendingPnlBackfills')).toBeUndefined();
    });

    it('logAuditEvent writes explicit ISO-8601 created_at timestamp', async () => {
      const capturedArgs: any[][] = [];
      const mockState: any = {
        id: { toString: () => 'do-iso' },
        storage: { get: vi.fn(), put: vi.fn(), delete: vi.fn(), list: vi.fn(async () => new Map()), setAlarm: vi.fn(), getAlarm: vi.fn() },
        blockConcurrencyWhile: vi.fn(async (fn: any) => await fn()),
        waitUntil: vi.fn(),
      };
      const mockEnv: any = {
        ENVIRONMENT: 'demo',
        DB: {
          prepare: vi.fn(() => ({
            bind: vi.fn((...args: any[]) => ({
              run: vi.fn(async () => {
                capturedArgs.push(args);
                return { success: true };
              }),
            })),
          })),
        },
      };

      const bot = new TradingBot(mockState, mockEnv);
      await (bot as any).logAuditEvent('user-1', 'TEST_ACTION', { ok: true });

      expect(capturedArgs.length).toBe(1);
      const isoTs = capturedArgs[0][6];
      expect(typeof isoTs).toBe('string');
      expect(isoTs).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    });

    it('notifications outputSummary places hasTimeframe and hasPlaceholderPnl3 within first 200 chars to avoid Loki truncation', async () => {
      const spanSpy = vi.spyOn(PipelineTelemetry, 'emitStageSpan').mockImplementation(() => {});
      const mockEnv: any = {
        DB: {
          prepare: vi.fn(() => ({
            bind: vi.fn(() => ({
              first: vi.fn(async () => null),
              all: vi.fn(async () => ({ results: [] })),
            })),
          })),
        },
      };

      try {
        await sendTradeFillNotification(mockEnv, 'user-1', {
          alertId: 'a-1',
          orderId: 'o-1',
          symbol: 'BTC/USDT',
          side: 'BUY',
          fillPrice: 50000,
          quantity: 0.01,
          strategy: 'ScalperV2',
          timeframe: '5m',
          estimatedPnl: 12.5,
        });

        expect(spanSpy).toHaveBeenCalled();
        const spanCall = spanSpy.mock.calls.find(c => c[0]?.component === 'notifications');
        expect(spanCall).toBeDefined();
        const serialized = JSON.stringify(spanCall![0].outputSummary);
        expect(serialized.indexOf('"hasTimeframe":true')).toBeGreaterThan(-1);
        expect(serialized.indexOf('"hasTimeframe":true')).toBeLessThan(200);
        expect(serialized.indexOf('"hasPlaceholderPnl3":false')).toBeGreaterThan(-1);
        expect(serialized.indexOf('"hasPlaceholderPnl3":false')).toBeLessThan(200);
      } finally {
        spanSpy.mockRestore();
      }
    });
  });
});
