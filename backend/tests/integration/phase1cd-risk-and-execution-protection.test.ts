import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import BigNumber from 'bignumber.js';

vi.mock('../../src/crypto', async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    decrypt: vi.fn().mockResolvedValue('mocked_secret_key'),
    encrypt: vi.fn().mockResolvedValue({ iv: 'iv', encrypted: 'enc', salt: 'salt' }),
    cleanCredential: (c: string) => (c ? c.trim() : c),
  };
});

const mockExecuteCycle = vi.fn();

vi.mock('../../src/engine', async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    StrategyOrchestrator: class MockStrategyOrchestrator {
      setMarketDataEngine = vi.fn();
      executeCycle = mockExecuteCycle;
      getCurrentState = () => 'ACTIVE';
      getLastSnapshot = () => null;
    },
  };
});

import {
  TradingBot,
  TradeAlert,
  ApprovedCandidateRecord,
  TradeExecutionAuthorization,
} from '../../src/trading-bot';
import { ExchangeManager } from '../../src/exchanges';
import { BackendDiagnosticSink } from '../../src/telemetry/BackendDiagnosticSink';
import * as PipelineTelemetry from '../../src/infrastructure/monitoring/PipelineTelemetry';
import { DirectionalMtfArbitrator } from '../../src/engine/arbitration/DirectionalMtfArbitrator';
import * as notifications from '../../src/handlers/notifications';
import { computeAccountFingerprint } from '../../src/utils/accountFingerprint';
import { StrategyRegistry } from '../../src/engine/strategies/StrategyRegistry';
import { attachAutoExecutionGrantSeeding } from '../helpers/seedTestExecutionGrants';

const TEST_USER_ID = 'user_phase1cd_test';
const TEST_ENCRYPTION_KEY = 'test-encryption-key-phase1cd-32b';

function makeFreshCandles(basePrice: number) {
  const now = Date.now();
  return Array.from({ length: 220 }, (_, idx) => ({
    openTime: now - (220 - idx) * 300_000,
    timestamp: now - (220 - idx) * 300_000,
    open: basePrice,
    high: basePrice * 1.005,
    low: basePrice * 0.995,
    close: basePrice,
    volume: 100_000,
  }));
}

function makePercentageSignal(entry: number, slPct: number, tpPct: number, side: 'BUY' | 'SELL' = 'BUY') {
  const slDist = entry * (slPct / 100);
  const tpDist = entry * (tpPct / 100);
  return [
    {
      strategyId: 'ScalperV2',
      timestamp: Date.now(),
      timeframe: '5m',
      confidenceScore: 90,
      hasSignal: true,
      metadata: {
        timeframe: '5m',
        reasoning: ['Phase 1C/1D mocked integration test signal'],
        signal: {
          type: side,
          side,
          signalPrice: entry,
          entryPrice: entry,
          stopLoss: side === 'BUY' ? entry - slDist : entry + slDist,
          takeProfit: side === 'BUY' ? entry + tpDist : entry - tpDist,
          confidence: 90,
          timeframe: '5m',
          riskAssessment: {
            riskClassification: 'LOW',
            stopLossDistance: slDist,
            takeProfitDistance: tpDist,
          },
        },
      },
    },
  ];
}

describe('Phase 1C & 1D Mocked Durable Object Integration', () => {
  let mockStorage: Map<string, any>;
  let mockState: any;
  let mockEnv: any;
  let mockAdapter: any;
  let emittedTelemetry: any[];

  async function buildAndActivateBot(options: {
    symbol: string;
    budgetUsdt: number;
    riskParameters?: Record<string, any>;
  }) {
    const fp = await computeAccountFingerprint({
      userId: TEST_USER_ID,
      exchangeName: 'bybit',
      environment: 'demo',
      accountIdentifier: 'enc_key_1cd',
      serverSecret: TEST_ENCRYPTION_KEY,
    });

    const approvedRecord: ApprovedCandidateRecord = {
      approvalGeneration: 1,
      userId: TEST_USER_ID,
      budgetUsdt: options.budgetUsdt,
      approvedSymbols: [options.symbol],
      approvalState: 'FINAL_APPROVED',
      exchangeName: 'bybit',
      environment: 'demo',
      accountFingerprint: fp,
      orderType: 'MARKET',
      approvedAt: Date.now(),
      expiresAt: null,
      symbolMetadataSnapshot: {},
    };
    mockStorage.set('approvedCandidateRecord', approvedRecord);

    const bot = new TradingBot(mockState, mockEnv);
    emittedTelemetry = [];
    vi.spyOn((bot as any).telemetrySink, 'emit').mockImplementation((evt: any) => {
      emittedTelemetry.push(evt);
    });

    const activateRes = await bot.fetch(
      new Request('http://bot/activate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId: TEST_USER_ID,
          symbols: [options.symbol],
          coinId: options.symbol,
          strategy: 'ScalperV2',
          positionSize: options.budgetUsdt,
          approvalGeneration: 1,
          config: options.riskParameters ? { riskParameters: options.riskParameters } : undefined,
        }),
      })
    );
    expect(activateRes.status).toBe(200);
    return bot;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    StrategyRegistry.getInstance();
    mockStorage = attachAutoExecutionGrantSeeding(new Map<string, any>());
    emittedTelemetry = [];

    const makeTxnApi = () => ({
      get: vi.fn(async (key: string | string[]) => {
        if (Array.isArray(key)) {
          const out = new Map<string, any>();
          for (const k of key) {
            if (mockStorage.has(k)) out.set(k, mockStorage.get(k));
          }
          return out;
        }
        return mockStorage.get(key);
      }),
      put: vi.fn(async (key: string | Record<string, any>, val?: any) => {
        if (typeof key === 'string') {
          mockStorage.set(key, val);
        } else if (key && typeof key === 'object') {
          for (const [k, v] of Object.entries(key)) {
            mockStorage.set(k, v);
          }
        }
      }),
      delete: vi.fn(async (key: string | string[]) => {
        if (Array.isArray(key)) {
          for (const k of key) mockStorage.delete(k);
          return key.length;
        }
        return mockStorage.delete(key);
      }),
      list: vi.fn(async (opts?: { prefix?: string }) => {
        const out = new Map<string, any>();
        for (const [k, v] of mockStorage.entries()) {
          if (!opts?.prefix || k.startsWith(opts.prefix)) {
            out.set(k, v);
          }
        }
        return out;
      }),
    });

    const storageApi = makeTxnApi();
    mockState = {
      id: { toString: () => 'do-phase1cd-test' },
      storage: {
        ...storageApi,
        setAlarm: vi.fn(async () => {}),
        deleteAlarm: vi.fn(async () => {}),
        transaction: vi.fn(async (closure: (txn: any) => Promise<any>) => closure(makeTxnApi())),
      },
      blockConcurrencyWhile: vi.fn(async (fn: () => Promise<any>) => await fn()),
      waitUntil: vi.fn((p: Promise<any>) => {
        if (p && typeof (p as any).catch === 'function') (p as any).catch(() => {});
      }),
    };

    const userRow = {
      id: TEST_USER_ID,
      exchange_name: 'bybit',
      exchange_environment: 'demo',
      exchange_region: 'GLOBAL',
      exchange_connection_status: 'CONNECTED',
      exchange_api_key_encrypted: 'enc_key_1cd',
      exchange_api_key_iv: 'iv',
      exchange_api_key_salt: 'salt',
      exchange_api_secret_encrypted: 'enc_sec_1cd',
      exchange_api_secret_iv: 'iv',
      exchange_api_secret_salt: 'salt',
      fcm_token: 'mock_fcm_tok',
    };

    mockEnv = {
      DB: {
        prepare: vi.fn((sql: string) => {
          const stmt: any = {
            bind: vi.fn().mockReturnThis(),
            first: vi.fn(async () => {
              if (sql.includes('FROM users')) return userRow;
              return null;
            }),
            all: vi.fn(async () => {
              if (sql.includes("PRAGMA table_info('trade_positions')")) {
                return { results: [{ name: 'target_entry_price' }, { name: 'entry_status' }] };
              }
              return { results: [] };
            }),
            run: vi.fn(async () => ({ success: true })),
          };
          return stmt;
        }),
      },
      ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
      ENVIRONMENT: 'demo',
    };

    mockAdapter = {
      fetchMarkets: vi.fn(async () => [
        {
          id: 'XRPUSDT',
          symbol: 'XRP/USDT',
          base: 'XRP',
          quote: 'USDT',
          active: true,
          category: 'linear',
          precision: { price: 0.0001, amount: 0.1 },
          limits: {
            amount: { min: 0.1, max: 100000 },
            marketAmount: { max: 50000 },
            cost: { min: 5 },
          },
        },
      ]),
      fetchMarket: vi.fn(async (sym: string) => {
        if (sym.toUpperCase().includes('ETH')) {
          return {
            id: 'ETHUSDT',
            symbol: 'ETH/USDT',
            base: 'ETH',
            quote: 'USDT',
            active: true,
            category: 'linear',
            precision: { price: 0.01, amount: 0.01 },
            limits: {
              amount: { min: 0.01, max: 1000 },
              marketAmount: { max: 500 },
              cost: { min: 5 },
            },
          };
        }
        return {
          id: 'XRPUSDT',
          symbol: 'XRP/USDT',
          base: 'XRP',
          quote: 'USDT',
          active: true,
          category: 'linear',
          precision: { price: 0.0001, amount: 0.1 },
          limits: {
            amount: { min: 0.1, max: 100000 },
            marketAmount: { max: 50000 },
            cost: { min: 5 },
          },
        };
      }),
      fetchTicker: vi.fn(async () => ({
        symbol: 'XRP/USDT',
        last: new BigNumber(0.765),
        bid: new BigNumber(0.7649),
        ask: new BigNumber(0.765),
      })),
      fetchFeeRate: vi.fn(async () => ({
        symbol: 'XRP/USDT',
        takerFeeRate: 0.0006, // 0.12% RT
        makerFeeRate: 0.0002,
      })),
      fetchKlines: vi.fn(async () => makeFreshCandles(0.765)),
      fetchCandles: vi.fn(async () => makeFreshCandles(0.765)),
      fetchOHLCV: vi.fn(async () =>
        makeFreshCandles(0.765).map((c) => [c.timestamp, c.open, c.high, c.low, c.close, c.volume])
      ),
      fetchBalance: vi.fn(async () => [{ currency: 'USDT', free: new BigNumber(500), total: new BigNumber(500) }]),
      fetchPositions: vi.fn(async (_cat?: string, sym?: string, includeEmpty?: boolean) =>
        includeEmpty ? [{ symbol: sym || 'XRP/USDT', size: new BigNumber(0), positionIdx: 0 }] : []
      ),
      fetchPositionMode: vi.fn(async () => ({ mode: 'ONE_WAY', positionIdx: 0 })),
      createOrder: vi.fn(async (req: any) => ({
        id: 'bybit_ord_phase1cd_1',
        status: 'closed',
        filled: new BigNumber(req?.amount ?? req?.qty ?? 18.4),
        amount: new BigNumber(req?.amount ?? req?.qty ?? 18.4),
        average: new BigNumber(0.7652), // slight +2.6 bps slippage
        stopLoss: req?.stopLoss,
        takeProfit: req?.takeProfit,
      })),
      fetchOrder: vi.fn(async () => null),
      supportsOco: vi.fn(() => false),
      normalizeSymbol: (sym: string) => ({ canonicalSymbol: sym.includes('/') ? sym : 'XRP/USDT' }),
    };

    vi.spyOn(ExchangeManager, 'getProvider').mockResolvedValue(mockAdapter);
    vi.spyOn(ExchangeManager, 'executeIdempotentOrder').mockImplementation(
      async (provider: any, req: any) => provider.createOrder(req)
    );
    vi.spyOn(DirectionalMtfArbitrator, 'evaluateCandidate').mockReturnValue({
      passed: true,
      gate: 'PASS',
      reasoning: 'Mock passed',
    } as any);
    vi.spyOn(notifications, 'sendTradeNotification').mockResolvedValue({
      success: true,
      outcome: 'SUCCESS',
      httpStatus: 200,
      messageId: 'mock-msg-id',
    });
    vi.spyOn(notifications, 'sendTradeFillNotification').mockResolvedValue({
      success: true,
      outcome: 'SUCCESS',
      httpStatus: 200,
      messageId: 'mock-fill-msg-id',
    } as any);
    mockExecuteCycle.mockReset();
    mockExecuteCycle.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('reports unregistered candidates and arbitration passes without selecting the unknown strategy', async () => {
    const bot = await buildAndActivateBot({
      symbol: 'XRP/USDT', budgetUsdt: 25,
      riskParameters: { riskMode: 'PERCENTAGE', stopLossPercent: 1.5, takeProfitPercent: 3 },
    });
    const [known] = makePercentageSignal(0.765, 1.5, 3);
    mockExecuteCycle.mockResolvedValueOnce([known, { ...known, strategyId: 'Unlisted' }]);
    const spans = vi.spyOn(PipelineTelemetry, 'emitStageSpan');
    try {
      await bot.alarm();
      const events = spans.mock.calls.map(([span]) => span);
      expect(events.filter(e => e.eventType === 'UNREGISTERED_STRATEGY_SKIPPED')).toEqual([
        expect.objectContaining({ strategyId: 'Unlisted', errorCode: 'UNREGISTERED_STRATEGY' }),
      ]);
      expect(events.filter(e => e.eventType === 'ARBITRATION_PASSED')).toEqual([
        expect.objectContaining({ strategyId: 'ScalperV2', status: 'PASS', timeframe: '5m' }),
      ]);
      expect(mockStorage.get('alerts').map((a: TradeAlert) => a.strategy)).toEqual(['ScalperV2_NEW']);
    } finally {
      spans.mockRestore();
    }
  });

  it('Phase 1C OFF by default: sizes alert to full $25 configured budget with unchanged behavior', async () => {
    const bot = await buildAndActivateBot({
      symbol: 'XRP/USDT',
      budgetUsdt: 25,
      riskParameters: {
        riskMode: 'PERCENTAGE',
        stopLossPercent: 1.5,
        takeProfitPercent: 3.0,
      },
    });

    mockExecuteCycle.mockResolvedValueOnce(makePercentageSignal(0.765, 1.5, 3.0, 'BUY'));
    await bot.alarm();

    const alerts = (mockStorage.get('alerts') || []) as TradeAlert[];
    expect(alerts).toHaveLength(1);
    // floor(25 / 0.765 / 0.1) * 0.1 = 32.6 XRP -> $24.939
    expect(alerts[0].quantity).toBeCloseTo(32.6, 5);
    expect(alerts[0].positionSize).toBe(25);
    expect(alerts[0].wasReducedByRiskSizing).toBeUndefined();
    expect(alerts[0].maxRiskPerTradeUsdt).toBeUndefined();
    expect(mockAdapter.fetchFeeRate).not.toHaveBeenCalled();
  });

  it('Phase 1C opt-in ON: reduced risk-sized quantity passes all existing safety gates and emits FILL_SLIPPAGE_AUDIT', async () => {
    const bot = await buildAndActivateBot({
      symbol: 'XRP/USDT',
      budgetUsdt: 25,
      riskParameters: {
        riskMode: 'PERCENTAGE',
        stopLossPercent: 1.5,
        takeProfitPercent: 3.0,
        maxRiskPerTradeUsdt: 0.25,
      },
    });

    mockExecuteCycle.mockResolvedValueOnce(makePercentageSignal(0.765, 1.5, 3.0, 'BUY'));
    await bot.alarm();

    const alerts = (mockStorage.get('alerts') || []) as TradeAlert[];
    expect(alerts).toHaveLength(1);
    const alert = alerts[0];
    expect(alert.wasReducedByRiskSizing).toBe(true);
    expect(alert.maxRiskPerTradeUsdt).toBe(0.25);
    expect(alert.requestedBudget).toBe(25);
    // Risk-capped notional ~$14.12 -> 18.4 XRP -> $14.076 <= $25 budget
    expect(alert.quantity).toBeCloseTo(18.4, 5);
    expect(alert.positionSize!).toBeCloseTo(14.076, 3);
    expect(alert.positionSize!).toBeLessThanOrEqual(25);
    expect(mockAdapter.fetchFeeRate).toHaveBeenCalledTimes(1);

    const grant = mockStorage.get(`executionAuth:${alert.id}`) as TradeExecutionAuthorization;
    expect(grant).toBeDefined();
    expect(grant.budgetUsdt).toBe(25);
    expect(grant.approvedQuantity).toBeCloseTo(18.4, 5);

    // Execute via MARKET (IMMEDIATE) -> passes ExecutionPriceValidator, TradeValidator, FinalDispatchSafetyGate
    const execRes = await bot.fetch(
      new Request('http://bot/execute-trade', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          alertId: alert.id,
          approvalGeneration: 1,
          entryIntent: 'IMMEDIATE',
        }),
      })
    );
    expect(execRes.status).toBe(200);
    expect(mockAdapter.createOrder).toHaveBeenCalledTimes(1);

    // Phase 1D read-only FILL_SLIPPAGE_AUDIT emitted cleanly without mutating SL/TP
    const slippageAudit = emittedTelemetry.find((e) => e.eventName === 'FILL_SLIPPAGE_AUDIT');
    expect(slippageAudit).toBeDefined();
    expect(slippageAudit.payload.alertEntryPrice).toBeCloseTo(0.765, 5);
    expect(slippageAudit.payload.actualFillPrice).toBeCloseTo(0.7652, 5);
    expect(slippageAudit.payload.slippageBps).toBeGreaterThan(0);
    expect(slippageAudit.payload.effectiveFillRR).toBeGreaterThan(1.8);
  });

  it('Phase 1C opt-in ON: fails closed on ETH/USDT ($1450, 0.01 minOrderQty) at $0.25 max risk with RISK_SIZING_REJECTED', async () => {
    mockAdapter.fetchTicker.mockResolvedValue({
      symbol: 'ETH/USDT',
      last: new BigNumber(1450),
      bid: new BigNumber(1449.9),
      ask: new BigNumber(1450),
    });
    mockAdapter.fetchKlines.mockResolvedValue(makeFreshCandles(1450));
    mockAdapter.fetchCandles.mockResolvedValue(makeFreshCandles(1450));
    mockAdapter.fetchOHLCV.mockResolvedValue(
      makeFreshCandles(1450).map((c) => [c.timestamp, c.open, c.high, c.low, c.close, c.volume])
    );

    const bot = await buildAndActivateBot({
      symbol: 'ETH/USDT',
      budgetUsdt: 25,
      riskParameters: {
        riskMode: 'PERCENTAGE',
        stopLossPercent: 1.5,
        takeProfitPercent: 3.0,
        maxRiskPerTradeUsdt: 0.25,
      },
    });

    mockExecuteCycle.mockResolvedValueOnce(makePercentageSignal(1450, 1.5, 3.0, 'BUY'));
    await bot.alarm();

    const alerts = (mockStorage.get('alerts') || []) as TradeAlert[];
    expect(alerts).toHaveLength(0);
    const riskRejectEvt = emittedTelemetry.find((e) => e.eventName === 'RISK_SIZING_REJECTED');
    expect(riskRejectEvt).toBeDefined();
    expect(riskRejectEvt.payload.gate).toBe('RISK_QTY_BELOW_MIN_ORDER_QTY');
  });

  it.each([
    ['strategy', undefined, 'MISSING_STRATEGY_ID'],
    ['strategy', '   ', 'MISSING_STRATEGY_ID'],
    ['strategy', '_NEW', 'MISSING_STRATEGY_ID'],
    ['stopLoss', undefined, 'INVALID_EXECUTION_PRICE_INPUTS'],
    ['takeProfit', undefined, 'INVALID_EXECUTION_PRICE_INPUTS'],
  ])('rejects incomplete immediate alert %s=%s before dispatch', async (field, value, expected) => {
    const bot = await buildAndActivateBot({
      symbol: 'XRP/USDT', budgetUsdt: 25,
      riskParameters: { riskMode: 'PERCENTAGE', stopLossPercent: 1.5, takeProfitPercent: 3 },
    });
    const alert = {
      id: 'incomplete', symbol: 'XRP/USDT', signalPrice: 1, entryPrice: 1,
      stopLoss: 0.985, takeProfit: 1.03, positionSize: 25, requestedBudget: 25,
      quantity: 24.9, effectiveNotional: 24.9, isExecutable: true, strategy: 'ScalperV2_NEW',
      side: 'BUY', timestamp: new Date().toISOString(), status: 'pending', generation: 1,
      approvalGeneration: 1, source: 'AUTONOMOUS', dispatchState: 'UNSENT',
    };
    mockStorage.set('alerts', [alert]);
    (bot as any).runtimeState.alerts = [alert];
    Reflect.set(alert, field as string, value);
    mockAdapter.fetchTicker.mockResolvedValue({
      symbol: alert.symbol, last: new BigNumber(1), bid: new BigNumber(0.9999), ask: new BigNumber(1.0002),
    });
    const res = await bot.fetch(new Request('http://bot/execute-trade', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ alertId: alert.id, approvalGeneration: 1, entryIntent: 'IMMEDIATE' }),
    }));
    expect(res.status).toBe(409);
    expect((await res.json<any>()).code).toBe(expected);
    if (expected === 'MISSING_STRATEGY_ID') {
      const prepare = mockEnv.DB.prepare.mock;
      const rows = prepare.calls.flatMap(([sql]: [string], index: number) => {
        if (!sql.includes('INSERT INTO audit_log')) return [];
        const stmt = prepare.results[index].value;
        return stmt.run.mock.calls.length ? stmt.bind.mock.calls : [];
      }).filter((args: any[]) => args[2] === 'EXECUTION_REJECTED_MISSING_STRATEGY');
      expect(rows).toHaveLength(1);
      expect(JSON.parse(rows[0][5])).toMatchObject({
        alertId: alert.id, symbol: alert.symbol, gateName: 'StrategyIdentity', reasonCode: expected,
      });
    }
    expect(mockAdapter.createOrder).not.toHaveBeenCalled();
  });

  it('Phase 1D MARKET rejection: returns HTTP 409, retires alert as expired, revokes grant, releases pre-reservation, and never calls createOrder', async () => {
    const bot = await buildAndActivateBot({
      symbol: 'XRP/USDT',
      budgetUsdt: 25,
      riskParameters: {
        riskMode: 'PERCENTAGE',
        stopLossPercent: 1.5,
        takeProfitPercent: 3.0,
      },
    });

    // Seed an alert whose entryPrice (1.000) differs from signalPrice (0.990) to prove target.entryPrice is used
    const alertId = 'alert_phase1d_drift';
    const seededAlert: TradeAlert = {
      id: alertId,
      symbol: 'XRP/USDT',
      signalPrice: 0.99,
      entryPrice: 1.0,
      stopLoss: 0.985, // intended SL dist = 0.015 (1.5%)
      takeProfit: 1.03, // intended TP dist = 0.030 (3.0%, R:R = 2.0)
      positionSize: 25,
      requestedBudget: 25,
      quantity: 24.9,
      effectiveNotional: 24.9,
      isExecutable: true,
      strategy: 'ScalperV2_NEW',
      side: 'BUY',
      timestamp: new Date().toISOString(),
      status: 'pending',
      generation: 1,
      approvalGeneration: 1,
      source: 'AUTONOMOUS',
      dispatchState: 'UNSENT',
    };
    mockStorage.set('alerts', [seededAlert]);
    (bot as any).runtimeState.alerts = [seededAlert];

    // Live BUY ask drifts adversely to 1.0030 -> SL dist becomes 0.0180 (+20% > 15% limit!)
    mockAdapter.fetchTicker.mockResolvedValue({
      symbol: 'XRP/USDT',
      last: new BigNumber(1.0028),
      bid: new BigNumber(1.0027),
      ask: new BigNumber(1.003),
    });

    const execRes = await bot.fetch(
      new Request('http://bot/execute-trade', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          alertId,
          approvalGeneration: 1,
          entryIntent: 'IMMEDIATE',
        }),
      })
    );

    expect(execRes.status).toBe(409);
    const body = await execRes.json<any>();
    expect(body.success).toBe(false);
    expect(body.code).toBe('EXECUTION_SL_EXPANSION_EXCEEDED');
    expect(body.metrics?.intendedEntryPrice).toBe(1.0);
    expect(body.metrics?.liveExecutablePrice).toBe(1.003);
    expect(body.metrics?.livePriceSource).toBe('ASK');
    expect(mockAdapter.createOrder).not.toHaveBeenCalled();

    // Verify alert is retired cleanly as 'expired' (NOT overwritten to 'failed')
    const storedAlerts = mockStorage.get('alerts') as TradeAlert[];
    expect(storedAlerts[0].status).toBe('expired');
    expect(storedAlerts[0].ineligibilityReason).toBe('EXECUTION_SL_EXPANSION_EXCEEDED');

    // Verify grant is REVOKED and WAL pre-reservation is released as FAILED
    const grant = mockStorage.get(`executionAuth:${alertId}`) as TradeExecutionAuthorization;
    expect(grant.status).toBe('REVOKED');
    expect(grant.revocationReason).toBe('EXECUTION_SL_EXPANSION_EXCEEDED');

    const intent = mockStorage.get(`intent:order:${alertId}`);
    expect(intent.status).toBe('FAILED');
    expect(intent.terminalReason).toBe('EXECUTION_SL_EXPANSION_EXCEEDED');

    // Telemetry emitted
    const driftEvt = emittedTelemetry.find((e) => e.eventName === 'EXECUTION_PRICE_DRIFT_REJECTED');
    expect(driftEvt).toBeDefined();
    expect(driftEvt.payload.code).toBe('EXECUTION_SL_EXPANSION_EXCEEDED');
  });

  it('Phase 1D LIMIT bypass: WAIT_FOR_PRICE LIMIT order is not blocked by MARKET drift gate', async () => {
    const bot = await buildAndActivateBot({
      symbol: 'XRP/USDT',
      budgetUsdt: 25,
      riskParameters: {
        riskMode: 'PERCENTAGE',
        stopLossPercent: 1.5,
        takeProfitPercent: 3.0,
      },
    });

    const alertId = 'alert_phase1d_limit_bypass';
    const seededAlert: TradeAlert = {
      id: alertId,
      symbol: 'XRP/USDT',
      signalPrice: 1.0,
      targetEntryPrice: 1.0,
      entryPrice: 1.0,
      stopLoss: 0.985,
      takeProfit: 1.03,
      positionSize: 24.9,
      requestedBudget: 25,
      quantity: 24.9,
      effectiveNotional: 24.9,
      isExecutable: true,
      strategy: 'ScalperV2_NEW',
      side: 'BUY',
      timestamp: new Date().toISOString(),
      status: 'pending',
      generation: 1,
      approvalGeneration: 1,
      source: 'AUTONOMOUS',
      dispatchState: 'UNSENT',
    };
    mockStorage.set('alerts', [seededAlert]);
    (bot as any).runtimeState.alerts = [seededAlert];

    // Live price drifted +20% of SL distance, which WOULD reject a MARKET order
    mockAdapter.fetchTicker.mockResolvedValue({
      symbol: 'XRP/USDT',
      last: new BigNumber(1.003),
      bid: new BigNumber(1.0029),
      ask: new BigNumber(1.0031),
    });

    const execRes = await bot.fetch(
      new Request('http://bot/execute-trade', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          alertId,
          approvalGeneration: 1,
          entryIntent: 'WAIT_FOR_PRICE',
        }),
      })
    );

    expect(execRes.status).toBe(200);
    expect(mockAdapter.createOrder).toHaveBeenCalledTimes(1);
  });

  it('Phase 1D + Phase 1C combined: rejects MARKET execution with EXECUTION_DOLLAR_RISK_EXCEEDED if live ask breaches maxRiskPerTradeUsdt', async () => {
    const bot = await buildAndActivateBot({
      symbol: 'XRP/USDT',
      budgetUsdt: 25,
      riskParameters: {
        riskMode: 'PERCENTAGE',
        stopLossPercent: 1.5,
        takeProfitPercent: 3.0,
        maxRiskPerTradeUsdt: 0.25,
      },
    });

    const alertId = 'alert_phase1d_dollar_risk';
    const seededAlert: TradeAlert = {
      id: alertId,
      symbol: 'XRP/USDT',
      signalPrice: 0.765,
      entryPrice: 0.765,
      stopLoss: 0.7535, // dist = 0.0115 (1.503%)
      takeProfit: 0.788, // dist = 0.0230 (R:R = 2.0)
      positionSize: 14.076,
      requestedBudget: 25,
      quantity: 18.4,
      effectiveNotional: 14.076,
      isExecutable: true,
      maxRiskPerTradeUsdt: 0.25,
      estimatedRoundTripFeeRate: 0.0012,
      estimatedSlippageBufferRate: 0.0015,
      wasReducedByRiskSizing: true,
      strategy: 'ScalperV2_NEW',
      side: 'BUY',
      timestamp: new Date().toISOString(),
      status: 'pending',
      generation: 1,
      approvalGeneration: 1,
      source: 'AUTONOMOUS',
      dispatchState: 'UNSENT',
    };
    mockStorage.set('alerts', [seededAlert]);
    (bot as any).runtimeState.alerts = [seededAlert];

    // Live ask moves up slightly by +0.0010 (+8.7% SL expansion <= 15%, R:R retention ~88% >= 85%)
    // Live estimated risk: 18.4 * (0.0125 + 0.766 * 0.0027) = 18.4 * 0.014568 = $0.268 > $0.25!
    mockAdapter.fetchTicker.mockResolvedValue({
      symbol: 'XRP/USDT',
      last: new BigNumber(0.7659),
      bid: new BigNumber(0.7658),
      ask: new BigNumber(0.766),
    });

    const execRes = await bot.fetch(
      new Request('http://bot/execute-trade', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          alertId,
          approvalGeneration: 1,
          entryIntent: 'IMMEDIATE',
        }),
      })
    );

    expect(execRes.status).toBe(409);
    const body = await execRes.json<any>();
    expect(body.code).toBe('EXECUTION_DOLLAR_RISK_EXCEEDED');
    expect(mockAdapter.createOrder).not.toHaveBeenCalled();

    const storedAlerts = mockStorage.get('alerts') as TradeAlert[];
    expect(storedAlerts[0].status).toBe('expired');
  });

  it('GAP 3: BackendDiagnosticSink allowlist preserves EXECUTION_PRICE_DRIFT_REJECTED and FILL_SLIPPAGE_AUDIT fields instead of logging {}', () => {
    const sink = new BackendDiagnosticSink({ disableTelemetry: true });

    const driftSanitized = sink.filterAndSanitizePayload('EXECUTION_PRICE_DRIFT_REJECTED', {
      code: 'EXECUTION_SL_EXPANSION_EXCEEDED',
      side: 'BUY',
      orderType: 'MARKET',
      message: 'Market price moved adversely',
      metrics: {
        intendedEntryPrice: 1462.91,
        liveExecutablePrice: 1463.81,
        livePriceSource: 'ASK',
        liveEffectiveRR: 0.5246,
      },
      apiSecret: 'must_be_stripped',
    });
    expect(driftSanitized.code).toBe('EXECUTION_SL_EXPANSION_EXCEEDED');
    expect((driftSanitized.metrics as any)?.liveExecutablePrice).toBe(1463.81);
    expect(driftSanitized.apiSecret).toBeUndefined();

    const slippageSanitized = sink.filterAndSanitizePayload('FILL_SLIPPAGE_AUDIT', {
      orderId: 'ord-123',
      orderType: 'MARKET',
      fillStatus: 'filled',
      side: 'SELL',
      alertEntryPrice: 60.098,
      actualFillPrice: 60.164,
      slippageBps: -10.98,
      intendedSlDist: 0.902,
      actualSlDist: 0.836,
      slExpansionPct: -7.32,
      intendedRR: 2,
      effectiveFillRR: 2.2356,
      rrDegradationPct: 0,
      actualPriceBreachedSl: false,
      actualPriceBreachedTp: false,
      apiKey: 'must_be_stripped',
    });
    expect(slippageSanitized.orderId).toBe('ord-123');
    expect(slippageSanitized.actualFillPrice).toBe(60.164);
    expect(slippageSanitized.slExpansionPct).toBe(-7.32);
    expect(slippageSanitized.apiKey).toBeUndefined();
  });

  it('GAP 3: MARKET fill emits FILL_SLIPPAGE_AUDIT to Grafana OTLP stage telemetry via emitStageSpan with non-empty slippage metrics', async () => {
    const emitSpanSpy = vi.spyOn(PipelineTelemetry, 'emitStageSpan');
    try {
      const bot = await buildAndActivateBot({
        symbol: 'XRP/USDT',
        budgetUsdt: 25,
        riskParameters: {
          riskMode: 'PERCENTAGE',
          stopLossPercent: 1.5,
          takeProfitPercent: 3.0,
        },
      });

      const alertId = 'alert_gap3_fill_audit_span';
      const seededAlert: TradeAlert = {
        id: alertId,
        symbol: 'XRP/USDT',
        signalPrice: 1.0,
        entryPrice: 1.0,
        stopLoss: 0.985,
        takeProfit: 1.03,
        positionSize: 24.9,
        requestedBudget: 25,
        quantity: 24.9,
        effectiveNotional: 24.9,
        isExecutable: true,
        strategy: 'ScalperV2_NEW',
        timeframe: '15m',
        side: 'BUY',
        timestamp: new Date().toISOString(),
        status: 'pending',
        generation: 1,
        approvalGeneration: 1,
        source: 'AUTONOMOUS',
        dispatchState: 'UNSENT',
      };
      mockStorage.set('alerts', [seededAlert]);
      (bot as any).runtimeState.alerts = [seededAlert];

      mockAdapter.fetchTicker.mockResolvedValue({
        symbol: 'XRP/USDT',
        last: new BigNumber(1.0),
        bid: new BigNumber(0.9999),
        ask: new BigNumber(1.0002),
      });
      mockAdapter.createOrder.mockResolvedValue({
        id: 'bybit_fill_gap3',
        status: 'closed',
        filled: new BigNumber(24.9),
        amount: new BigNumber(24.9),
        average: new BigNumber(1.0005),
        stopLoss: 0.985,
        takeProfit: 1.03,
      });
      mockAdapter.fetchOrder.mockResolvedValue({
        id: 'bybit_fill_gap3',
        status: 'closed',
        filled: new BigNumber(24.9),
        amount: new BigNumber(24.9),
        average: new BigNumber(1.0005),
        stopLoss: 0.985,
        takeProfit: 1.03,
      });

      const execRes = await bot.fetch(
        new Request('http://bot/execute-trade', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            alertId,
            approvalGeneration: 1,
            entryIntent: 'IMMEDIATE',
          }),
        })
      );

      expect(execRes.status).toBe(200);
      const approvals = emitSpanSpy.mock.calls.filter(([span]) => span.eventType === 'EXECUTION_PRICE_VALIDATED');
      expect(approvals).toHaveLength(1);
      expect(approvals[0][0]).toMatchObject({
        alertId, status: 'PASS', strategyId: 'ScalperV2_NEW', outputSummary: { decision: 'ALLOW' },
      });
      const fillAuditCalls = emitSpanSpy.mock.calls.filter(
        ([params]) => params.eventType === 'FILL_SLIPPAGE_AUDIT'
      );
      expect(fillAuditCalls.length).toBe(1);
      const [spanParams] = fillAuditCalls[0];
      expect(spanParams.component).toBe('ExecutionPriceValidator');
      expect(spanParams.alertId).toBe(alertId);
      expect(spanParams.symbol).toBe('XRP/USDT');
      expect((spanParams.outputSummary as any)?.actualFillPrice).toBe(1.0005);
      expect((spanParams.outputSummary as any)?.alertEntryPrice).toBe(1.0);
    } finally {
      emitSpanSpy.mockRestore();
    }
  });
});
