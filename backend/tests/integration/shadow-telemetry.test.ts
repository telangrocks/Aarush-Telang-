import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { TradingBot } from '../../src/trading-bot';
import { BackendDiagnosticSink } from '../../src/telemetry/BackendDiagnosticSink';
import * as PipelineTelemetry from '../../src/infrastructure/monitoring/PipelineTelemetry';

function createMockDoState() {
  const storageMap = new Map<string, any>();
  const storage: any = {
    get: vi.fn(async (key: string) => storageMap.get(key)),
    put: vi.fn(async (key: string, val: any) => {
      storageMap.set(key, val);
    }),
    delete: vi.fn(async (key: string) => storageMap.delete(key)),
    list: vi.fn(async (opts?: any) => {
      if (opts?.prefix) {
        const m = new Map<string, any>();
        for (const [k, v] of storageMap.entries()) if (k.startsWith(opts.prefix)) m.set(k, v);
        return m;
      }
      return new Map(storageMap);
    }),
    setAlarm: vi.fn(async () => {}),
    deleteAlarm: vi.fn(async () => {}),
    transaction: vi.fn(async (fn: (txn: any) => Promise<void>) => {
      await fn(storage);
    }),
  };
  return {
    storageMap,
    state: {
      id: { toString: () => 'do-shadow-telemetry-test' },
      storage,
      blockConcurrencyWhile: vi.fn(async (fn: () => Promise<void>) => fn()),
      waitUntil: vi.fn(),
    } as any,
  };
}

function createMinimalEnv(overrides: any = {}): any {
  return {
    ENVIRONMENT: 'demo',
    DB: {
      prepare: vi.fn(() => ({
        bind: vi.fn(() => ({
          first: vi.fn(async () => null),
          all: vi.fn(async () => ({ results: [] })),
          run: vi.fn(async () => ({ success: true })),
        })),
        all: vi.fn(async () => ({ results: [] })),
        run: vi.fn(async () => ({ success: true })),
        first: vi.fn(async () => null),
      })),
    },
    ENCRYPTION_KEY: 'test-encryption-key-32-bytes-long!!',
    ...overrides,
  };
}

describe('Shadow TF telemetry — Grafana bridge (bridgeDiagnosticSinkToPipelineTelemetry)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('bridges SHADOW_TF_SIGNAL / SHADOW_TF_CYCLE / SHADOW_TF_DISABLED to Grafana spans with full payload fields', async () => {
    const emitSpanSpy = vi.spyOn(PipelineTelemetry, 'emitStageSpan');
    const { state } = createMockDoState();
    const bot = new TradingBot(state, createMinimalEnv());

    (bot as any).bridgeDiagnosticSinkToPipelineTelemetry({
      category: 'STRATEGY',
      component: 'ShadowTfEvaluator',
      eventName: 'SHADOW_TF_SIGNAL',
      severity: 'INFO',
      userId: 'u-shadow',
      cycleId: 'CYC-1',
      symbol: 'STRK/USDT',
      strategyId: 'Breakout',
      payload: {
        shadowOnly: true,
        discarded: true,
        strategy: 'Breakout',
        primaryTimeframe: '15m',
        secondaryTimeframes: '5m,1h',
        side: 'SELL',
        confidence: 80,
        entry: 0.04331,
        stopLoss: 0.04395965,
        takeProfit: 0.0420107,
        tpDistancePct: 3.0,
        roundTripFeePct: 0.11,
        netExpectedTpPct: 2.89,
        takerFeeRatePerSide: 0.00055,
        regimeAllowed: true,
        regimeReason: null,
        arbitrationPassed: false,
        arbitrationGate: 'HTF_CONFLICT',
        arbitrationReasoning: 'Trend SELL rejected for Breakout: Opposing HTF direction detected (1h=BULLISH, 4h=BEARISH).',
      },
    });

    (bot as any).bridgeDiagnosticSinkToPipelineTelemetry({
      category: 'STRATEGY',
      component: 'TradingBot',
      eventName: 'SHADOW_TF_CYCLE',
      severity: 'INFO',
      userId: 'u-shadow',
      cycleId: 'CYC-1',
      payload: {
        shadowFetchCalls: 6,
        evaluated: 15,
        signals: 1,
        errors: 0,
        symbolsProcessed: 3,
        bybitProviderCallCount: 21,
        autoDisabled: false,
        shadowOnlyTimeframes: '1m,3m',
      },
    });

    (bot as any).bridgeDiagnosticSinkToPipelineTelemetry({
      category: 'SAFETY',
      component: 'TradingBot',
      eventName: 'SHADOW_TF_DISABLED',
      severity: 'ERROR',
      userId: 'u-shadow',
      cycleId: 'CYC-2',
      symbol: 'BTC/USDT',
      payload: { reason: 'RATE_LIMIT_OR_WAF', symbol: 'BTC/USDT', error: '403 Forbidden - WAF' },
    });

    const spans = emitSpanSpy.mock.calls.map((c) => c[0] as any);
    const signalSpan = spans.find((e) => e.eventType === 'SHADOW_TF_SIGNAL');
    expect(signalSpan).toBeTruthy();
    expect(signalSpan.tier).toBe('TIER_2');
    expect(signalSpan.severity).toBe('INFO');
    expect(signalSpan.stage).toBe(5);
    expect(signalSpan.symbol).toBe('STRK/USDT');
    expect(signalSpan.strategyId).toBe('Breakout');
    expect(signalSpan.timeframe).toBe('15m');
    expect(signalSpan.outputSummary?.strategy).toBe('Breakout');
    expect(signalSpan.outputSummary?.primaryTimeframe).toBe('15m');
    expect(signalSpan.outputSummary?.secondaryTimeframes).toBe('5m,1h');
    expect(signalSpan.outputSummary?.side).toBe('SELL');
    expect(signalSpan.outputSummary?.confidence).toBe(80);
    expect(signalSpan.outputSummary?.entry).toBe(0.04331);
    expect(signalSpan.outputSummary?.stopLoss).toBe(0.04395965);
    expect(signalSpan.outputSummary?.takeProfit).toBe(0.0420107);
    expect(signalSpan.outputSummary?.tpDistancePct).toBe(3.0);
    expect(signalSpan.outputSummary?.roundTripFeePct).toBe(0.11);
    expect(signalSpan.outputSummary?.netExpectedTpPct).toBe(2.89);
    expect(signalSpan.outputSummary?.regimeAllowed).toBe(true);
    expect(signalSpan.outputSummary?.arbitrationGate).toBe('HTF_CONFLICT');
    expect(signalSpan.outputSummary?.arbitrationPassed).toBe(false);
    expect(signalSpan.outputSummary?.discarded).toBe(true);

    const cycleSpan = spans.find((e) => e.eventType === 'SHADOW_TF_CYCLE');
    expect(cycleSpan).toBeTruthy();
    expect(cycleSpan.tier).toBe('TIER_2');
    expect(cycleSpan.outputSummary?.shadowFetchCalls).toBe(6);
    expect(cycleSpan.outputSummary?.evaluated).toBe(15);
    expect(cycleSpan.outputSummary?.signals).toBe(1);
    expect(cycleSpan.outputSummary?.errors).toBe(0);

    const disabledSpan = spans.find((e) => e.eventType === 'SHADOW_TF_DISABLED');
    expect(disabledSpan).toBeTruthy();
    expect(disabledSpan.tier).toBe('TIER_1');
    expect(disabledSpan.severity).toBe('ERROR');
    expect(disabledSpan.outputSummary?.reason).toBe('RATE_LIMIT_OR_WAF');
    expect(disabledSpan.outputSummary?.error).toBe('403 Forbidden - WAF');
  });

  it('a SAFETY SHADOW_TF_DISABLED event is NOT swallowed by the generic safety-gate branch', async () => {
    const emitSpanSpy = vi.spyOn(PipelineTelemetry, 'emitStageSpan');
    const { state } = createMockDoState();
    const bot = new TradingBot(state, createMinimalEnv());
    (bot as any).bridgeDiagnosticSinkToPipelineTelemetry({
      category: 'SAFETY',
      component: 'TradingBot',
      eventName: 'SHADOW_TF_DISABLED',
      severity: 'ERROR',
      userId: 'u-shadow',
      cycleId: 'CYC-9',
      symbol: 'SOL/USDT',
      payload: { reason: 'RATE_LIMIT_OR_WAF', symbol: 'SOL/USDT', error: '429 Too Many Requests' },
    });
    const spans = emitSpanSpy.mock.calls.map((c) => c[0] as any);
    const disabledSpan = spans.find((e) => e.eventType === 'SHADOW_TF_DISABLED');
    expect(disabledSpan).toBeTruthy();
    expect(disabledSpan.errorCode).toBe('SHADOW_TF_DISABLED');
    expect(spans.filter((e) => e.eventType === 'SHADOW_TF_DISABLED')).toHaveLength(1);
  });
});

describe('Shadow TF telemetry — SHADOW_TF_CYCLE payload allowlist', () => {
  it('cycle aggregate fields survive BackendDiagnosticSink filtering; unrelated keys dropped', () => {
    const sink = new BackendDiagnosticSink({ db: null });
    const filtered = sink.filterAndSanitizePayload('SHADOW_TF_CYCLE', {
      shadowFetchCalls: 6,
      evaluated: 15,
      signals: 1,
      errors: 0,
      symbolsProcessed: 3,
      bybitProviderCallCount: 21,
      autoDisabled: false,
      shadowOnlyTimeframes: '1m,3m',
      balance: 10000,
      apiKey: 'prohibited-key',
    });
    expect(filtered.shadowFetchCalls).toBe(6);
    expect(filtered.evaluated).toBe(15);
    expect(filtered.signals).toBe(1);
    expect(filtered.errors).toBe(0);
    expect(filtered.symbolsProcessed).toBe(3);
    expect(filtered.bybitProviderCallCount).toBe(21);
    expect(filtered.autoDisabled).toBe(false);
    expect(filtered.shadowOnlyTimeframes).toBe('1m,3m');
    expect(filtered.balance).toBeUndefined();
    expect(filtered.apiKey).toBeUndefined();
  });
});

describe('Shadow TF telemetry — once-per-cycle aggregation (storage accumulator)', () => {
  it('emits exactly one SHADOW_TF_CYCLE per cycleId rollover with summed aggregates', async () => {
    const { state, storageMap } = createMockDoState();
    const bot: any = new TradingBot(state, createMinimalEnv());
    const emit = vi.fn();
    bot.telemetrySink = { emit };

    await bot.accumulateShadowTfCycle('u1', 'CYC-A', { fetchCalls: 2, evaluated: 5, signals: 1, errors: 0, bybitCalls: 14 });
    await bot.accumulateShadowTfCycle('u1', 'CYC-A', { fetchCalls: 2, evaluated: 5, signals: 0, errors: 1, bybitCalls: 21 });
    expect(emit).not.toHaveBeenCalled();

    await bot.accumulateShadowTfCycle('u1', 'CYC-B', { fetchCalls: 2, evaluated: 5, signals: 0, errors: 0, bybitCalls: 7 });
    expect(emit).toHaveBeenCalledTimes(1);
    const flushed = emit.mock.calls[0][0];
    expect(flushed.eventName).toBe('SHADOW_TF_CYCLE');
    expect(flushed.category).toBe('STRATEGY');
    expect(flushed.cycleId).toBe('CYC-A');
    expect(flushed.payload).toEqual({
      shadowFetchCalls: 4,
      evaluated: 10,
      signals: 1,
      errors: 1,
      symbolsProcessed: 2,
      bybitProviderCallCount: 21,
      autoDisabled: false,
      shadowOnlyTimeframes: '1m,3m',
    });

    const acc = storageMap.get('shadowTfCycleAcc');
    expect(acc.cycleId).toBe('CYC-B');
    expect(acc.symbols).toBe(1);
    expect(acc.evaluated).toBe(5);

    await bot.accumulateShadowTfCycle('u1', 'CYC-B', { fetchCalls: 2, evaluated: 5, signals: 2, errors: 0, bybitCalls: 14 });
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it('undefined cycleId is a no-op (no storage write, no emit)', async () => {
    const { state, storageMap } = createMockDoState();
    const bot: any = new TradingBot(state, createMinimalEnv());
    const emit = vi.fn();
    bot.telemetrySink = { emit };
    await bot.accumulateShadowTfCycle('u1', undefined, { fetchCalls: 2, evaluated: 5, signals: 0, errors: 0, bybitCalls: 7 });
    expect(emit).not.toHaveBeenCalled();
    expect(storageMap.has('shadowTfCycleAcc')).toBe(false);
  });
});
