import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import BigNumber from 'bignumber.js';
import { TradingBot } from '../../src/trading-bot';
import { AnalysisSnapshotMapper } from '../../src/api/engine/AnalysisSnapshotMapper';
import { StrategyRegistry } from '../../src/engine/strategies/StrategyRegistry';
import { StrategyOrchestrator } from '../../src/engine/orchestrator/StrategyOrchestrator';
import { ExchangeManager } from '../../src/exchanges';
import { handleGetTechnicalAnalysis } from '../../src/handlers/exchange';
import { encrypt } from '../../src/crypto';
import type { EvaluationResult } from '../../src/engine/dto/EvaluationResult';
import type { MarketRegime } from '../../src/engine/regime/MarketRegimeEngine';

function createMockDurableObjectState() {
  const storageMap = new Map<string, any>();
  const storage: any = {
    get: vi.fn(async (key: string) => storageMap.get(key)),
    put: vi.fn(async (key: string, val: any) => {
      storageMap.set(key, val);
    }),
    delete: vi.fn(async (key: string) => storageMap.delete(key)),
    list: vi.fn(async () => new Map(storageMap)),
    setAlarm: vi.fn(async () => {}),
    deleteAlarm: vi.fn(async () => {}),
    transaction: vi.fn(async (fn: (txn: any) => Promise<void>) => {
      await fn(storage);
    }),
  };
  return {
    storageMap,
    state: {
      id: { toString: () => 'do-ta-remediation-test' },
      storage,
      blockConcurrencyWhile: vi.fn(async (fn: () => Promise<void>) => fn()),
      waitUntil: vi.fn(),
    } as any,
  };
}

function createMinimalEnv(): any {
  return {
    DB: {
      prepare: vi.fn(() => ({
        bind: vi.fn(() => ({
          first: vi.fn(async () => null),
          all: vi.fn(async () => ({ results: [] })),
          run: vi.fn(async () => ({ success: true })),
        })),
      })),
    },
    ENCRYPTION_KEY: 'test-encryption-key-32-bytes-long!!',
  };
}

describe('Technical Analysis & Alert Lifecycle Remediation (WS-1 & WS-2: BUG-01..BUG-14)', () => {
  const registry = StrategyRegistry.getInstance();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  // ===========================================================================
  // BUG-01: /acknowledge state-transition guard
  // ===========================================================================
  describe('BUG-01: /acknowledge alert lifecycle guard', () => {
    it('transitions a pending alert with no execution intent to acknowledged', async () => {
      const { state, storageMap } = createMockDurableObjectState();
      const bot = new TradingBot(state, createMinimalEnv());
      const alert = {
        id: 'alert-pending-001',
        symbol: 'RIVER/USDT',
        status: 'pending',
        strategy: 'Momentum_NEW',
        side: 'BUY',
        entryPrice: 1.12,
        stopLoss: 1.05,
        takeProfit: 1.18,
      };
      storageMap.set('alerts', [alert]);
      (bot as any).runtimeState.alerts = [alert];

      const res = await bot.fetch(
        new Request('http://bot/acknowledge', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ alertId: 'alert-pending-001' }),
        })
      );
      expect(res.status).toBe(200);
      const body = await res.json<any>();
      expect(body.success).toBe(true);
      expect(body.status).toBe('acknowledged');
      expect(body.ignored).toBeUndefined();

      const stored = storageMap.get('alerts') as any[];
      expect(stored[0].status).toBe('acknowledged');
    });

    it.each(['submitted', 'filled', 'partially_filled', 'executed', 'dismissed', 'expired', 'failed'] as const)(
      'NEVER regresses a %s alert back to acknowledged (prevents permanent SAME_TIMEFRAME_ACTIVE_ALERT block)',
      async (terminalOrInFlightStatus) => {
        const { state, storageMap } = createMockDurableObjectState();
        const bot = new TradingBot(state, createMinimalEnv());
        const alert = {
          id: `alert-${terminalOrInFlightStatus}`,
          symbol: 'RIVER/USDT',
          status: terminalOrInFlightStatus,
          strategy: 'Momentum_NEW',
          side: 'BUY',
          entryPrice: 1.12,
          stopLoss: 1.05,
          takeProfit: 1.18,
        };
        storageMap.set('alerts', [alert]);
        (bot as any).runtimeState.alerts = [alert];

        const res = await bot.fetch(
          new Request('http://bot/acknowledge', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ alertId: alert.id }),
          })
        );
        expect(res.status).toBe(200);
        const body = await res.json<any>();
        expect(body.success).toBe(true);
        expect(body.ignored).toBe(true);
        expect(body.status).toBe(terminalOrInFlightStatus);

        const stored = storageMap.get('alerts') as any[];
        expect(stored[0].status).toBe(terminalOrInFlightStatus);
      }
    );

    it('refuses to transition a pending alert to acknowledged when an active/completed WAL execution intent exists', async () => {
      const { state, storageMap } = createMockDurableObjectState();
      const bot = new TradingBot(state, createMinimalEnv());
      const alert = {
        id: 'alert-with-wal-001',
        symbol: 'RIVER/USDT',
        status: 'pending',
        strategy: 'Momentum_NEW',
        side: 'BUY',
        entryPrice: 1.12,
        stopLoss: 1.05,
        takeProfit: 1.18,
      };
      storageMap.set('alerts', [alert]);
      storageMap.set('intent:order:alert-with-wal-001', {
        intentId: 'alert-with-wal-001',
        symbol: 'RIVER/USDT',
        status: 'FILLED',
      });
      (bot as any).runtimeState.alerts = [alert];

      const res = await bot.fetch(
        new Request('http://bot/acknowledge', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ alertId: 'alert-with-wal-001' }),
        })
      );
      expect(res.status).toBe(200);
      const body = await res.json<any>();
      expect(body.ignored).toBe(true);
      expect((storageMap.get('alerts') as any[])[0].status).toBe('pending');
    });
  });

  // ===========================================================================
  // BUG-02: MeanReversion no-signal score isolation
  // ===========================================================================
  describe('BUG-02: MeanReversion diagnostic score isolation', () => {
    it('does NOT leak unused trend ConfidenceEngine score (90) when MeanReversion hasSignal=false', () => {
      const mrNoSignal: EvaluationResult = {
        strategyId: 'MeanReversion',
        timestamp: 1797143737000,
        confidenceScore: 0,
        hasSignal: false,
        metadata: {
          targetTimeframe: '5m',
          reasoning: ['[5M TRIGGER] No valid 5m RSI reversal curl (prev RSI: 52.10, curr RSI: 54.30).'],
          signal: null,
          strategyConfig: { signalRules: { minConfidenceScore: 75 } },
          // Trend-oriented ConfidenceEngine score that previously leaked as 90/100!
          confidenceScore: {
            timestamp: 1797143737000,
            overallScore: 90,
            overallLongScore: 90,
            overallShortScore: 50,
            overallLevel: 'HIGH',
            timeframes: {
              '5m': { score: 90, longScore: 90, shortScore: 50, level: 'HIGH', factors: { trendScore: 0, momentumScore: 100, volatilityScore: 100, volumeScore: 100 }, explanation: [] },
            },
          },
        },
      };

      const mapped = AnalysisSnapshotMapper.mapStrategyEvaluations([mrNoSignal], registry, 1797143737000);
      const mr = mapped.find((s) => s.strategyId === 'MeanReversion')!;

      expect(mr.confidenceScore).toBe(0);
      expect(mr.requiredScore).toBe(75);
      expect(mr.timeframe).toBe('5m');
      expect(mr.qualificationStatus).toBe('NO_DIRECTIONAL_SIGNAL');
      expect(mr.suppressionReason).toBe('NO_REVERSAL_TRIGGER');
    });

    it('preserves MeanReversion custom calculateReversalConfidence score (78) when a valid RSI reversal fires', () => {
      const mrSignal: EvaluationResult = {
        strategyId: 'MeanReversion',
        timestamp: 1797143704000,
        confidenceScore: 78,
        hasSignal: true,
        metadata: {
          targetTimeframe: '5m',
          reasoning: ['Mean Reversion: Sell setup confirmed via overbought rejection on 5m'],
          signal: { type: 'SELL', timeframe: '5m', confidenceScore: 78 },
          strategyConfig: { signalRules: { minConfidenceScore: 75 } },
          confidenceScore: {
            timestamp: 1797143704000,
            overallScore: 78,
            timeframes: {
              '5m': { score: 78, longScore: 40, shortScore: 78, level: 'MEDIUM', factors: { trendScore: 0, momentumScore: 0, volatilityScore: 0, volumeScore: 0 }, explanation: [] },
            },
          },
        },
      };

      const mapped = AnalysisSnapshotMapper.mapStrategyEvaluations([mrSignal], registry, 1797143704000);
      const mr = mapped.find((s) => s.strategyId === 'MeanReversion')!;

      expect(mr.confidenceScore).toBe(78);
      expect(mr.hasSignal).toBe(true);
      expect(mr.signalType).toBe('SELL');
      expect(mr.timeframe).toBe('5m');
      expect(mr.qualificationStatus).toBe('THRESHOLD_MET');
    });
  });

  // ===========================================================================
  // BUG-04: Multi-timeframe selection parity in AnalysisSnapshotMapper
  // ===========================================================================
  describe('BUG-04: Multi-timeframe selection parity', () => {
    it('picks the highest-confidence signaling timeframe (1h) instead of first non-signaling timeframe (5m)', () => {
      const breakout5mNoSig: EvaluationResult = {
        strategyId: 'Breakout',
        timestamp: 1797143700000,
        confidenceScore: 40,
        hasSignal: false,
        metadata: {
          targetTimeframe: '5m',
          reasoning: ['No qualified signal generated on 5m trigger.'],
          signal: null,
          strategyConfig: { signalRules: { minConfidenceScore: 70 } },
          confidenceScore: {
            timeframes: { '5m': { score: 40, longScore: 40, shortScore: 20 } },
          },
        },
      };
      const breakout1hSignal: EvaluationResult = {
        strategyId: 'Breakout',
        timestamp: 1797143700000,
        confidenceScore: 85,
        hasSignal: true,
        metadata: {
          targetTimeframe: '1h',
          reasoning: ['Valid BUY signal generated on 1h.'],
          signal: { type: 'BUY', timeframe: '1h', confidenceScore: 85 },
          strategyConfig: { signalRules: { minConfidenceScore: 70 } },
          confidenceScore: {
            timeframes: { '1h': { score: 85, longScore: 85, shortScore: 15 } },
          },
        },
      };

      const mapped = AnalysisSnapshotMapper.mapStrategyEvaluations(
        [breakout5mNoSig, breakout1hSignal],
        registry,
        1797143700000
      );
      const breakout = mapped.find((s) => s.strategyId === 'Breakout')!;

      expect(breakout.hasSignal).toBe(true);
      expect(breakout.confidenceScore).toBe(85);
      expect(breakout.timeframe).toBe('1h');
      expect(breakout.signalType).toBe('BUY');
      expect(breakout.qualificationStatus).toBe('THRESHOLD_MET');
    });

    it('classifies strategy-specific suppression reasons (continuation, VWAP crossover, MTF rejection)', () => {
      const momentumContinuation: EvaluationResult = {
        strategyId: 'Momentum',
        timestamp: 1797143700000,
        confidenceScore: 80,
        hasSignal: false,
        metadata: {
          targetTimeframe: '5m',
          reasoning: ['[5M CONTINUATION] Trend continuation suppressed: 5m BUY trigger already active on previous bar.'],
          signal: null,
          strategyConfig: { signalRules: { minConfidenceScore: 70 } },
          confidenceScore: { timeframes: { '5m': { score: 80, longScore: 80, shortScore: 20 } } },
        },
      };
      const vwapNoCross: EvaluationResult = {
        strategyId: 'VWAP',
        timestamp: 1797143700000,
        confidenceScore: 80,
        hasSignal: false,
        metadata: {
          targetTimeframe: '15m',
          reasoning: ['No definitive VWAP crossover'],
          signal: null,
          strategyConfig: { signalRules: { minConfidenceScore: 70 } },
          confidenceScore: { timeframes: { '15m': { score: 80, longScore: 80, shortScore: 20 } } },
        },
      };

      const mapped = AnalysisSnapshotMapper.mapStrategyEvaluations(
        [momentumContinuation, vwapNoCross],
        registry,
        1797143700000
      );
      expect(mapped.find((s) => s.strategyId === 'Momentum')?.suppressionReason).toBe('CONTINUATION_SUPPRESSED');
      expect(mapped.find((s) => s.strategyId === 'VWAP')?.suppressionReason).toBe('NO_VWAP_CROSSOVER');
    });
  });

  // ===========================================================================
  // BUG-06 & BUG-14: Authoritative 1h MarketRegime on DTO + honest fallback
  // ===========================================================================
  describe('BUG-06 & BUG-14: MarketRegime serialization and honest /analysis fallback', () => {
    it('attaches authoritative 1h MarketRegime onto AnalysisSnapshotDto and marketAnalysis', () => {
      const manifest = registry.getManifest('ScalperV2')!;
      const evalRes: EvaluationResult = {
        strategyId: 'ScalperV2',
        timestamp: 1797143700000,
        confidenceScore: 60,
        hasSignal: false,
        metadata: { reasoning: ['No trigger'], targetTimeframe: '5m' },
      };
      const snapshot: any = {
        symbol: 'ETH/USDT',
        timestamp: 1797143700000,
        currentPrice: 1500,
        volume24h: 10000,
        quoteVolume24h: 15000000,
        candles: {},
      };
      const regime: MarketRegime = {
        regime: 'TRENDING',
        score: 77,
        allowTrendStrategies: true,
        allowMeanReversion: false,
      };

      const dto = AnalysisSnapshotMapper.map(evalRes, manifest, snapshot, 'WAITING', true, regime);
      expect(dto.marketAnalysis.marketRegime).toEqual(regime);
      expect(dto.marketRegime).toEqual(regime);
    });

    it('returns honest zeroed fallback values (not fake $50,000 or score 50) from /analysis before first cycle', async () => {
      const { state, storageMap } = createMockDurableObjectState();
      storageMap.set('isActive', false);
      storageMap.set('strategy', 'ScalperV2');
      const bot = new TradingBot(state, createMinimalEnv());

      const res = await bot.fetch(new Request('http://bot/analysis-status', { method: 'GET' }));
      expect(res.status).toBe(200);
      const body = await res.json<any>();
      expect(body.price).toBe(0);
      expect(body.progress).toBe(0);
      expect(body.marketAnalysis.confidenceScore).toBe(0);
      expect(body.strategyAnalyses.every((s: any) => s.qualificationStatus === 'PENDING')).toBe(true);
    });
  });

  // ===========================================================================
  // BUG-03 & BUG-04: Active bot post-loop THRESHOLD_MET invariant & rejection cache
  // ===========================================================================
  describe('BUG-03 & BUG-04: Zero stuck THRESHOLD_MET & per-candle rejection diagnostics', () => {
    it('stores diagnostic score, signalType, and detail on per-candle strategy gate rejections', async () => {
      const { state } = createMockDurableObjectState();
      const bot = new TradingBot(state, createMinimalEnv());

      await (bot as any).recordStrategyGateRejection(
        'HYPEUSDT',
        'MeanReversion',
        '5m',
        1797143700000,
        'REGIME_PROHIBITED',
        1797143704000,
        {
          confidenceScore: 78,
          signalType: 'SELL',
          detail: "Strategy 'MeanReversion' requires RANGING market (current regime: TRENDING, regime score: 77, ADX: 31, EMA slope: 1.20%, ATR ratio: 0.95, ATR: 1.90/2.00)",
        }
      );

      const rec = (bot as any).isStrategyRejectedForCandle('HYPEUSDT', 'MeanReversion', '5m', 1797143700000);
      expect(rec).not.toBeNull();
      expect(rec.gate).toBe('REGIME_PROHIBITED');
      expect(rec.confidenceScore).toBe(78);
      expect(rec.signalType).toBe('SELL');
      expect(rec.detail).toContain('requires RANGING market');
    });
  });

  // ===========================================================================
  // BUG-02 / BUG-03 / BUG-04 / BUG-06: Representative Preview Handler E2E
  // ===========================================================================
  describe('Preview Endpoint (/api/market/technical-analysis) Remediation Verification', () => {
    it('evaluates all 5 strategies, attaches 1h MarketRegime, picks Breakout best TF, isolates MeanReversion 90-score leak, and blocks HTF conflict in preview', async () => {
      const secretKey = 'test-encryption-key-32-bytes-long!!';
      const userId = 'usr-preview-remediation';
      const encKey = await encrypt('demo-api-key', secretKey);
      const encSec = await encrypt('demo-api-secret', secretKey);

      const { state, storageMap } = createMockDurableObjectState();
      storageMap.set('approvedCandidateRecord', {
        approvalGeneration: 1,
        userId,
        budgetUsdt: 100,
        approvedSymbols: ['BTC', 'BTCUSDT', 'BTC/USDT'],
        approvalState: 'FINAL_APPROVED',
        exchangeName: 'bybit',
        environment: 'demo',
        accountFingerprint: 'bybit:demo',
        orderType: 'MARKET',
        approvedAt: Date.now(),
        expiresAt: Date.now() + 600_000,
        symbolMetadataSnapshot: {
          BTCUSDT: { qtyStep: 0.001, minOrderQty: 0.001, minNotional: 5, maxOrderQty: 100 },
        },
      });
      const bot = new TradingBot(state, createMinimalEnv());

      const mockEnv: any = {
        ENCRYPTION_KEY: secretKey,
        DB: {
          prepare: vi.fn((sql: string) => ({
            bind: vi.fn(() => ({
              first: vi.fn(async () => {
                if (sql.includes('FROM users')) {
                  return {
                    exchange_name: 'bybit',
                    exchange_environment: 'demo',
                    exchange_region: 'global',
                    exchange_api_key: null,
                    exchange_api_key_iv: encKey.iv,
                    exchange_api_key_encrypted: encKey.encrypted,
                    exchange_api_key_salt: encKey.salt,
                    exchange_api_secret_iv: encSec.iv,
                    exchange_api_secret_encrypted: encSec.encrypted,
                    exchange_api_secret_salt: encSec.salt,
                    exchange_api_passphrase_iv: null,
                    exchange_api_passphrase_encrypted: null,
                    exchange_api_passphrase_salt: null,
                  };
                }
                return null;
              }),
              all: vi.fn(async () => ({ results: [] })),
              run: vi.fn(async () => ({ success: true })),
            })),
          })),
        },
        TRADING_BOTS: {
          idFromName: vi.fn().mockReturnValue('mock-preview-bot-id'),
          get: vi.fn().mockReturnValue({
            fetch: vi.fn((req: Request) => bot.fetch(req)),
          }),
        },
      };

      const nowMs = Date.now();
      const mkCandles = (len: number, stepMs: number, trendUp: boolean) =>
        Array.from({ length: len }, (_, i) => {
          const openTime = nowMs - (len - i) * stepMs;
          const p = trendUp ? 50000 + i * 250 : 60000 - i * 180;
          return {
            openTime,
            timestamp: openTime,
            closeTime: openTime + stepMs,
            open: p - 15,
            high: p + 35,
            low: p - 25,
            close: p,
            volume: 500,
            isClosed: true,
          };
        });

      const snapshotCandles = {
        symbol: 'BTC/USDT',
        timestamp: nowMs,
        currentPrice: 64750,
        volume24h: 12000,
        quoteVolume24h: 600000000,
        candles: {
          '5m': mkCandles(60, 300_000, true),
          '15m': mkCandles(60, 900_000, false), // Bearish 15m conflicts with BUY signals on 5m -> HTF_CONFLICT
          '1h': mkCandles(60, 3600_000, true),  // Smooth uptrend -> MarketRegime TRENDING (allowMeanReversion=false)
          '4h': mkCandles(60, 14400_000, false),
        },
      };

      const providerSpy = vi.spyOn(ExchangeManager, 'getProvider').mockResolvedValue({
        fetchTicker: vi.fn().mockResolvedValue({ symbol: 'BTC/USDT', last: new BigNumber(64750), price: 64750, bid: 64740, ask: 64760 }),
        fetchBalance: vi.fn().mockResolvedValue({ free: { USDT: 500 }, total: { USDT: 500 } }),
        fetchMarkets: vi.fn().mockResolvedValue([]),
      } as any);

      const execSpy = vi.spyOn(StrategyOrchestrator.prototype, 'executeCycle').mockResolvedValue([
        {
          strategyId: 'ScalperV2',
          timestamp: nowMs,
          confidenceScore: 82,
          hasSignal: true,
          metadata: {
            targetTimeframe: '5m',
            reasoning: ['5m BUY alignment'],
            strategyConfig: { signalRules: { minConfidenceScore: 75 } },
            confidenceScore: { timeframes: { '5m': { score: 82, longScore: 82, shortScore: 18 } } },
            signal: { type: 'BUY', timeframe: '5m', signalPrice: 64750, stopLoss: 64000, takeProfit: 66000 },
          },
        },
        {
          strategyId: 'Momentum',
          timestamp: nowMs,
          confidenceScore: 60,
          hasSignal: false,
          metadata: {
            targetTimeframe: '5m',
            reasoning: ['Below threshold'],
            strategyConfig: { signalRules: { minConfidenceScore: 70 } },
            confidenceScore: { timeframes: { '5m': { score: 60, longScore: 60, shortScore: 20 } } },
          },
        },
        {
          strategyId: 'Breakout',
          timestamp: nowMs,
          confidenceScore: 40,
          hasSignal: false,
          metadata: {
            targetTimeframe: '5m',
            reasoning: ['No 5m breakout'],
            strategyConfig: { signalRules: { minConfidenceScore: 70 } },
            confidenceScore: { timeframes: { '5m': { score: 40, longScore: 40, shortScore: 20 } } },
          },
        },
        {
          strategyId: 'Breakout',
          timestamp: nowMs,
          confidenceScore: 85,
          hasSignal: true,
          metadata: {
            targetTimeframe: '1h',
            reasoning: ['1h breakout confirmed'],
            strategyConfig: { signalRules: { minConfidenceScore: 70 } },
            confidenceScore: { timeframes: { '1h': { score: 85, longScore: 85, shortScore: 15 } } },
            signal: { type: 'BUY', timeframe: '1h', signalPrice: 64750, stopLoss: 63500, takeProfit: 67000 },
          },
        },
        {
          strategyId: 'MeanReversion',
          timestamp: nowMs,
          confidenceScore: 0,
          hasSignal: false,
          metadata: {
            targetTimeframe: '5m',
            reasoning: ['No valid 5m RSI reversal curl'],
            signal: null,
            strategyConfig: { signalRules: { minConfidenceScore: 75 } },
            confidenceScore: { timeframes: { '5m': { score: 90, longScore: 90, shortScore: 30 } } },
          },
        },
        {
          strategyId: 'VWAP',
          timestamp: nowMs,
          confidenceScore: 74,
          hasSignal: false,
          metadata: {
            targetTimeframe: '5m',
            reasoning: ['No definitive VWAP crossover'],
            signal: null,
            strategyConfig: { signalRules: { minConfidenceScore: 70 } },
            confidenceScore: { timeframes: { '5m': { score: 74, longScore: 74, shortScore: 26 } } },
          },
        },
      ] as any);
      const snapSpy = vi.spyOn(StrategyOrchestrator.prototype, 'getLastSnapshot').mockReturnValue(snapshotCandles as any);

      try {
        const testApp = new Hono<{ Bindings: any; Variables: { jwtPayload: { sub: string } } }>();
        testApp.use('*', async (c, next) => {
          c.set('jwtPayload', { sub: userId });
          await next();
        });
        testApp.post('/api/market/technical-analysis', handleGetTechnicalAnalysis as any);

        const resp = await testApp.request(
          '/api/market/technical-analysis?scope=pre_activation&approvalGeneration=1',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ symbol: 'BTC/USDT', strategy: 'ScalperV2', approvalGeneration: 1 }),
          },
          mockEnv
        );

        expect(resp.status).toBe(200);
        const body = await resp.json<any>();

        expect(body.marketRegime).toBeDefined();
        expect(body.marketAnalysis.marketRegime).toEqual(body.marketRegime);
        expect(body.marketRegime.regime).toBe('TRENDING');
        expect(body.marketRegime.allowMeanReversion).toBe(false);

        const evals = body.strategyAnalyses as any[];
        expect(evals.length).toBe(5);

        const scalper = evals.find((e) => e.strategyId === 'ScalperV2');
        expect(scalper.requiredScore).toBe(75);
        expect(scalper.qualificationStatus).toBe('BLOCKED_BY_EXISTING_GATE');
        expect(scalper.suppressionReason).toBe('HTF_CONFLICT');

        const breakout = evals.find((e) => e.strategyId === 'Breakout');
        expect(breakout.requiredScore).toBe(70);
        expect(breakout.timeframe).toBe('1h');
        expect(breakout.confidenceScore).toBe(85);
        expect(breakout.signalType).toBe('BUY');

        const mr = evals.find((e) => e.strategyId === 'MeanReversion');
        expect(mr.requiredScore).toBe(75);
        expect(mr.confidenceScore).toBe(0);
        expect(mr.qualificationStatus).toBe('NO_DIRECTIONAL_SIGNAL');
        expect(mr.suppressionReason).toBe('NO_REVERSAL_TRIGGER');

        const vwap = evals.find((e) => e.strategyId === 'VWAP');
        expect(vwap.requiredScore).toBe(70);
        expect(vwap.suppressionReason).toBe('NO_VWAP_CROSSOVER');
      } finally {
        providerSpy.mockRestore();
        execSpy.mockRestore();
        snapSpy.mockRestore();
      }
    });
  });
});
