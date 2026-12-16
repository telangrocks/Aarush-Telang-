import { describe, it, expect, vi } from 'vitest';
import {
  SHADOW_TF_TABLE,
  BYBIT_TAKER_FEE_RATE_PER_SIDE,
  isShadowTfEnabled,
  resolveEntryTimeframes,
  resolveDataTimeframes,
  resolveShadowOnlyTimeframes,
  isBybitRateLimitOrWafError,
  computeShadowFeeMetrics,
  buildShadowSnapshot,
  fetchShadowOnlyCandles,
  evaluateShadowTimeframes,
} from './ShadowTfEvaluator';
import { StrategyRegistry } from '../strategies/StrategyRegistry';
import { StrategyContext } from '../context/StrategyContext';
import { MarketSnapshot, NormalizedCandle } from '../market-data/MarketSnapshot';
import { Timeframe } from '../market-data/Timeframe';
import { MarketDataEngine } from '../market-data/MarketDataEngine';
import { StrategyOrchestrator } from '../orchestrator/StrategyOrchestrator';
import { VALID_LIFECYCLE_TIMEFRAMES } from '../signal-lifecycle/types/SignalLifecycleTypes';
import { CANONICAL_SCANNER_TIMEFRAMES, serializeSymbolSnapshot } from '../market-data/SnapshotDigest';

const TF_MS: Record<Timeframe, number> = {
  '1m': 60_000,
  '3m': 180_000,
  '5m': 300_000,
  '15m': 900_000,
  '30m': 1_800_000,
  '1h': 3_600_000,
  '4h': 14_400_000,
};

function makeCandles(tf: Timeframe, count = 60, basePrice = 100, step = 2): NormalizedCandle[] {
  const base = 1_700_000_000_000;
  const ms = TF_MS[tf];
  return Array.from({ length: count }, (_, i) => {
    const open = basePrice + i * step;
    return {
      openTime: base + i * ms,
      timestamp: base + i * ms,
      open,
      high: open + 1.5,
      low: open - 0.5,
      close: open + step,
      volume: 1000 + i * 10,
    };
  });
}

function makeSnapshot(includeShadowTfs: boolean): MarketSnapshot {
  const candles: Record<Timeframe, NormalizedCandle[]> = {
    '1m': includeShadowTfs ? makeCandles('1m') : [],
    '3m': includeShadowTfs ? makeCandles('3m') : [],
    '5m': makeCandles('5m'),
    '15m': makeCandles('15m'),
    '30m': [],
    '1h': makeCandles('1h'),
    '4h': makeCandles('4h'),
  };
  return {
    symbol: 'BTC/USDT',
    timestamp: 1_700_000_000_000 + 60 * TF_MS['4h'],
    currentPrice: 220,
    volume24h: 10000,
    quoteVolume24h: 2200000,
    candles,
    metadata: { priceChange24h: 0, priceChangePercent24h: 0, highPrice24h: 230, lowPrice24h: 90 },
  };
}

describe('Phase 2 SHADOW_TF — approved table and env flag', () => {
  it('matches the approved primary/secondary table exactly', () => {
    expect(SHADOW_TF_TABLE).toEqual([
      { strategyId: 'ScalperV2', primary: '1m', secondaries: ['3m', '5m'] },
      { strategyId: 'MeanReversion', primary: '5m', secondaries: ['1m', '15m'] },
      { strategyId: 'VWAP', primary: '5m', secondaries: ['1m', '15m'] },
      { strategyId: 'Breakout', primary: '15m', secondaries: ['5m', '1h'] },
      { strategyId: 'Momentum', primary: '5m', secondaries: ['15m', '1h'] },
    ]);
  });

  it('isShadowTfEnabled parses the env flag strictly', () => {
    expect(isShadowTfEnabled({ SHADOW_TF_ENABLED: 'true' })).toBe(true);
    expect(isShadowTfEnabled({ SHADOW_TF_ENABLED: ' TRUE ' })).toBe(true);
    expect(isShadowTfEnabled({ SHADOW_TF_ENABLED: 'false' })).toBe(false);
    expect(isShadowTfEnabled({})).toBe(false);
    expect(isShadowTfEnabled(undefined)).toBe(false);
  });
});

describe('Phase 2 SHADOW_TF — manifest split keeps live entry timeframes identical', () => {
  const registry = StrategyRegistry.getInstance();
  const manifests = registry.getAllManifests();
  const byId = (id: string) => manifests.find((m) => m.id === id)!;

  it('entryTimeframes mirror supportedTimeframes with today\'s exact values for all five strategies', () => {
    expect(byId('ScalperV2').entryTimeframes).toEqual(['5m', '15m', '1h', '4h']);
    expect(byId('Momentum').entryTimeframes).toEqual(['5m', '15m', '1h', '4h']);
    expect(byId('Breakout').entryTimeframes).toEqual(['5m', '15m', '1h', '4h']);
    expect(byId('MeanReversion').entryTimeframes).toEqual(['5m', '15m', '1h', '4h']);
    expect(byId('VWAP').entryTimeframes).toEqual(['15m', '1h', '4h']);
    for (const m of manifests) {
      expect(m.entryTimeframes).toEqual(m.supportedTimeframes);
    }
  });

  it('shadowTimeframes match the new primaries and dataTimeframes are fetch supersets keeping 1h/4h', () => {
    expect(byId('ScalperV2').shadowTimeframes).toEqual(['1m']);
    expect(byId('MeanReversion').shadowTimeframes).toEqual(['5m']);
    expect(byId('VWAP').shadowTimeframes).toEqual(['5m']);
    expect(byId('Breakout').shadowTimeframes).toEqual(['15m']);
    expect(byId('Momentum').shadowTimeframes).toEqual(['5m']);
    for (const m of manifests) {
      const data = m.dataTimeframes || [];
      for (const tf of m.supportedTimeframes) expect(data).toContain(tf);
      expect(data).toContain('1h');
      expect(data).toContain('4h');
    }
  });

  it('resolvers: entry union unchanged, data union adds only 1m/3m, shadow-only is exactly [1m, 3m]', () => {
    expect(resolveEntryTimeframes(manifests)).toEqual(['5m', '15m', '1h', '4h']);
    expect(resolveDataTimeframes(manifests)).toEqual(['1m', '3m', '5m', '15m', '1h', '4h']);
    expect(resolveShadowOnlyTimeframes(manifests)).toEqual(['1m', '3m']);
  });

  it('hardcoded TF lists include 1m/3m (lifecycle, snapshot digest)', () => {
    expect(VALID_LIFECYCLE_TIMEFRAMES).toContain('1m');
    expect(VALID_LIFECYCLE_TIMEFRAMES).toContain('3m');
    expect(CANONICAL_SCANNER_TIMEFRAMES).toContain('1m');
    expect(CANONICAL_SCANNER_TIMEFRAMES).toContain('3m');
    const serialized = serializeSymbolSnapshot('BTCUSDT', { '1m': [makeCandles('1m', 1)[0]] });
    expect(serialized).toContain('TF:1m:1');
    expect(serialized).toContain('TF:3m:0');
  });
});

describe('Phase 2 SHADOW_TF — fee metrics (Bybit taker both sides)', () => {
  it('BUY: TP distance minus round-trip fee gives net expected TP', () => {
    const fee = computeShadowFeeMetrics(100, 101, 'BUY');
    expect(fee.tpDistancePct).toBeCloseTo(1, 10);
    expect(fee.roundTripFeePct).toBeCloseTo(0.11, 10);
    expect(fee.netExpectedTpPct).toBeCloseTo(0.89, 10);
    expect(BYBIT_TAKER_FEE_RATE_PER_SIDE).toBe(0.00055);
  });

  it('SELL: distance is measured from entry down to TP', () => {
    const fee = computeShadowFeeMetrics(100, 99, 'SELL');
    expect(fee.tpDistancePct).toBeCloseTo(1, 10);
    expect(fee.netExpectedTpPct).toBeCloseTo(0.89, 10);
  });

  it('tiny Scalper-style TP goes negative after fees', () => {
    const fee = computeShadowFeeMetrics(100, 100.05, 'BUY');
    expect(fee.tpDistancePct).toBeCloseTo(0.05, 10);
    expect(fee.netExpectedTpPct).toBeCloseTo(-0.06, 10);
  });

  it('missing prices yield null distance/net but a real round-trip fee pct', () => {
    const fee = computeShadowFeeMetrics(null, null, 'BUY', 0.001);
    expect(fee.tpDistancePct).toBeNull();
    expect(fee.netExpectedTpPct).toBeNull();
    expect(fee.roundTripFeePct).toBeCloseTo(0.2, 10);
  });
});

describe('Phase 2 SHADOW_TF — API safety helpers', () => {
  it('detects 403/WAF/rate-limit shapes and ignores generic errors', () => {
    expect(isBybitRateLimitOrWafError(new Error('403 Forbidden'))).toBe(true);
    expect(isBybitRateLimitOrWafError(new Error('HTTP 429 Too Many Requests'))).toBe(true);
    expect(isBybitRateLimitOrWafError({ status: 403 })).toBe(true);
    expect(isBybitRateLimitOrWafError({ code: 'RATE_LIMIT_EXCEEDED' })).toBe(true);
    expect(isBybitRateLimitOrWafError(new Error('Cloudflare WAF block'))).toBe(true);
    expect(isBybitRateLimitOrWafError(new Error('network timeout'))).toBe(false);
    expect(isBybitRateLimitOrWafError(new Error('insufficient candles'))).toBe(false);
    expect(isBybitRateLimitOrWafError(null)).toBe(false);
    expect(isBybitRateLimitOrWafError(undefined)).toBe(false);
  });

  it('fetchShadowOnlyCandles flags rate-limit errors and keeps per-TF results', async () => {
    const candles = makeCandles('1m', 3);
    const provider = {
      fetchCandles: vi.fn().mockImplementation(async (_s: string, tf: string) => {
        if (tf === '3m') throw new Error('403 Forbidden - WAF');
        return candles;
      }),
    };
    const res = await fetchShadowOnlyCandles(provider as any, 'BTC/USDT', ['1m', '3m'], 200);
    expect(res.callsMade).toBe(2);
    expect(res.rateLimitOrWafSeen).toBe(true);
    expect(res.candles['1m']).toEqual(candles);
    expect(res.candles['3m']).toEqual([]);
    expect(res.errors).toHaveLength(1);
  });

  it('buildShadowSnapshot does not mutate the live snapshot', () => {
    const live = makeSnapshot(false);
    const liveKeysBefore = Object.keys(live.candles).sort();
    const merged = buildShadowSnapshot(live, { '1m': makeCandles('1m', 2), '3m': makeCandles('3m', 2) });
    expect(Object.keys(live.candles).sort()).toEqual(liveKeysBefore);
    expect(live.candles['1m']).toEqual([]);
    expect(merged.candles['1m']).toHaveLength(2);
    expect(merged.candles['3m']).toHaveLength(2);
    expect(merged.candles['5m']).toBe(live.candles['5m']);
    expect(merged).not.toBe(live);
  });
});

describe('Phase 2 SHADOW_TF — evaluator logs and discards', () => {
  function fakeRegistry() {
    const mk = (result: any) => ({ evaluate: () => result });
    const strategies: Record<string, any> = {
      ScalperV2: mk({
        strategyId: 'ScalperV2',
        timestamp: 1,
        confidenceScore: 82,
        hasSignal: true,
        metadata: { reasoning: [], signal: { type: 'BUY', timeframe: '1m', signalPrice: 100, stopLoss: 99, takeProfit: 100.05 } },
      }),
      Momentum: mk({
        strategyId: 'Momentum',
        timestamp: 1,
        confidenceScore: 74,
        hasSignal: true,
        metadata: { reasoning: [], signal: { type: 'SELL', timeframe: '5m', signalPrice: 100, stopLoss: 101, takeProfit: 98 } },
      }),
      MeanReversion: mk({ strategyId: 'MeanReversion', timestamp: 1, confidenceScore: 0, hasSignal: false, metadata: { reasoning: [], signal: null } }),
      Breakout: mk({ strategyId: 'Breakout', timestamp: 1, confidenceScore: 0, hasSignal: false, metadata: { reasoning: [], signal: null } }),
      VWAP: { evaluate: () => { throw new Error('boom'); } },
    };
    return { createStrategy: (id: string) => strategies[id] };
  }

  it('emits SHADOW_TF_SIGNAL payloads with fees and gate results; errors are isolated', () => {
    const emitted: Array<{ strategyId: string; payload: Record<string, any> }> = [];
    const summary = evaluateShadowTimeframes({
      registry: fakeRegistry() as any,
      snapshot: makeSnapshot(true),
      strategyConfig: undefined,
      accountBalance: 1000,
      regime: { regime: 'TRENDING', score: 80, allowTrendStrategies: true, allowMeanReversion: false },
      emit: (strategyId, payload) => emitted.push({ strategyId, payload }),
    });

    expect(summary).toEqual({ evaluated: 5, signalsLogged: 2, errors: 1 });
    expect(emitted.map((e) => e.strategyId)).toEqual(['ScalperV2', 'Momentum']);

    const scalper = emitted[0].payload;
    expect(scalper.primaryTimeframe).toBe('1m');
    expect(scalper.secondaryTimeframes).toBe('3m,5m');
    expect(scalper.side).toBe('BUY');
    expect(scalper.confidence).toBe(82);
    expect(scalper.entry).toBe(100);
    expect(scalper.stopLoss).toBe(99);
    expect(scalper.takeProfit).toBe(100.05);
    expect(scalper.tpDistancePct).toBeCloseTo(0.05, 10);
    expect(scalper.roundTripFeePct).toBeCloseTo(0.11, 10);
    expect(scalper.netExpectedTpPct).toBeCloseTo(-0.06, 10);
    expect(scalper.regimeAllowed).toBe(true);
    expect(typeof scalper.arbitrationGate).toBe('string');
    expect(scalper.discarded).toBe(true);

    const momentum = emitted[1].payload;
    expect(momentum.primaryTimeframe).toBe('5m');
    expect(momentum.tpDistancePct).toBeCloseTo(2, 10);
    expect(momentum.netExpectedTpPct).toBeCloseTo(1.89, 10);
  });
});

describe('Phase 2 SHADOW_TF — live path parity (shadow on vs off)', () => {
  it('live entry-TF evaluation results are identical with and without 1m/3m candles present', () => {
    const registry = StrategyRegistry.getInstance();
    const summarize = (r: any) => ({
      hasSignal: r.hasSignal,
      confidenceScore: r.confidenceScore,
      type: r.metadata?.signal?.type ?? null,
      signalPrice: r.metadata?.signal?.signalPrice ?? null,
      stopLoss: r.metadata?.signal?.stopLoss ?? null,
      takeProfit: r.metadata?.signal?.takeProfit ?? null,
    });

    for (const id of ['ScalperV2', 'Momentum', 'Breakout', 'MeanReversion', 'VWAP']) {
      const manifest = registry.getManifest(id)!;
      for (const tf of manifest.supportedTimeframes) {
        registry.clearCache();
        const stratA = registry.createStrategy(id)!;
        const resA = summarize(stratA.evaluate(new StrategyContext(makeSnapshot(false), 1000).freeze(), tf));

        registry.clearCache();
        const stratB = registry.createStrategy(id)!;
        const resB = summarize(stratB.evaluate(new StrategyContext(makeSnapshot(true), 1000).freeze(), tf));

        expect(resB).toEqual(resA);
      }
    }
  });

  it('orchestrator live cycle never fetches 1m/3m and is deterministic across runs', async () => {
    const runOnce = async () => {
      const fetchedTfs: string[] = [];
      const provider: any = {
        fetchTicker: vi.fn().mockResolvedValue({
          symbol: 'BTC/USDT', last: 220, bid: 219, ask: 221, high: 230, low: 90,
          volume: 1000, quoteVolume: 2200000, timestamp: Date.now(),
        }),
        fetchCandles: vi.fn().mockImplementation(async (_s: string, tf: string) => {
          fetchedTfs.push(tf);
          return makeCandles(tf as Timeframe, 60);
        }),
      };
      const orchestrator = new StrategyOrchestrator();
      orchestrator.setMarketDataEngine(new MarketDataEngine(provider));
      const results = await orchestrator.executeCycle('BTC/USDT', undefined, undefined, 1000);
      const summary = results
        .map((r: any) => ({
          strategyId: r.strategyId,
          targetTimeframe: r.metadata?.targetTimeframe ?? null,
          hasSignal: r.hasSignal,
          confidenceScore: r.confidenceScore,
          type: r.metadata?.signal?.type ?? null,
          signalPrice: r.metadata?.signal?.signalPrice ?? null,
          stopLoss: r.metadata?.signal?.stopLoss ?? null,
          takeProfit: r.metadata?.signal?.takeProfit ?? null,
        }))
        .sort((a, b) => `${a.strategyId}:${a.targetTimeframe}`.localeCompare(`${b.strategyId}:${b.targetTimeframe}`));
      return { summary, fetchedTfs };
    };

    const first = await runOnce();
    expect(first.summary.length).toBeGreaterThan(0);
    expect(new Set(first.fetchedTfs)).toEqual(new Set(['5m', '15m', '1h', '4h']));
    expect(first.fetchedTfs).not.toContain('1m');
    expect(first.fetchedTfs).not.toContain('3m');

    const second = await runOnce();
    expect(second.summary).toEqual(first.summary);
  });
});
