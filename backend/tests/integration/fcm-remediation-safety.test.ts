import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { webcrypto } from "node:crypto";
import {
  sendTradeNotification,
  sendTradeFillNotification,
  resetOAuthTokenCacheForTesting,
  FILL_FCM_MAX_TIMEOUT_MS,
} from "../../src/handlers/notifications";
import { TradingBot, TradeAlert } from "../../src/trading-bot";
import { ExchangeManager } from "../../src/exchanges";
import { BackendDiagnosticSink } from "../../src/telemetry/BackendDiagnosticSink";

vi.mock("../../src/crypto", () => ({
  decrypt: vi.fn().mockResolvedValue("mocked_secret_key"),
}));

vi.mock("../../src/exchanges", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    ExchangeManager: {
      getProvider: vi.fn().mockResolvedValue({
        fetchTicker: vi.fn().mockResolvedValue({
          symbol: "BTCUSDT",
          last: 50100,
          bid: 50090,
          ask: 50110,
          high: 51000,
          low: 49000,
          volume: 100,
          quoteVolume: 5010000,
        }),
        fetchKlines: vi.fn().mockResolvedValue([]),
        fetchBalance: vi.fn().mockResolvedValue({ free: { USDT: 10000 }, total: { USDT: 10000 } }),
        fetchMarkets: vi.fn().mockResolvedValue([
          {
            id: "BTCUSDT",
            symbol: "BTC/USDT",
            quote: "USDT",
            active: true,
            category: "linear",
            precision: { amount: 0.001, price: 1.0 },
            limits: { cost: { min: 5 }, amount: { min: 0.001, max: 1000 } },
          },
        ]),
        fetchMarket: vi.fn().mockResolvedValue({
          id: "BTCUSDT",
          symbol: "BTC/USDT",
          quote: "USDT",
          active: true,
          category: "linear",
          precision: { amount: 0.001, price: 1.0 },
          limits: { cost: { min: 5 }, amount: { min: 0.001, max: 1000 } },
        }),
        fetchPositions: vi.fn().mockImplementation(async (_cat: any, sym: any, zero: any) =>
          sym && zero ? [{ symbol: sym, positionIdx: 0, size: { toNumber: () => 0 } }] : [],
        ),
        createOrder: vi.fn().mockResolvedValue({
          id: "ord-fcm10-123",
          status: "closed",
          filled: { toNumber: () => 0.02 },
          amount: { toNumber: () => 0.02 },
          average: { toNumber: () => 50100 },
        }),
        supportsOco: vi.fn().mockReturnValue(false),
        createOcoOrder: vi.fn(),
      }),
      executeIdempotentOrder: vi.fn().mockResolvedValue({
        id: "ord-fcm10-123",
        status: "closed",
        filled: { toNumber: () => 0.02 },
        amount: { toNumber: () => 0.02 },
        average: { toNumber: () => 50100 },
      }),
      executeIdempotentOcoOrder: vi.fn(),
    },
    normalizeEnvironment: vi.fn().mockReturnValue("demo"),
    normalizeRegion: vi.fn().mockReturnValue("global"),
  };
});

async function generateEphemeralPkcs8Pem(): Promise<string> {
  const pair = await webcrypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const pkcs8 = await webcrypto.subtle.exportKey("pkcs8", pair.privateKey);
  const b64 = Buffer.from(pkcs8).toString("base64");
  const lines = b64.match(/.{1,64}/g)?.join("\n") || b64;
  return `-----BEGIN PRIVATE KEY-----\n${lines}\n-----END PRIVATE KEY-----\n`;
}

function createMockDb(initialToken: string | null = "device-token-abc") {
  const queries: Array<{ sql: string; args: unknown[] }> = [];
  let currentToken = initialToken;
  const db: any = {
    queries,
    getToken: () => currentToken,
    setToken: (t: string | null) => {
      currentToken = t;
    },
    prepare: vi.fn().mockImplementation((sql: string) => ({
      bind: vi.fn().mockImplementation((...args: unknown[]) => {
        queries.push({ sql, args });
        return {
          first: vi.fn().mockImplementation(async () => {
            if (sql.includes("SELECT fcm_token FROM users")) {
              return { fcm_token: currentToken };
            }
            return {
              exchange_name: "bybit",
              exchange_environment: "demo",
              exchange_connection_status: "CONNECTED",
              exchange_api_key_encrypted: "mock_enc_key",
              exchange_api_key_iv: "mock_iv",
              exchange_api_key_salt: "mock_salt",
              exchange_api_secret_encrypted: "mock_enc_secret",
              exchange_api_secret_iv: "mock_iv",
              exchange_api_secret_salt: "mock_salt",
              fcm_token: currentToken,
            };
          }),
          run: vi.fn().mockImplementation(async () => {
            if (sql.includes("UPDATE users SET fcm_token = NULL WHERE id = ? AND fcm_token = ?")) {
              const expectedToken = args[1];
              if (currentToken === expectedToken) {
                currentToken = null;
              }
            }
            return { success: true };
          }),
          all: vi.fn().mockResolvedValue({ results: [] }),
        };
      }),
      all: vi.fn().mockResolvedValue({ results: [{ name: "target_entry_price" }, { name: "entry_status" }] }),
    })),
  };
  return db;
}

describe("FCM Remediation & Financial Safety Suite (FCM-01, FCM-04, FCM-06, FCM-10)", () => {
  let validPem: string;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(async () => {
    resetOAuthTokenCacheForTesting();
    validPem = await generateEphemeralPkcs8Pem();
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("1. Normalizes quoted & escaped-newline PEM keys and sends data-only high-priority FCM v1 payload for TRADE_ALERT", async () => {
    const db = createMockDb("valid-fcm-token-1");
    const quotedEscapedPem = `"${validPem.replace(/\n/g, "\\n")}"`;
    const env: any = {
      DB: db,
      FCM_PROJECT_ID: " cryptopulse-71537 ",
      FCM_CLIENT_EMAIL: " firebase-adminsdk-fbsvc@cryptopulse-71537.iam.gserviceaccount.com ",
      FCM_PRIVATE_KEY: quotedEscapedPem,
    };

    let capturedFcmUrl = "";
    let capturedFcmBody: any = null;
    globalThis.fetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes("oauth2.googleapis.com/token")) {
        return new Response(JSON.stringify({ access_token: "ya29.test-token", expires_in: 3600 }), { status: 200 });
      }
      if (url.includes("fcm.googleapis.com/v1/projects/")) {
        capturedFcmUrl = url;
        capturedFcmBody = JSON.parse(init?.body as string);
        return new Response(JSON.stringify({ name: "projects/cryptopulse-71537/messages/msg-alert-001" }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const result = await sendTradeNotification(
      env,
      "user-1",
      "alert-data-only-1",
      {
        symbol: "BTC/USDT",
        side: "BUY",
        entryPrice: 90000,
        stopLoss: 89000,
        takeProfit: 92000,
        strategy: "ScalperV2_NEW",
        quantity: 0.01,
        isExecutable: true,
      },
      new BackendDiagnosticSink({ db: null }),
      240,
    );

    expect(result.success).toBe(true);
    expect(result.outcome).toBe("SUCCESS");
    expect(result.messageId).toBe("projects/cryptopulse-71537/messages/msg-alert-001");
    expect(capturedFcmUrl).toBe("https://fcm.googleapis.com/v1/projects/cryptopulse-71537/messages:send");
    // Data-only: no top-level notification block so FcmService.onMessageReceived runs in background/terminated
    expect(capturedFcmBody.message.notification).toBeUndefined();
    expect(capturedFcmBody.message.android.priority).toBe("high");
    expect(capturedFcmBody.message.android.ttl).toBe("240s");
    expect(capturedFcmBody.message.data.title).toContain("Trade Signal: BUY BTC/USDT");
    expect(capturedFcmBody.message.data.body).toContain("BTC/USDT");
    expect(capturedFcmBody.message.data.type).toBe("TRADE_ALERT");
    expect(capturedFcmBody.message.data.isExecutable).toBe("true");
  });

  it("2. Sends data-only high-priority FCM v1 payload for TRADE_FILLED and returns messageId", async () => {
    const db = createMockDb("valid-fcm-token-2");
    const env: any = {
      DB: db,
      FCM_PROJECT_ID: "cryptopulse-71537",
      FCM_CLIENT_EMAIL: "firebase-adminsdk-fbsvc@cryptopulse-71537.iam.gserviceaccount.com",
      FCM_PRIVATE_KEY: validPem,
    };

    let capturedFcmBody: any = null;
    globalThis.fetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes("oauth2.googleapis.com/token")) {
        return new Response(JSON.stringify({ access_token: "ya29.fill-token", expires_in: 3600 }), { status: 200 });
      }
      if (url.includes("fcm.googleapis.com/v1/projects/")) {
        capturedFcmBody = JSON.parse(init?.body as string);
        return new Response(JSON.stringify({ name: "projects/cryptopulse-71537/messages/msg-fill-001" }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const result = await sendTradeFillNotification(
      env,
      "user-2",
      {
        alertId: "alert-fill-1",
        orderId: "ord-fill-1",
        symbol: "ETH/USDT",
        side: "BUY",
        entryPrice: 3100,
        stopLoss: 3000,
        takeProfit: 3300,
        strategy: "Momentum_NEW",
        actionType: "TRADE_FILLED",
      },
      new BackendDiagnosticSink({ db: null }),
    );

    expect(result.success).toBe(true);
    expect(result.outcome).toBe("SUCCESS");
    expect(result.httpStatus).toBe(200);
    expect(result.messageId).toBe("projects/cryptopulse-71537/messages/msg-fill-001");
    expect(capturedFcmBody.message.notification).toBeUndefined();
    expect(capturedFcmBody.message.android.priority).toBe("high");
    expect(capturedFcmBody.message.data.type).toBe("TRADE_FILLED");
    expect(capturedFcmBody.message.data.title).toBe("Order Filled: BUY ETH/USDT");
    expect(capturedFcmBody.message.data.body).toContain("ETH/USDT filled at $3100.0000");
  });

  it("3. Classifies OAuth failure separately as OAUTH_TOKEN_ERROR (PRE_DISPATCH_FAILURE, httpStatus 0) without calling Firebase", async () => {
    const db = createMockDb("valid-fcm-token-3");
    const env: any = {
      DB: db,
      FCM_PROJECT_ID: "cryptopulse-71537",
      FCM_CLIENT_EMAIL: "firebase-adminsdk-fbsvc@cryptopulse-71537.iam.gserviceaccount.com",
      FCM_PRIVATE_KEY: validPem,
    };

    const fetchSpy = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("oauth2.googleapis.com/token")) {
        return new Response(JSON.stringify({ error: "invalid_grant", error_description: "Invalid JWT Signature." }), { status: 400 });
      }
      throw new Error("FCM messages:send must NOT be called when OAuth fails");
    });
    globalThis.fetch = fetchSpy;

    const result = await sendTradeFillNotification(env, "user-3", {
      alertId: "alert-oauth-fail",
      orderId: "ord-oauth-fail",
      symbol: "SOL/USDT",
      side: "BUY",
      entryPrice: 120,
      strategy: "ScalperV2_NEW",
      actionType: "TRADE_FILLED",
    });

    expect(result.success).toBe(false);
    expect(result.outcome).toBe("PRE_DISPATCH_FAILURE");
    expect(result.httpStatus).toBe(0);
    expect(result.errorCode).toBe("OAUTH_TOKEN_ERROR");
    expect(result.error).toContain("invalid_grant");
    expect(fetchSpy).toHaveBeenCalledTimes(1); // Only OAuth, zero retries, zero FCM calls
    expect(db.getToken()).toBe("valid-fcm-token-3"); // Token NOT deleted
  });

  it("4. Enforces strict hard deadline even when fetch ignores AbortSignal (no hang, no retries)", async () => {
    const db = createMockDb("valid-fcm-token-4");
    const env: any = {
      DB: db,
      FCM_PROJECT_ID: "cryptopulse-71537",
      FCM_CLIENT_EMAIL: "firebase-adminsdk-fbsvc@cryptopulse-71537.iam.gserviceaccount.com",
      FCM_PRIVATE_KEY: validPem,
    };

    // OAuth succeeds quickly, FCM fetch ignores AbortSignal completely and never resolves
    const fetchSpy = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("oauth2.googleapis.com/token")) {
        return new Response(JSON.stringify({ access_token: "ya29.hang-test", expires_in: 3600 }), { status: 200 });
      }
      return new Promise<Response>(() => {
        // Deliberately ignores signal and never resolves
      });
    });
    globalThis.fetch = fetchSpy;

    const startedAt = Date.now();
    const result = await sendTradeFillNotification(
      env,
      "user-4",
      {
        alertId: "alert-timeout-1",
        orderId: "ord-timeout-1",
        symbol: "XRP/USDT",
        side: "BUY",
        entryPrice: 0.95,
        strategy: "ScalperV2_NEW",
        actionType: "TRADE_FILLED",
      },
      undefined,
      120, // Fast test cap (production default is FILL_FCM_MAX_TIMEOUT_MS = 5_000)
    );
    const elapsedMs = Date.now() - startedAt;

    expect(FILL_FCM_MAX_TIMEOUT_MS).toBe(5_000);
    expect(elapsedMs).toBeLessThan(1_000);
    expect(result.success).toBe(false);
    expect(result.outcome).toBe("AMBIGUOUS");
    expect(result.httpStatus).toBe(0);
    expect(result.errorCode).toBe("DISPATCH_TIMEOUT_EXCEEDED");
    expect(fetchSpy).toHaveBeenCalledTimes(2); // 1 OAuth + 1 FCM, zero blind retries
  });

  it("5. Clears token ONLY on confirmed 404 UNREGISTERED via compare-and-swap; preserves on 400 INVALID_ARGUMENT and 403 SENDER_ID_MISMATCH", async () => {
    const mockOAuthAndFcm = (fcmStatus: number, fcmBody: object) => {
      globalThis.fetch = vi.fn().mockImplementation(async (url: string) => {
        if (url.includes("oauth2.googleapis.com/token")) {
          return new Response(JSON.stringify({ access_token: "ya29.err-test", expires_in: 3600 }), { status: 200 });
        }
        return new Response(JSON.stringify(fcmBody), { status: fcmStatus });
      });
    };

    // Case A: 404 UNREGISTERED clears matching dead token
    const dbUnreg = createMockDb("dead-token-404");
    const envUnreg: any = {
      DB: dbUnreg,
      FCM_PROJECT_ID: "cryptopulse-71537",
      FCM_CLIENT_EMAIL: "firebase-adminsdk-fbsvc@cryptopulse-71537.iam.gserviceaccount.com",
      FCM_PRIVATE_KEY: validPem,
    };
    mockOAuthAndFcm(404, {
      error: { code: 404, status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] },
    });
    const resUnreg = await sendTradeFillNotification(envUnreg, "user-unreg", {
      alertId: "a-unreg",
      orderId: "o-unreg",
      symbol: "BTC/USDT",
      side: "BUY",
      entryPrice: 90000,
      actionType: "TRADE_FILLED",
    });
    expect(resUnreg.outcome).toBe("EXPLICIT_REJECTION");
    expect(resUnreg.errorCode).toBe("FCM_UNREGISTERED");
    expect(dbUnreg.getToken()).toBeNull();

    // Case B: 400 INVALID_ARGUMENT preserves token
    const dbInvalidArg = createMockDb("valid-token-400");
    const envInvalidArg: any = { ...envUnreg, DB: dbInvalidArg };
    mockOAuthAndFcm(400, {
      error: { code: 400, status: "INVALID_ARGUMENT", details: [{ errorCode: "INVALID_ARGUMENT" }] },
    });
    const resInvalidArg = await sendTradeFillNotification(envInvalidArg, "user-400", {
      alertId: "a-400",
      orderId: "o-400",
      symbol: "BTC/USDT",
      side: "BUY",
      entryPrice: 90000,
      actionType: "TRADE_FILLED",
    });
    expect(resInvalidArg.errorCode).toBe("FCM_INVALID_ARGUMENT");
    expect(dbInvalidArg.getToken()).toBe("valid-token-400");

    // Case C: 403 SENDER_ID_MISMATCH preserves token
    const dbMismatch = createMockDb("other-project-token-403");
    const envMismatch: any = { ...envUnreg, DB: dbMismatch };
    mockOAuthAndFcm(403, {
      error: { code: 403, status: "PERMISSION_DENIED", details: [{ errorCode: "SENDER_ID_MISMATCH" }] },
    });
    const resMismatch = await sendTradeFillNotification(envMismatch, "user-403", {
      alertId: "a-403",
      orderId: "o-403",
      symbol: "BTC/USDT",
      side: "BUY",
      entryPrice: 90000,
      actionType: "TRADE_FILLED",
    });
    expect(resMismatch.errorCode).toBe("FCM_SENDER_ID_MISMATCH");
    expect(dbMismatch.getToken()).toBe("other-project-token-403");
  });

  it("6. FCM-10: TradingBot executes tradeActive, WAL, D1 position sync & protection BEFORE fill FCM, and logs FCM_NOTIFICATION_FAILED on failure", async () => {
    const timeline: string[] = [];
    const auditActions: string[] = [];
    const mockStorage = new Map<string, any>();

    const mockState: any = {
      id: { toString: () => "do-fcm10" },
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
            if (keyOrEntries === "tradeActive" && val === true) timeline.push("TRADE_ACTIVE");
            if (keyOrEntries === "pendingPositionSync") timeline.push("DO_WAL");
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
      prepare: vi.fn().mockImplementation((sql: string) => ({
        bind: vi.fn().mockImplementation((...args: unknown[]) => ({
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
          run: vi.fn().mockImplementation(async () => {
            if (sql.includes("INSERT OR IGNORE INTO trade_positions")) {
              timeline.push("D1_POSITION_INSERT");
            }
            if (sql.includes("INSERT INTO audit_log")) {
              const action = String(args[2] ?? "");
              auditActions.push(action);
            }
            return { success: true };
          }),
          all: vi.fn().mockResolvedValue({ results: [] }),
        })),
        all: vi.fn().mockResolvedValue({ results: [{ name: "target_entry_price" }, { name: "entry_status" }] }),
      })),
    };

    const mockEnv: any = {
      DB: mockDb,
      ENVIRONMENT: "demo",
      FCM_PROJECT_ID: "cryptopulse-71537",
      FCM_CLIENT_EMAIL: "firebase-adminsdk-fbsvc@cryptopulse-71537.iam.gserviceaccount.com",
      FCM_PRIVATE_KEY: validPem,
    };

    // Simulate OAuth failing during fill FCM dispatch
    globalThis.fetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("oauth2.googleapis.com/token")) {
        timeline.push("FCM_FILL_DISPATCH_CALLED");
        return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
      }
      return new Response("{}", { status: 200 });
    });

    const alert: TradeAlert = {
      id: "alert-fcm10-order",
      symbol: "BTC/USDT",
      side: "BUY",
      entryPrice: 50000,
      signalPrice: 50000,
      stopLoss: 49500,
      takeProfit: 51000,
      estimatedPnl: 20,
      positionSize: 1000,
      quantity: 0.02,
      isExecutable: true,
      strategy: "ScalperV2_NEW",
      timestamp: new Date().toISOString(),
      status: "pending",
      generation: 1,
      approvalGeneration: 1,
      source: "AUTONOMOUS",
      dispatchState: "SENT",
    };

    mockStorage.set("userId", "user-fcm10");
    mockStorage.set("isActive", true);
    mockStorage.set("lock:alarmGeneration", 1);
    mockStorage.set("strategy", "ScalperV2");
    mockStorage.set("coinId", "BTC/USDT");
    mockStorage.set("alerts", [alert]);
    mockStorage.set("approvedCandidateRecord", {
      approvalGeneration: 1,
      userId: "user-fcm10",
      budgetUsdt: 1000,
      approvedSymbols: ["BTCUSDT", "BTC/USDT"],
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
      userId: "user-fcm10",
      budgetUsdt: 1000,
      approvedSymbols: ["BTCUSDT", "BTC/USDT"],
      monitoredSymbols: ["BTC/USDT"],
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
      userId: "user-fcm10",
      alarmGeneration: 1,
      approvalGeneration: 1,
      symbol: "BTCUSDT",
      side: "BUY",
      budgetUsdt: 1000,
      approvedQuantity: 0.02,
      signalPrice: 50000,
      stopLoss: 49500,
      takeProfit: 51000,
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

    const bot = new TradingBot(mockState, mockEnv);
    const verifySpy = vi
      .spyOn(bot as any, "verifyAndEnforceProtection")
      .mockImplementation(async () => {
        timeline.push("VERIFY_PROTECTION");
        return { verified: true, emergencyClosed: false, message: "Verified" };
      });

    try {
      await bot.fetch(
        new Request("http://bot/init", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ userId: "user-fcm10" }),
        }),
      );

      const execRes = await bot.fetch(
        new Request("http://bot/execute-trade", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            alertId: alert.id,
            symbol: "BTC/USDT",
            side: "BUY",
            quantity: 0.02,
            requireApprovedQuantity: true,
          }),
        }),
      );

      expect(execRes.status).toBe(200);
      expect(verifySpy).toHaveBeenCalledTimes(1);
      expect(mockStorage.get("isExecutingTrade")).toBe(false);

      // Exact safety ordering: ALL critical safety ops happened BEFORE FCM dispatch
      const fcmIdx = timeline.indexOf("FCM_FILL_DISPATCH_CALLED");
      expect(fcmIdx).toBeGreaterThan(-1);
      expect(timeline.indexOf("TRADE_ACTIVE")).toBeLessThan(fcmIdx);
      expect(timeline.indexOf("DO_WAL")).toBeLessThan(fcmIdx);
      expect(timeline.indexOf("D1_POSITION_INSERT")).toBeLessThan(fcmIdx);
      expect(timeline.indexOf("VERIFY_PROTECTION")).toBeLessThan(fcmIdx);

      // Honest audit trail: FAILED fill notification MUST NOT log FCM_NOTIFICATION_SENT
      expect(auditActions).toContain("FCM_NOTIFICATION_FAILED");
      expect(auditActions).not.toContain("FCM_NOTIFICATION_SENT");
    } finally {
      verifySpy.mockRestore();
    }
  });

  it("7. GAP 4: sendTradeFillNotification omits hardcoded placeholder estimatedPnl=3 when absent and preserves computed estimatedPnl + timeframe", async () => {
    const sentPayloads: Record<string, string>[] = [];
    globalThis.fetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes("oauth2.googleapis.com/token")) {
        return new Response(JSON.stringify({ access_token: "ya29.gap4-test", expires_in: 3600 }), { status: 200 });
      }
      const parsed = JSON.parse(String(init?.body || "{}"));
      sentPayloads.push(parsed.message.data);
      return new Response(JSON.stringify({ name: "projects/cryptopulse-71537/messages/msg-gap4" }), { status: 200 });
    });

    const db: any = {
      prepare: vi.fn().mockReturnValue({
        bind: vi.fn().mockReturnValue({
          first: vi.fn().mockResolvedValue({ fcm_token: "live-device-token" }),
          run: vi.fn().mockResolvedValue({ success: true }),
        }),
      }),
    };
    const env: any = {
      DB: db,
      FCM_PROJECT_ID: "cryptopulse-71537",
      FCM_CLIENT_EMAIL: "firebase-adminsdk-fbsvc@cryptopulse-71537.iam.gserviceaccount.com",
      FCM_PRIVATE_KEY: validPem,
    };

    // Case A: omitted estimatedPnl must NOT inject placeholder "3"
    const resOmitted = await sendTradeFillNotification(env, "user-gap4", {
      alertId: "a-gap4-1",
      orderId: "o-gap4-1",
      symbol: "HYPE/USDT",
      side: "SELL",
      entryPrice: 60.164,
      stopLoss: 61,
      takeProfit: 58.295,
      actionType: "TRADE_FILLED",
    });
    expect(resOmitted.success).toBe(true);
    expect(sentPayloads[0].estimatedPnl).toBeUndefined();

    // Case B: computed estimatedPnl and timeframe are forwarded faithfully
    const resComputed = await sendTradeFillNotification(env, "user-gap4", {
      alertId: "a-gap4-2",
      orderId: "o-gap4-2",
      symbol: "HYPE/USDT",
      side: "SELL",
      entryPrice: 60.164,
      stopLoss: 61,
      takeProfit: 58.295,
      estimatedPnl: 0.76629,
      timeframe: "15m",
      actionType: "TRADE_FILLED",
    });
    expect(resComputed.success).toBe(true);
    expect(sentPayloads[1].estimatedPnl).toBe("0.76629");
    expect(sentPayloads[1].timeframe).toBe("15m");
  });
});
