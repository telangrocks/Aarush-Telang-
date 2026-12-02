import { describe, it, expect, vi, beforeEach } from "vitest";
import { TradingBot } from "../../src/trading-bot";
import BigNumber from "bignumber.js";
import { attachAutoExecutionGrantSeeding } from "../helpers/seedTestExecutionGrants";

// Mock security crypto
vi.mock("../../src/crypto", () => ({
  decrypt: vi.fn().mockResolvedValue("mocked_secret_key"),
}));

// Mock notifications
vi.mock("../../src/handlers/notifications", () => ({
  sendTradeNotification: vi.fn().mockResolvedValue({ success: true }),
}));

let mockAdapterInstance: any;

// Mock exchanges adapter
vi.mock("../../src/exchanges", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    ExchangeManager: {
      getProvider: vi.fn().mockImplementation(() => Promise.resolve(mockAdapterInstance)),
      executeIdempotentOrder: vi.fn().mockImplementation((provider, req) => {
        if (typeof provider?.createOrder === 'function') {
          return provider.createOrder(req);
        }
        return Promise.resolve({
          id: 'ord-mock-default',
          status: 'closed',
          filled: new BigNumber(1.0),
          amount: new BigNumber(1.0),
          average: new BigNumber(50000.0),
          price: new BigNumber(50000.0),
        });
      }),
      executeIdempotentOcoOrder: vi.fn(),
    },
    normalizeEnvironment: vi.fn().mockReturnValue('realnet'),
    normalizeRegion: vi.fn().mockReturnValue('global'),
  };
});

// Mock StrategyOrchestrator prototype
const mockExecuteCycle = vi.fn();
vi.mock("../../src/engine/orchestrator/StrategyOrchestrator", () => {
  const StrategyOrchestratorMock = vi.fn();
  StrategyOrchestratorMock.prototype.setMarketDataEngine = vi.fn();
  StrategyOrchestratorMock.prototype.executeCycle = (...args: any[]) => mockExecuteCycle(...args);
  StrategyOrchestratorMock.prototype.getCurrentState = vi.fn().mockReturnValue('ACTIVE');

  return {
    StrategyOrchestrator: StrategyOrchestratorMock,
  };
});

describe("Normalized-Ticker Single-Active-or-Unresolved-Trade-Lifecycle Invariant", () => {
  let mockStorage: Map<string, any>;
  let mockState: any;
  let mockEnv: any;
  let mockDb: any;

  beforeEach(() => {
    vi.clearAllMocks();
    mockStorage = attachAutoExecutionGrantSeeding(new Map());

    mockAdapterInstance = {
      fetchTicker: vi.fn().mockImplementation((sym: string) => {
        const price = sym.includes('ETH') ? 3000 : 50000;
        return Promise.resolve({
          symbol: sym.replace('/', ''),
          last: price,
          bid: price * 0.999,
          ask: price * 1.001,
          high: price * 1.02,
          low: price * 0.98,
          volume: 1000,
          quoteVolume: 50000000,
        });
      }),
      fetchKlines: vi.fn().mockImplementation((sym: string) => {
        const basePrice = sym.includes('ETH') ? 3000 : 50000;
        const step = sym.includes('ETH') ? 1.0 : 10.0;
        const now = Date.now();
        const stepMs = 3600000;
        return Promise.resolve(
          Array.from({ length: 60 }, (_, i) => {
            const openTime = now - (60 - i) * stepMs;
            const price = basePrice + i * step;
            return {
              openTime,
              timestamp: openTime,
              closeTime: openTime + stepMs,
              open: price,
              high: price + step * 0.5,
              low: price - step * 0.5,
              close: price,
              volume: 500,
            };
          })
        );
      }),
      fetchBalance: vi.fn().mockResolvedValue({
        free: { USDT: 10000 },
        total: { USDT: 10000 },
      }),
      fetchMarkets: vi.fn().mockResolvedValue([
        { id: 'BTCUSDT', symbol: 'BTC/USDT', quote: 'USDT', active: true, category: 'linear', precision: { amount: 0.001, price: 1.0 }, limits: { cost: { min: 5 }, amount: { min: 0.001, max: 1000 } } },
        { id: 'ETHUSDT', symbol: 'ETH/USDT', quote: 'USDT', active: true, category: 'linear', precision: { amount: 0.01, price: 0.1 }, limits: { cost: { min: 5 }, amount: { min: 0.01, max: 1000 } } },
      ]),
      fetchMarket: vi.fn().mockImplementation(async (sym: string) => {
        const list = [
          { id: 'BTCUSDT', symbol: 'BTC/USDT', quote: 'USDT', active: true, category: 'linear', precision: { amount: 0.001, price: 1.0 }, limits: { cost: { min: 5 }, amount: { min: 0.001, max: 1000 } } },
          { id: 'ETHUSDT', symbol: 'ETH/USDT', quote: 'USDT', active: true, category: 'linear', precision: { amount: 0.01, price: 0.1 }, limits: { cost: { min: 5 }, amount: { min: 0.01, max: 1000 } } },
        ];
        return list.find(m => m.symbol === sym || m.id === sym.replace(/[\/_-]/g, '')) || null;
      }),
      fetchPositions: vi.fn().mockImplementation(async (cat, sym, zero) => (sym && zero ? [{ symbol: sym, positionIdx: 0, size: new BigNumber(0) }] : [])),
      createOrder: vi.fn().mockResolvedValue({
        id: 'ord-mock-123',
        status: 'closed',
        filled: new BigNumber(0.002),
        amount: new BigNumber(0.002),
        average: new BigNumber(50000.0),
        price: new BigNumber(50000.0),
      }),
      supportsOco: vi.fn().mockReturnValue(false),
      createOcoOrder: vi.fn(),
    };

    mockState = {
      id: { toString: () => "mock-dup-lifecycle-do-id" },
      storage: {
        get: async (keyOrKeys: string | string[]) => {
          if (Array.isArray(keyOrKeys)) {
            const res = new Map();
            for (const k of keyOrKeys) {
              if (mockStorage.has(k)) res.set(k, mockStorage.get(k));
            }
            return res;
          }
          return mockStorage.get(keyOrKeys);
        },
        put: async (keyOrEntries: string | Record<string, any>, val?: any) => {
          if (typeof keyOrEntries === 'string') {
            mockStorage.set(keyOrEntries, val);
          } else if (keyOrEntries && typeof keyOrEntries === 'object') {
            for (const [k, v] of Object.entries(keyOrEntries)) {
              mockStorage.set(k, v);
            }
          }
        },
        delete: async (key: string) => mockStorage.delete(key),
        transaction: async (cb: any) => cb({
          get: async (keyOrKeys: string | string[]) => {
            if (Array.isArray(keyOrKeys)) {
              const res = new Map();
              for (const k of keyOrKeys) {
                if (mockStorage.has(k)) res.set(k, mockStorage.get(k));
              }
              return res;
            }
            return mockStorage.get(keyOrKeys);
          },
          put: async (keyOrEntries: string | Record<string, any>, val?: any) => {
            if (typeof keyOrEntries === 'string') {
              mockStorage.set(keyOrEntries, val);
            } else if (keyOrEntries && typeof keyOrEntries === 'object') {
              for (const [k, v] of Object.entries(keyOrEntries)) {
                mockStorage.set(k, v);
              }
            }
          },
          delete: async (key: string) => mockStorage.delete(key),
          list: async (opts?: any) => {
            if (opts?.prefix) {
              const m = new Map();
              for (const [k, v] of mockStorage.entries()) {
                if (k.startsWith(opts.prefix)) m.set(k, v);
              }
              return m;
            }
            return mockStorage;
          }
        }),
        setAlarm: vi.fn(),
        deleteAlarm: vi.fn(),
        list: async (opts?: any) => {
          if (opts?.prefix) {
            const m = new Map();
            for (const [k, v] of mockStorage.entries()) {
              if (k.startsWith(opts.prefix)) m.set(k, v);
            }
            return m;
          }
          return mockStorage;
        },
      },
      blockConcurrencyWhile: async (cb: any) => cb(),
    };

    mockDb = {
      prepare: vi.fn().mockImplementation((query: string) => {
        if (query.includes('PRAGMA table_info')) {
          return {
            all: vi.fn().mockResolvedValue({
              results: [{ name: 'target_entry_price' }, { name: 'entry_status' }],
            }),
          };
        }
        return {
          bind: vi.fn().mockReturnValue({
            all: vi.fn().mockResolvedValue({ results: [] }),
            run: vi.fn().mockResolvedValue({ success: true }),
            first: vi.fn().mockResolvedValue({
              exchange_name: 'bybit',
              exchange_environment: 'demo',
              exchange_connection_status: 'CONNECTED',
              exchange_region: 'global',
              exchange_api_key_iv: 'iv',
              exchange_api_key_encrypted: 'enc',
              exchange_api_key_salt: 'salt',
              exchange_api_secret_encrypted: 'mock_secret',
              exchange_api_secret_iv: 'mock_iv',
            }),
          }),
          all: vi.fn().mockResolvedValue({ results: [] }),
          run: vi.fn().mockResolvedValue({ success: true }),
          first: vi.fn().mockResolvedValue(null),
        };
      }),
    };

    mockEnv = {
      DB: mockDb,
      ENCRYPTION_KEY: "mock_key_0123456789012345678901",
      FCM_SERVER_KEY: "mock_fcm_key",
      ENVIRONMENT: "demo",
      GLOBAL_TRADING_HALT: "false",
    };

    mockStorage.set('approvedCandidateRecord', {
      approvalGeneration: 1,
      userId: 'user-dup-test',
      budgetUsdt: 100,
      approvedSymbols: ['BTC', 'BTCUSDT', 'BTC/USDT', 'ETH', 'ETHUSDT', 'ETH/USDT'],
      approvalState: 'FINAL_APPROVED',
      exchangeName: 'bybit',
      environment: 'demo',
      accountFingerprint: 'bybit:testnet',
      orderType: 'ALL',
      approvedAt: Date.now(),
      expiresAt: Date.now() + 3600_000,
      symbolMetadataSnapshot: {}
    });
    mockStorage.set('activeSessionAuthorization', {
      state: 'ACTIVE_SESSION_AUTHORIZED',
      approvalGeneration: 1,
      alarmGeneration: 1,
      userId: 'user-dup-test',
      budgetUsdt: 100,
      approvedSymbols: ['BTC', 'BTCUSDT', 'BTC/USDT', 'ETH', 'ETHUSDT', 'ETH/USDT'],
      monitoredSymbols: ['BTC/USDT', 'ETH/USDT'],
      exchangeName: 'bybit',
      environment: 'demo',
      accountFingerprint: 'bybit:testnet',
      orderType: 'ALL',
      approvedAt: Date.now(),
      activatedAt: Date.now(),
      authorizedAt: Date.now(),
      symbolMetadataSnapshot: {}
    });

  });

  // --------------------------------------------------------------------------
  // Test 1: Active Alert on BTC/USDT (ScalperV2, 5m) Suppresses Subsequent Signals
  // --------------------------------------------------------------------------
  it("Test 1: Active alert on BTC/USDT suppresses subsequent candidates across all strategies and timeframes on the same normalized ticker", async () => {
    const bot = new TradingBot(mockState, mockEnv);

    mockStorage.set("isActive", true);
    mockStorage.set("userId", "user-dup-test");
    mockStorage.set("strategy", "scalper-v2");
    mockStorage.set("positionSize", 100);
    mockStorage.set("monitoredSymbols", ["BTC/USDT"]);
    mockStorage.set("lock:alarmGeneration", 1);

    // Existing active alert on BTC/USDT (<5m old)
    mockStorage.set("alerts", [
      {
        id: "alert-btc-active-1",
        symbol: "BTC/USDT",
        strategy: "ScalperV2_NEW",
        side: "BUY",
        status: "pending",
        timeframe: "5m",
        generation: 1,
        approvalGeneration: 1,
        source: "AUTONOMOUS",
        timestamp: new Date().toISOString(),
      }
    ]);

    // Subsequent cycle attempts to alert Momentum on 15m for BTC/USDT
    mockExecuteCycle.mockResolvedValue([
      {
        strategyId: 'momentum',
        confidenceScore: 95,
        hasSignal: true,
        metadata: {
          targetTimeframe: '15m',
          signal: {
            type: 'BUY',
            signalPrice: 50100,
            stopLoss: 49000,
            takeProfit: 52000,
            timeframe: '15m',
            riskAssessment: { positionSizeRecommendation: 100 }
          }
        }
      }
    ]);

    await bot.alarm();

    const alerts = mockStorage.get("alerts") || [];
    // Only the pre-existing alert remains; no duplicate alert was created
    expect(alerts.length).toBe(1);
    expect(alerts[0].id).toBe("alert-btc-active-1");
  });

  // --------------------------------------------------------------------------
  // Test 2: Active Alert on BTC/USDT Does NOT Suppress Alert on ETH/USDT
  // --------------------------------------------------------------------------
  it("Test 2: Active alert on BTC/USDT does NOT suppress candidate signals for distinct ticker ETH/USDT", async () => {
    const bot = new TradingBot(mockState, mockEnv);

    mockStorage.set("isActive", true);
    mockStorage.set("userId", "user-dup-test");
    mockStorage.set("strategy", "scalper-v2");
    mockStorage.set("positionSize", 100);
    mockStorage.set("monitoredSymbols", ["BTC/USDT", "ETH/USDT"]);
    mockStorage.set("lock:alarmGeneration", 1);

    mockStorage.set("alerts", [
      {
        id: "alert-btc-active-1",
        symbol: "BTC/USDT",
        strategy: "ScalperV2_NEW",
        side: "BUY",
        status: "pending",
        timeframe: "5m",
        generation: 1,
        approvalGeneration: 1,
        source: "AUTONOMOUS",
        timestamp: new Date().toISOString(),
      }
    ]);

    mockExecuteCycle.mockImplementation((symbol: string) => {
      if (symbol === "BTC/USDT") {
        return Promise.resolve([
          {
            strategyId: 'momentum',
            confidenceScore: 90,
            hasSignal: true,
            metadata: {
              targetTimeframe: '15m',
              signal: {
                type: 'BUY',
                signalPrice: 50000,
                stopLoss: 49000,
                takeProfit: 52000,
                timeframe: '15m',
                riskAssessment: { positionSizeRecommendation: 100 }
              }
            }
          }
        ]);
      } else if (symbol === "ETH/USDT") {
        return Promise.resolve([
          {
            strategyId: 'momentum',
            confidenceScore: 88,
            hasSignal: true,
            metadata: {
              targetTimeframe: '15m',
              signal: {
                type: 'BUY',
                signalPrice: 3000,
                stopLoss: 2900,
                takeProfit: 3200,
                timeframe: '15m',
                riskAssessment: { positionSizeRecommendation: 100 }
              }
            }
          }
        ]);
      }
      return Promise.resolve([]);
    });

    await bot.alarm();

    const alerts = mockStorage.get("alerts") || [];
    // BTC/USDT momentum was suppressed, but ETH/USDT momentum was successfully published!
    expect(alerts.length).toBe(2);
    const ethAlert = alerts.find((a: any) => a.symbol === "ETH/USDT");
    expect(ethAlert).toBeDefined();
    expect(ethAlert.strategy).toBe("momentum_NEW");
    expect(ethAlert.status).toBe("pending");
  });

  // --------------------------------------------------------------------------
  // Test 3: Competing Concurrent Execution Requests for Same Normalized Ticker
  // --------------------------------------------------------------------------
  it("Test 3: Competing concurrent execution requests for same normalized ticker: Request 1 reserves intent, Request 2 rejected with HTTP 423", async () => {
    const bot = new TradingBot(mockState, mockEnv);

    mockStorage.set("isActive", true);
    mockStorage.set("userId", "user-dup-test");
    mockStorage.set("lock:alarmGeneration", 1);

    const nowIso = new Date().toISOString();
    mockStorage.set("alerts", [
      {
        id: "alert-btc-1",
        symbol: "BTC/USDT",
        strategy: "ScalperV2_NEW",
        side: "BUY",
        status: "pending",
        timeframe: "5m",
        generation: 1,
        approvalGeneration: 1,
        source: "AUTONOMOUS",
        positionSize: 100,
        quantity: 0.002,
        signalPrice: 50000,
        targetEntryPrice: 50000,
        timestamp: nowIso,
      },
      {
        id: "alert-btc-2",
        symbol: "BTCUSDT", // Same normalized ticker!
        strategy: "Momentum_NEW",
        side: "BUY",
        status: "pending",
        timeframe: "15m",
        generation: 1,
        approvalGeneration: 1,
        source: "AUTONOMOUS",
        positionSize: 100,
        quantity: 0.002,
        signalPrice: 50000,
        targetEntryPrice: 50000,
        timestamp: nowIso,
      }
    ]);

    // Simulate Request 1 having established its atomic pre-reservation in WAL
    mockStorage.set("intent:order:alert-btc-1", {
      intentId: "alert-btc-1",
      symbol: "BTC/USDT",
      side: "buy",
      status: "INTENT_PERSISTED",
      dispatchedAt: undefined,
      createdAt: Date.now(),
      reconciliationAttemptCount: 0,
      isPreReservation: true
    });

    // Now Request 2 executes for alert-btc-2 on the same normalized symbol
    const req2 = new Request("http://bot/execute-trade", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ alertId: "alert-btc-2" })
    });

    const res2 = await bot.fetch(req2);
    expect(res2.status).toBe(423);
    const body2 = await res2.json<any>();
    expect(body2.code).toBe("CONCURRENT_EXECUTION_BLOCKED");
    expect(body2.error).toContain("alert-btc-1");
  });

  // --------------------------------------------------------------------------
  // Test 4: Pre-Dispatch Failure Safely Releases Ticker Reservation
  // --------------------------------------------------------------------------
  it("Test 4: Pre-dispatch validation failure safely transitions intent to FAILED and unlocks the ticker for future opportunities", async () => {
    const bot = new TradingBot(mockState, mockEnv);

    mockStorage.set("isActive", true);
    mockStorage.set("userId", "user-dup-test");
    mockStorage.set("lock:alarmGeneration", 1);

    const nowIso = new Date().toISOString();
    mockStorage.set("alerts", [
      {
        id: "alert-invalid-size",
        symbol: "BTC/USDT",
        strategy: "ScalperV2_NEW",
        side: "BUY",
        status: "pending",
        timeframe: "5m",
        generation: 1,
        approvalGeneration: 1,
        source: "AUTONOMOUS",
        positionSize: 0, // Invalid position size fails pre-dispatch validation!
        quantity: 0.002,
        signalPrice: 50000,
        targetEntryPrice: 50000,
        timestamp: nowIso,
      }
    ]);

    const req = new Request("http://bot/execute-trade", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ alertId: "alert-invalid-size" })
    });

    const res = await bot.fetch(req);
    expect(res.status).toBe(400);

    // Intent must transition to FAILED with terminalReason
    const walIntent = mockStorage.get("intent:order:alert-invalid-size");
    expect(walIntent).toBeDefined();
    expect(walIntent.status).toBe("FAILED");
    expect(walIntent.terminalReason).toBe("INVALID_ALERT_POSITION_SIZE");

    // The ticker is NOT blocked; a new valid alert on BTC/USDT can now execute without 423
    mockStorage.set("alerts", [
      {
        id: "alert-btc-valid",
        symbol: "BTC/USDT",
        strategy: "ScalperV2_NEW",
        side: "BUY",
        status: "pending",
        timeframe: "5m",
        generation: 1,
        approvalGeneration: 1,
        source: "AUTONOMOUS",
        positionSize: 100,
        quantity: 0.002,
        signalPrice: 50000,
        targetEntryPrice: 50000,
        timestamp: nowIso,
      }
    ]);

    const reqValid = new Request("http://bot/execute-trade", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ alertId: "alert-btc-valid" })
    });

    const resValid = await bot.fetch(reqValid);
    // Did NOT return 423!
    expect(resValid.status).not.toBe(423);
  });

  // --------------------------------------------------------------------------
  // Test 5: Post-Dispatch Ambiguous Timeout Retains Ticker Reservation
  // --------------------------------------------------------------------------
  it("Test 5: Post-dispatch network timeout transitions intent to UNKNOWN/RECONCILIATION_PENDING and maintains ticker lock", async () => {
    // Adapter throws ambiguous network error on wire dispatch
    mockAdapterInstance.createOrder = vi.fn().mockRejectedValue(new Error("ETIMEDOUT: Connection to exchange timed out."));

    const bot = new TradingBot(mockState, mockEnv);

    mockStorage.set("isActive", true);
    mockStorage.set("userId", "user-dup-test");
    mockStorage.set("lock:alarmGeneration", 1);

    const nowIso = new Date().toISOString();
    mockStorage.set("alerts", [
      {
        id: "alert-timeout",
        symbol: "BTC/USDT",
        strategy: "ScalperV2_NEW",
        side: "BUY",
        status: "pending",
        timeframe: "5m",
        generation: 1,
        approvalGeneration: 1,
        source: "AUTONOMOUS",
        positionSize: 100,
        quantity: 0.002,
        signalPrice: 50000,
        targetEntryPrice: 50000,
        timestamp: nowIso,
      }
    ]);

    const req = new Request("http://bot/execute-trade", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ alertId: "alert-timeout" })
    });

    const res = await bot.fetch(req);
    // Ambiguous timeout post-dispatch returns 502
    expect(res.status).toBe(502);

    // Intent must be preserved in UNKNOWN or RECONCILIATION_PENDING, NOT marked FAILED
    const walIntent = mockStorage.get("intent:order:alert-timeout");
    expect(walIntent).toBeDefined();
    expect(['UNKNOWN', 'RECONCILIATION_PENDING']).toContain(walIntent.status);

    // A competing attempt on BTC/USDT MUST be blocked with HTTP 423
    mockStorage.set("alerts", [
      ...(mockStorage.get("alerts") || []),
      {
        id: "alert-btc-competing",
        symbol: "BTC/USDT",
        strategy: "Momentum_NEW",
        side: "BUY",
        status: "pending",
        timeframe: "15m",
        generation: 1,
        approvalGeneration: 1,
        source: "AUTONOMOUS",
        positionSize: 100,
        quantity: 0.002,
        signalPrice: 50000,
        targetEntryPrice: 50000,
        timestamp: nowIso,
      }
    ]);

    const reqCompeting = new Request("http://bot/execute-trade", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ alertId: "alert-btc-competing" })
    });

    const resCompeting = await bot.fetch(reqCompeting);
    expect(resCompeting.status).toBe(423);
    const bodyCompeting = await resCompeting.json<any>();
    expect(['CONCURRENT_EXECUTION_BLOCKED', 'UNPROTECTED_EXPOSURE_LOCK']).toContain(bodyCompeting.code);
  });

  // --------------------------------------------------------------------------
  // Test 6: Confirmed Exchange Position Closure Releases Ticker for New Trades
  // --------------------------------------------------------------------------
  it("Test 6: Active position on BTC/USDT blocks new trades with HTTP 409; confirmed closure releases ticker for new trades", async () => {
    const bot = new TradingBot(mockState, mockEnv);

    mockStorage.set("isActive", true);
    mockStorage.set("userId", "user-dup-test");
    mockStorage.set("lock:alarmGeneration", 1);

    // Active position exists on BTC/USDT
    mockStorage.set("activePositions", [
      {
        id: "pos-btc-open",
        symbol: "BTC/USDT",
        side: "BUY",
        status: "OPEN",
        positionSize: 100,
      }
    ]);

    const nowIso = new Date().toISOString();
    mockStorage.set("alerts", [
      {
        id: "alert-btc-while-open",
        symbol: "BTC/USDT",
        strategy: "ScalperV2_NEW",
        side: "BUY",
        status: "pending",
        timeframe: "5m",
        generation: 1,
        approvalGeneration: 1,
        source: "AUTONOMOUS",
        positionSize: 100,
        quantity: 0.002,
        signalPrice: 50000,
        targetEntryPrice: 50000,
        timestamp: nowIso,
      }
    ]);

    const reqWhileOpen = new Request("http://bot/execute-trade", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ alertId: "alert-btc-while-open" })
    });

    const resWhileOpen = await bot.fetch(reqWhileOpen);
    // Blocked with HTTP 409 SYMBOL_POSITION_CONFLICT
    expect(resWhileOpen.status).toBe(409);
    const bodyWhileOpen = await resWhileOpen.json<any>();
    expect(bodyWhileOpen.error).toBe("SYMBOL_POSITION_CONFLICT");

    // Now simulate position confirmed CLOSED on exchange and storage updated
    mockStorage.set("activePositions", []);

    mockStorage.set("alerts", [
      {
        id: "alert-btc-after-close",
        symbol: "BTC/USDT",
        strategy: "ScalperV2_NEW",
        side: "BUY",
        status: "pending",
        timeframe: "5m",
        generation: 1,
        approvalGeneration: 1,
        source: "AUTONOMOUS",
        positionSize: 100,
        quantity: 0.002,
        signalPrice: 50000,
        targetEntryPrice: 50000,
        timestamp: nowIso,
      }
    ]);

    const reqAfterClose = new Request("http://bot/execute-trade", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ alertId: "alert-btc-after-close" })
    });

    const resAfterClose = await bot.fetch(reqAfterClose);
    // No longer blocked with 409!
    expect(resAfterClose.status).not.toBe(409);
  });

  // --------------------------------------------------------------------------
  // Test 7 (R-1): Connectivity error during reconciliation does not increment missing attempts or release ticker
  // --------------------------------------------------------------------------
  it("Test 7 (R-1): Connectivity errors (EXCHANGE_NOT_REACHABLE) during reconciliation retain UNKNOWN status without releasing ticker", async () => {
    const bot = new TradingBot(mockState, mockEnv);

    mockStorage.set("isActive", true);
    mockStorage.set("userId", "user-dup-test");
    mockStorage.set("lock:alarmGeneration", 1);

    const nowIso = new Date().toISOString();
    // Pre-existing post-dispatch intent in UNKNOWN state from 20 minutes ago
    const oldTimestamp = Date.now() - 20 * 60 * 1000;
    mockStorage.set("intent:order:alert-btc-unreachable", {
      intentId: "alert-btc-unreachable",
      symbol: "BTC/USDT",
      side: "buy",
      orderType: "limit",
      qty: "0.002",
      price: "50000",
      status: "UNKNOWN",
      exchangeName: "bybit",
      createdAt: oldTimestamp,
      reconciliationAttemptCount: 3, // Already 3 attempts
      dispatchedAt: oldTimestamp + 100,
    });

    // Exchange adapter throws connectivity error UnifiedError(EXCHANGE_NOT_REACHABLE)
    const { UnifiedError } = await import("../../src/exchanges/models/UnifiedError");
    mockAdapterInstance.fetchOrder = vi.fn().mockRejectedValue(new UnifiedError("Exchange unreachable", "EXCHANGE_NOT_REACHABLE"));
    mockAdapterInstance.fetchClosedOrders = vi.fn().mockRejectedValue(new UnifiedError("Exchange unreachable", "EXCHANGE_NOT_REACHABLE"));

    // Trigger reconciliation via /execution-status
    const reqStatus = new Request("http://bot/execution-status?positionId=alert-btc-unreachable");
    const resStatus = await bot.fetch(reqStatus);
    expect(resStatus.status).toBe(200);

    // Intent must NOT have transitioned to ORDER_NOT_FOUND_AFTER_EXHAUSTIVE_RECONCILIATION
    const walIntent = mockStorage.get("intent:order:alert-btc-unreachable");
    expect(walIntent).toBeDefined();
    expect(walIntent.status).toBe("UNKNOWN");
    // Attempt count must NOT have incremented on connectivity error
    expect(walIntent.reconciliationAttemptCount).toBe(3);

    // Competing execution attempt on BTC/USDT must still be blocked with 423
    mockStorage.set("alerts", [
      {
        id: "alert-btc-competing-unreachable",
        symbol: "BTC/USDT",
        strategy: "Momentum_NEW",
        side: "BUY",
        status: "pending",
        timeframe: "15m",
        generation: 1,
        approvalGeneration: 1,
        source: "AUTONOMOUS",
        positionSize: 100,
        quantity: 0.002,
        signalPrice: 50000,
        targetEntryPrice: 50000,
        timestamp: nowIso,
      }
    ]);

    const reqComp = new Request("http://bot/execute-trade", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ alertId: "alert-btc-competing-unreachable" })
    });

    const resComp = await bot.fetch(reqComp);
    expect(resComp.status).toBe(423);
  });

  // --------------------------------------------------------------------------
  // Test 8 (R-1): 4 missing lookups with non-zero exchange position does not release ticker
  // --------------------------------------------------------------------------
  it("Test 8 (R-1): Missing order lookups when exchange position exposure is non-zero fails closed and retains ticker lock", async () => {
    const bot = new TradingBot(mockState, mockEnv);

    mockStorage.set("isActive", true);
    mockStorage.set("userId", "user-dup-test");
    mockStorage.set("lock:alarmGeneration", 1);

    const oldTimestamp = Date.now() - 20 * 60 * 1000;
    mockStorage.set("intent:order:alert-btc-pos-active", {
      intentId: "alert-btc-pos-active",
      symbol: "BTC/USDT",
      side: "buy",
      orderType: "limit",
      qty: "0.002",
      price: "50000",
      status: "UNKNOWN",
      exchangeName: "bybit",
      createdAt: oldTimestamp,
      reconciliationAttemptCount: 3,
      dispatchedAt: oldTimestamp + 100,
    });

    // Exchange order queries return 404 / order not found
    const { UnifiedError } = await import("../../src/exchanges/models/UnifiedError");
    mockAdapterInstance.fetchOrder = vi.fn().mockRejectedValue(new UnifiedError("Order not found", "ORDER_NOT_FOUND"));
    mockAdapterInstance.fetchClosedOrders = vi.fn().mockResolvedValue([]);

    // Exchange fetchPositions returns active position with non-zero size!
    mockAdapterInstance.fetchPositions = vi.fn().mockResolvedValue([
      {
        symbol: "BTCUSDT",
        size: new BigNumber(0.002),
        side: "Buy",
      }
    ]);

    const reqStatus = new Request("http://bot/execution-status?positionId=alert-btc-pos-active");
    await bot.fetch(reqStatus);

    // Intent must NOT be marked ORDER_NOT_FOUND_AFTER_EXHAUSTIVE_RECONCILIATION
    const walIntent = mockStorage.get("intent:order:alert-btc-pos-active");
    expect(walIntent.status).not.toBe("ORDER_NOT_FOUND_AFTER_EXHAUSTIVE_RECONCILIATION");
    expect(walIntent.flatnessAffirmativelyVerified).toBeFalsy();

    // Competing trade on BTC/USDT must still be rejected
    mockStorage.set("alerts", [
      {
        id: "alert-btc-comp-pos",
        symbol: "BTC/USDT",
        strategy: "Momentum_NEW",
        side: "BUY",
        status: "pending",
        timeframe: "15m",
        generation: 1,
        approvalGeneration: 1,
        source: "AUTONOMOUS",
        positionSize: 100,
        quantity: 0.002,
        signalPrice: 50000,
        targetEntryPrice: 50000,
        timestamp: new Date().toISOString(),
      }
    ]);

    const reqComp = new Request("http://bot/execute-trade", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ alertId: "alert-btc-comp-pos" })
    });

    const resComp = await bot.fetch(reqComp);
    expect(resComp.status).toBe(423);
  });

  // --------------------------------------------------------------------------
  // Test 9 (R-1): Affirmative exchange proof of zero position and no open orders releases ticker
  // --------------------------------------------------------------------------
  it("Test 9 (R-1): Affirmative exchange proof of zero position and no open orders safely transitions to terminal release", async () => {
    const bot = new TradingBot(mockState, mockEnv);

    mockStorage.set("isActive", true);
    mockStorage.set("userId", "user-dup-test");
    mockStorage.set("lock:alarmGeneration", 1);

    const oldTimestamp = Date.now() - 20 * 60 * 1000;
    mockStorage.set("intent:order:alert-btc-flat", {
      intentId: "alert-btc-flat",
      symbol: "BTC/USDT",
      side: "buy",
      orderType: "limit",
      qty: "0.002",
      price: "50000",
      status: "UNKNOWN",
      exchangeName: "bybit",
      createdAt: oldTimestamp,
      reconciliationAttemptCount: 3,
      dispatchedAt: oldTimestamp + 100,
    });

    const { UnifiedError } = await import("../../src/exchanges/models/UnifiedError");
    mockAdapterInstance.fetchOrder = vi.fn().mockRejectedValue(new UnifiedError("Order not found", "ORDER_NOT_FOUND"));
    mockAdapterInstance.fetchClosedOrders = vi.fn().mockResolvedValue([]);
    mockAdapterInstance.fetchPositions = vi.fn().mockResolvedValue([]); // Flat!
    mockAdapterInstance.fetchOpenOrders = vi.fn().mockResolvedValue([]); // No open orders!

    const reqStatus = new Request("http://bot/execution-status?positionId=alert-btc-flat");
    await bot.fetch(reqStatus);

    const walIntent = mockStorage.get("intent:order:alert-btc-flat");
    expect(walIntent.status).toBe("ORDER_NOT_FOUND_AFTER_EXHAUSTIVE_RECONCILIATION");
    expect(walIntent.flatnessAffirmativelyVerified).toBe(true);

    // Subsequent alert on BTC/USDT can now execute without 423
    mockStorage.set("alerts", [
      {
        id: "alert-btc-new-opportunity",
        symbol: "BTC/USDT",
        strategy: "ScalperV2_NEW",
        side: "BUY",
        status: "pending",
        timeframe: "5m",
        generation: 1,
        approvalGeneration: 1,
        source: "AUTONOMOUS",
        positionSize: 100,
        quantity: 0.002,
        signalPrice: 50000,
        targetEntryPrice: 50000,
        timestamp: new Date().toISOString(),
      }
    ]);

    const reqNew = new Request("http://bot/execute-trade", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ alertId: "alert-btc-new-opportunity" })
    });

    const resNew = await bot.fetch(reqNew);
    expect(resNew.status).not.toBe(423);
  });

  // --------------------------------------------------------------------------
  // Test 10 (R-2): PARTIALLY_FILLED intent blocks competing execution on same normalized ticker
  // --------------------------------------------------------------------------
  it("Test 10 (R-2): PARTIALLY_FILLED intent blocks competing execution requests with HTTP 423 CONCURRENT_EXECUTION_BLOCKED", async () => {
    const bot = new TradingBot(mockState, mockEnv);

    mockStorage.set("isActive", true);
    mockStorage.set("userId", "user-dup-test");
    mockStorage.set("lock:alarmGeneration", 1);

    // Intent in WAL is in state PARTIALLY_FILLED
    mockStorage.set("intent:order:alert-btc-partial", {
      intentId: "alert-btc-partial",
      symbol: "BTC/USDT",
      side: "buy",
      orderType: "limit",
      qty: "0.002",
      price: "50000",
      status: "PARTIALLY_FILLED",
      actualExecutedQuantity: "0.001",
      actualFillPrice: "50000",
      createdAt: Date.now() - 60000,
      dispatchedAt: Date.now() - 59000,
    });

    // Competing trade attempt on normalized ticker BTCUSDT
    mockStorage.set("alerts", [
      {
        id: "alert-btc-competing-partial",
        symbol: "BTCUSDT",
        strategy: "Momentum_NEW",
        side: "BUY",
        status: "pending",
        timeframe: "15m",
        generation: 1,
        approvalGeneration: 1,
        source: "AUTONOMOUS",
        positionSize: 100,
        quantity: 0.002,
        signalPrice: 50000,
        targetEntryPrice: 50000,
        timestamp: new Date().toISOString(),
      }
    ]);

    const reqComp = new Request("http://bot/execute-trade", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ alertId: "alert-btc-competing-partial" })
    });

    const resComp = await bot.fetch(reqComp);
    expect(resComp.status).toBe(423);
    const bodyComp = await resComp.json<any>();
    expect(bodyComp.code).toBe("CONCURRENT_EXECUTION_BLOCKED");
    expect(bodyComp.error).toContain("alert-btc-partial");
    expect(bodyComp.error).toContain("PARTIALLY_FILLED");
  });

  // --------------------------------------------------------------------------
  // Test 11 (R-2): Asynchronous reconciliation durably synchronizes DO activePositions
  // --------------------------------------------------------------------------
  it("Test 11 (R-2): Asynchronous reconciliation of timeout order to PARTIALLY_FILLED durably populates DO activePositions", async () => {
    const bot = new TradingBot(mockState, mockEnv);

    mockStorage.set("isActive", true);
    mockStorage.set("userId", "user-dup-test");
    mockStorage.set("lock:alarmGeneration", 1);
    mockStorage.set("activePositions", []); // Initially empty in DO storage!

    // Intent in UNKNOWN state from timeout
    mockStorage.set("intent:order:alert-btc-sync", {
      intentId: "alert-btc-sync",
      symbol: "BTC/USDT",
      side: "buy",
      orderType: "limit",
      qty: "0.002",
      price: "50000",
      status: "UNKNOWN",
      exchangeName: "bybit",
      createdAt: Date.now() - 10000,
      dispatchedAt: Date.now() - 9000,
      reconciliationAttemptCount: 0,
      payloadSnapshot: {
        symbol: "BTC/USDT",
        side: "BUY",
        orderType: "LIMIT",
        price: 50000,
        qty: 0.002,
        strategy: "ScalperV2_NEW"
      }
    });

    // Exchange reports partially filled order
    mockAdapterInstance.fetchOrder = vi.fn().mockResolvedValue({
      id: "ord-bybit-partial-123",
      status: "partially_filled",
      filled: new BigNumber(0.001),
      amount: new BigNumber(0.002),
      average: new BigNumber(50000.0),
      price: new BigNumber(50000.0),
    });

    // Run reconciliation via execution status
    const reqStatus = new Request("http://bot/execution-status?positionId=alert-btc-sync");
    await bot.fetch(reqStatus);

    // Verify DO storage activePositions is durably synchronized!
    const activePositions = mockStorage.get("activePositions");
    expect(activePositions).toBeDefined();
    expect(activePositions.length).toBe(1);
    expect(activePositions[0].id).toBe("alert-btc-sync");
    expect(activePositions[0].symbol).toBe("BTC/USDT");
    expect(activePositions[0].entryStatus).toBe("PARTIALLY_FILLED");
    expect(activePositions[0].status).toBe("OPEN");
    expect(activePositions[0].filledQuantity).toBe(0.001);

    // Even if WAL intent is cleared or different alert arrives, DO activePositions check blocks competing order with 409
    mockStorage.set("alerts", [
      {
        id: "alert-btc-comp-synced",
        symbol: "BTC/USDT",
        strategy: "Momentum_NEW",
        side: "BUY",
        status: "pending",
        timeframe: "15m",
        generation: 1,
        approvalGeneration: 1,
        source: "AUTONOMOUS",
        positionSize: 100,
        quantity: 0.002,
        signalPrice: 50000,
        targetEntryPrice: 50000,
        timestamp: new Date().toISOString(),
      }
    ]);

    const reqComp = new Request("http://bot/execute-trade", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ alertId: "alert-btc-comp-synced" })
    });

    const resComp = await bot.fetch(reqComp);
    // Blocked by either 409 SYMBOL_POSITION_CONFLICT or 423
    expect([409, 423]).toContain(resComp.status);
  });

  // --------------------------------------------------------------------------
  // Test 12 (DEF-02): Concurrency Safety Invariant Across Alarm and Execution
  // --------------------------------------------------------------------------
  it("Test 12 (DEF-02): Synchronous pre-persistence fencing and atomic WAL reservation prevent duplicate executable exposure", async () => {
    const bot = new TradingBot(mockState, mockEnv);

    mockStorage.set("isActive", true);
    mockStorage.set("userId", "user-def02-concurrency");
    mockStorage.set("strategy", "ScalperV2");
    mockStorage.set("positionSize", 100);
    mockStorage.set("coinId", "BTC/USDT");
    mockStorage.set("monitoredSymbols", ["BTC/USDT"]);
    mockStorage.set("lock:alarmGeneration", 1);
    mockStorage.set("alerts", []);
    mockStorage.set("activePositions", []);
    mockStorage.set('approvedCandidateRecord', {
      approvalGeneration: 1,
      userId: 'user-def02-concurrency',
      budgetUsdt: 100,
      approvedSymbols: ['BTC', 'BTCUSDT', 'BTC/USDT'],
      approvalState: 'FINAL_APPROVED',
      exchangeName: 'bybit',
      environment: 'demo',
      accountFingerprint: 'bybit:testnet',
      orderType: 'ALL',
      approvedAt: Date.now(),
      expiresAt: Date.now() + 3600_000,
      symbolMetadataSnapshot: {}
    });
    mockStorage.set('activeSessionAuthorization', {
      state: 'ACTIVE_SESSION_AUTHORIZED',
      approvalGeneration: 1,
      alarmGeneration: 1,
      userId: 'user-def02-concurrency',
      budgetUsdt: 100,
      approvedSymbols: ['BTC', 'BTCUSDT', 'BTC/USDT'],
      monitoredSymbols: ['BTC/USDT'],
      exchangeName: 'bybit',
      environment: 'demo',
      accountFingerprint: 'bybit:testnet',
      orderType: 'ALL',
      approvedAt: Date.now(),
      activatedAt: Date.now(),
      authorizedAt: Date.now(),
      symbolMetadataSnapshot: {}
    });

    mockExecuteCycle.mockResolvedValue([
      {
        strategyId: 'ScalperV2',
        confidenceScore: 90,
        hasSignal: true,
        metadata: {
          targetTimeframe: '5m',
          signal: {
            type: 'BUY',
            signalPrice: 50000,
            stopLoss: 49500,
            takeProfit: 51000,
            timeframe: '5m',
            riskAssessment: { positionSizeRecommendation: 100 }
          }
        }
      }
    ]);

    // Ensure constructor recovery promise has completed before setting scenario state
    await (bot as any).ensureInitialized();

    // Scenario A: Trade execution is currently in flight when alarm reaches pre-persistence check
    mockStorage.set("isExecutingTrade", true);
    (bot as any).isExecutingTrade = true;
    await bot.alarm();

    // In-flight mutex must have discarded the alert
    const alertsA = mockStorage.get("alerts") || [];
    expect(alertsA.length).toBe(0);

    // Scenario B: Trade execution finishes, normal alarm generates a single alert
    mockStorage.set("isExecutingTrade", false);
    (bot as any).isExecutingTrade = false;
    await bot.alarm();

    const alertsB = mockStorage.get("alerts") || [];
    expect(alertsB.length).toBe(1);
    const alertId = alertsB[0].id;
    expect(alertsB[0].symbol).toBe("BTC/USDT");
    expect(alertsB[0].status).toBe("pending");

    // Scenario C: Immediate subsequent alarm cycle (< 300s) detects prePersistActiveAlert
    // and strictly suppresses candidate generation to prevent duplicate alert spam
    await bot.alarm();
    const alertsC = mockStorage.get("alerts") || [];
    expect(alertsC.length).toBe(1); // Still exactly 1 alert, no duplicate added!

    // Scenario D: Competing concurrent execution requests for this alert
    // First request acquires atomic WAL transaction and executes
    const req1 = new Request("http://bot/execute-trade", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ alertId })
    });
    const res1 = await bot.fetch(req1);
    expect(res1.status).toBe(200);

    // Duplicate execution request with the same alertId is idempotently blocked from re-dispatch
    const reqDup = new Request("http://bot/execute-trade", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ alertId })
    });
    const resDup = await bot.fetch(reqDup);
    const bodyDup = await resDup.json<any>();
    expect(bodyDup.code).toBe("DUPLICATE_DISPATCH_BLOCKED");

    // Competing execution request on same normalized ticker while position is active is strictly blocked (HTTP 409/423)
    mockStorage.set("alerts", [
      ...(mockStorage.get("alerts") || []),
      {
        id: "alert-btc-competing",
        symbol: "BTC/USDT",
        strategy: "Momentum_NEW",
        side: "BUY",
        status: "pending",
        timeframe: "15m",
        generation: 1,
        approvalGeneration: 1,
        source: "AUTONOMOUS",
        positionSize: 100,
        quantity: 0.002,
        signalPrice: 50000,
        targetEntryPrice: 50000,
        timestamp: new Date().toISOString(),
      }
    ]);
    const reqComp = new Request("http://bot/execute-trade", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ alertId: "alert-btc-competing" })
    });
    const resComp = await bot.fetch(reqComp);
    expect([409, 423]).toContain(resComp.status);

    // Concurrency invariant proven: exactly one order executed on exchange, zero duplicate exposure
    expect(mockAdapterInstance.createOrder).toHaveBeenCalledTimes(1);
  });
});

