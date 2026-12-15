import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { FORBIDDEN_TELEMETRY_KEYS, PipelineTelemetryEvent } from '../../../shared/monitoring';
import {
  TelemetrySelfDiagnosticTracker,
  bindTelemetryEnv,
  createScopedTelemetryEmitter,
  emitBackendErrorSpan,
  isErrorAlreadyReported,
  isExpectedBusinessOrSafetyRejection,
  markErrorAsReported,
  runWithTelemetryContext,
} from '../../src/infrastructure/monitoring/PipelineTelemetry';
import { MarketOpportunityScanner } from '../../src/engine/scanner/MarketOpportunityScanner';
import { ExecutionEligibilityGate } from '../../src/engine/scanner/ExecutionEligibilityGate';
import { MultiTimeframeCandleStore, ScannerTimeframe } from '../../src/engine/scanner/MultiTimeframeCandleStore';
import { ExchangeRequestScheduler, RequestPriority } from '../../src/infrastructure/exchange/pacing/ExchangeRequestScheduler';
import { PublicMarketDataService } from '../../src/infrastructure/market-data/PublicMarketDataService';
import { PublicMarketDataCoordinator } from '../../src/infrastructure/market-data/PublicMarketDataCoordinator';
import { MonitoringService } from '../../src/infrastructure/monitoring/MonitoringService';
import { BackendDiagnosticSink } from '../../src/telemetry/BackendDiagnosticSink';
import { ExchangeOrchestrator } from '../../src/infrastructure/orchestrator/ExchangeOrchestrator';
import { MarketDataEngine } from '../../src/engine/market-data/MarketDataEngine';
import {
  handleGetPersonalizedMarketCandidates,
  handleGetMarketOpportunities,
  handleGetKlines,
  handleGetTechnicalAnalysis,
  __resetPublicOpportunityStateForTests,
} from '../../src/handlers/exchange';
import { ReconciliationEngine } from '../../src/engine/reconciliation/ReconciliationEngine';
import { sendTradeNotification, sendTradeFillNotification } from '../../src/handlers/notifications';
import {
  handleReportClientIncident,
  resetClientTelemetryLimiterForTesting,
} from '../../src/handlers/admin-monitoring';
import { TradingBot } from '../../src/trading-bot';
import { ExchangeManager } from '../../src/exchanges';
import { IExchangeProvider } from '../../src/exchanges/IExchangeProvider';
import { ICandleProvider } from '../../src/infrastructure/exchange/types';
import { CandleValidator } from '../../src/infrastructure/exchange/CandleValidator';

vi.mock('../../src/crypto', async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    decrypt: vi.fn().mockResolvedValue('mocked_decrypted_secret_never_logged'),
  };
});

vi.mock('../../src/exchanges', async (importOriginal) => {
  const actual: any = await importOriginal();
  const makeCandles = (count = 205, tfMs = 300_000) => {
    const now = Date.now();
    const baseTime = now - count * tfMs;
    return Array.from({ length: count }, (_, i) => {
      const p = 100 + i * 0.25;
      return {
        timestamp: baseTime + i * tfMs,
        openTime: baseTime + i * tfMs,
        closeTime: baseTime + (i + 1) * tfMs,
        open: p - 0.1,
        high: p + 0.5,
        low: p - 0.5,
        close: p,
        volume: 2500 + i * 15,
      };
    });
  };

  const mockOrderResponse = {
    id: 'bybit_ord_1001',
    clientOrderId: 'cli_ord_1001',
    symbol: 'BTC/USDT',
    type: 'market',
    side: 'buy',
    amount: 0.002,
    filled: 0.002,
    remaining: 0,
    price: 50000,
    average: 50000,
    status: 'closed',
    stopLoss: 49000,
    takeProfit: 52000,
  };

  const provider = {
    fetchTicker: vi.fn().mockImplementation(async (sym?: string) => {
      if (sym && sym.includes('ETH')) {
        return {
          symbol: 'ETH/USDT',
          last: 3000,
          bid: 2999,
          ask: 3001,
          high: 3050,
          low: 2950,
          volume: 20000,
          quoteVolume: 60_000_000,
        };
      }
      return {
        symbol: 'BTC/USDT',
        last: 50000,
        bid: 49995,
        ask: 50005,
        high: 51000,
        low: 49000,
        volume: 10000,
        quoteVolume: 500_000_000,
      };
    }),
    fetchTickers: vi.fn().mockResolvedValue([
      {
        symbol: 'BTC/USDT',
        last: 50000,
        bid: 49995,
        ask: 50005,
        high: 51000,
        low: 49000,
        volume: 10000,
        quoteVolume: 500_000_000,
        timestamp: Date.now(),
      },
    ]),
    fetchKlines: vi.fn().mockImplementation(async (sym: string, tf: string) => {
      // Return short candles for ETH/USDT on 4h to exercise insufficient bars anti-fabrication
      if (sym.includes('ETH') && tf === '4h') {
        return makeCandles(5, CandleValidator.timeframeToMs(tf as ScannerTimeframe));
      }
      return makeCandles(205, CandleValidator.timeframeToMs(tf as ScannerTimeframe));
    }),
    fetchBalance: vi.fn().mockResolvedValue({ free: { USDT: 1000 }, total: { USDT: 1000 } }),
    fetchMarkets: vi.fn().mockResolvedValue([
      {
        id: 'BTCUSDT',
        symbol: 'BTC/USDT',
        quote: 'USDT',
        active: true,
        category: 'linear',
        precision: { amount: 0.001, price: 0.1 },
        limits: { cost: { min: 5 }, amount: { min: 0.001, max: 1000 } },
      },
      {
        id: 'ETHUSDT',
        symbol: 'ETH/USDT',
        quote: 'USDT',
        active: true,
        category: 'linear',
        precision: { amount: 0.01, price: 0.1 },
        limits: { cost: { min: 5 }, amount: { min: 0.01, max: 1000 } },
      },
    ]),
    fetchMarket: vi.fn().mockImplementation(async (sym: string) => ({
      id: sym.replace('/', ''),
      symbol: sym,
      quote: 'USDT',
      active: true,
      category: 'linear',
      precision: { amount: 0.001, price: 0.1 },
      limits: { cost: { min: 5 }, amount: { min: 0.001, max: 1000 } },
    })),
    fetchPositions: vi.fn().mockImplementation(async (_cat?: string, sym?: string, includeEmpty?: boolean) => {
      if (includeEmpty) {
        return [{ symbol: sym || 'BTC/USDT', contracts: 0, size: 0, positionIdx: 0 }];
      }
      return [];
    }),
    fetchOrder: vi.fn().mockResolvedValue(mockOrderResponse),
    createOrder: vi.fn().mockResolvedValue(mockOrderResponse),
    setTradingStop: vi.fn().mockResolvedValue({ retCode: 0, retMsg: 'OK' }),
  };

  return {
    ...actual,
    ExchangeManager: {
      getProvider: vi.fn().mockResolvedValue(provider),
      executeIdempotentOrder: vi.fn().mockImplementation(async (p: any, req: any) => {
        if (typeof req.beforeOrderDispatch === 'function') {
          const release = await req.beforeOrderDispatch({ method: 'POST', path: '/v5/order/create', body: req });
          if (typeof release === 'function') release();
        }
        return provider.createOrder(req);
      }),
    },
    normalizeEnvironment: vi.fn().mockReturnValue('realnet'),
    normalizeRegion: vi.fn().mockReturnValue('global'),
  };
});

async function generateTestPemPrivateKey(): Promise<string> {
  const keyPair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify']
  );
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', keyPair.privateKey));
  let binary = '';
  for (let i = 0; i < pkcs8.length; i++) binary += String.fromCharCode(pkcs8[i]);
  const b64 = btoa(binary);
  return `-----BEGIN PRIVATE KEY-----\n${b64}\n-----END PRIVATE KEY-----`;
}

function createMockDoState(initial: Record<string, any> = {}) {
  const storageMap = new Map<string, any>(Object.entries(initial));
  const pendingWaits: Promise<unknown>[] = [];
  const state: any = {
    id: { toString: () => 'do_bot_test_user_1' },
    waitUntil: (p: Promise<unknown>) => {
      pendingWaits.push(p);
    },
    storage: {
      get: async (k: string | string[]) => {
        if (Array.isArray(k)) {
          const m = new Map();
          for (const item of k) if (storageMap.has(item)) m.set(item, storageMap.get(item));
          return m;
        }
        return storageMap.get(k);
      },
      put: async (k: string | Record<string, any>, v?: any) => {
        if (typeof k === 'string') storageMap.set(k, v);
        else for (const [ek, ev] of Object.entries(k)) storageMap.set(ek, ev);
      },
      delete: async (k: string) => storageMap.delete(k),
      setAlarm: vi.fn(),
      list: async (opts?: any) => {
        if (opts?.prefix) {
          const m = new Map();
          for (const [k, v] of storageMap.entries()) if (k.startsWith(opts.prefix)) m.set(k, v);
          return m;
        }
        return storageMap;
      },
      transaction: async (cb: any) => cb(state.storage),
    },
    blockConcurrencyWhile: async (cb: any) => cb(),
    drainWaits: async () => {
      await Promise.allSettled(pendingWaits);
      pendingWaits.length = 0;
    },
    storageMap,
  };
  return state;
}

function createMockD1(fcmToken = 'fcm_device_token_secret_abc') {
  return {
    prepare: vi.fn().mockImplementation((q: string) => {
      if (q.includes('PRAGMA table_info')) {
        return {
          all: vi.fn().mockResolvedValue({
            results: [{ name: 'target_entry_price' }, { name: 'entry_status' }, { name: 'timeframe' }],
          }),
        };
      }
      return {
        bind: vi.fn().mockImplementation((..._args: any[]) => ({
          all: vi.fn().mockResolvedValue({ results: [] }),
          run: vi.fn().mockResolvedValue({ success: true }),
          first: vi.fn().mockImplementation(async () => {
            return {
              fcm_token: fcmToken,
              exchange_name: 'bybit',
              exchange_environment: 'realnet',
              exchange_connection_status: 'CONNECTED',
              exchange_region: 'global',
              exchange_api_key: 'test_api_key_redacted',
              exchange_api_key_encrypted: 'enc_key_redacted',
              exchange_api_key_iv: 'iv_1',
              exchange_api_secret_encrypted: 'enc_secret_redacted',
              exchange_api_secret_iv: 'iv_2',
            };
          }),
        })),
        all: vi.fn().mockResolvedValue({ results: [] }),
        run: vi.fn().mockResolvedValue({ success: true }),
        first: vi.fn().mockResolvedValue(null),
      };
    }),
  };
}

describe('Phase 2 Pipeline Telemetry Integration (Stages 1-9)', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    resetClientTelemetryLimiterForTesting();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('emits Journey A spans across Stage 1, Stage 2, and anti-fabrication Stage 4 TA', async () => {
    const envelopes: any[] = [];
    const env: any = {
      ENVIRONMENT: 'realnet',
      TELEMETRY_QUEUE: {
        send: vi.fn().mockImplementation(async (envelope: any) => {
          envelopes.push(envelope);
        }),
      },
    };
    const emitter = createScopedTelemetryEmitter('crypto-pulse-backend', env);
    bindTelemetryEnv(env);

    // Stage 1: PublicMarketDataService L3 fallback + ExchangeRequestScheduler yield check
    const mockPubData = new PublicMarketDataService(
      {
        PUBLIC_MARKET_DATA_COORDINATOR: {
          idFromName: () => ({ toString: () => 'coord-1' }),
          get: () => ({
            fetch: vi.fn().mockResolvedValue(
              new Response(JSON.stringify({ tickers: [{ symbol: 'BTC/USDT', last: 50000 }], ageMs: 400 }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              })
            ),
          }),
        },
        ENVIRONMENT: 'realnet',
      } as any
    );

    const scheduler = new ExchangeRequestScheduler();
    await scheduler.schedule(RequestPriority.P3_BACKGROUND, () => Promise.resolve('ok'));

    const markets = [
      {
        id: 'BTCUSDT',
        symbol: 'BTC/USDT',
        base: 'BTC',
        quote: 'USDT',
        active: true,
        category: 'linear',
        contractType: 'LinearPerpetual',
        limits: { cost: { min: 5 }, amount: { min: 0.001, max: 1000 } },
        precision: { price: 0.1, amount: 0.001 },
      },
      {
        id: 'TINYUSDT',
        symbol: 'TINY/USDT',
        base: 'TINY',
        quote: 'USDT',
        active: true,
        category: 'linear',
        contractType: 'LinearPerpetual',
        // Min notional 100 > budget 10 -> rejected at Stage 2
        limits: { cost: { min: 100 }, amount: { min: 10, max: 1000 } },
        precision: { price: 0.1, amount: 1 },
      },
      {
        id: 'ETHUSDT',
        symbol: 'ETH/USDT',
        base: 'ETH',
        quote: 'USDT',
        active: true,
        category: 'linear',
        contractType: 'LinearPerpetual',
        limits: { cost: { min: 5 }, amount: { min: 0.01, max: 1000 } },
        precision: { price: 0.1, amount: 0.01 },
      },
    ];

    const now = Date.now();
    const makeBars = (n: number, tfMs: number) =>
      Array.from({ length: n }, (_, i) => {
        const c = 100 + i * 0.5;
        return {
          timestamp: now - (n - i) * tfMs,
          openTime: now - (n - i) * tfMs,
          open: c - 0.1,
          high: c + 0.5,
          low: c - 0.5,
          close: c,
          volume: 10000 + i * 25,
        };
      });

    const scannerProvider = {
      fetchMarkets: vi.fn().mockResolvedValue(markets),
      fetchTickers: vi.fn().mockResolvedValue([
        { symbol: 'BTC/USDT', last: 50000, bid: 49999, ask: 50001, quoteVolume: 50_000_000, high: 51000, low: 49000, timestamp: now },
        { symbol: 'TINY/USDT', last: 1.5, bid: 1.499, ask: 1.501, quoteVolume: 25_000_000, high: 1.6, low: 1.4, timestamp: now },
        { symbol: 'ETH/USDT', last: 3000, bid: 2999, ask: 3001, quoteVolume: 30_000_000, high: 3050, low: 2950, timestamp: now },
      ]),
      fetchCandles: vi.fn().mockImplementation(async (sym: string, tf: string) => {
        // BTC/USDT gets full 60 bars (PASS SCANNER_SIMPLE), ETH/USDT gets < 20 bars on 1h (SKIPPED INSUFFICIENT_BARS)
        if (sym.includes('ETH') && tf === '1h') return makeBars(6, CandleValidator.timeframeToMs('1h'));
        return makeBars(60, CandleValidator.timeframeToMs(tf as ScannerTimeframe));
      }),
    } as unknown as IExchangeProvider & ICandleProvider;

    await runWithTelemetryContext(
      {
        journey: 'JOURNEY_A_DISCOVERY',
        discoveryCycleId: 'disc_test_1',
        environment: 'realnet',
        userId: 'user_1',
        emitter,
      },
      async () => {
        await mockPubData.getTickers('bybit', 'realnet');
        const scanner = new MarketOpportunityScanner(scannerProvider);
        await scanner.scan({ tradeAmountUsdt: 60 });
      }
    );
    await emitter.flush();

    const allEvents: PipelineTelemetryEvent[] = envelopes.flatMap((e) => e.events);
    expect(allEvents.length).toBeGreaterThan(0);

    const cacheEvent = allEvents.find((e) => e.stage === 1 && e.eventType === 'PUBLIC_MARKET_DATA_CACHE');
    expect(cacheEvent).toBeDefined();
    expect(cacheEvent?.journey).toBe('JOURNEY_A_DISCOVERY');
    expect(cacheEvent?.discoveryCycleId).toBe('disc_test_1');

    const eligible = allEvents.find((e) => e.stage === 2 && e.eventType === 'TICKER_ELIGIBLE' && e.symbol === 'BTC/USDT');
    const eligibleEth = allEvents.find((e) => e.stage === 2 && e.eventType === 'TICKER_ELIGIBLE' && e.symbol === 'ETH/USDT');
    const rejected = allEvents.find((e) => e.stage === 2 && e.eventType === 'TICKER_REJECTED' && e.symbol === 'TINY/USDT');
    const summary = allEvents.find((e) => e.stage === 2 && e.eventType === 'STAGE2_FILTER_SUMMARY');
    expect(eligible).toBeDefined();
    expect(eligibleEth).toBeDefined();
    expect(rejected).toBeDefined();
    expect(summary).toBeDefined();

    // Anti-fabrication: skipped Stage 4 snapshot must not carry numeric indicator values
    const skippedTa = allEvents.find((e) => e.stage === 4 && e.status === 'SKIPPED');
    const computedTa = allEvents.find((e) => e.stage === 4 && e.status === 'PASS');
    expect(skippedTa).toBeDefined();
    expect(skippedTa?.symbol).toBe('ETH/USDT');
    expect(skippedTa?.outputSummary?.rsi ?? null).toBeNull();
    expect(skippedTa?.outputSummary?.ema21 ?? null).toBeNull();
    expect(computedTa).toBeDefined();
    expect(computedTa?.symbol).toBe('BTC/USDT');
    expect(computedTa?.outputSummary?.indicatorEngine).toBe('SCANNER_SIMPLE');
  });

  it('emits Journey B alarm, execution milestones, Stage 8 FCM messageId, and Stage 9 client telemetry without secrets', async () => {
    const envelopes: any[] = [];
    const env: any = {
      ENVIRONMENT: 'realnet',
      GLOBAL_TRADING_HALT: 'false',
      ENCRYPTION_KEY: 'test-encryption-key',
      FCM_PROJECT_ID: 'cryptopulse-test',
      FCM_CLIENT_EMAIL: 'fcm@cryptopulse-test.iam.gserviceaccount.com',
      FCM_PRIVATE_KEY: await generateTestPemPrivateKey(),
      DB: createMockD1(),
      TELEMETRY_QUEUE: {
        send: vi.fn().mockImplementation(async (envelope: any) => {
          envelopes.push(envelope);
        }),
      },
    };
    bindTelemetryEnv(env);

    // 1. Mock fetch for Google OAuth + FCM v1 HTTP 200
    globalThis.fetch = vi.fn().mockImplementation(async (url: string) => {
      if (String(url).includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'mock_oauth_token_never_logged', expires_in: 3600 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (String(url).includes('fcm.googleapis.com/v1')) {
        return new Response(JSON.stringify({ name: 'projects/cryptopulse-test/messages/msg_stage8_001' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200 });
    }) as any;

    const approvalExpiresAt = Date.now() + 3600_000;
    const state = createMockDoState({
      isActive: true,
      coinId: 'BTC/USDT',
      monitoredSymbols: ['BTC/USDT'],
      userId: 'user_alpha_1',
      strategy: 'scalper-v2',
      positionSize: 100,
      'lock:alarmGeneration': 2,
      candidateApprovalGeneration: 7,
      approvedCandidateRecord: {
        approvalGeneration: 7,
        userId: 'user_alpha_1',
        budgetUsdt: 100,
        approvedSymbols: ['BTC/USDT', 'BTCUSDT', 'ETH/USDT', 'ETHUSDT'],
        approvalState: 'FINAL_APPROVED',
        exchangeName: 'bybit',
        environment: 'realnet',
        accountFingerprint: 'bybit:testnet',
        orderType: 'ALL',
        approvedAt: Date.now() - 1000,
        expiresAt: approvalExpiresAt,
        symbolMetadataSnapshot: {
          'BTC/USDT': {
            priceAtApproval: 50000,
            qtyStep: 0.001,
            minOrderQty: 0.001,
            minNotional: 5,
            maxOrderQty: 1000,
          },
          'ETH/USDT': {
            priceAtApproval: 3000,
            qtyStep: 0.01,
            minOrderQty: 0.01,
            minNotional: 5,
            maxOrderQty: 1000,
          },
        },
      },
      activeSessionAuthorization: {
        state: 'ACTIVE_SESSION_AUTHORIZED',
        approvalGeneration: 7,
        alarmGeneration: 2,
        userId: 'user_alpha_1',
        budgetUsdt: 100,
        approvedSymbols: ['BTC/USDT', 'BTCUSDT', 'ETH/USDT', 'ETHUSDT'],
        monitoredSymbols: ['BTC/USDT'],
        exchangeName: 'bybit',
        environment: 'realnet',
        accountFingerprint: 'bybit:testnet',
        orderType: 'ALL',
        approvedAt: Date.now() - 1000,
        activatedAt: Date.now() - 1000,
        authorizedAt: Date.now() - 1000,
        symbolMetadataSnapshot: {},
      },
    });

    const bot = new TradingBot(state, env);

    // Read-only monitor state check
    const postMonitorRes = await bot.fetch(new Request('https://do/internal/monitor-state', { method: 'POST' }));
    expect(postMonitorRes.status).toBe(405);
    const getMonitorRes = await bot.fetch(new Request('https://do/internal/monitor-state', { method: 'GET' }));
    expect(getMonitorRes.status).toBe(200);
    const monitorJson = (await getMonitorRes.json()) as any;
    expect(monitorJson.ok).toBe(true);
    expect(monitorJson.readOnly).toBe(true);
    expect(monitorJson.candidateApprovalGeneration).toBe(7);

    // Run autonomous alarm loop (Journey B Stages 1..6)
    await bot.alarm();
    await state.drainWaits();

    // Execute filled trade via /execute-trade (Stages 6 & 7: TradeValidator, FinalDispatchSafetyGate, Fence B, WAL, Ack != Fill)
    const currentGen = Number(state.storageMap.get('lock:alarmGeneration') || 2);
    const existingAlerts = (state.storageMap.get('alerts') as any[]) || [];
    state.storageMap.set('alerts', [
      ...existingAlerts,
      {
        id: 'alert_exec_1',
        symbol: 'BTC/USDT',
        side: 'BUY',
        price: 50000,
        entryPrice: 50000,
        stopLoss: 49000,
        takeProfit: 52000,
        quantity: 0.002,
        positionSize: 100,
        isExecutable: true,
        strategy: 'ScalperV2',
        timeframe: '15m',
        status: 'pending',
        source: 'AUTONOMOUS',
        generation: currentGen,
        approvalGeneration: 7,
        timestamp: new Date().toISOString(),
      },
      {
        id: 'alert_exec_ack_only',
        symbol: 'ETH/USDT',
        side: 'BUY',
        price: 3000,
        entryPrice: 3000,
        stopLoss: 2940,
        takeProfit: 3120,
        quantity: 0.03,
        positionSize: 100,
        isExecutable: true,
        strategy: 'ScalperV2',
        timeframe: '15m',
        status: 'pending',
        source: 'AUTONOMOUS',
        generation: currentGen,
        approvalGeneration: 7,
        timestamp: new Date().toISOString(),
      },
    ]);

    const activeAuthTele = state.storageMap.get('activeSessionAuthorization') as any;
    for (const seededAlert of [
      { id: 'alert_exec_1', symbol: 'BTCUSDT', side: 'BUY', qty: 0.002, price: 50000, sl: 49000, tp: 52000 },
      { id: 'alert_exec_ack_only', symbol: 'ETHUSDT', side: 'BUY', qty: 0.03, price: 3000, sl: 2940, tp: 3120 },
    ]) {
      state.storageMap.set(`executionAuth:${seededAlert.id}`, {
        grantId: `grant-${seededAlert.id}`,
        alertId: seededAlert.id,
        userId: activeAuthTele?.userId || userId,
        alarmGeneration: currentGen,
        approvalGeneration: 7,
        symbol: seededAlert.symbol,
        side: seededAlert.side,
        budgetUsdt: activeAuthTele?.budgetUsdt ?? 100,
        approvedQuantity: seededAlert.qty,
        signalPrice: seededAlert.price,
        stopLoss: seededAlert.sl,
        takeProfit: seededAlert.tp,
        exchangeName: activeAuthTele?.exchangeName || 'bybit',
        environment: activeAuthTele?.environment || 'demo',
        accountFingerprint: activeAuthTele?.accountFingerprint || '',
        issuedAt: Date.now(),
        expiresAt: null,
        status: 'ACTIVE',
        consumedAt: null,
        revokedAt: null,
        revocationReason: null,
      });
    }

    const execFilledRes = await bot.fetch(
      new Request('https://do/execute-trade', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ alertId: 'alert_exec_1', symbol: 'BTC/USDT', side: 'BUY' }),
      })
    );
    expect(execFilledRes.status).toBe(200);
    await state.drainWaits();

    // Test ack-only ('open', filled: 0) emits BYBIT_HTTP_ACK without EXCHANGE_FILL_CONFIRMED
    const mockProvider = await ExchangeManager.getProvider({} as any);
    (mockProvider.createOrder as any).mockResolvedValueOnce({
      id: 'bybit_ord_ack_only',
      clientOrderId: 'cli_ord_ack_only',
      symbol: 'ETH/USDT',
      type: 'market',
      side: 'buy',
      amount: 0.03,
      filled: 0,
      remaining: 0.03,
      price: 3000,
      average: undefined,
      status: 'open',
      stopLoss: 2940,
      takeProfit: 3120,
    });
    const execAckOnlyRes = await bot.fetch(
      new Request('https://do/execute-trade', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ alertId: 'alert_exec_ack_only', symbol: 'ETH/USDT', side: 'BUY' }),
      })
    );
    expect(execAckOnlyRes.status).toBe(200);
    await state.drainWaits();

    // Verify Stage 8 sendTradeNotification & sendTradeFillNotification
    const emitters = createScopedTelemetryEmitter('crypto-pulse-backend', env);
    await runWithTelemetryContext(
      {
        journey: 'JOURNEY_B_AUTONOMOUS',
        cycleId: 'CYC-STAGE8',
        traceId: 'trc_stage8',
        userId: 'user_alpha_1',
        emitter: emitters,
      },
      async () => {
        const alertRes = await sendTradeNotification(env, 'user_alpha_1', 'alert_test_8', {
          symbol: 'BTC/USDT',
          side: 'BUY',
          entryPrice: 50000,
          stopLoss: 49000,
          takeProfit: 52000,
          estimatedPnl: 12.5,
          quantity: 0.002,
          isExecutable: true,
          strategy: 'scalper-v2',
          timeframe: '15m',
        }, undefined, 300);
        expect(alertRes.success).toBe(true);
        expect(alertRes.messageId).toBe('projects/cryptopulse-test/messages/msg_stage8_001');

        await sendTradeFillNotification(env, 'user_alpha_1', {
          alertId: 'alert_test_8',
          orderId: 'bybit_ord_1001',
          symbol: 'BTC/USDT',
          side: 'BUY',
          entryPrice: 50000,
          stopLoss: 49000,
          takeProfit: 52000,
          strategy: 'scalper-v2',
          actionType: 'TRADE_FILLED',
        });

        // ReconciliationEngine Stage 7 span
        await ReconciliationEngine.reconcile(
          {
            fetchOrder: vi.fn().mockResolvedValue({
              id: 'bybit_ord_1001',
              status: 'closed',
              filled: 0.002,
              amount: 0.002,
              average: 50000,
              stopLoss: 49000,
              takeProfit: 52000,
            }),
            fetchPositions: vi.fn().mockResolvedValue([
              { symbol: 'BTC/USDT', side: 'long', contracts: 0.002, stopLoss: 49000, takeProfit: 52000 },
            ]),
            setTradingStop: vi.fn(),
          } as any,
          {
            intentId: 'int_recon_1',
            symbol: 'BTC/USDT',
            side: 'BUY',
            status: 'DISPATCHED',
            actualOrderId: 'bybit_ord_1001',
            dispatchedAt: Date.now() - 5000,
          } as any,
          Date.now(),
          0.1
        );
      }
    );
    await emitters.flush();

    // Stage 9 Android ingestion gateway (enforce JWT sub over forged body userId)
    const app = new Hono<any>();
    app.post('/api/client/telemetry', async (c, next) => {
      c.set('jwtPayload', { sub: 'verified_jwt_user_9' });
      await next();
    }, handleReportClientIncident);

    const stage9Req = new Request('https://api.test/api/client/telemetry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        events: [
          {
            spanId: 'spn_android_1',
            stage: 9,
            userId: 'forged_attacker_id',
            alertId: 'alert_test_8',
            fcmMessageId: 'projects/cryptopulse-test/messages/msg_stage8_001',
            symbol: 'BTC/USDT',
            strategyId: 'scalper-v2',
            timeframe: '15m',
            component: 'FcmService',
            eventType: 'ANDROID_FCM_RECEIVED',
            status: 'PASS',
            message: 'FCM message received on Android',
            outputSummary: {
              eligibilityOutcome: 'ELIGIBLE_OS_UNPROVABLE',
              postNotifyVerified: true,
              renderedFields: { symbol: 'BTC/USDT', strategyId: 'scalper-v2', timeframe: '15m', price: 50000 },
            },
          },
        ],
      }),
    });
    const stage9Res = await app.fetch(stage9Req, env);
    expect(stage9Res.status).toBe(202);
    const stage9Json = (await stage9Res.json()) as any;
    expect(stage9Json.accepted).toBe(1);
    expect(stage9Json.ids).toEqual(['spn_android_1']);

    // Validate oversized / too many events rejection
    const tooManyRes = await app.fetch(
      new Request('https://api.test/api/client/telemetry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ events: new Array(26).fill({ stage: 9, eventType: 'X' }) }),
      }),
      env
    );
    expect(tooManyRes.status).toBe(400);

    const allEvents: PipelineTelemetryEvent[] = envelopes.flatMap((e) => e.events);
    expect(allEvents.some((e) => e.journey === 'JOURNEY_B_AUTONOMOUS' && e.eventType === 'AUTONOMOUS_CYCLE_START')).toBe(true);
    expect(allEvents.some((e) => e.stage === 2 && e.eventType === 'DISCOVERY_HANDOFF_CONSUMED' && e.parentApprovalGeneration === 7)).toBe(true);
    expect(allEvents.some((e) => e.stage === 3 && e.eventType === 'CANDLE_DATASET_READY')).toBe(true);
    expect(allEvents.some((e) => e.stage === 4 && e.eventType === 'TA_COMPUTED' && e.outputSummary?.indicatorEngine === 'CANONICAL')).toBe(true);
    expect(allEvents.some((e) => e.stage === 6 && e.eventType === 'PRE_TA_ELIGIBILITY_GATE')).toBe(true);
    expect(allEvents.some((e) => e.stage === 6 && e.eventType === 'SIGNAL_SHADOW_DIFF')).toBe(true);
    expect(allEvents.some((e) => e.stage === 6 && e.eventType === 'TRADE_VALIDATOR_CHECK')).toBe(true);
    expect(allEvents.some((e) => e.stage === 6 && e.eventType === 'FINAL_DISPATCH_SAFETY_GATE')).toBe(true);
    expect(allEvents.some((e) => e.stage === 6 && e.eventType === 'FENCE_B_DISPATCH_LEASE')).toBe(true);
    expect(allEvents.some((e) => e.stage === 7 && e.eventType === 'ORDER_INTENT_RESERVED')).toBe(true);
    expect(allEvents.some((e) => e.stage === 7 && e.eventType === 'ORDER_SUBMIT_DISPATCHED')).toBe(true);
    expect(allEvents.some((e) => e.stage === 7 && e.eventType === 'BYBIT_HTTP_ACK' && e.alertId === 'alert_exec_1')).toBe(true);
    expect(allEvents.some((e) => e.stage === 7 && e.eventType === 'EXCHANGE_FILL_CONFIRMED' && e.alertId === 'alert_exec_1')).toBe(true);
    expect(allEvents.some((e) => e.stage === 7 && e.eventType === 'POSITION_D1_SYNCED' && e.alertId === 'alert_exec_1')).toBe(true);

    // Ack-only order must emit BYBIT_HTTP_ACK with isAckOnly: true and NO EXCHANGE_FILL_CONFIRMED
    const ackOnlySpan = allEvents.find((e) => e.stage === 7 && e.eventType === 'BYBIT_HTTP_ACK' && e.alertId === 'alert_exec_ack_only');
    expect(ackOnlySpan).toBeDefined();
    expect(ackOnlySpan?.outputSummary?.isAckOnly).toBe(true);
    expect(allEvents.some((e) => e.stage === 7 && e.eventType === 'EXCHANGE_FILL_CONFIRMED' && e.alertId === 'alert_exec_ack_only')).toBe(false);

    const fcmAlertSpan = allEvents.find((e) => e.stage === 8 && e.eventType === 'FCM_ALERT_DISPATCHED');
    const fcmFillSpan = allEvents.find((e) => e.stage === 8 && e.eventType === 'FCM_FILL_DISPATCHED');
    expect(fcmAlertSpan?.fcmMessageId).toBe('projects/cryptopulse-test/messages/msg_stage8_001');
    expect(fcmFillSpan?.outputSummary?.hasPlaceholderPnl3).toBe(false);
    expect(fcmFillSpan?.outputSummary?.hasTimeframe).toBe(fcmFillSpan?.alertId === 'alert_exec_1');

    const stage9Event = allEvents.find((e) => e.stage === 9 && e.spanId === 'spn_android_1');
    expect(stage9Event?.userId).toBe('verified_jwt_user_9');

    // Secret-leak verification across ALL envelopes
    const serializedAll = JSON.stringify(envelopes);
    for (const forbidden of ['test_api_key_redacted', 'enc_secret_redacted', 'mocked_decrypted_secret_never_logged', 'mock_oauth_token_never_logged', fcmTokenOrPrivateCheck()]) {
      expect(serializedAll).not.toContain(forbidden);
    }
    for (const key of FORBIDDEN_TELEMETRY_KEYS) {
      expect(allEvents.every((ev) => !(key in (ev.inputSummary || {})) && !(key in (ev.outputSummary || {})))).toBe(true);
    }
  });

  it('remains strictly fail-open when TELEMETRY_QUEUE.send throws', async () => {
    const failingEnv: any = {
      ENVIRONMENT: 'realnet',
      FCM_SERVER_KEY: 'legacy_test_key',
      DB: createMockD1(),
      TELEMETRY_QUEUE: {
        send: vi.fn().mockRejectedValue(new Error('QUEUE_OUTAGE')),
      },
    };
    const emitter = createScopedTelemetryEmitter('crypto-pulse-backend', failingEnv);
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ success: 1 }), { status: 200 })) as any;

    const dispatch = await runWithTelemetryContext(
      { journey: 'JOURNEY_B_AUTONOMOUS', cycleId: 'cyc_failopen', emitter },
      async () =>
        sendTradeNotification(failingEnv, 'user_failopen', 'alert_failopen', {
          symbol: 'BTC/USDT',
          side: 'BUY',
          entryPrice: 50000,
          stopLoss: 49000,
          takeProfit: 52000,
          quantity: 0.002,
          isExecutable: true,
          strategy: 'scalper-v2',
        })
    );
    await expect(emitter.flush()).resolves.toBeDefined();
    expect(dispatch.success).toBe(true);
  });
});

describe('Phase 2.1 — Full Market Data, Budget Gate & Grafana Telemetry Remediation (Items A–G)', () => {
  beforeEach(() => {
    __resetPublicOpportunityStateForTests();
    PublicMarketDataService.getInstance().clearCaches();
  });

  it('Remediation A & C & G: eliminates all 52 Cache API operations, batches 24 kline requests into 1 DO /klines-batch call, and preserves 49/50 Main Worker subrequest headroom for Grafana OTLP', async () => {
    const cacheMatchSpy = vi.fn();
    const cachePutSpy = vi.fn();
    (globalThis as any).caches = {
      default: {
        match: cacheMatchSpy,
        put: cachePutSpy,
      },
    };

    const makeFreshCandles = (tfMs: number, count = 70) => {
      const now = Date.now();
      const base = now - count * tfMs;
      return Array.from({ length: count }, (_, i) => ({
        timestamp: base + i * tfMs,
        openTime: base + i * tfMs,
        closeTime: base + (i + 1) * tfMs,
        open: 100 + i * 0.5,
        high: 101 + i * 0.5,
        low: 99 + i * 0.5,
        close: 100.25 + i * 0.5,
        volume: 5000 + i * 20,
      }));
    };

    const eightSymbols = ['BTC', 'ETH', 'SOL', 'XRP', 'ADA', 'DOGE', 'AVAX', 'LINK'];
    const mockMarkets = eightSymbols.map((base, idx) => ({
      id: `${base}USDT`,
      symbol: `${base}/USDT`,
      base,
      quote: 'USDT',
      active: true,
      category: 'linear',
      contractType: 'LinearPerpetual',
      precision: { price: 0.01, amount: 0.01 },
      limits: { amount: { min: 0.01, max: 100000 }, cost: { min: 5 } },
    }));
    const mockTickers = eightSymbols.map((base, idx) => ({
      symbol: `${base}/USDT`,
      pairName: `${base}/USDT`,
      last: 50 + idx * 10,
      price: 50 + idx * 10,
      bid: (50 + idx * 10) * 0.9999,
      ask: (50 + idx * 10) * 1.0001,
      high: (50 + idx * 10) * 1.03,
      low: (50 + idx * 10) * 0.97,
      volume: 100_000,
      quoteVolume: 20_000_000 - idx * 500_000,
      percentage: 2.5,
      timestamp: Date.now(),
    }));

    const coordinatorCalls: string[] = [];
    const coordinatorStorageMap = new Map<string, any>();
    const coordinatorState: any = {
      id: { toString: () => 'coord-do-1' },
      storage: {
        get: vi.fn((k: string) => Promise.resolve(coordinatorStorageMap.get(k))),
        put: vi.fn((k: string, v: any) => {
          coordinatorStorageMap.set(k, v);
          return Promise.resolve();
        }),
      },
      waitUntil: vi.fn(),
    };

    let coordinatorOtlpCalls = 0;
    const coordinatorEnv: any = {
      ENVIRONMENT: 'demo',
      STAGING_ISOLATION_MODE: 'demo',
      TELEMETRY_SINK_MODE: 'grafana',
      GRAFANA_OTLP_ENDPOINT: 'https://otlp-gateway-prod-ap-south-1.grafana.net/otlp',
      GRAFANA_INSTANCE_ID: '1543541',
      GRAFANA_API_TOKEN: 'glc_test_token',
    };
    const coordinator = new PublicMarketDataCoordinator(coordinatorState, coordinatorEnv);

    vi.spyOn(ExchangeManager, 'getProvider').mockResolvedValue({
      fetchMarkets: vi.fn().mockResolvedValue(mockMarkets),
      fetchTickers: vi.fn().mockResolvedValue(mockTickers),
      fetchKlines: vi.fn().mockImplementation(async (_sym: string, tf: string) => {
        const tfMs = tf === '1h' ? 3_600_000 : tf === '15m' ? 900_000 : 300_000;
        return makeFreshCandles(tfMs, 70);
      }),
      fetchCandles: vi.fn().mockImplementation(async (_sym: string, tf: string) => {
        const tfMs = tf === '1h' ? 3_600_000 : tf === '15m' ? 900_000 : 300_000;
        return makeFreshCandles(tfMs, 70);
      }),
    } as any);

    const mainWorkerOtlpPayloads: Array<{ url: string; contentType: string; byteLength: number }> = [];
    globalThis.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('grafana.net/otlp')) {
        const headers = new Headers(init?.headers);
        const body = init?.body;
        const byteLength =
          body instanceof Uint8Array
            ? body.byteLength
            : typeof body === 'string'
              ? body.length
              : 0;
        mainWorkerOtlpPayloads.push({
          url,
          contentType: headers.get('content-type') || '',
          byteLength,
        });
        coordinatorOtlpCalls++;
        return new Response('', { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }) as any;

    const botCalls: string[] = [];
    let currentGen = 0;
    const mockEnv: any = {
      ENVIRONMENT: 'demo',
      STAGING_ISOLATION_MODE: 'demo',
      TELEMETRY_SINK_MODE: 'grafana',
      ENCRYPTION_KEY: 'test-enc-key-32-bytes-long-000000',
      GRAFANA_OTLP_ENDPOINT: 'https://otlp-gateway-prod-ap-south-1.grafana.net/otlp',
      GRAFANA_INSTANCE_ID: '1543541',
      GRAFANA_API_TOKEN: 'glc_test_token',
      DB: {
        prepare: vi.fn().mockReturnValue({
          bind: vi.fn().mockReturnValue({
            first: vi.fn().mockResolvedValue({
              exchange_name: 'bybit',
              exchange_environment: 'demo',
              exchange_region: 'india',
              exchange_api_key_encrypted: 'enc_key',
            }),
          }),
        }),
      },
      PUBLIC_MARKET_COORDINATOR: {
        idFromName: vi.fn().mockReturnValue('coord-id'),
        get: vi.fn().mockReturnValue({
          fetch: vi.fn().mockImplementation(async (req: Request) => {
            coordinatorCalls.push(new URL(req.url).pathname);
            return coordinator.fetch(req);
          }),
        }),
      },
      TRADING_BOTS: {
        idFromName: vi.fn().mockReturnValue('bot-id'),
        get: vi.fn().mockReturnValue({
          fetch: vi.fn().mockImplementation(async (req: Request) => {
            const path = new URL(req.url).pathname;
            botCalls.push(path);
            if (path === '/reserve-candidate-generation') {
              currentGen += 1;
              return new Response(JSON.stringify({ success: true, generation: currentGen }), { status: 200 });
            }
            return new Response(JSON.stringify({ success: true, generation: currentGen }), { status: 200 });
          }),
        }),
      },
    };

    const emitter = createScopedTelemetryEmitter('crypto-pulse-backend', mockEnv);
    let statusCode = 200;
    const ctx: any = {
      get: vi.fn().mockImplementation((k: string) => (k === 'jwtPayload' ? { sub: 'user-remediation-1' } : undefined)),
      env: mockEnv,
      status: vi.fn((code: number) => {
        statusCode = code;
      }),
      header: vi.fn(),
      json: vi.fn((body: any) => body),
      req: {
        query: vi.fn((k: string) => (k === 'budget' ? '100' : k === 'orderType' ? 'MARKET' : undefined)),
      },
    };

    let flushResult: any = null;
    const candidates = await runWithTelemetryContext(
      { emitter, traceId: 'a5d7236dddcdf8c4a5d7236dddcdf8c4', environment: 'demo' },
      async () => {
        const res = await handleGetPersonalizedMarketCandidates(ctx);
        flushResult = await emitter.flushSingleFlight();
        return res as unknown as any[];
      }
    );

    expect(statusCode).toBe(200);
    expect(Array.isArray(candidates)).toBe(true);
    expect(candidates.length).toBe(8);

    // 1. ZERO Cache API calls (down from 52)
    expect(cacheMatchSpy).toHaveBeenCalledTimes(0);
    expect(cachePutSpy).toHaveBeenCalledTimes(0);

    // 2. Coordinator DO calls: exactly 3 (/markets, /tickers, /klines-batch) instead of 26 (/markets, /tickers, 24x /klines)
    expect(coordinatorCalls).toEqual(['/markets', '/tickers', '/klines-batch']);
    expect(botCalls).toEqual([
      '/reserve-candidate-generation',
      '/discovery-approved-candidates',
      '/commit-final-approved-candidates',
    ]);

    // 3. Grafana OTLP delivery succeeded with full subrequest headroom (1 protobuf OTLP POST from Main Worker)
    expect(mainWorkerOtlpPayloads.length).toBeGreaterThanOrEqual(1);
    expect(mainWorkerOtlpPayloads[0].byteLength).toBeGreaterThan(0);
    expect(flushResult?.deliveredEvents).toBeGreaterThan(0);
    expect(flushResult?.failedEvents).toBe(0);
    expect(flushResult?.deliveryStatus).toBe('DELIVERED');
  });

  it('Remediation B: ExecutionEligibilityGate mints non-spoofable WeakMap eligibility proofs, rejects forged objects, and revalidates live price drift across all market endpoints', async () => {
    // 1. Forged object with isExecutable: true must NOT pass isTrustedEligibilityProof
    const forgedProof = {
      isExecutable: true,
      rejectionReason: null,
      maxAllowedQuantity: 1,
      minRequiredNotional: 10,
      calculatedQuantity: 1,
      roundedQuantity: 1,
      resultingNotional: 100,
      wasClampedToMax: false,
    };
    expect(ExecutionEligibilityGate.isTrustedEligibilityProof(forgedProof)).toBe(false);

    // 2. Genuine evaluation mints a trusted proof
    const genuineProof = ExecutionEligibilityGate.evaluate({
      tradeAmountUsdt: 25,
      currentPrice: 100,
      qtyStep: 0.1,
      minOrderQty: 0.2,
      minNotional: 5,
    });
    expect(genuineProof.isExecutable).toBe(true);
    expect(ExecutionEligibilityGate.isTrustedEligibilityProof(genuineProof)).toBe(true);

    // 3. Revalidation when price jumps from 100 -> 200 (0.2 minOrderQty * 200 = 40 USDT > 25 USDT budget) fails closed!
    const driftedCheck = ExecutionEligibilityGate.verifyOrRevalidate(genuineProof, {
      tradeAmountUsdt: 25,
      currentPrice: 200,
      qtyStep: 0.1,
      minOrderQty: 0.2,
      minNotional: 5,
    });
    expect(driftedCheck.isExecutable).toBe(false);
    expect(driftedCheck.rejectionReason).toContain('minOrderQty');

    // 4. Verify /api/market/klines rejects unsupported timeframe (400 INVALID_TIMEFRAME), unapproved symbol (403 SYMBOL_NOT_APPROVED), and price-drifted ineligible symbol (403 SYMBOL_INELIGIBLE_AT_CURRENT_PRICE) with 0 kline fetches
    const fetchKlinesSpy = vi.fn().mockResolvedValue([]);
    vi.spyOn(ExchangeManager, 'getProvider').mockResolvedValue({
      fetchKlines: fetchKlinesSpy,
      fetchTicker: vi.fn().mockResolvedValue({ symbol: 'BTC/USDT', last: 90000, price: 90000 }),
    } as any);

    const makeKlinesCtx = (query: Record<string, string>, verifyPayload: any) => {
      let status = 200;
      return {
        get: vi.fn().mockReturnValue({ sub: 'u-klines' }),
        env: {
          DB: {
            prepare: vi.fn().mockReturnValue({
              bind: vi.fn().mockReturnValue({
                first: vi.fn().mockResolvedValue({
                  exchange_name: 'bybit',
                  exchange_environment: 'demo',
                  exchange_region: 'india',
                }),
              }),
            }),
          },
          TRADING_BOTS: {
            idFromName: vi.fn().mockReturnValue('bot-id'),
            get: vi.fn().mockReturnValue({
              fetch: vi.fn().mockImplementation(() =>
                Promise.resolve(new Response(JSON.stringify(verifyPayload), { status: 200 }))
              ),
            }),
          },
        },
        status: vi.fn((c: number) => {
          status = c;
        }),
        json: vi.fn((b: any) => ({ __status: status, ...b })),
        req: {
          query: vi.fn((k: string) => query[k]),
        },
      } as any;
    };

    // Unsupported timeframe -> 400 INVALID_TIMEFRAME, 0 kline calls
    const badTfRes: any = await handleGetKlines(
      makeKlinesCtx({ symbol: 'BTC/USDT', interval: '2h' }, { valid: true })
    );
    expect(badTfRes.__status).toBe(400);
    expect(badTfRes.code).toBe('INVALID_TIMEFRAME');
    expect(fetchKlinesSpy).not.toHaveBeenCalled();

    // Unapproved symbol -> 403 SYMBOL_NOT_APPROVED, 0 kline calls
    const unapprovedRes: any = await handleGetKlines(
      makeKlinesCtx({ symbol: 'BTC/USDT', interval: '1h' }, { valid: false, reason: 'SYMBOL_NOT_APPROVED' })
    );
    expect(unapprovedRes.__status).toBe(403);
    expect(unapprovedRes.code).toBe('SYMBOL_NOT_APPROVED');
    expect(fetchKlinesSpy).not.toHaveBeenCalled();

    // Approved at lower price, but live price 90,000 makes minOrderQty 0.001 (= 90 USDT) exceed 50 USDT budget -> 403 SYMBOL_INELIGIBLE_AT_CURRENT_PRICE, 0 kline calls
    const driftedKlinesRes: any = await handleGetKlines(
      makeKlinesCtx(
        { symbol: 'BTC/USDT', interval: '1h' },
        {
          valid: true,
          budgetUsdt: 50,
          orderType: 'MARKET',
          symbolMetadata: {
            priceAtApproval: 45000,
            qtyStep: 0.001,
            minOrderQty: 0.001,
            minNotional: 5,
          },
        }
      )
    );
    expect(driftedKlinesRes.__status).toBe(403);
    expect(driftedKlinesRes.code).toBe('SYMBOL_INELIGIBLE_AT_CURRENT_PRICE');
    expect(fetchKlinesSpy).not.toHaveBeenCalled();

    // 5. Verify /api/market/opportunities with explicit budget filters out unaffordable symbols BEFORE fetching candles
    const fetchCandlesOppSpy = vi.fn().mockImplementation(async () => {
      const now = Date.now();
      return Array.from({ length: 65 }, (_, i) => ({
        timestamp: now - (65 - i) * 300_000,
        open: 10 + i * 0.1,
        high: 11 + i * 0.1,
        low: 9 + i * 0.1,
        close: 10.5 + i * 0.1,
        volume: 10000,
      }));
    });
    vi.spyOn(ExchangeManager, 'getProvider').mockResolvedValue({
      fetchMarkets: vi.fn().mockResolvedValue([
        {
          id: 'BTCUSDT',
          symbol: 'BTC/USDT',
          quote: 'USDT',
          active: true,
          category: 'linear',
          contractType: 'LinearPerpetual',
          precision: { price: 0.1, amount: 0.01 },
          limits: { amount: { min: 0.01, max: 1000 }, cost: { min: 500 } }, // min 600 USDT at 60,000
        },
        {
          id: 'SOLUSDT',
          symbol: 'SOL/USDT',
          quote: 'USDT',
          active: true,
          category: 'linear',
          contractType: 'LinearPerpetual',
          precision: { price: 0.01, amount: 0.1 },
          limits: { amount: { min: 0.1, max: 10000 }, cost: { min: 5 } }, // min 15 USDT at 150
        },
      ]),
      fetchTickers: vi.fn().mockResolvedValue([
        { symbol: 'BTC/USDT', last: 60000, bid: 59995, ask: 60005, quoteVolume: 50_000_000, high: 61500, low: 58500 },
        { symbol: 'SOL/USDT', last: 150, bid: 149.98, ask: 150.02, quoteVolume: 25_000_000, high: 155, low: 145 },
      ]),
      fetchCandles: fetchCandlesOppSpy,
    } as any);

    let oppStatus = 200;
    const oppRes: any = await handleGetMarketOpportunities({
      get: vi.fn().mockReturnValue({ sub: 'u-opp-budget' }),
      env: {
        DB: {
          prepare: vi.fn().mockReturnValue({
            bind: vi.fn().mockReturnValue({
              first: vi.fn().mockResolvedValue({
                exchange_name: 'bybit',
                exchange_environment: 'demo',
                exchange_region: 'india',
              }),
            }),
          }),
        },
      },
      status: vi.fn((c: number) => {
        oppStatus = c;
      }),
      json: vi.fn((b: any) => ({ __status: oppStatus, ...b })),
      req: {
        query: vi.fn((k: string) => (k === 'budget' ? '25' : undefined)),
      },
    } as any);

    expect(oppRes.__status).toBe(200);
    expect(oppRes.opportunities.map((o: any) => o.symbol)).toEqual(['SOL/USDT']);
    // Only SOL/USDT (3 timeframes: 1h, 15m, 5m) fetched candles; BTC/USDT fetched 0 candles!
    expect(fetchCandlesOppSpy).toHaveBeenCalledTimes(3);
    expect(fetchCandlesOppSpy.mock.calls.every((call: any[]) => call[0] === 'SOL/USDT')).toBe(true);
  });

  it('Remediation C: handles partial upstream failures and incomplete bar counts in /klines-batch without caching degraded series', async () => {
    const now = Date.now();
    const makeBars = (count: number, tfMs: number) =>
      Array.from({ length: count }, (_, i) => ({
        timestamp: now - (count - i) * tfMs,
        openTime: now - (count - i) * tfMs,
        closeTime: now - (count - i - 1) * tfMs,
        open: 100 + i,
        high: 102 + i,
        low: 99 + i,
        close: 101 + i,
        volume: 1000,
      }));

    const batchProvider = {
      canBatch: () => true,
      fetchKlinesBatch: vi.fn().mockResolvedValue({
        'SOL/USDT:1h': { ok: true, data: makeBars(70, 3_600_000) },
        'SOL/USDT:15m': { ok: false, error: 'Upstream 503 timeout on 15m' },
        'SOL/USDT:5m': { ok: true, data: makeBars(5, 300_000) }, // Incomplete (< 20 minRequiredBars)
      }),
      fetchCandles: vi.fn().mockResolvedValue([]),
    };

    const store = new MultiTimeframeCandleStore(batchProvider as any, 70);
    await store.prefetchBatch(['SOL/USDT'], ['1h', '15m', '5m'], 20);

    expect(batchProvider.fetchKlinesBatch).toHaveBeenCalledTimes(1);
    // 1h succeeded with 70 bars -> cached fresh & non-degraded in store
    const cached1h = await store.getSeries('SOL/USDT', '1h');
    expect(cached1h.isDegraded).toBe(false);
    expect(cached1h.candles.length).toBe(70);
    expect(batchProvider.fetchCandles).toHaveBeenCalledTimes(0);

    // 15m failed and 5m had only 5 bars (< 20) -> explicitly marked degraded with 0 candles (never returned as valid complete data)
    const degraded15m = await store.getSeries('SOL/USDT', '15m');
    expect(degraded15m.isDegraded).toBe(true);
    expect(degraded15m.candles).toHaveLength(0);
    expect(degraded15m.degradationReason).toContain('Upstream 503 timeout');

    const degraded5m = await store.getSeries('SOL/USDT', '5m');
    expect(degraded5m.isDegraded).toBe(true);
    expect(degraded5m.candles).toHaveLength(0);
    expect(degraded5m.degradationReason).toContain('Incomplete candle series');
  });

  it('Remediation D: eliminates duplicate ticker call in POST /api/market/technical-analysis and caches instrument metadata for 5 minutes in TradingBot.alarm()', async () => {
    const now = Date.now();
    const make205Candles = (tfMs = 300_000) =>
      Array.from({ length: 205 }, (_, i) => ({
        timestamp: now - (205 - i) * tfMs,
        openTime: now - (205 - i) * tfMs,
        closeTime: now - (205 - i - 1) * tfMs,
        open: 150 + i * 0.1,
        high: 151 + i * 0.1,
        low: 149 + i * 0.1,
        close: 150.5 + i * 0.1,
        volume: 5000,
      }));

    const fetchTickerSpy = vi.fn().mockResolvedValue({
      symbol: 'SOL/USDT',
      last: { toNumber: () => 150, valueOf: () => 150 },
      price: 150,
      bid: { toNumber: () => 149.95 },
      ask: { toNumber: () => 150.05 },
      high: { toNumber: () => 155 },
      low: { toNumber: () => 145 },
      volume: { toNumber: () => 100000 },
      quoteVolume: { toNumber: () => 15000000 },
      timestamp: now,
    });
    const fetchKlinesSpy = vi.fn().mockImplementation(async (_sym: string, tf: string) => {
      const tfMs = tf === '4h' ? 14_400_000 : tf === '1h' ? 3_600_000 : tf === '15m' ? 900_000 : 300_000;
      return make205Candles(tfMs);
    });
    const fetchMarketSpy = vi.fn().mockResolvedValue({
      id: 'SOLUSDT',
      symbol: 'SOL/USDT',
      active: true,
      precision: { price: 0.01, amount: 0.1 },
      limits: { amount: { min: 0.1, max: 100000 }, cost: { min: 5 }, price: { min: 0.01 } },
    });

    vi.spyOn(ExchangeManager, 'getProvider').mockResolvedValue({
      fetchTicker: fetchTickerSpy,
      fetchKlines: fetchKlinesSpy,
      fetchCandles: fetchKlinesSpy,
      fetchMarket: fetchMarketSpy,
      fetchBalance: vi.fn().mockResolvedValue([{ currency: 'USDT', free: { toNumber: () => 500 }, used: { toNumber: () => 0 }, total: { toNumber: () => 500 } }]),
      fetchPositions: vi.fn().mockResolvedValue([]),
    } as any);

    // 1. Technical Analysis endpoint: fetches ticker ONCE via AdapterCandleProvider and reuses it in MarketDataEngine.getSnapshot()
    let taStatus = 200;
    const taCtx: any = {
      get: vi.fn().mockReturnValue({ sub: 'u-ta-dedup' }),
      env: {
        ENCRYPTION_KEY: 'test-enc-key',
        DB: {
          prepare: vi.fn().mockReturnValue({
            bind: vi.fn().mockReturnValue({
              first: vi.fn().mockResolvedValue({
                exchange_name: 'bybit',
                exchange_environment: 'demo',
                exchange_region: 'india',
                exchange_api_key: 'k',
                exchange_api_secret_encrypted: 's',
              }),
            }),
          }),
        },
        TRADING_BOTS: {
          idFromName: vi.fn().mockReturnValue('bot-ta'),
          get: vi.fn().mockReturnValue({
            fetch: vi.fn().mockImplementation(async (req: Request) => {
              const p = new URL(req.url).pathname;
              if (p === '/analysis-status') {
                return new Response(JSON.stringify({ isActive: false }), { status: 200 });
              }
              return new Response(
                JSON.stringify({
                  valid: true,
                  generation: 1,
                  budgetUsdt: 100,
                  orderType: 'MARKET',
                  symbolMetadata: {
                    priceAtApproval: 150,
                    qtyStep: 0.1,
                    minOrderQty: 0.1,
                    minNotional: 5,
                  },
                }),
                { status: 200 }
              );
            }),
          }),
        },
      },
      status: vi.fn((c: number) => {
        taStatus = c;
      }),
      json: vi.fn((b: any) => b),
      req: {
        query: vi.fn().mockReturnValue(undefined),
        json: vi.fn().mockResolvedValue({ symbol: 'SOL/USDT', strategy: 'ScalperV2' }),
      },
    };

    await handleGetTechnicalAnalysis(taCtx);
    expect(taStatus).toBe(200);
    // Exactly 1 ticker fetch (down from 2!)
    expect(fetchTickerSpy).toHaveBeenCalledTimes(1);

    // 2. TradingBot.alarm() reuses 5-minute marketMetadataCache across back-to-back 15s cycles and invalidates on /reload-credentials
    const storageMap = new Map<string, any>([
      ['isActive', true],
      ['userId', 'u-bot-meta'],
      ['strategy', 'ScalperV2'],
      ['coinId', 'SOL/USDT'],
      ['monitoredSymbols', ['SOL/USDT']],
      ['positionSize', 100],
      ['lock:alarmGeneration', 1],
      ['candidateApprovalGeneration', 1],
      [
        'approvedCandidateRecord',
        {
          approvalGeneration: 1,
          userId: 'u-bot-meta',
          budgetUsdt: 100,
          approvedSymbols: ['SOL', 'SOLUSDT', 'SOL/USDT'],
          approvalState: 'FINAL_APPROVED',
          exchangeName: 'bybit',
          environment: 'demo',
          accountFingerprint: 'legacy_fp',
          orderType: 'MARKET',
          approvedAt: Date.now(),
          expiresAt: Date.now() + 600_000,
        },
      ],
      [
        'activeSessionAuthorization',
        {
          state: 'ACTIVE_SESSION_AUTHORIZED',
          approvalGeneration: 1,
          alarmGeneration: 1,
          userId: 'u-bot-meta',
          budgetUsdt: 100,
          approvedSymbols: ['SOL', 'SOLUSDT', 'SOL/USDT'],
          monitoredSymbols: ['SOL/USDT'],
          exchangeName: 'bybit',
          environment: 'demo',
          accountFingerprint: 'legacy_fp',
          orderType: 'MARKET',
          approvedAt: Date.now(),
          activatedAt: Date.now(),
          authorizedAt: Date.now(),
          symbolMetadataSnapshot: {},
        },
      ],
    ]);
    const botState: any = {
      id: { toString: () => 'bot-meta-1' },
      storage: {
        get: vi.fn((k: string | string[]) => {
          if (Array.isArray(k)) {
            const m = new Map();
            for (const key of k) {
              if (storageMap.has(key)) m.set(key, storageMap.get(key));
            }
            return Promise.resolve(m);
          }
          return Promise.resolve(storageMap.get(k));
        }),
        put: vi.fn((k: string, v: any) => {
          storageMap.set(k, v);
          return Promise.resolve();
        }),
        delete: vi.fn((k: string) => {
          storageMap.delete(k);
          return Promise.resolve();
        }),
        list: vi.fn().mockResolvedValue(new Map()),
        setAlarm: vi.fn().mockResolvedValue(undefined),
        transaction: vi.fn(async (cb: any) => cb(botState.storage)),
      },
      blockConcurrencyWhile: vi.fn(async (fn: any) => fn()),
      waitUntil: vi.fn(),
    };
    const botEnv: any = {
      ENVIRONMENT: 'demo',
      STAGING_ISOLATION_MODE: 'demo',
      ENCRYPTION_KEY: 'test-enc-key',
      DB: {
        prepare: vi.fn().mockReturnValue({
          bind: vi.fn().mockReturnValue({
            first: vi.fn().mockResolvedValue({
              exchange_name: 'bybit',
              exchange_environment: 'demo',
              exchange_region: 'india',
              exchange_connection_status: 'CONNECTED',
              exchange_api_key: 'k',
              exchange_api_secret_iv: 'iv',
              exchange_api_secret_encrypted: 'sec',
            }),
            all: vi.fn().mockResolvedValue({ results: [] }),
            run: vi.fn().mockResolvedValue({}),
          }),
        }),
      },
    };

    const bot = new TradingBot(botState, botEnv);
    await bot.alarm();
    expect(fetchMarketSpy).toHaveBeenCalledTimes(1);

    // Second alarm cycle within 5-minute TTL reuses cached instrument metadata -> still 1 call!
    await bot.alarm();
    expect(fetchMarketSpy).toHaveBeenCalledTimes(1);

    // Invalidating credentials cache clears marketMetadataCache -> next alarm fetches fresh metadata
    bot.invalidateCredentialsCache();
    await bot.alarm();
    expect(fetchMarketSpy).toHaveBeenCalledTimes(2);
  });

  it('Remediation E & F: preserves diagnostic payloads, fixes MonitoringService 20-column SQL bind, deduplicates errors via WeakSet, and scrubs secrets', async () => {
    // 1. BackendDiagnosticSink allowlist preserves diagnostic payloads for newly added events
    const sink = new BackendDiagnosticSink();
    const sanitizedPosMode = sink.filterAndSanitizePayload('POSITION_MODE_UNVERIFIED', {
      reason: 'One-Way Mode not confirmed',
      message: 'Bybit position mode check failed',
      symbol: 'BTC/USDT',
      apiKey: 'MUST_BE_STRIPPED',
    });
    expect(sanitizedPosMode).toEqual({
      reason: 'One-Way Mode not confirmed',
      message: 'Bybit position mode check failed',
      symbol: 'BTC/USDT',
    });

    const sanitizedEmergency = sink.filterAndSanitizePayload(
      'EMERGENCY_CLOSE_ESCALATED_MANUAL_INTERVENTION_REQUIRED',
      {
        closeIntentId: 'ci_1',
        positionId: 'pos_1',
        attemptCount: 5,
        reason: 'Max retries exceeded',
        secret: 'MUST_BE_STRIPPED',
      }
    );
    expect(sanitizedEmergency).toEqual({
      closeIntentId: 'ci_1',
      positionId: 'pos_1',
      attemptCount: 5,
      reason: 'Max retries exceeded',
    });

    // 2. MonitoringService.recordIncident SQL placeholder count matches 18 bound values + 2 SQL literals = 20 columns
    let capturedSql = '';
    let capturedBinds: any[] = [];
    const mockD1: any = {
      prepare: vi.fn((sql: string) => {
        if (sql.includes('INSERT INTO system_incidents')) {
          capturedSql = sql;
        }
        return {
          bind: vi.fn((...args: any[]) => {
            if (sql.includes('INSERT INTO system_incidents')) {
              capturedBinds = args;
            }
            return {
              first: vi.fn().mockResolvedValue(null),
              run: vi.fn().mockResolvedValue({ success: true }),
            };
          }),
        };
      }),
    };

    const mon = MonitoringService.getInstance();
    await mon.recordEvent(
      {
        severity: 'ERROR',
        source: 'BACKEND',
        component: 'BybitAdapter',
        eventType: `BYBIT_HTTP_ERROR_${Date.now()}`,
        errorCode: 'BYBIT_HTTP_ERROR',
        message: 'Bybit returned HTTP 502',
      },
      { db: mockD1 }
    );
    expect(capturedSql).toContain('INSERT INTO system_incidents');
    const placeholderCount = (capturedSql.match(/\?/g) || []).length;
    expect(placeholderCount).toBe(18);
    expect(capturedBinds.length).toBe(18);

    // 3. emitBackendErrorSpan deduplicates via WeakSet across nested boundaries, ignores expected business rejections, and scrubs secrets
    const capturedEvents: PipelineTelemetryEvent[] = [];
    const mockEnv: any = {
      ENVIRONMENT: 'demo',
      STAGING_ISOLATION_MODE: 'demo',
      INTERNAL_INGEST_SECRET: 'test-ingest-secret',
      MONITOR_INGEST_SERVICE: {
        fetch: vi.fn().mockImplementation(async (_input: any, init?: RequestInit) => {
          const parsed = init?.body ? JSON.parse(String(init.body)) : { events: [] };
          capturedEvents.push(...(parsed.events || []));
          return new Response(JSON.stringify({ ok: true }), { status: 202 });
        }),
      },
    };
    const emitter = createScopedTelemetryEmitter('crypto-pulse-backend', mockEnv);

    await runWithTelemetryContext({ emitter, traceId: '11112222333344445555666677778888' }, async () => {
      // Expected business/safety rejection -> must NOT emit error span
      const expectedErr: any = new Error('Symbol rejected by budget gate');
      expectedErr.code = 'SYMBOL_NOT_APPROVED';
      expect(isExpectedBusinessOrSafetyRejection(expectedErr)).toBe(true);
      const ignoredSpan = emitBackendErrorSpan(expectedErr, {
        component: 'handleGetTechnicalAnalysis',
        sourceFile: 'backend/src/handlers/exchange.ts',
      });
      expect(ignoredSpan).toBeNull();

      // Operational error with embedded secrets -> emitted ONCE even when caught at 3 nested boundaries
      const secretErr = new Error(
        'Bybit failure api_key=AKIA_SECRET_999 api_secret=SUPER_SECRET_HEX Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig'
      );
      (secretErr as any).code = 'BYBIT_NETWORK_ERROR';

      const firstSpan = emitBackendErrorSpan(secretErr, {
        component: 'BybitAdapter',
        sourceFile: 'backend/src/infrastructure/exchange/adapters/BybitAdapter.ts',
        eventType: 'BYBIT_NETWORK_ERROR',
      });
      expect(firstSpan).not.toBeNull();
      expect(isErrorAlreadyReported(secretErr)).toBe(true);

      // Re-caught in PublicMarketDataService and app.onError -> deduplicated (returns null)
      const secondSpan = emitBackendErrorSpan({
        error: secretErr,
        component: 'PublicMarketDataService',
        sourceFile: 'backend/src/infrastructure/market-data/PublicMarketDataService.ts',
      });
      const thirdSpan = emitBackendErrorSpan({
        error: secretErr,
        component: 'app.onError',
        sourceFile: 'backend/src/index.ts',
      });
      expect(secondSpan).toBeNull();
      expect(thirdSpan).toBeNull();

      await emitter.flush();
    });

    const errorEvents = capturedEvents.filter((e) => e.eventType !== 'TELEMETRY_SELF_DIAGNOSTIC');
    expect(errorEvents).toHaveLength(1);
    expect(errorEvents[0].eventType).toBe('BYBIT_NETWORK_ERROR');
    const serializedSpan = JSON.stringify(errorEvents[0]);
    expect(serializedSpan).not.toContain('AKIA_SECRET_999');
    expect(serializedSpan).not.toContain('SUPER_SECRET_HEX');
    expect(serializedSpan).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(serializedSpan).toContain('[REDACTED]');
  });

  it('Remediation E & F (Bridge & Engine Coverage): preserves ERROR/CRITICAL severities and TIER_1 in TradingBot diagnostic bridge and instruments ExchangeOrchestrator & MarketDataEngine failures', async () => {
    const capturedEvents: PipelineTelemetryEvent[] = [];
    const mockEnv: any = {
      ENVIRONMENT: 'demo',
      STAGING_ISOLATION_MODE: 'demo',
      INTERNAL_INGEST_SECRET: 'test-ingest-secret',
      MONITOR_INGEST_SERVICE: {
        fetch: vi.fn().mockImplementation(async (_input: any, init?: RequestInit) => {
          const parsed = init?.body ? JSON.parse(String(init.body)) : { events: [] };
          capturedEvents.push(...(parsed.events || []));
          return new Response(JSON.stringify({ ok: true }), { status: 202 });
        }),
      },
      DB: createMockD1(),
    };

    const botState = createMockDoState();
    const bot = new TradingBot(botState, mockEnv);
    const emitter = createScopedTelemetryEmitter('trading-bot-do', mockEnv);

    await runWithTelemetryContext({ emitter, traceId: 'aaaa1111bbbb2222cccc3333dddd4444' }, async () => {
      // 1. SAFETY ERROR -> preserved as severity ERROR + TIER_1
      (bot as any).bridgeDiagnosticSinkToPipelineTelemetry({
        category: 'SAFETY',
        eventName: 'PROTECTION_ERROR',
        severity: 'ERROR',
        userId: 'u-bridge',
        symbol: 'BTC/USDT',
        payload: { passed: false, gate: 'SL_TP_ATTACH_FAILED', message: 'Failed to attach stop-loss' },
      });

      // 2. EXCHANGE POSITION_MODE_UNVERIFIED -> TIER_1 ERROR
      (bot as any).bridgeDiagnosticSinkToPipelineTelemetry({
        category: 'EXCHANGE',
        eventName: 'POSITION_MODE_UNVERIFIED',
        severity: 'ERROR',
        userId: 'u-bridge',
        symbol: 'BTC/USDT',
        payload: { reason: 'Hedge mode detected' },
      });

      // 3. STRATEGY_EVALUATION error -> STRATEGY_EVALUATION_ERROR TIER_1 ERROR
      (bot as any).bridgeDiagnosticSinkToPipelineTelemetry({
        category: 'STRATEGY',
        eventName: 'STRATEGY_EVALUATION',
        severity: 'ERROR',
        userId: 'u-bridge',
        symbol: 'ETH/USDT',
        strategyId: 'ScalperV2',
        payload: { errorCode: 'STRATEGY_EVAL_EXCEPTION' },
      });

      // 4. MARKET_REGIME_INFO & CYCLE_HEARTBEAT -> TIER_2 INFO
      (bot as any).bridgeDiagnosticSinkToPipelineTelemetry({
        category: 'STRATEGY',
        eventName: 'MARKET_REGIME_INFO',
        severity: 'INFO',
        userId: 'u-bridge',
        symbol: 'SOL/USDT',
        payload: { regime: 'TRENDING_UP', score: 82 },
      });
      (bot as any).bridgeDiagnosticSinkToPipelineTelemetry({
        category: 'CYCLE',
        eventName: 'CYCLE_HEARTBEAT',
        severity: 'INFO',
        userId: 'u-bridge',
        payload: { isActive: true, monitoredSymbolsCount: 3 },
      });

      // 5. ExchangeOrchestrator operational execution failure emits EXCHANGE_ORCHESTRATOR_EXECUTION_ERROR
      const orch = new ExchangeOrchestrator();
      const fakeAdapter: any = {
        exchangeId: 'bybit',
        capabilities: { supportsOco: false },
      };
      const orchRes = await orch.execute(fakeAdapter, 'createOrder', async () => {
        throw new Error('Exchange socket closed unexpectedly');
      });
      expect(orchRes.isFailure).toBe(true);

      // 6. MarketDataEngine missing ticker failure emits MARKET_DATA_ENGINE_TICKER_FAILED
      const mde = new MarketDataEngine({
        fetchTicker: vi.fn().mockResolvedValue(null),
        fetchCandles: vi.fn().mockResolvedValue([]),
      });
      await expect(mde.getSnapshot('BTC/USDT', ['5m'])).rejects.toThrow('Failed to fetch market ticker');

      await emitter.flush();
    });

    const protSpan = capturedEvents.find((e) => e.eventType === 'PROTECTION_ERROR');
    expect(protSpan?.severity).toBe('ERROR');
    expect(protSpan?.tier).toBe('TIER_1');

    const posModeSpan = capturedEvents.find((e) => e.eventType === 'POSITION_MODE_UNVERIFIED');
    expect(posModeSpan?.severity).toBe('ERROR');
    expect(posModeSpan?.tier).toBe('TIER_1');

    const stratErrSpan = capturedEvents.find((e) => e.eventType === 'STRATEGY_EVALUATION_ERROR');
    expect(stratErrSpan?.severity).toBe('ERROR');
    expect(stratErrSpan?.tier).toBe('TIER_1');

    expect(capturedEvents.some((e) => e.eventType === 'MARKET_REGIME_INFO' && e.tier === 'TIER_2')).toBe(true);
    expect(capturedEvents.some((e) => e.eventType === 'CYCLE_HEARTBEAT' && e.tier === 'TIER_2')).toBe(true);
    expect(capturedEvents.some((e) => e.eventType === 'EXCHANGE_ORCHESTRATOR_EXECUTION_ERROR')).toBe(true);
    expect(capturedEvents.some((e) => e.eventType === 'MARKET_DATA_ENGINE_TICKER_FAILED')).toBe(true);
  });

  it('Remediation G (OTLP Fallback, Coalescing & Single-Flight): falls back to Monitoring Worker when Grafana OTLP returns 503, coalesces concurrent coordinator requests, and keeps flushSingleFlight maxActive === 1', async () => {
    // 1. OTLP returns HTTP 503 -> falls back cleanly to MONITORING_SERVICE without dropping spans
    let otlpAttempts = 0;
    let fallbackAttempts = 0;
    const fallbackEvents: PipelineTelemetryEvent[] = [];

    globalThis.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('grafana.net/otlp')) {
        otlpAttempts++;
        return new Response('Service Unavailable', { status: 503 });
      }
      return new Response('{}', { status: 200 });
    }) as any;

    const fallbackEnv: any = {
      ENVIRONMENT: 'demo',
      STAGING_ISOLATION_MODE: 'demo',
      GRAFANA_OTLP_ENDPOINT: 'https://otlp-gateway-prod-ap-south-1.grafana.net/otlp',
      GRAFANA_INSTANCE_ID: '1543541',
      GRAFANA_API_TOKEN: 'glc_test_token',
      TELEMETRY_FALLBACK_ON_ERROR: 'true',
      INTERNAL_INGEST_SECRET: 'test-ingest-secret',
      MONITOR_INGEST_SERVICE: {
        fetch: vi.fn().mockImplementation(async (_input: any, init?: RequestInit) => {
          fallbackAttempts++;
          const parsed = init?.body ? JSON.parse(String(init.body)) : { events: [] };
          fallbackEvents.push(...(parsed.events || []));
          return new Response(JSON.stringify({ ok: true }), { status: 202 });
        }),
      },
    };

    const emitter = createScopedTelemetryEmitter('crypto-pulse-backend', fallbackEnv);
    await runWithTelemetryContext({ emitter, traceId: '99998888777766665555444433332222' }, async () => {
      emitBackendErrorSpan(new Error('Simulated outage'), {
        component: 'FallbackVerifier',
        sourceFile: 'backend/tests/integration/phase2-pipeline-telemetry.test.ts',
        eventType: 'SIMULATED_OUTAGE',
      });
      await emitter.flush();
    });

    expect(otlpAttempts).toBeGreaterThanOrEqual(1);
    expect(fallbackAttempts).toBe(1);
    expect(fallbackEvents.some((e) => e.eventType === 'SIMULATED_OUTAGE')).toBe(true);

    // 2. PublicMarketDataService coalesces 10 concurrent identical getMarkets calls into 1 Coordinator DO request, serves warm L1 cache hits, and refreshes after clearCaches()
    let coordFetchCount = 0;
    const coalescingEnv: any = {
      ENVIRONMENT: 'demo',
      STAGING_ISOLATION_MODE: 'demo',
      PUBLIC_MARKET_COORDINATOR: {
        idFromName: vi.fn().mockReturnValue('coord-coal'),
        get: vi.fn().mockReturnValue({
          fetch: vi.fn().mockImplementation(async () => {
            coordFetchCount++;
            await new Promise((r) => setTimeout(r, 10));
            return new Response(JSON.stringify([{ id: 'SOLUSDT', symbol: 'SOL/USDT', active: true }]), { status: 200 });
          }),
        }),
      },
    };

    const svc = PublicMarketDataService.getInstance();
    svc.clearCaches();
    const results10 = await Promise.all(
      Array.from({ length: 10 }, () => svc.getMarkets(coalescingEnv, 'bybit', 'demo', 'india'))
    );
    expect(coordFetchCount).toBe(1);
    expect(results10).toHaveLength(10);

    // Warm L1 cache hit -> still 1 call
    await svc.getMarkets(coalescingEnv, 'bybit', 'demo', 'india');
    expect(coordFetchCount).toBe(1);

    // After explicit cache invalidation -> refreshes (2 calls)
    svc.clearCaches();
    await svc.getMarkets(coalescingEnv, 'bybit', 'demo', 'india');
    expect(coordFetchCount).toBe(2);

    // 3. TelemetryEmitter.flushSingleFlight() maintains maxActive === 1 under concurrent wave calls
    let activeFlushes = 0;
    let maxActive = 0;
    const sfEnv: any = {
      ENVIRONMENT: 'demo',
      STAGING_ISOLATION_MODE: 'demo',
      INTERNAL_INGEST_SECRET: 'test-ingest-secret',
      MONITOR_INGEST_SERVICE: {
        fetch: vi.fn().mockImplementation(async () => {
          activeFlushes++;
          maxActive = Math.max(maxActive, activeFlushes);
          await new Promise((r) => setTimeout(r, 15));
          activeFlushes--;
          return new Response(JSON.stringify({ ok: true }), { status: 202 });
        }),
      },
    };
    const sfEmitter = createScopedTelemetryEmitter('crypto-pulse-backend', sfEnv);
    await runWithTelemetryContext({ emitter: sfEmitter, traceId: '12341234123412341234123412341234' }, async () => {
      emitBackendErrorSpan(new Error('Wave 1'), { component: 'SF', sourceFile: 'test.ts', eventType: 'WAVE_1' });
      const p1 = sfEmitter.flushSingleFlight();
      emitBackendErrorSpan(new Error('Wave 2'), { component: 'SF', sourceFile: 'test.ts', eventType: 'WAVE_2' });
      const p2 = sfEmitter.flushSingleFlight();
      await Promise.all([p1, p2]);
    });
    expect(maxActive).toBe(1);
  });

  it('Acceptance Hardening (Sections 3–6): rejects serialized WeakMap proofs & forged eligible=true, fails closed on missing kline constraints, validates/deduplicates /klines-batch with shared 105/60s storage, verifies D1 incident INSERT+UPDATE, preserves distinct errors, and clears self-diagnostics without infinite loops', async () => {
    // 1. Serialized proof crossing JSON/DO/isolate boundary MUST NOT pass isTrustedEligibilityProof
    const genuineProof = ExecutionEligibilityGate.evaluate({
      tradeAmountUsdt: 50,
      currentPrice: 100,
      qtyStep: 0.1,
      minOrderQty: 0.1,
      minNotional: 5,
    });
    expect(ExecutionEligibilityGate.isTrustedEligibilityProof(genuineProof)).toBe(true);
    const deserializedAcrossBoundary = JSON.parse(JSON.stringify(genuineProof));
    expect(ExecutionEligibilityGate.isTrustedEligibilityProof(deserializedAcrossBoundary)).toBe(false);
    // verifyOrRevalidate freshly evaluates the deserialized proof against live constraints and rejects ineligible state
    const revalIneligible = ExecutionEligibilityGate.verifyOrRevalidate(deserializedAcrossBoundary, {
      tradeAmountUsdt: 50,
      currentPrice: 600,
      qtyStep: 0.1,
      minOrderQty: 0.1,
      minNotional: 5,
    });
    expect(revalIneligible.isExecutable).toBe(false);

    // 2. handleGetKlines ignores caller-supplied ?eligible=true and fails closed (503, 0 kline fetches) when live constraints or ticker are missing
    const fetchKlinesFailClosedSpy = vi.fn().mockResolvedValue([]);
    vi.spyOn(ExchangeManager, 'getProvider').mockResolvedValue({
      fetchKlines: fetchKlinesFailClosedSpy,
      fetchTicker: vi.fn().mockResolvedValue(null),
      fetchMarket: vi.fn().mockResolvedValue(null),
    } as any);

    let klineFailStatus = 200;
    const missingMetaRes: any = await handleGetKlines({
      get: vi.fn().mockReturnValue({ sub: 'u-failclosed' }),
      env: {
        DB: {
          prepare: vi.fn().mockReturnValue({
            bind: vi.fn().mockReturnValue({
              first: vi.fn().mockResolvedValue({
                exchange_name: 'bybit',
                exchange_environment: 'demo',
                exchange_region: 'india',
              }),
            }),
          }),
        },
        TRADING_BOTS: {
          idFromName: vi.fn().mockReturnValue('bot-fc'),
          get: vi.fn().mockReturnValue({
            fetch: vi.fn().mockResolvedValue(
              new Response(
                JSON.stringify({
                  valid: true,
                  budgetUsdt: 100,
                  symbolMetadata: {}, // missing constraints!
                }),
                { status: 200 }
              )
            ),
          }),
        },
      },
      status: vi.fn((c: number) => {
        klineFailStatus = c;
      }),
      json: vi.fn((b: any) => ({ __status: klineFailStatus, ...b })),
      req: {
        query: vi.fn((k: string) =>
          k === 'symbol' ? 'SOL/USDT' : k === 'interval' ? '15m' : k === 'eligible' ? 'true' : undefined
        ),
      },
    } as any);
    expect(missingMetaRes.__status).toBe(503);
    expect(missingMetaRes.code).toBe('MARKET_DATA_UNAVAILABLE');
    expect(fetchKlinesFailClosedSpy).not.toHaveBeenCalled();

    // 3. Coordinator POST /klines-batch validates timeframes, deduplicates duplicate entries, and shares ONE sliding-window storage with GET /klines
    const coordFetchKlinesSpy = vi.fn().mockImplementation(async (_sym: string, tf: string) => {
      const now = Date.now();
      const tfMs = tf === '15m' ? 900_000 : 300_000;
      return Array.from({ length: 50 }, (_, i) => ({
        timestamp: now - (50 - i) * tfMs,
        open: 100,
        high: 101,
        low: 99,
        close: 100.5,
        volume: 500,
      }));
    });
    vi.spyOn(ExchangeManager, 'getProvider').mockResolvedValue({
      fetchKlines: coordFetchKlinesSpy,
    } as any);

    const coord = new PublicMarketDataCoordinator(
      {
        id: { toString: () => 'coord-shared-win' },
        storage: { get: vi.fn(), put: vi.fn() },
        waitUntil: vi.fn(),
      } as any,
      { ENVIRONMENT: 'demo', STAGING_ISOLATION_MODE: 'demo' } as any
    );

    const batchResp = await coord.fetch(
      new Request('http://coordinator/klines-batch?environment=demo&region=india', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [
            { symbol: 'SOL/USDT', interval: '5m', limit: 30, minRequired: 20 },
            { symbol: 'SOL/USDT', interval: '5m', limit: 40, minRequired: 20 }, // duplicate!
            { symbol: 'SOL/USDT', interval: '2h', limit: 30, minRequired: 20 }, // invalid timeframe!
          ],
        }),
      })
    );
    expect(batchResp.status).toBe(200);
    const batchJson = (await batchResp.json()) as { results: Record<string, { ok: boolean; data?: any[]; error?: string }> };
    expect(batchJson.results['SOL/USDT:5m']?.ok).toBe(true);
    expect(batchJson.results['SOL/USDT:5m']?.data?.length).toBe(40);
    expect(batchJson.results['SOL/USDT:2h']?.ok).toBe(false);
    expect(batchJson.results['SOL/USDT:2h']?.error).toContain('Unsupported timeframe');
    // Only 1 upstream fetch (duplicate deduplicated, invalid '2h' rejected before upstream)
    expect(coordFetchKlinesSpy).toHaveBeenCalledTimes(1);

    // Single GET /klines shares the EXACT same schedulerStorage sliding-window timestamps as POST /klines-batch
    const singleResp = await coord.fetch(
      new Request('http://coordinator/klines?symbol=ETH/USDT&interval=15m&limit=30&environment=demo&region=india')
    );
    expect(singleResp.status).toBe(200);
    const sharedTimestamps = await (coord as any).schedulerStorage.get('rateLimit:reservedDispatchTimestamps');
    expect(Array.isArray(sharedTimestamps)).toBe(true);
    expect(sharedTimestamps.length).toBe(2);

    // 4. MonitoringService.recordEvent verifies BOTH INSERT (exact 20 columns = 18 ? + 2 literals) AND deduplicated UPDATE (3 binds)
    const sqlLog: Array<{ sql: string; binds: any[] }> = [];
    const mockIncidentsD1: any = {
      prepare: vi.fn((sql: string) => ({
        bind: vi.fn((...binds: any[]) => {
          sqlLog.push({ sql, binds });
          return {
            first: vi.fn().mockResolvedValue(null),
            run: vi.fn().mockResolvedValue({ success: true }),
          };
        }),
      })),
    };
    const mon = MonitoringService.getInstance();
    const uniqueEventType = `DEDUP_VERIFY_${Date.now()}`;
    await mon.recordEvent(
      {
        severity: 'ERROR',
        source: 'BACKEND',
        component: 'IncidentVerifier',
        eventType: uniqueEventType,
        errorCode: 'E_VERIFY',
        message: 'First occurrence',
      },
      { db: mockIncidentsD1 }
    );
    await mon.recordEvent(
      {
        severity: 'ERROR',
        source: 'BACKEND',
        component: 'IncidentVerifier',
        eventType: uniqueEventType,
        errorCode: 'E_VERIFY',
        message: 'Second occurrence within dedup window',
      },
      { db: mockIncidentsD1 }
    );

    const insertEntry = sqlLog.find((e) => e.sql.includes('INSERT INTO system_incidents'));
    const updateEntry = sqlLog.find((e) => e.sql.includes('UPDATE system_incidents'));
    expect(insertEntry).toBeDefined();
    expect(updateEntry).toBeDefined();
    const colMatch = insertEntry!.sql.match(/INSERT INTO system_incidents\s*\(([^)]+)\)/i);
    const colCount = colMatch ? colMatch[1].split(',').map((s) => s.trim()).filter(Boolean).length : 0;
    const valMatch = insertEntry!.sql.match(/VALUES\s*\(([^)]+)\)/i);
    const valExprCount = valMatch ? valMatch[1].split(',').map((s) => s.trim()).filter(Boolean).length : 0;
    const qCount = (insertEntry!.sql.match(/\?/g) || []).length;
    expect(colCount).toBe(20);
    expect(valExprCount).toBe(20);
    expect(qCount).toBe(18);
    expect(insertEntry!.binds.length).toBe(18);
    expect(updateEntry!.binds.length).toBe(3);

    // 5. Distinct operational Error instances with identical messages are BOTH emitted (not suppressed)
    const distinctEvents: PipelineTelemetryEvent[] = [];
    const distinctEnv: any = {
      ENVIRONMENT: 'demo',
      STAGING_ISOLATION_MODE: 'demo',
      INTERNAL_INGEST_SECRET: 'test-secret',
      MONITOR_INGEST_SERVICE: {
        fetch: vi.fn().mockImplementation(async (_in: any, init?: RequestInit) => {
          const parsed = init?.body ? JSON.parse(String(init.body)) : { events: [] };
          distinctEvents.push(...(parsed.events || []));
          return new Response(
            JSON.stringify({ ok: true, outcome: { inserted: parsed.events.length, d1CommittedAtMs: Date.now() } }),
            { status: 202 }
          );
        }),
      },
    };
    const distinctEmitter = createScopedTelemetryEmitter('crypto-pulse-backend', distinctEnv);
    await runWithTelemetryContext({ emitter: distinctEmitter, traceId: 'abababababababababababababababab' }, async () => {
      emitBackendErrorSpan(new Error('Bybit gateway timeout'), {
        component: 'BybitAdapter',
        sourceFile: 'BybitAdapter.ts',
        eventType: 'BYBIT_TIMEOUT',
      });
      emitBackendErrorSpan(new Error('Bybit gateway timeout'), {
        component: 'BybitAdapter',
        sourceFile: 'BybitAdapter.ts',
        eventType: 'BYBIT_TIMEOUT',
      });
      await distinctEmitter.flushSingleFlight();
    });
    const nonDiagDistinct = distinctEvents.filter((e) => e.eventType === 'BYBIT_TIMEOUT');
    expect(nonDiagDistinct).toHaveLength(2);

    // 6. TelemetrySelfDiagnosticTracker emits 1 diagnostic span on subsequent flush and clears itself (no infinite retry loop)
    const diagTracker = new TelemetrySelfDiagnosticTracker('crypto-pulse-backend');
    diagTracker.recordDeliveryFailure(1, 'prior_otlp_timeout');
    expect(diagTracker.peekState()?.deliveryFailures).toBe(1);
    const otlpPayloads: Array<{ logRecords: Array<Record<string, unknown>> }> = [];
    globalThis.fetch = vi.fn().mockImplementation(async (_url: unknown, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? '{}'));
      const records = parsed?.resourceLogs?.[0]?.scopeLogs?.[0]?.logRecords ?? [];
      otlpPayloads.push({ logRecords: records });
      return new Response('', { status: 200 });
    }) as any;
    const diagEnv: any = {
      ENVIRONMENT: 'demo',
      STAGING_ISOLATION_MODE: 'demo',
      TELEMETRY_SINK_MODE: 'grafana',
      GRAFANA_OTLP_ENDPOINT: 'https://otlp-gateway-prod-ap-south-1.grafana.net/otlp',
      GRAFANA_INSTANCE_ID: '1543541',
      GRAFANA_API_TOKEN: 'glc_test_token',
      GRAFANA_OTLP_PROTOCOL: 'json',
    };
    const diagEmitter1 = createScopedTelemetryEmitter('crypto-pulse-backend', diagEnv, {
      selfDiagnosticTracker: diagTracker,
      includeSelfDiagnostic: true,
    });
    await runWithTelemetryContext({ emitter: diagEmitter1, traceId: 'cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd' }, async () => {
      emitBackendErrorSpan(new Error('Normal recovery span'), {
        component: 'RecoveryCheck',
        sourceFile: 'test.ts',
        eventType: 'RECOVERY_SPAN',
      });
      const res1 = await diagEmitter1.flushSingleFlight();
      expect(res1?.deliveryStatus).toBe('DELIVERED');
      expect(res1?.deliveredEvents).toBe(1); // 1 application event delivered
    });
    // First OTLP payload contains BOTH the application span AND the 1 piggybacked self-diagnostic record
    expect(otlpPayloads).toHaveLength(1);
    expect(otlpPayloads[0].logRecords).toHaveLength(2);
    // Tracker cleared after confirmed DELIVERED -> next flush sends ONLY the 1 new span (no infinite diagnostic loop)
    expect(diagTracker.peekState()).toBeNull();
    const diagEmitter2 = createScopedTelemetryEmitter('crypto-pulse-backend', diagEnv, {
      selfDiagnosticTracker: diagTracker,
      includeSelfDiagnostic: true,
    });
    await runWithTelemetryContext({ emitter: diagEmitter2, traceId: 'efefefefefefefefefefefefefefefef' }, async () => {
      emitBackendErrorSpan(new Error('Second normal span'), {
        component: 'RecoveryCheck',
        sourceFile: 'test.ts',
        eventType: 'RECOVERY_SPAN_2',
      });
      const res2 = await diagEmitter2.flushSingleFlight();
      expect(res2?.deliveryStatus).toBe('DELIVERED');
      expect(res2?.deliveredEvents).toBe(1);
    });
    expect(otlpPayloads).toHaveLength(2);
    expect(otlpPayloads[1].logRecords).toHaveLength(1); // Only RECOVERY_SPAN_2, 0 repeated diagnostics!
  });

  it('Strict Budget-Gate Closure: no-budget /api/market/opportunities (and Coordinator/Service getOpportunities) returns lightweight overview with ZERO historical candle fetches; budgeted & active-approval flows fetch candles ONLY for eligible symbols', async () => {
    __resetPublicOpportunityStateForTests();
    const svc = PublicMarketDataService.getInstance();
    svc.clearCaches();

    const now = Date.now();
    const makeBars = (tf: string, count = 65) => {
      const tfMs = tf === '1h' ? 3_600_000 : tf === '15m' ? 900_000 : 300_000;
      return Array.from({ length: count }, (_, i) => ({
        timestamp: now - (count - i) * tfMs,
        openTime: now - (count - i) * tfMs,
        closeTime: now - (count - i - 1) * tfMs,
        open: 150 + i * 0.2,
        high: 151 + i * 0.2,
        low: 149 + i * 0.2,
        close: 150.5 + i * 0.2,
        volume: 15_000 + i * 100,
      }));
    };

    const universeMarkets = [
      {
        id: 'BTCUSDT',
        symbol: 'BTC/USDT',
        base: 'BTC',
        quote: 'USDT',
        active: true,
        category: 'linear',
        contractType: 'LinearPerpetual',
        precision: { price: 0.1, amount: 0.01 },
        limits: { amount: { min: 0.01, max: 1000 }, cost: { min: 500 } }, // min $600 at $60k -> INELIGIBLE at $25
      },
      {
        id: 'SOLUSDT',
        symbol: 'SOL/USDT',
        base: 'SOL',
        quote: 'USDT',
        active: true,
        category: 'linear',
        contractType: 'LinearPerpetual',
        precision: { price: 0.01, amount: 0.1 },
        limits: { amount: { min: 0.1, max: 10000 }, cost: { min: 5 } }, // min $15 at $150 -> ELIGIBLE at $25
      },
    ];
    const universeTickers = [
      { symbol: 'BTC/USDT', last: 60000, bid: 59995, ask: 60005, quoteVolume: 50_000_000, high: 61500, low: 58500, percentage: 2.5 },
      { symbol: 'SOL/USDT', last: 150, bid: 149.98, ask: 150.02, quoteVolume: 25_000_000, high: 155, low: 145, percentage: -1.8 },
    ];

    const adapterFetchKlinesSpy = vi.fn().mockImplementation(async (_sym: string, tf: string) => makeBars(tf));
    const adapterFetchCandlesSpy = vi.fn().mockImplementation(async (_sym: string, tf: string) => makeBars(tf));
    vi.spyOn(ExchangeManager, 'getProvider').mockResolvedValue({
      fetchMarkets: vi.fn().mockResolvedValue(universeMarkets),
      fetchTickers: vi.fn().mockResolvedValue(universeTickers),
      fetchKlines: adapterFetchKlinesSpy,
      fetchCandles: adapterFetchCandlesSpy,
    } as any);

    const svcGetKlinesSpy = vi.spyOn(svc, 'getKlines');
    const svcGetKlinesBatchSpy = vi.spyOn(svc, 'getKlinesBatch');
    const storePrefetchBatchSpy = vi.spyOn(MultiTimeframeCandleStore.prototype, 'prefetchBatch');
    const storeMtfSnapshotSpy = vi.spyOn(MultiTimeframeCandleStore.prototype, 'getMultiTimeframeSnapshot');
    const mdeGetSnapshotSpy = vi.spyOn(MarketDataEngine.prototype, 'getSnapshot');

    const coordPathsHit: string[] = [];
    const coordBatchSymbols: string[] = [];
    const makeCoordEnv = (approvalPayload?: { valid: boolean; budgetUsdt?: number }) => ({
      DB: {
        prepare: vi.fn().mockReturnValue({
          bind: vi.fn().mockReturnValue({
            first: vi.fn().mockResolvedValue({
              exchange_name: 'bybit',
              exchange_environment: 'demo',
              exchange_region: 'india',
            }),
          }),
        }),
      },
      PUBLIC_MARKET_COORDINATOR: {
        idFromName: vi.fn((name: string) => name),
        get: vi.fn(() => ({
          fetch: vi.fn().mockImplementation(async (req: Request) => {
            const url = new URL(req.url);
            coordPathsHit.push(url.pathname);
            if (url.pathname === '/markets') return Response.json(universeMarkets);
            if (url.pathname === '/tickers') return Response.json(universeTickers);
            if (url.pathname === '/klines-batch') {
              const body = (await req.json()) as { items: Array<{ symbol: string; interval: string }> };
              const results: Record<string, { ok: boolean; data: any[] }> = {};
              for (const item of body.items) {
                coordBatchSymbols.push(item.symbol);
                results[`${item.symbol}:${item.interval}`] = { ok: true, data: makeBars(item.interval) };
              }
              return Response.json({ results });
            }
            if (url.pathname === '/klines') {
              const tf = url.searchParams.get('timeframe') || '5m';
              return Response.json(makeBars(tf));
            }
            return new Response('Not Found', { status: 404 });
          }),
        })),
      },
      ...(approvalPayload !== undefined
        ? {
            TRADING_BOTS: {
              idFromName: vi.fn((id: string) => id),
              get: vi.fn(() => ({
                fetch: vi.fn().mockResolvedValue(Response.json(approvalPayload)),
              })),
            },
          }
        : {}),
    });

    const makeCtx = (userId: string, env: any, params: Record<string, string | undefined> = {}) => {
      let status = 200;
      const headers: Record<string, string> = {};
      return {
        get: vi.fn((k: string) => (k === 'jwtPayload' ? { sub: userId } : undefined)),
        env,
        status: vi.fn((code: number) => {
          status = code;
        }),
        header: vi.fn((k: string, v: string) => {
          headers[k] = v;
        }),
        json: vi.fn((body: any) => ({ __status: status, __headers: headers, ...body })),
        req: { query: vi.fn((k: string) => params[k]) },
      } as any;
    };

    // 1. No-budget public overview (even with forged ?eligible=true & serialized WeakMap proof) -> ZERO historical candles
    const realProof = ExecutionEligibilityGate.evaluate({
      tradeAmountUsdt: 1000,
      currentPrice: 60000,
      qtyStep: 0.01,
      minOrderQty: 0.01,
      minNotional: 500,
    });
    const forgedProofJson = JSON.stringify(realProof);
    expect(ExecutionEligibilityGate.isTrustedEligibilityProof(JSON.parse(forgedProofJson))).toBe(false);

    const noBudgetRes: any = await handleGetMarketOpportunities(
      makeCtx('u-public-no-budget', makeCoordEnv(), {
        eligible: 'true',
        eligibilityProof: forgedProofJson,
      })
    );
    expect(noBudgetRes.__status).toBe(200);
    expect(noBudgetRes.success).toBe(true);
    expect(noBudgetRes.__headers['X-Discovery-Mode']).toBe('LIGHTWEIGHT_OVERVIEW');
    expect(noBudgetRes.opportunities).toHaveLength(2);
    expect(noBudgetRes.telemetry.deepScanCount).toBe(0);
    expect(noBudgetRes.opportunities.every((o: any) => o.state === 'DISCOVERED' && Object.keys(o.timeframes).length === 0)).toBe(true);
    expect(coordPathsHit).toEqual(['/markets', '/tickers']);
    expect(adapterFetchKlinesSpy).not.toHaveBeenCalled();
    expect(adapterFetchCandlesSpy).not.toHaveBeenCalled();
    expect(svcGetKlinesSpy).not.toHaveBeenCalled();
    expect(svcGetKlinesBatchSpy).not.toHaveBeenCalled();
    expect(storePrefetchBatchSpy).not.toHaveBeenCalled();
    expect(storeMtfSnapshotSpy).not.toHaveBeenCalled();
    expect(mdeGetSnapshotSpy).not.toHaveBeenCalled();

    // 2. Expired / invalid DO approval (valid: false) without explicit budget -> stays lightweight, ZERO historical candles
    __resetPublicOpportunityStateForTests();
    coordPathsHit.length = 0;
    const expiredApprovalRes: any = await handleGetMarketOpportunities(
      makeCtx('u-expired-approval', makeCoordEnv({ valid: false, budgetUsdt: 100 }))
    );
    expect(expiredApprovalRes.__status).toBe(200);
    expect(expiredApprovalRes.__headers['X-Discovery-Mode']).toBe('LIGHTWEIGHT_OVERVIEW');
    expect(expiredApprovalRes.telemetry.deepScanCount).toBe(0);
    expect(coordPathsHit).toEqual(['/markets', '/tickers']);
    expect(svcGetKlinesSpy).not.toHaveBeenCalled();
    expect(svcGetKlinesBatchSpy).not.toHaveBeenCalled();
    expect(storePrefetchBatchSpy).not.toHaveBeenCalled();
    expect(storeMtfSnapshotSpy).not.toHaveBeenCalled();
    expect(mdeGetSnapshotSpy).not.toHaveBeenCalled();

    // 3. Coordinator DO getOpportunities() & Service getOpportunities() (no budget) -> lightweight ONLY, ZERO candles
    const coordDo = new PublicMarketDataCoordinator(
      { storage: { get: vi.fn(), put: vi.fn(), delete: vi.fn(), list: vi.fn() }, blockConcurrencyWhile: (fn: any) => fn() } as any,
      { ENVIRONMENT: 'demo', STAGING_ISOLATION_MODE: 'demo' } as any
    );
    const coordOpps = await coordDo.getOpportunities();
    expect(coordOpps.screenedCount).toBe(2);
    expect(coordOpps.telemetry.deepScanCount).toBe(0);
    const unboundOpps = await svc.getOpportunities({ ENVIRONMENT: 'demo', STAGING_ISOLATION_MODE: 'demo' } as any, 'bybit', 'demo', 'india');
    expect(unboundOpps.screenedCount).toBe(2);
    expect(unboundOpps.telemetry.deepScanCount).toBe(0);
    expect(adapterFetchKlinesSpy).not.toHaveBeenCalled();
    expect(adapterFetchCandlesSpy).not.toHaveBeenCalled();
    expect(storePrefetchBatchSpy).not.toHaveBeenCalled();
    expect(storeMtfSnapshotSpy).not.toHaveBeenCalled();

    // 4. Budget too small for all symbols (?budget=2) -> empty list, ZERO historical candles
    __resetPublicOpportunityStateForTests();
    coordPathsHit.length = 0;
    const tinyBudgetRes: any = await handleGetMarketOpportunities(
      makeCtx('u-tiny-budget', makeCoordEnv(), { budget: '2' })
    );
    expect(tinyBudgetRes.__status).toBe(200);
    expect(tinyBudgetRes.opportunities).toEqual([]);
    expect(coordPathsHit).toEqual(['/markets', '/tickers']);
    expect(svcGetKlinesBatchSpy).not.toHaveBeenCalled();
    expect(storePrefetchBatchSpy).not.toHaveBeenCalled();

    // 5. Explicit positive budget (?budget=25) -> fetches candles ONLY for eligible SOL/USDT (0 for unaffordable BTC/USDT)
    __resetPublicOpportunityStateForTests();
    coordPathsHit.length = 0;
    coordBatchSymbols.length = 0;
    const budgetedRes: any = await handleGetMarketOpportunities(
      makeCtx('u-budget-25', makeCoordEnv(), { budget: '25' })
    );
    expect(budgetedRes.__status).toBe(200);
    expect(budgetedRes.__headers['X-Discovery-Mode']).toBe('BUDGET_ELIGIBLE_MTF');
    expect(budgetedRes.opportunities.map((o: any) => o.symbol)).toEqual(['SOL/USDT']);
    expect(coordPathsHit).toContain('/klines-batch');
    expect(coordBatchSymbols.length).toBeGreaterThan(0);
    expect(coordBatchSymbols.every((sym) => sym === 'SOL/USDT')).toBe(true);
    expect(coordBatchSymbols).not.toContain('BTC/USDT');

    // 6. Valid active TradingBot DO approval ({ valid: true, budgetUsdt: 25 }) without query budget -> fetches candles ONLY for SOL/USDT
    __resetPublicOpportunityStateForTests();
    coordPathsHit.length = 0;
    coordBatchSymbols.length = 0;
    const approvalBudgetRes: any = await handleGetMarketOpportunities(
      makeCtx('u-active-approval', makeCoordEnv({ valid: true, budgetUsdt: 25 }))
    );
    expect(approvalBudgetRes.__status).toBe(200);
    expect(approvalBudgetRes.__headers['X-Discovery-Mode']).toBe('BUDGET_ELIGIBLE_MTF');
    expect(approvalBudgetRes.opportunities.map((o: any) => o.symbol)).toEqual(['SOL/USDT']);
    expect(coordBatchSymbols.length).toBeGreaterThan(0);
    expect(coordBatchSymbols.every((sym) => sym === 'SOL/USDT')).toBe(true);
    expect(coordBatchSymbols).not.toContain('BTC/USDT');
  });

  it('Two-Path Architecture & Bounded Rejection Telemetry: mode=lightweight skips active DO approval and returns lastPrice + LIGHTWEIGHT_OVERVIEW_SERVED; selectBoundedDiscoveryMarkets emits trace-correlated TICKER_REJECTED + STAGE2_FILTER_SUMMARY; handleGetTechnicalAnalysis fails closed 503 on missing constraints', async () => {
    __resetPublicOpportunityStateForTests();
    PublicMarketDataService.getInstance().clearCaches();

    const now = Date.now();
    const makeBars = (tf: string, count = 65) => {
      const tfMs = tf === '1h' ? 3_600_000 : tf === '15m' ? 900_000 : 300_000;
      return Array.from({ length: count }, (_, i) => ({
        timestamp: now - (count - i) * tfMs,
        openTime: now - (count - i) * tfMs,
        closeTime: now - (count - i - 1) * tfMs,
        open: 150 + i * 0.2,
        high: 151 + i * 0.2,
        low: 149 + i * 0.2,
        close: 150.5 + i * 0.2,
        volume: 15_000 + i * 100,
      }));
    };

    const universeMarkets = [
      {
        id: 'BTCUSDT',
        symbol: 'BTC/USDT',
        base: 'BTC',
        quote: 'USDT',
        active: true,
        category: 'linear',
        contractType: 'LinearPerpetual',
        precision: { price: 0.1, amount: 0.01 },
        limits: { amount: { min: 0.01, max: 1000 }, cost: { min: 500 } }, // min $600 at $60k -> REJECTED at $25
      },
      {
        id: 'SOLUSDT',
        symbol: 'SOL/USDT',
        base: 'SOL',
        quote: 'USDT',
        active: true,
        category: 'linear',
        contractType: 'LinearPerpetual',
        precision: { price: 0.01, amount: 0.1 },
        limits: { amount: { min: 0.1, max: 10000 }, cost: { min: 5 } }, // min $15 at $150 -> ELIGIBLE at $25
      },
    ];
    const universeTickers = [
      { symbol: 'BTC/USDT', last: 60000, bid: 59995, ask: 60005, quoteVolume: 50_000_000, high: 61500, low: 58500, percentage: 2.5 },
      { symbol: 'SOL/USDT', last: 150, bid: 149.98, ask: 150.02, quoteVolume: 25_000_000, high: 155, low: 145, percentage: -1.8 },
    ];

    const fetchCandlesSpy = vi.fn().mockImplementation(async (_sym: string, tf: string) => makeBars(tf));
    const fetchKlinesSpy = vi.fn().mockImplementation(async (_sym: string, tf: string) => makeBars(tf));
    vi.spyOn(ExchangeManager, 'getProvider').mockResolvedValue({
      fetchMarkets: vi.fn().mockResolvedValue(universeMarkets),
      fetchTickers: vi.fn().mockResolvedValue(universeTickers),
      fetchCandles: fetchCandlesSpy,
      fetchKlines: fetchKlinesSpy,
    } as any);

    const makeCaptureEmitter = (bucket: PipelineTelemetryEvent[]) =>
      createScopedTelemetryEmitter('crypto-pulse-backend', {
        ENVIRONMENT: 'demo',
        STAGING_ISOLATION_MODE: 'demo',
        INTERNAL_INGEST_SECRET: 'test-secret',
        MONITOR_INGEST_SERVICE: {
          fetch: vi.fn().mockImplementation(async (_in: any, init?: RequestInit) => {
            const parsed = init?.body ? JSON.parse(String(init.body)) : { events: [] };
            bucket.push(...(parsed.events || []));
            return new Response(
              JSON.stringify({ ok: true, outcome: { inserted: (parsed.events || []).length, d1CommittedAtMs: Date.now() } }),
              { status: 202 }
            );
          }),
        },
      } as any);

    // 1. Explicit mode=lightweight skips active DO /verify-approval even when DO holds valid budgetUsdt=1000
    const botVerifySpy = vi.fn().mockResolvedValue(Response.json({ valid: true, budgetUsdt: 1000 }));
    const capturedPath1: PipelineTelemetryEvent[] = [];
    const path1Emitter = makeCaptureEmitter(capturedPath1);
    const path1Env: any = {
      ENVIRONMENT: 'demo',
      DB: {
        prepare: vi.fn().mockReturnValue({
          bind: vi.fn().mockReturnValue({
            first: vi.fn().mockResolvedValue({
              exchange_name: 'bybit',
              exchange_environment: 'demo',
              exchange_region: 'india',
            }),
          }),
        }),
      },
      TRADING_BOTS: {
        idFromName: vi.fn((id: string) => id),
        get: vi.fn(() => ({ fetch: botVerifySpy })),
      },
    };
    const makeOppCtx = (params: Record<string, string | undefined>) => {
      let status = 200;
      const headers: Record<string, string> = {};
      return {
        get: vi.fn((k: string) => (k === 'jwtPayload' ? { sub: 'u-path1-explicit' } : undefined)),
        env: path1Env,
        status: vi.fn((code: number) => { status = code; }),
        header: vi.fn((k: string, v: string) => { headers[k] = v; }),
        json: vi.fn((b: any) => ({ __status: status, __headers: headers, ...b })),
        req: { query: vi.fn((k: string) => params[k]) },
      } as any;
    };

    const tracePath1 = '11112222333344445555666677778888';
    await runWithTelemetryContext({ emitter: path1Emitter, traceId: tracePath1, environment: 'demo' }, async () => {
      const coldRes: any = await handleGetMarketOpportunities(
        makeOppCtx({ mode: 'lightweight', budget: '1000', eligible: 'true', limit: '8' })
      );
      expect(coldRes.__status).toBe(200);
      expect(coldRes.__headers['X-Discovery-Mode']).toBe('LIGHTWEIGHT_OVERVIEW');
      expect(coldRes.telemetry.deepScanCount).toBe(0);
      expect(coldRes.opportunities).toHaveLength(2);
      const btcItem = coldRes.opportunities.find((o: any) => o.symbol === 'BTC/USDT');
      const solItem = coldRes.opportunities.find((o: any) => o.symbol === 'SOL/USDT');
      expect(btcItem.lastPrice).toBe(60000);
      expect(solItem.lastPrice).toBe(150);
      expect(Object.keys(btcItem.timeframes)).toHaveLength(0);
      // Warm cache hit also emits LIGHTWEIGHT_OVERVIEW_SERVED with cacheHit=true
      const warmRes: any = await handleGetMarketOpportunities(makeOppCtx({ mode: 'lightweight', limit: '8' }));
      expect(warmRes.__status).toBe(200);
      expect(warmRes.__headers['X-Discovery-Mode']).toBe('LIGHTWEIGHT_OVERVIEW');
      await path1Emitter.flushSingleFlight();
    });

    expect(botVerifySpy).not.toHaveBeenCalled();
    expect(fetchCandlesSpy).not.toHaveBeenCalled();
    expect(fetchKlinesSpy).not.toHaveBeenCalled();
    const lwSpans = capturedPath1.filter((e) => e.eventType === 'LIGHTWEIGHT_OVERVIEW_SERVED');
    expect(lwSpans).toHaveLength(2);
    expect(lwSpans[0].traceId).toBe(tracePath1);
    expect((lwSpans[0].outputSummary as any)?.cacheHit).toBe(false);
    expect((lwSpans[0].outputSummary as any)?.historicalCandlesFetched).toBe(0);
    expect((lwSpans[1].outputSummary as any)?.cacheHit).toBe(true);

    // 2. selectBoundedDiscoveryMarkets emits trace-correlated TICKER_REJECTED for rejected symbols (BTC/USDT at $25)
    //    and emits STAGE2_FILTER_SUMMARY when all symbols are rejected ($2)
    const capturedPath2: PipelineTelemetryEvent[] = [];
    const path2Emitter = makeCaptureEmitter(capturedPath2);
    const candEnv: any = {
      ENVIRONMENT: 'demo',
      ENCRYPTION_KEY: 'test-encryption-key-32-chars-min!!',
      DB: {
        prepare: vi.fn().mockReturnValue({
          bind: vi.fn().mockReturnValue({
            first: vi.fn().mockResolvedValue({
              exchange_name: 'bybit',
              exchange_environment: 'demo',
              exchange_region: 'india',
            }),
          }),
        }),
      },
    };
    const makeCandCtx = (budget: string) => {
      let status = 200;
      const headers: Record<string, string> = {};
      return {
        get: vi.fn((k: string) => (k === 'jwtPayload' ? { sub: 'u-path2-rej' } : undefined)),
        env: candEnv,
        status: vi.fn((code: number) => { status = code; }),
        header: vi.fn((k: string, v: string) => { headers[k] = v; }),
        json: vi.fn((b: any) => ({ __status: status, __headers: headers, data: b })),
        req: { query: vi.fn((k: string) => (k === 'budget' ? budget : undefined)) },
      } as any;
    };

    const tracePath2 = '99998888777766665555444433332222';
    await runWithTelemetryContext({ emitter: path2Emitter, traceId: tracePath2, environment: 'demo' }, async () => {
      const res25: any = await handleGetPersonalizedMarketCandidates(makeCandCtx('25'));
      expect(res25.__status).toBe(200);
      expect(Array.isArray(res25.data)).toBe(true);
      expect(res25.data.map((c: any) => c.pairName)).toEqual(['SOL/USDT']);
      await path2Emitter.flushSingleFlight();
    });

    // Only SOL/USDT received candles; BTC/USDT received 0 candles AND emitted explicit TICKER_REJECTED with same traceId
    expect(fetchCandlesSpy.mock.calls.every((call: any[]) => call[0] === 'SOL/USDT')).toBe(true);
    const btcRejected = capturedPath2.filter((e) => e.eventType === 'TICKER_REJECTED' && e.symbol === 'BTC/USDT');
    const solEligible = capturedPath2.filter((e) => e.eventType === 'TICKER_ELIGIBLE' && e.symbol === 'SOL/USDT');
    expect(btcRejected).toHaveLength(1);
    expect(solEligible).toHaveLength(1);
    expect(btcRejected[0].traceId).toBe(tracePath2);
    expect(btcRejected[0].discoveryCycleId).toBe(solEligible[0].discoveryCycleId);
    expect((btcRejected[0].inputSummary as any)?.allocatedBudgetUsdt).toBe(25);
    expect((btcRejected[0].inputSummary as any)?.lastPrice).toBe(60000);
    expect((btcRejected[0].inputSummary as any)?.minOrderQty).toBe(0.01);
    expect((btcRejected[0].inputSummary as any)?.qtyStep).toBe(0.01);
    expect((btcRejected[0].inputSummary as any)?.minNotionalValue).toBe(500);
    expect((btcRejected[0].outputSummary as any)?.eligible).toBe(false);
    expect((btcRejected[0].outputSummary as any)?.computedQty).toBe(0);
    expect(String((btcRejected[0].outputSummary as any)?.rejectionReason || '')).toMatch(/below exchange minNotional/i);

    // Zero-eligible scan ($2) emits TICKER_REJECTED for both symbols + STAGE2_FILTER_SUMMARY (acceptedCount=0) and 0 candles
    capturedPath2.length = 0;
    fetchCandlesSpy.mockClear();
    const traceAllRej = 'aaaa1111bbbb2222cccc3333dddd4444';
    await runWithTelemetryContext({ emitter: path2Emitter, traceId: traceAllRej, environment: 'demo' }, async () => {
      const res2: any = await handleGetPersonalizedMarketCandidates(makeCandCtx('2'));
      expect(res2.__status).toBe(200);
      expect(res2.data).toEqual([]);
      expect(res2.__headers['X-Empty-Reason']).toBe('NO_ELIGIBLE_MARKETS');
      await path2Emitter.flushSingleFlight();
    });
    expect(fetchCandlesSpy).not.toHaveBeenCalled();
    expect(capturedPath2.filter((e) => e.eventType === 'TICKER_REJECTED')).toHaveLength(2);
    const emptySummary = capturedPath2.find((e) => e.eventType === 'STAGE2_FILTER_SUMMARY');
    expect(emptySummary).toBeDefined();
    expect(emptySummary?.traceId).toBe(traceAllRej);
    expect((emptySummary?.outputSummary as any)?.acceptedCount).toBe(0);
    expect((emptySummary?.outputSummary as any)?.rejectedCount).toBe(2);

    // 3. handleGetTechnicalAnalysis fails closed with 503 MARKET_DATA_UNAVAILABLE when authoritative constraints are missing
    const taFetchKlinesSpy = vi.fn();
    vi.spyOn(ExchangeManager, 'getProvider').mockResolvedValue({
      fetchTicker: vi.fn().mockResolvedValue({ symbol: 'SOL/USDT', last: 150, bid: 149.9, ask: 150.1 }),
      fetchMarket: vi.fn().mockResolvedValue(null),
      fetchMarkets: vi.fn().mockResolvedValue([]),
      fetchKlines: taFetchKlinesSpy,
      fetchCandles: taFetchKlinesSpy,
    } as any);

    const capturedTaErrors: PipelineTelemetryEvent[] = [];
    const taEmitter = makeCaptureEmitter(capturedTaErrors);
    let taStatus = 200;
    const taFailClosedCtx: any = {
      get: vi.fn((k: string) => (k === 'jwtPayload' ? { sub: 'u-ta-failclosed' } : undefined)),
      env: {
        ENVIRONMENT: 'demo',
        ENCRYPTION_KEY: 'test-encryption-key-32-chars-min!!',
        DB: {
          prepare: vi.fn().mockReturnValue({
            bind: vi.fn().mockReturnValue({
              first: vi.fn().mockResolvedValue({
                exchange_name: 'bybit',
                exchange_environment: 'demo',
                exchange_region: 'india',
                exchange_api_key_iv: 'iv',
                exchange_api_key_encrypted: 'enc_key',
                exchange_api_key_salt: 'salt',
                exchange_api_secret_iv: 'iv',
                exchange_api_secret_encrypted: 'enc_sec',
                exchange_api_secret_salt: 'salt',
              }),
            }),
          }),
        },
        TRADING_BOTS: {
          idFromName: vi.fn((id: string) => id),
          get: vi.fn(() => ({
            fetch: vi.fn().mockResolvedValue(
              Response.json({
                valid: true,
                budgetUsdt: 100,
                orderType: 'MARKET',
                approvedSymbols: ['SOL/USDT'],
                symbolMetadata: undefined, // Missing metadata -> must fail closed 503 when fetchMarket returns null
              })
            ),
          })),
        },
      },
      status: vi.fn((code: number) => { taStatus = code; }),
      json: vi.fn((b: any) => ({ __status: taStatus, ...b })),
      req: {
        query: vi.fn().mockReturnValue(undefined),
        json: vi.fn().mockResolvedValue({ symbol: 'SOL/USDT', strategy: 'ScalperV2' }),
      },
    };

    await runWithTelemetryContext({ emitter: taEmitter, traceId: 'eeee5555ffff6666aaaa7777bbbb8888', environment: 'demo' }, async () => {
      const taRes: any = await handleGetTechnicalAnalysis(taFailClosedCtx);
      expect(taRes.__status).toBe(503);
      expect(taRes.code).toBe('MARKET_DATA_UNAVAILABLE');
      await taEmitter.flushSingleFlight();
    });
    expect(taFetchKlinesSpy).not.toHaveBeenCalled();
    expect(capturedTaErrors.some((e) => e.eventType === 'TECHNICAL_ANALYSIS_MARKET_DATA_UNAVAILABLE')).toBe(true);
  });
});

function fcmTokenOrPrivateCheck() {
  return 'fcm_device_token_secret_abc';
}

