import { describe, it, expect, vi, beforeEach } from "vitest";
import BigNumber from "bignumber.js";
import { TradingBot, TradeAlert } from "../../src/trading-bot";
import { ExchangeManager } from "../../src/exchanges";
import { UnifiedError } from "../../src/exchanges/models/UnifiedError";
import { ReconciliationEngine } from "../../src/engine/reconciliation/ReconciliationEngine";
import { selectBoundedDiscoveryMarkets } from "../../src/handlers/exchange";
import { CoordinatorCandleProvider, MarketDataEngine } from "../../src/engine/market-data";

vi.mock("../../src/crypto", () => ({
  decrypt: vi.fn().mockResolvedValue("mocked_secret_key"),
}));

const mockExecuteIdempotentOrder = vi.fn();
const mockFetchPositions = vi.fn().mockImplementation(async (_cat: any, sym: any, zero: any) =>
  sym && zero ? [{ symbol: sym, positionIdx: 0, size: { toNumber: () => 0 } }] : [],
);

vi.mock("../../src/exchanges", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    ExchangeManager: {
      getProvider: vi.fn().mockResolvedValue({
        fetchTicker: vi.fn().mockResolvedValue({
          symbol: "SOLUSDT",
          last: 140,
          bid: 139.9,
          ask: 140.1,
          high: 145,
          low: 135,
          volume: 100000,
          quoteVolume: 14000000,
        }),
        fetchKlines: vi.fn().mockResolvedValue([]),
        fetchBalance: vi.fn().mockResolvedValue({ free: { USDT: 10000 }, total: { USDT: 10000 } }),
        fetchMarkets: vi.fn().mockResolvedValue([
          {
            id: "SOLUSDT",
            symbol: "SOL/USDT",
            quote: "USDT",
            active: true,
            category: "linear",
            precision: { amount: 0.1, price: 0.01 },
            limits: { cost: { min: 5 }, amount: { min: 0.1, max: 10000 } },
          },
        ]),
        fetchMarket: vi.fn().mockResolvedValue({
          id: "SOLUSDT",
          symbol: "SOL/USDT",
          quote: "USDT",
          active: true,
          category: "linear",
          precision: { amount: 0.1, price: 0.01 },
          limits: { cost: { min: 5 }, amount: { min: 0.1, max: 10000 } },
        }),
        fetchPositions: (...args: any[]) => mockFetchPositions(...args),
        fetchOpenOrders: vi.fn().mockResolvedValue([]),
        fetchOrderHistory: vi.fn().mockResolvedValue([]),
        fetchMyTrades: vi.fn().mockResolvedValue([]),
        createOrder: vi.fn(),
        supportsOco: vi.fn().mockReturnValue(false),
        createOcoOrder: vi.fn(),
      }),
      executeIdempotentOrder: (...args: any[]) => mockExecuteIdempotentOrder(...args),
      executeIdempotentOcoOrder: vi.fn(),
    },
    normalizeEnvironment: vi.fn().mockReturnValue("demo"),
    normalizeRegion: vi.fn().mockReturnValue("global"),
  };
});

function createBotHarness(alertId: string) {
  const mockStorage = new Map<string, any>();
  let alarmScheduledAt: number | null = null;

  const mockState: any = {
    id: { toString: () => `do-${alertId}` },
    storage: {
      get: async (keyOrKeys: string | string[]) => {
        if (Array.isArray(keyOrKeys)) {
          const res = new Map();
          for (const k of keyOrKeys) if (mockStorage.has(k)) res.set(k, mockStorage.get(k));
          return res;
        }
        return mockStorage.get(keyOrKeys);
      },
      put: async (keyOrEntries: string | Record<string, any>, val?: any) => {
        if (typeof keyOrEntries === "string") {
          mockStorage.set(keyOrEntries, val);
        } else if (keyOrEntries && typeof keyOrEntries === "object") {
          for (const [k, v] of Object.entries(keyOrEntries)) {
            mockStorage.set(k, v);
          }
        }
      },
      delete: async (k: string) => mockStorage.delete(k),
      list: async ({ prefix }: { prefix?: string } = {}) => {
        const map = new Map();
        for (const [k, v] of mockStorage.entries()) {
          if (!prefix || k.startsWith(prefix)) map.set(k, v);
        }
        return map;
      },
      setAlarm: async (ts: number) => {
        alarmScheduledAt = ts;
      },
      transaction: async (closure: (txn: any) => Promise<any>) =>
        closure({
          get: async (k: string) => mockStorage.get(k),
          put: async (k: string, v: any) => mockStorage.set(k, v),
          delete: async (k: string) => mockStorage.delete(k),
          list: async () => new Map(mockStorage),
        }),
    },
    blockConcurrencyWhile: async (fn: () => Promise<any>) => fn(),
    waitUntil: (p: Promise<any>) => p,
  };

  const mockDb: any = {
    prepare: vi.fn().mockImplementation(() => ({
      bind: vi.fn().mockImplementation(() => ({
        first: vi.fn().mockResolvedValue({
          exchange_name: "bybit",
          exchange_environment: "demo",
          exchange_connection_status: "CONNECTED",
          exchange_api_key_encrypted: "mock_enc_key",
          exchange_api_key_iv: "mock_iv",
          exchange_api_key_salt: "mock_salt",
          exchange_api_secret_encrypted: "mock_enc_secret",
          exchange_api_secret_iv: "mock_iv",
          exchange_api_secret_salt: "mock_salt",
          fcm_token: "live-device-token",
        }),
        run: vi.fn().mockResolvedValue({ success: true }),
        all: vi.fn().mockResolvedValue({ results: [] }),
      })),
      all: vi.fn().mockResolvedValue({ results: [{ name: "target_entry_price" }, { name: "entry_status" }] }),
    })),
  };

  const alert: TradeAlert = {
    id: alertId,
    symbol: "SOL/USDT",
    side: "BUY",
    entryPrice: 140,
    signalPrice: 140,
    stopLoss: 135,
    takeProfit: 150,
    estimatedPnl: 10,
    positionSize: 50,
    quantity: 0.3,
    isExecutable: true,
    strategy: "Momentum_NEW",
    timestamp: new Date().toISOString(),
    status: "pending",
    generation: 1,
    approvalGeneration: 1,
    source: "AUTONOMOUS",
    dispatchState: "SENT",
  };

  mockStorage.set("userId", "user-grafana-test");
  mockStorage.set("isActive", true);
  mockStorage.set("lock:alarmGeneration", 1);
  mockStorage.set("strategy", "Momentum");
  mockStorage.set("coinId", "SOL/USDT");
  mockStorage.set("alerts", [alert]);
  mockStorage.set("approvedCandidateRecord", {
    approvalGeneration: 1,
    userId: "user-grafana-test",
    budgetUsdt: 50,
    approvedSymbols: ["SOLUSDT", "SOL/USDT"],
    approvalState: "FINAL_APPROVED",
    exchangeName: "bybit",
    environment: "demo",
    accountFingerprint: "bybit:testnet",
    orderType: "ALL",
    approvedAt: Date.now(),
    expiresAt: Date.now() + 3600_000,
    symbolMetadataSnapshot: {},
  });
  mockStorage.set("activeSessionAuthorization", {
    state: "ACTIVE_SESSION_AUTHORIZED",
    approvalGeneration: 1,
    alarmGeneration: 1,
    userId: "user-grafana-test",
    budgetUsdt: 50,
    approvedSymbols: ["SOLUSDT", "SOL/USDT"],
    monitoredSymbols: ["SOL/USDT"],
    exchangeName: "bybit",
    environment: "demo",
    accountFingerprint: "bybit:testnet",
    orderType: "ALL",
    approvedAt: Date.now(),
    activatedAt: Date.now(),
    authorizedAt: Date.now(),
    symbolMetadataSnapshot: {},
  });
  mockStorage.set(`executionAuth:${alert.id}`, {
    grantId: `grant-${alert.id}`,
    alertId: alert.id,
    userId: "user-grafana-test",
    alarmGeneration: 1,
    approvalGeneration: 1,
    symbol: "SOLUSDT",
    side: "BUY",
    budgetUsdt: 50,
    approvedQuantity: 0.3,
    signalPrice: 140,
    stopLoss: 135,
    takeProfit: 150,
    exchangeName: "bybit",
    environment: "demo",
    accountFingerprint: "bybit:testnet",
    issuedAt: Date.now(),
    expiresAt: null,
    status: "ACTIVE",
    consumedAt: null,
    revokedAt: null,
    revocationReason: null,
  });

  const mockEnv: any = { DB: mockDb, ENVIRONMENT: "demo", ENCRYPTION_KEY: "test-encryption-key" };
  const bot = new TradingBot(mockState, mockEnv);

  return {
    bot,
    alert,
    mockStorage,
    getAlarmScheduledAt: () => alarmScheduledAt,
  };
}

describe("Grafana Telemetry Production Remediation — Safety & Correctness", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("1. Excludes Bybit TradFi stock, ETF, commodity, and forex linear contracts dynamically using instrument metadata", () => {
    const markets = [
      {
        id: "SOLUSDT",
        symbol: "SOL/USDT",
        quote: "USDT",
        category: "linear",
        contractType: "LinearPerpetual",
        symbolType: "",
        marketRegion: "",
        underlyingTicker: "",
        active: true,
        precision: { amount: 0.1 },
        limits: { amount: { min: 0.1 }, cost: { min: 5 } },
      },
      {
        id: "MUUSDT",
        symbol: "MU/USDT",
        quote: "USDT",
        category: "linear",
        contractType: "LinearPerpetual",
        symbolType: "stock",
        marketRegion: "US",
        underlyingTicker: "MU",
        active: true,
        precision: { amount: 0.01 },
        limits: { amount: { min: 0.01 }, cost: { min: 5 } },
      },
      {
        id: "BRANDNEWSTOCKUSDT",
        symbol: "BRANDNEWSTOCK/USDT",
        quote: "USDT",
        category: "linear",
        contractType: "LinearPerpetual",
        symbolType: "stock",
        marketRegion: "US",
        underlyingTicker: "BNS",
        active: true,
        precision: { amount: 0.01 },
        limits: { amount: { min: 0.01 }, cost: { min: 5 } },
      },
      {
        id: "NEWETFUSDT",
        symbol: "NEWETF/USDT",
        quote: "USDT",
        category: "linear",
        contractType: "LinearPerpetual",
        symbolType: "ETF",
        active: true,
        precision: { amount: 0.01 },
        limits: { amount: { min: 0.01 }, cost: { min: 5 } },
      },
      {
        id: "INNOVCOINUSDT",
        symbol: "INNOVCOIN/USDT",
        quote: "USDT",
        category: "linear",
        contractType: "LinearPerpetual",
        symbolType: "innovation",
        marketRegion: "",
        underlyingTicker: "",
        active: true,
        precision: { amount: 0.1 },
        limits: { amount: { min: 0.1 }, cost: { min: 5 } },
      },
    ];

    const tickers = markets.map((m) => ({
      symbol: m.symbol,
      last: 100,
      bid: 99.95,
      ask: 100.05,
      high: 105,
      low: 95,
      quoteVolume: 50_000_000,
    }));

    const selected = selectBoundedDiscoveryMarkets(markets, tickers, 50, 8);
    const symbols = selected.map((m) => m.symbol);

    expect(symbols).toContain("SOL/USDT");
    expect(symbols).toContain("INNOVCOIN/USDT");
    expect(symbols).not.toContain("MU/USDT");
    expect(symbols).not.toContain("BRANDNEWSTOCK/USDT");
    expect(symbols).not.toContain("NEWETF/USDT");
  });

  it("2. Treats Bybit retCode 110126 (UnifiedError INVALID_REQUEST / HTTP 200) as deterministic rejection with ZERO reconciliation storm", async () => {
    const { bot, alert, mockStorage, getAlarmScheduledAt } = createBotHarness("alert-bybit-110126");
    const reconcileSpy = vi.spyOn(ReconciliationEngine, "reconcile");

    const bybit110126 = new UnifiedError(
      "Bybit [110126]: You must sign the required agreement before trading this contract.",
      "INVALID_REQUEST",
      110126,
      "You must sign the required agreement before trading this contract.",
      200,
    );
    (bybit110126 as any).rawCode = 110126;
    (bybit110126 as any).retCode = 110126;
    (bybit110126 as any).rawStatus = 200;

    mockExecuteIdempotentOrder.mockRejectedValueOnce(bybit110126);

    try {
      await bot.fetch(
        new Request("http://bot/init", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ userId: "user-grafana-test" }),
        }),
      );

      const execRes = await bot.fetch(
        new Request("http://bot/execute-trade", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            alertId: alert.id,
            symbol: "SOL/USDT",
            side: "BUY",
            quantity: 0.3,
            requireApprovedQuantity: true,
          }),
        }),
      );

      expect(execRes.status).not.toBe(502); // Must NOT become EXECUTION_OUTCOME_AMBIGUOUS
      const body: any = await execRes.json();
      expect(body.success).toBe(false);
      expect(JSON.stringify(body)).toContain("110126");

      // Zero reconciliation attempts, zero exposure lock, intent marked FAILED immediately
      expect(reconcileSpy).not.toHaveBeenCalled();
      expect(mockStorage.get("lock:unprotectedExposure")).toBeUndefined();
      const savedIntent = mockStorage.get(`intent:order:${alert.id}`);
      expect(savedIntent?.status).toBe("FAILED");
      expect(getAlarmScheduledAt()).toBeNull();
    } finally {
      reconcileSpy.mockRestore();
    }
  });

  it("3. Preserves fail-closed WAL reconciliation for Bybit 110072 (duplicate orderLinkId) and 10016 (system error)", async () => {
    for (const [code, msg] of [
      [110072, "OrderLinkId is not unique"],
      [10016, "System error, please try again later"],
    ] as const) {
      const { bot, alert, mockStorage } = createBotHarness(`alert-ambig-${code}`);
      const reconcileSpy = vi.spyOn(ReconciliationEngine, "reconcile").mockImplementation(async (_adapter, intent) => ({
        ...intent,
        status: "RECONCILIATION_PENDING",
      }));

      const err = new UnifiedError(`Bybit [${code}]: ${msg}`, "INVALID_REQUEST", code, msg, 200);
      (err as any).rawCode = code;
      (err as any).retCode = code;
      mockExecuteIdempotentOrder.mockRejectedValueOnce(err);

      try {
        await bot.fetch(
          new Request("http://bot/init", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ userId: "user-grafana-test" }),
          }),
        );

        const execRes = await bot.fetch(
          new Request("http://bot/execute-trade", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              alertId: alert.id,
              symbol: "SOL/USDT",
              side: "BUY",
              quantity: 0.3,
              requireApprovedQuantity: true,
            }),
          }),
        );

        expect(execRes.status).toBe(502); // Ambiguous outcome MUST reconcile & lock exposure
        expect(reconcileSpy).toHaveBeenCalledTimes(1);
        expect(mockStorage.get("lock:unprotectedExposure")).toBeDefined();
      } finally {
        reconcileSpy.mockRestore();
      }
    }
  });

  it("4. CoordinatorCandleProvider normalizes JSON string ticker fields to BigNumber and serves MarketDataEngine without direct adapter HTTP calls", async () => {
    const now = Date.now();
    const klines = Array.from({ length: 20 }, (_, i) => ({
      openTime: now - (20 - i) * 5 * 60 * 1000,
      open: 140 + i * 0.1,
      high: 141 + i * 0.1,
      low: 139 + i * 0.1,
      close: 140.5 + i * 0.1,
      volume: 1000,
    }));

    const getSingleTicker = vi.fn().mockResolvedValue({
      symbol: "SOL/USDT",
      last: "142.35",
      bid: "142.30",
      ask: "142.40",
      high: "148.00",
      low: "136.00",
      volume: "500000",
      quoteVolume: "71000000",
    });
    const getKlines = vi.fn().mockResolvedValue(klines);

    const provider = new CoordinatorCandleProvider({ getSingleTicker, getKlines });
    const ticker = await provider.fetchTicker("SOL/USDT");
    expect(ticker).not.toBeNull();
    expect(ticker!.last).toBeInstanceOf(BigNumber);
    expect(ticker!.last.toNumber()).toBeCloseTo(142.35, 4);

    const engine = new MarketDataEngine(provider);
    const snapshot = await engine.getSnapshot("SOL/USDT", ["5m"], 20);
    expect(snapshot.currentPrice).toBeCloseTo(142.35, 4);
    expect(snapshot.candles["5m"].length).toBe(20);
    // In-request cache ensures getSingleTicker was only called ONCE across direct fetchTicker + getSnapshot
    expect(getSingleTicker).toHaveBeenCalledTimes(1);
    expect(getKlines).toHaveBeenCalledTimes(1);
    expect(ExchangeManager.getProvider).not.toHaveBeenCalled();
  });

  it("5. TradingBot /wallet-balance serves USDT balance from region-pinned DO with 30s cache to eliminate stateless Worker WAF 403s", async () => {
    const { bot } = createBotHarness("alert-wallet-bal");
    const fetchBalanceMock = vi.fn().mockResolvedValue([
      { currency: "USDT", free: new BigNumber(1234.56), used: new BigNumber(0), total: new BigNumber(1234.56) },
    ]);
    (ExchangeManager.getProvider as any).mockResolvedValueOnce({
      fetchBalance: fetchBalanceMock,
    });

    const resp1 = await bot.fetch(new Request("http://bot/wallet-balance?userId=user-grafana-test"));
    expect(resp1.status).toBe(200);
    const body1: any = await resp1.json();
    expect(body1.success).toBe(true);
    expect(body1.usdtBalance).toBeCloseTo(1234.56, 2);
    expect(body1.cached).toBe(false);

    // Second preview poll within 30s MUST hit DO cache (zero extra Bybit /v5/account/wallet-balance calls)
    const resp2 = await bot.fetch(new Request("http://bot/wallet-balance?userId=user-grafana-test"));
    expect(resp2.status).toBe(200);
    const body2: any = await resp2.json();
    expect(body2.success).toBe(true);
    expect(body2.usdtBalance).toBeCloseTo(1234.56, 2);
    expect(body2.cached).toBe(true);
    expect(fetchBalanceMock).toHaveBeenCalledTimes(1);
  });
});
