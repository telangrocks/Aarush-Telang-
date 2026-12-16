import { describe, it, expect } from 'vitest';
import { MarketRegimeEngine, MarketRegime, formatRegimeMetrics } from './MarketRegimeEngine';

describe('MarketRegimeEngine', () => {
  it('should detect TRENDING regime when ADX is high and EMA slope is positive', () => {
    const closes: number[] = [];
    const highs: number[] = [];
    const lows: number[] = [];

    // Generate strong uptrend data
    let base = 100;
    for (let i = 0; i < 50; i++) {
      base += 2.0;
      closes.push(base);
      highs.push(base + 1.5);
      lows.push(base - 0.5);
    }

    const regime = MarketRegimeEngine.evaluate(highs, lows, closes, 1.0);
    expect(regime.regime).toBe('TRENDING');
    expect(regime.allowTrendStrategies).toBe(true);
    expect(regime.allowMeanReversion).toBe(false);
  });

  it('should detect RANGING regime when price oscillates in a narrow band', () => {
    const closes: number[] = [];
    const highs: number[] = [];
    const lows: number[] = [];

    // Generate sideways data
    for (let i = 0; i < 50; i++) {
      const price = 100 + (i % 2 === 0 ? 0.5 : -0.5);
      closes.push(price);
      highs.push(price + 0.5);
      lows.push(price - 0.5);
    }

    const regime = MarketRegimeEngine.evaluate(highs, lows, closes, 0.5);
    expect(regime.regime).toBe('RANGING');
    expect(regime.allowMeanReversion).toBe(true);
    expect(regime.allowTrendStrategies).toBe(false);
  });

  it('should detect VOLATILE regime when ATR expansion ratio is high', () => {
    const closes: number[] = [];
    const highs: number[] = [];
    const lows: number[] = [];

    for (let i = 0; i < 50; i++) {
      closes.push(100);
      highs.push(101);
      lows.push(99);
    }

    // High current ATR expansion (3.0 vs long-term average 1.0)
    const regime = MarketRegimeEngine.evaluate(highs, lows, closes, 3.0);
    expect(regime.regime).toBe('VOLATILE');
  });

  it('should correctly enforce strategy permissions based on regime', () => {
    const trendingRegime: MarketRegime = {
      regime: 'TRENDING',
      score: 85,
      allowTrendStrategies: true,
      allowMeanReversion: false
    };

    const rangingRegime: MarketRegime = {
      regime: 'RANGING',
      score: 75,
      allowTrendStrategies: false,
      allowMeanReversion: true
    };

    expect(MarketRegimeEngine.isStrategyAllowed('momentum', trendingRegime).allowed).toBe(true);
    expect(MarketRegimeEngine.isStrategyAllowed('Momentum', trendingRegime).allowed).toBe(true);
    expect(MarketRegimeEngine.isStrategyAllowed('breakout', trendingRegime).allowed).toBe(true);
    expect(MarketRegimeEngine.isStrategyAllowed('Breakout', trendingRegime).allowed).toBe(true);
    expect(MarketRegimeEngine.isStrategyAllowed('mean_reversion', trendingRegime).allowed).toBe(false);
    expect(MarketRegimeEngine.isStrategyAllowed('MeanReversion', trendingRegime).allowed).toBe(false);

    expect(MarketRegimeEngine.isStrategyAllowed('mean_reversion', rangingRegime).allowed).toBe(true);
    expect(MarketRegimeEngine.isStrategyAllowed('MeanReversion', rangingRegime).allowed).toBe(true);
    expect(MarketRegimeEngine.isStrategyAllowed('momentum', rangingRegime).allowed).toBe(false);
    expect(MarketRegimeEngine.isStrategyAllowed('Momentum', rangingRegime).allowed).toBe(false);

    // ScalperV2 requires TRENDING regime authorization (allowTrendStrategies: true) AND score >= 60
    expect(MarketRegimeEngine.isStrategyAllowed('ScalperV2', { regime: 'RANGING', score: 65, allowTrendStrategies: false, allowMeanReversion: true }).allowed).toBe(false);
    expect(MarketRegimeEngine.isStrategyAllowed('ScalperV2', { regime: 'RANGING', score: 45, allowTrendStrategies: false, allowMeanReversion: true }).allowed).toBe(false);
    expect(MarketRegimeEngine.isStrategyAllowed('ScalperV2', { regime: 'TRENDING', score: 65, allowTrendStrategies: true, allowMeanReversion: false }).allowed).toBe(true);
    expect(MarketRegimeEngine.isStrategyAllowed('ScalperV2', { regime: 'TRENDING', score: 45, allowTrendStrategies: true, allowMeanReversion: false }).allowed).toBe(false);

    // VWAP volatility check
    expect(MarketRegimeEngine.isStrategyAllowed('VWAP', { regime: 'VOLATILE', score: 50, allowTrendStrategies: true, allowMeanReversion: false }).allowed).toBe(false);
    expect(MarketRegimeEngine.isStrategyAllowed('VWAP', { regime: 'VOLATILE', score: 75, allowTrendStrategies: true, allowMeanReversion: false }).allowed).toBe(true);
  });

  it('returns real ADX, EMA slope and ATR metrics alongside the composite regime score', () => {
    const closes: number[] = [];
    const highs: number[] = [];
    const lows: number[] = [];

    let base = 100;
    for (let i = 0; i < 50; i++) {
      base += 2.0;
      closes.push(base);
      highs.push(base + 1.5);
      lows.push(base - 0.5);
    }

    const regime = MarketRegimeEngine.evaluate(highs, lows, closes, 1.0);
    expect(regime.adx).toBe(MarketRegimeEngine.calculateAdx(highs, lows, closes, 14));
    expect(regime.emaSlopePct).toBeGreaterThan(0);
    expect(Number.isFinite(regime.emaSlopePct)).toBe(true);
    expect(regime.currentAtr).toBe(1.0);
    expect(regime.baselineAtr).toBeGreaterThan(0);
    expect(regime.atrExpansionRatio).toBeCloseTo(regime.currentAtr! / regime.baselineAtr!, 10);
    // Composite score remains a score, not conflated with ADX in the returned object shape.
    expect(typeof regime.score).toBe('number');
  });

  it('labels the composite value "regime score" (not "ADX score") and logs real metrics in block reasons', () => {
    const blocked: MarketRegime = {
      regime: 'TRENDING',
      score: 77,
      allowTrendStrategies: true,
      allowMeanReversion: false,
      adx: 31,
      emaSlopePct: 1.2,
      atrExpansionRatio: 0.95,
      currentAtr: 1.9,
      baselineAtr: 2.0
    };

    const res = MarketRegimeEngine.isStrategyAllowed('MeanReversion', blocked);
    expect(res.allowed).toBe(false);
    expect(res.reason).toContain('regime score: 77');
    expect(res.reason).not.toContain('ADX score');
    expect(res.reason).toContain('ADX: 31');
    expect(res.reason).toContain('EMA slope: 1.20%');
    expect(res.reason).toContain('ATR ratio: 0.95');
    expect(res.reason).toContain('ATR: 1.90/2.00');
    expect(formatRegimeMetrics(blocked)).toBe('ADX: 31, EMA slope: 1.20%, ATR ratio: 0.95, ATR: 1.90/2.00');

    // Legacy literals without the new optional fields degrade to n/a rather than throwing.
    const legacy = MarketRegimeEngine.isStrategyAllowed('Momentum', { regime: 'RANGING', score: 45, allowTrendStrategies: false, allowMeanReversion: true });
    expect(legacy.allowed).toBe(false);
    expect(legacy.reason).toContain('regime score: 45');
    expect(legacy.reason).not.toContain('ADX score');
    expect(legacy.reason).toContain('ADX: n/a');
  });
});
