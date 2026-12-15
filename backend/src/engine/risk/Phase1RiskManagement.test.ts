import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";
import {
  RiskEngine,
  RiskParameters,
  StopLossCalculator,
  TakeProfitCalculator,
  validateRiskParametersOverride,
  validateRiskPreferencesPayload,
  NEW_USER_RISK_DEFAULTS,
} from "./index";
import { StrategyRegistry } from "../strategies/StrategyRegistry";
import {
  handleGetRiskPreferences,
  handleUpdateRiskPreferences,
} from "../../handlers/riskPreferences";
import { TradingBot, ApprovedCandidateRecord } from "../../trading-bot";
import { computeAccountFingerprint } from "../../utils/accountFingerprint";

vi.mock("../../crypto", () => ({
  decrypt: vi.fn().mockResolvedValue("mocked_secret_key"),
  encrypt: vi.fn().mockResolvedValue({ iv: "iv", encrypted: "enc", salt: "salt" }),
}));

vi.mock("../../exchanges", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    ExchangeManager: {
      getProvider: vi.fn().mockResolvedValue({
        fetchTicker: vi.fn().mockResolvedValue({ last: 100, bid: 99.9, ask: 100.1 }),
        fetchKlines: vi.fn().mockResolvedValue([]),
        fetchBalance: vi.fn().mockResolvedValue({ free: { USDT: 1000 }, total: { USDT: 1000 } }),
        fetchMarkets: vi.fn().mockResolvedValue([]),
        fetchMarket: vi.fn().mockResolvedValue(null),
      }),
      disconnectProvider: vi.fn(),
    },
  };
});

/**
 * Lightweight in-memory SQLite-like mock D1 strictly for `user_risk_preferences` + `users` + `audit_log`.
 */
function createInMemoryRiskD1(initialUsers: Record<string, any> = {}) {
  const prefs = new Map<string, any>();
  const auditLogs: any[] = [];

  return {
    prefs,
    auditLogs,
    prepare(sql: string) {
      let boundArgs: any[] = [];
      const stmt = {
        bind(...args: any[]) {
          boundArgs = args;
          return stmt;
        },
        async first<T = any>(): Promise<T | null> {
          if (sql.includes("FROM user_risk_preferences")) {
            return (prefs.get(String(boundArgs[0])) ?? null) as T | null;
          }
          if (sql.includes("FROM users")) {
            return (initialUsers[String(boundArgs[0])] ?? null) as T | null;
          }
          return null;
        },
        async run() {
          if (sql.includes("INSERT INTO user_risk_preferences")) {
            const [userId, riskMode, slPct, tpPct, atrSl, atrTp, maxRiskUsdt, updatedAt] = boundArgs;
            prefs.set(String(userId), {
              user_id: String(userId),
              risk_mode: String(riskMode),
              stop_loss_percent: Number(slPct),
              take_profit_percent: Number(tpPct),
              atr_stop_loss_multiplier: Number(atrSl),
              atr_take_profit_multiplier: Number(atrTp),
              max_risk_per_trade_usdt:
                maxRiskUsdt === null || maxRiskUsdt === undefined ? null : Number(maxRiskUsdt),
              updated_at: String(updatedAt),
            });
          } else if (sql.includes("INSERT INTO audit_log")) {
            auditLogs.push({ sql, boundArgs });
          }
          return { success: true };
        },
        async all() {
          return { results: [] };
        },
      };
      return stmt;
    },
  };
}

function createMockDoState(initial: Record<string, any> = {}) {
  const store = new Map<string, any>(Object.entries(initial));
  const state: any = {
    storage: {
      get: vi.fn(async (key: string) => store.get(key)),
      put: vi.fn(async (key: string, val: any) => {
        store.set(key, val);
      }),
      delete: vi.fn(async (key: string) => {
        store.delete(key);
      }),
      list: vi.fn(async () => new Map(store)),
      setAlarm: vi.fn(async () => {}),
      deleteAlarm: vi.fn(async () => {}),
      transaction: vi.fn(async (fn: (txn: any) => Promise<void>) => {
        await fn(state.storage);
      }),
    },
    waitUntil: vi.fn(),
    blockConcurrencyWhile: vi.fn(async (fn: () => Promise<void>) => {
      await fn();
    }),
    _store: store,
  };
  return state;
}

describe("Phase 1A & 1B: Dual-Mode Risk Management (PERCENTAGE + ATR) & Permanent Preferences", () => {
  beforeEach(() => {
    StrategyRegistry.getInstance().clearCache();
  });

  // ---------------------------------------------------------------------------
  // 1. Percentage Validation & Legacy ATR Compatibility
  // ---------------------------------------------------------------------------
  describe("RiskConfigValidator", () => {
    it("accepts valid PERCENTAGE boundary values (SL 0.5-5.0, TP 1.0-15.0, TP > SL)", () => {
      const def = validateRiskParametersOverride({
        riskMode: "PERCENTAGE",
        stopLossPercent: 1.5,
        takeProfitPercent: 3.0,
      });
      expect(def.valid).toBe(true);
      if (def.valid) {
        expect(def.value.riskMode).toBe("PERCENTAGE");
        expect(def.value.stopLossPercent).toBe(1.5);
        expect(def.value.takeProfitPercent).toBe(3.0);
        expect(def.warnings).toHaveLength(0);
      }

      const minBound = validateRiskParametersOverride({
        riskMode: "PERCENTAGE",
        stopLossPercent: 0.5,
        takeProfitPercent: 1.0,
      });
      expect(minBound.valid).toBe(true);

      const maxBound = validateRiskParametersOverride({
        riskMode: "PERCENTAGE",
        stopLossPercent: 5.0,
        takeProfitPercent: 15.0,
      });
      expect(maxBound.valid).toBe(true);
    });

    it("emits non-blocking warning when PERCENTAGE R:R < 1.5:1 while still accepting TP > SL", () => {
      const res = validateRiskParametersOverride({
        riskMode: "PERCENTAGE",
        stopLossPercent: 2.0,
        takeProfitPercent: 2.5, // R:R = 1.25 < 1.5
      });
      expect(res.valid).toBe(true);
      if (res.valid) {
        expect(res.warnings.length).toBe(1);
        expect(res.warnings[0]).toContain("below recommended 1.5:1");
      }
    });

    it("rejects invalid PERCENTAGE ranges, TP <= SL, missing fields, and invalid riskMode", () => {
      const invalidCases = [
        { riskMode: "PERCENTAGE", stopLossPercent: 0.4, takeProfitPercent: 3.0 }, // SL too low
        { riskMode: "PERCENTAGE", stopLossPercent: 5.1, takeProfitPercent: 10.0 }, // SL too high
        { riskMode: "PERCENTAGE", stopLossPercent: 0.5, takeProfitPercent: 0.9 }, // TP too low
        { riskMode: "PERCENTAGE", stopLossPercent: 1.5, takeProfitPercent: 15.1 }, // TP too high
        { riskMode: "PERCENTAGE", stopLossPercent: 2.0, takeProfitPercent: 2.0 }, // TP == SL
        { riskMode: "PERCENTAGE", stopLossPercent: 3.0, takeProfitPercent: 2.0 }, // TP < SL
        { riskMode: "PERCENTAGE", stopLossPercent: 1.5 }, // Missing TP
        { riskMode: "PERCENTAGE", takeProfitPercent: 3.0 }, // Missing SL
        { riskMode: "FIXED", stopLossPercent: 1.5, takeProfitPercent: 3.0 }, // Invalid mode
        { riskMode: "PERCENTAGE", stopLossPercent: Number.NaN, takeProfitPercent: 3.0 },
      ];

      for (const payload of invalidCases) {
        const res = validateRiskParametersOverride(payload);
        expect(res.valid).toBe(false);
      }
    });

    it("preserves legacy ATR payloads without riskMode (defaults strictly to ATR, keeps bounds & riskRewardRatio fallback)", () => {
      const legacy = validateRiskParametersOverride({
        atrStopLossMultiplier: 2.0,
        riskRewardRatio: 3.5,
      });
      expect(legacy.valid).toBe(true);
      if (legacy.valid) {
        expect(legacy.value.riskMode).toBeUndefined(); // Legacy absence defaults to ATR
        expect(legacy.value.atrStopLossMultiplier).toBe(2.0);
        expect(legacy.value.atrTakeProfitMultiplier).toBe(3.5);
        expect(legacy.value.riskRewardRatio).toBe(3.5);
      }

      expect(validateRiskParametersOverride({ atrStopLossMultiplier: 0.4 }).valid).toBe(false);
      expect(validateRiskParametersOverride({ atrStopLossMultiplier: 5.1 }).valid).toBe(false);
      expect(validateRiskParametersOverride({ atrTakeProfitMultiplier: 0.9 }).valid).toBe(false);
      expect(validateRiskParametersOverride({ atrTakeProfitMultiplier: 5.1 }).valid).toBe(false);
    });

    it("validates full preferences payload for PUT /api/user/risk-preferences", () => {
      const ok = validateRiskPreferencesPayload({
        riskMode: "PERCENTAGE",
        stopLossPercent: 1.5,
        takeProfitPercent: 3.0,
        atrStopLossMultiplier: 1.5,
        atrTakeProfitMultiplier: 2.0,
      });
      expect(ok.valid).toBe(true);

      const badRr = validateRiskPreferencesPayload({
        riskMode: "ATR",
        stopLossPercent: 3.0,
        takeProfitPercent: 2.0, // invalid percentage pair rejected even when active mode is ATR
        atrStopLossMultiplier: 1.5,
        atrTakeProfitMultiplier: 2.0,
      });
      expect(badRr.valid).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // 2. RiskEngine Dual-Mode Math & Fail-Closed Protection
  // ---------------------------------------------------------------------------
  describe("RiskEngine & Calculators Dual Mode", () => {
    it("calculates exact percentage SL/TP distances independent of ATR in PERCENTAGE mode", () => {
      const config: RiskParameters = {
        maxExposureLimit: 20,
        riskMode: "PERCENTAGE",
        stopLossPercent: 1.5,
        takeProfitPercent: 3.0,
        atrStopLossMultiplier: 1.5,
        atrTakeProfitMultiplier: 2.0,
      };
      const engine = new RiskEngine(config);

      // Even with huge volatile ATR (e.g. EDEN/POWER 5m wild candle), SL stays exact 1.5%, TP exact 3.0%
      const assessment = engine.evaluate({
        timestamp: Date.now(),
        currentPrice: 0.10,
        currentAtr: 0.005, // 5% ATR -> would be 7.5% SL under 1.5x ATR
        accountBalance: 1000,
      });

      expect(assessment.stopLossDistance).toBeCloseTo(0.0015, 8);
      expect(assessment.takeProfitDistance).toBeCloseTo(0.003, 8);
      expect(assessment.riskRewardRatio).toBeCloseTo(2.0, 6);
      expect(assessment.riskClassification).toBe("LOW");
      expect(assessment.explanation.some((e) => e.includes("1.5% of entry price"))).toBe(true);
      expect(assessment.explanation.some((e) => e.includes("3% of entry price"))).toBe(true);
    });

    it("fails closed to EXTREME in PERCENTAGE mode when currentPrice or percentages are invalid", () => {
      const badConfig: RiskParameters = {
        maxExposureLimit: 20,
        riskMode: "PERCENTAGE",
        stopLossPercent: 3.0,
        takeProfitPercent: 2.0, // TP <= SL invalid
        atrStopLossMultiplier: 1.5,
        atrTakeProfitMultiplier: 2.0,
      };
      const engine = new RiskEngine(badConfig);
      const res = engine.evaluate({
        timestamp: Date.now(),
        currentPrice: 100,
        currentAtr: 2,
        accountBalance: 1000,
      });
      expect(res.riskClassification).toBe("EXTREME");
      expect(res.positionSizeRecommendation).toBe(0);

      expect(Number.isNaN(StopLossCalculator.calculateDistance(2, badConfig, 0))).toBe(true);
      expect(Number.isNaN(TakeProfitCalculator.calculateDistance(2, badConfig, 0))).toBe(true);
    });

    it("preserves exact ATR mode calculation with no Max SL% cap when riskMode is omitted or ATR", () => {
      const legacyAtr: RiskParameters = {
        maxExposureLimit: 20,
        atrStopLossMultiplier: 2.0,
        atrTakeProfitMultiplier: 3.0,
      };
      const explicitAtr: RiskParameters = { ...legacyAtr, riskMode: "ATR" };

      const ctx = { timestamp: Date.now(), currentPrice: 100, currentAtr: 3.5, accountBalance: 1000 };
      const r1 = new RiskEngine(legacyAtr).evaluate(ctx);
      const r2 = new RiskEngine(explicitAtr).evaluate(ctx);

      // 2.0 * 3.5 = 7.0 (7% SL -> MEDIUM, NOT capped!)
      expect(r1.stopLossDistance).toBeCloseTo(7.0, 8);
      expect(r1.takeProfitDistance).toBeCloseTo(10.5, 8);
      expect(r1.riskClassification).toBe("MEDIUM");
      expect(r2.stopLossDistance).toBeCloseTo(r1.stopLossDistance, 8);
      expect(r2.takeProfitDistance).toBeCloseTo(r1.takeProfitDistance, 8);
    });
  });

  // ---------------------------------------------------------------------------
  // 3. Global Config Consumption Across ALL Five Strategies
  // ---------------------------------------------------------------------------
  describe("All Five Strategies Global Configuration", () => {
    const ALL_FIVE = ["ScalperV2", "Momentum", "Breakout", "MeanReversion", "VWAP"];

    it("applies identical PERCENTAGE configuration to all 5 strategies while preserving system maxExposureLimit", () => {
      const registry = StrategyRegistry.getInstance();
      const globalConfig = {
        riskParameters: {
          riskMode: "PERCENTAGE",
          stopLossPercent: 1.5,
          takeProfitPercent: 3.0,
          maxExposureLimit: 999, // Must be ignored (system-controlled)
        },
      };

      for (const id of ALL_FIVE) {
        const strat = registry.createStrategy(id, globalConfig) as any;
        expect(strat).toBeDefined();
        expect(strat.config.riskParameters.riskMode).toBe("PERCENTAGE");
        expect(strat.config.riskParameters.stopLossPercent).toBe(1.5);
        expect(strat.config.riskParameters.takeProfitPercent).toBe(3.0);
        expect(strat.config.riskParameters.maxExposureLimit).toBeLessThan(999);

        const assessed = strat.riskEngine.evaluate({
          timestamp: Date.now(),
          currentPrice: 200,
          currentAtr: 8,
          accountBalance: 500,
        });
        expect(assessed.stopLossDistance).toBeCloseTo(3.0, 6); // 1.5% of 200
        expect(assessed.takeProfitDistance).toBeCloseTo(6.0, 6); // 3.0% of 200
        expect(assessed.riskClassification).toBe("LOW");
      }
    });

    it("preserves legacy ATR overrides across all 5 strategies when riskMode is omitted", () => {
      const registry = StrategyRegistry.getInstance();
      const legacyConfig = {
        riskParameters: {
          atrStopLossMultiplier: 1.8,
          atrTakeProfitMultiplier: 2.7,
        },
      };

      for (const id of ALL_FIVE) {
        const strat = registry.createStrategy(id, legacyConfig) as any;
        expect(strat).toBeDefined();
        const assessed = strat.riskEngine.evaluate({
          timestamp: Date.now(),
          currentPrice: 200,
          currentAtr: 2.0,
          accountBalance: 500,
        });
        expect(assessed.stopLossDistance).toBeCloseTo(3.6, 6); // 1.8 * 2.0
        expect(assessed.takeProfitDistance).toBeCloseTo(5.4, 6); // 2.7 * 2.0
      }
    });
  });

  // ---------------------------------------------------------------------------
  // 4. Permanent D1 Persistence (GET / PUT /api/user/risk-preferences)
  // ---------------------------------------------------------------------------
  describe("D1 Risk Preferences API Handlers", () => {
    function buildApp(d1: any, activeUserId: string) {
      const app = new Hono<{ Bindings: any }>();
      app.use("*", async (c, next) => {
        c.set("jwtPayload" as any, { sub: activeUserId });
        await next();
      });
      app.get("/api/user/risk-preferences", handleGetRiskPreferences);
      app.put("/api/user/risk-preferences", handleUpdateRiskPreferences);
      return { app, env: { DB: d1 } };
    }

    it("returns new-user PERCENTAGE defaults (1.5% SL / 3.0% TP) when no row exists in D1", async () => {
      const d1 = createInMemoryRiskD1();
      const { app, env } = buildApp(d1, "user-fresh");

      const res = await app.request("/api/user/risk-preferences", { method: "GET" }, env);
      expect(res.status).toBe(200);
      const body = await res.json<any>();
      expect(body.success).toBe(true);
      expect(body.isDefault).toBe(true);
      expect(body.riskMode).toBe(NEW_USER_RISK_DEFAULTS.riskMode);
      expect(body.stopLossPercent).toBe(1.5);
      expect(body.takeProfitPercent).toBe(3.0);
      expect(body.atrStopLossMultiplier).toBe(1.5);
      expect(body.atrTakeProfitMultiplier).toBe(2.0);
    });

    it("persists updated preferences permanently per user and isolates different users", async () => {
      const d1 = createInMemoryRiskD1();
      const userA = buildApp(d1, "user-A");
      const userB = buildApp(d1, "user-B");

      const putRes = await userA.app.request(
        "/api/user/risk-preferences",
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            riskMode: "PERCENTAGE",
            stopLossPercent: 2.0,
            takeProfitPercent: 2.5, // Valid TP > SL, R:R 1.25 triggers warning only
            atrStopLossMultiplier: 1.8,
            atrTakeProfitMultiplier: 2.6,
          }),
        },
        userA.env
      );
      expect(putRes.status).toBe(200);
      const putBody = await putRes.json<any>();
      expect(putBody.success).toBe(true);
      expect(putBody.warnings).toHaveLength(1);
      expect(putBody.stopLossPercent).toBe(2.0);
      expect(putBody.takeProfitPercent).toBe(2.5);

      // Re-reading user-A returns persisted values
      const getA = await userA.app.request("/api/user/risk-preferences", { method: "GET" }, userA.env);
      const bodyA = await getA.json<any>();
      expect(bodyA.isDefault).toBe(false);
      expect(bodyA.riskMode).toBe("PERCENTAGE");
      expect(bodyA.stopLossPercent).toBe(2.0);
      expect(bodyA.takeProfitPercent).toBe(2.5);
      expect(bodyA.atrStopLossMultiplier).toBe(1.8);
      expect(bodyA.atrTakeProfitMultiplier).toBe(2.6);

      // Switching user-A to ATR keeps percentage values stored too
      const putAtr = await userA.app.request(
        "/api/user/risk-preferences",
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            riskMode: "ATR",
            stopLossPercent: 2.0,
            takeProfitPercent: 2.5,
            atrStopLossMultiplier: 1.8,
            atrTakeProfitMultiplier: 2.6,
          }),
        },
        userA.env
      );
      expect(putAtr.status).toBe(200);
      const getAAtr = await (await userA.app.request("/api/user/risk-preferences", { method: "GET" }, userA.env)).json<any>();
      expect(getAAtr.riskMode).toBe("ATR");
      expect(getAAtr.stopLossPercent).toBe(2.0);
      expect(getAAtr.takeProfitPercent).toBe(2.5);

      // user-B still sees clean defaults (strict user isolation)
      const getB = await (await userB.app.request("/api/user/risk-preferences", { method: "GET" }, userB.env)).json<any>();
      expect(getB.isDefault).toBe(true);
      expect(getB.stopLossPercent).toBe(1.5);
      expect(getB.takeProfitPercent).toBe(3.0);
    });

    it("rejects invalid PUT payloads with HTTP 400 and does not write to D1", async () => {
      const d1 = createInMemoryRiskD1();
      const { app, env } = buildApp(d1, "user-bad");

      const res = await app.request(
        "/api/user/risk-preferences",
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            riskMode: "PERCENTAGE",
            stopLossPercent: 3.0,
            takeProfitPercent: 2.0, // TP < SL
            atrStopLossMultiplier: 1.5,
            atrTakeProfitMultiplier: 2.0,
          }),
        },
        env
      );
      expect(res.status).toBe(400);
      expect(d1.prefs.size).toBe(0);
    });

    it("persists optional maxRiskPerTradeUsdt (OFF/null by default, round-trips opt-in value, and clears back to null)", async () => {
      const d1 = createInMemoryRiskD1();
      const { app, env } = buildApp(d1, "user-risk-cap");

      // Default GET returns maxRiskPerTradeUsdt = null
      const defaultBody = await (
        await app.request("/api/user/risk-preferences", { method: "GET" }, env)
      ).json<any>();
      expect(defaultBody.maxRiskPerTradeUsdt).toBeNull();

      // Opt-in PUT with maxRiskPerTradeUsdt = 0.35
      const putOn = await app.request(
        "/api/user/risk-preferences",
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            riskMode: "PERCENTAGE",
            stopLossPercent: 1.5,
            takeProfitPercent: 3.0,
            atrStopLossMultiplier: 1.5,
            atrTakeProfitMultiplier: 2.0,
            maxRiskPerTradeUsdt: 0.35,
          }),
        },
        env
      );
      expect(putOn.status).toBe(200);
      const getOn = await (
        await app.request("/api/user/risk-preferences", { method: "GET" }, env)
      ).json<any>();
      expect(getOn.maxRiskPerTradeUsdt).toBe(0.35);

      // Turning OFF (maxRiskPerTradeUsdt: null) clears cleanly back to null
      const putOff = await app.request(
        "/api/user/risk-preferences",
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            riskMode: "PERCENTAGE",
            stopLossPercent: 1.5,
            takeProfitPercent: 3.0,
            atrStopLossMultiplier: 1.5,
            atrTakeProfitMultiplier: 2.0,
            maxRiskPerTradeUsdt: null,
          }),
        },
        env
      );
      expect(putOff.status).toBe(200);
      const getOff = await (
        await app.request("/api/user/risk-preferences", { method: "GET" }, env)
      ).json<any>();
      expect(getOff.maxRiskPerTradeUsdt).toBeNull();

      // Invalid maxRiskPerTradeUsdt fails closed with HTTP 400
      const putInvalid = await app.request(
        "/api/user/risk-preferences",
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            riskMode: "PERCENTAGE",
            stopLossPercent: 1.5,
            takeProfitPercent: 3.0,
            atrStopLossMultiplier: 1.5,
            atrTakeProfitMultiplier: 2.0,
            maxRiskPerTradeUsdt: 0.01,
          }),
        },
        env
      );
      expect(putInvalid.status).toBe(400);
    });
  });

  // ---------------------------------------------------------------------------
  // 5. Durable Object /activate Upfront Validation & Active-Bot Snapshot Immutability
  // ---------------------------------------------------------------------------
  describe("TradingBot Durable Object: Upfront Validation & Active-Bot Immutability", () => {
    it("rejects invalid riskParameters upfront at /activate with HTTP 400 without mutating DO state", async () => {
      const userId = "user-do-1";
      const secret = "test-encryption-secret";
      const fp = await computeAccountFingerprint({
        userId,
        exchangeName: "bybit",
        environment: "demo",
        accountIdentifier: "enc_key",
        serverSecret: secret,
      });

      const approvedRecord: ApprovedCandidateRecord = {
        approvalState: "FINAL_APPROVED",
        approvalGeneration: 1,
        userId,
        budgetUsdt: 25,
        approvedSymbols: ["XRP/USDT"],
        exchangeName: "bybit",
        environment: "demo",
        accountFingerprint: fp,
        orderType: "MARKET",
        approvedAt: Date.now(),
        symbolMetadataSnapshot: {},
      };

      const doState = createMockDoState({ approvedCandidateRecord: approvedRecord });
      const d1 = createInMemoryRiskD1({
        [userId]: {
          exchange_name: "bybit",
          exchange_environment: "demo",
          exchange_region: "global",
          exchange_connection_status: "CONNECTED",
          exchange_api_key_encrypted: "enc_key",
          exchange_api_key_iv: "iv",
          exchange_api_key_salt: "salt",
          exchange_api_secret_encrypted: "enc_sec",
          exchange_api_secret_iv: "iv",
          exchange_api_secret_salt: "salt",
        },
      });
      const env: any = { DB: d1, ENCRYPTION_KEY: secret };
      const bot = new TradingBot(doState, env);

      const badResp = await bot.fetch(
        new Request("http://bot/activate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            userId,
            symbols: ["XRP/USDT"],
            strategy: "ScalperV2",
            positionSize: 25,
            approvalGeneration: 1,
            config: {
              riskParameters: {
                riskMode: "PERCENTAGE",
                stopLossPercent: 4.0,
                takeProfitPercent: 3.0, // invalid: TP <= SL
              },
            },
          }),
        })
      );

      expect(badResp.status).toBe(400);
      const badJson = await badResp.json<any>();
      expect(badJson.success).toBe(false);
      expect(badJson.code).toBe("INVALID_PERCENTAGE_RISK_REWARD");
      // Bot MUST NOT have been activated
      expect(doState._store.get("isActive")).toBeUndefined();
      expect(doState._store.get("strategyConfig")).toBeUndefined();
    });

    it("freezes active bot strategyConfig on /activate and remains completely immutable when user edits D1 risk preferences later", async () => {
      const userId = "user-do-immutable";
      const secret = "test-encryption-secret";
      const fp = await computeAccountFingerprint({
        userId,
        exchangeName: "bybit",
        environment: "demo",
        accountIdentifier: "enc_key",
        serverSecret: secret,
      });

      const approvedRecord: ApprovedCandidateRecord = {
        approvalState: "FINAL_APPROVED",
        approvalGeneration: 2,
        userId,
        budgetUsdt: 25,
        approvedSymbols: ["XRP/USDT", "ETH/USDT"],
        exchangeName: "bybit",
        environment: "demo",
        accountFingerprint: fp,
        orderType: "MARKET",
        approvedAt: Date.now(),
        symbolMetadataSnapshot: {},
      };

      const doState = createMockDoState({ approvedCandidateRecord: approvedRecord });
      const d1 = createInMemoryRiskD1({
        [userId]: {
          exchange_name: "bybit",
          exchange_environment: "demo",
          exchange_region: "global",
          exchange_connection_status: "CONNECTED",
          exchange_api_key_encrypted: "enc_key",
          exchange_api_key_iv: "iv",
          exchange_api_key_salt: "salt",
          exchange_api_secret_encrypted: "enc_sec",
          exchange_api_secret_iv: "iv",
          exchange_api_secret_salt: "salt",
        },
      });
      const env: any = { DB: d1, ENCRYPTION_KEY: secret };
      const bot = new TradingBot(doState, env);

      // 1. Activate bot with PERCENTAGE 1.5% SL / 3.0% TP and budget = $25
      const actResp = await bot.fetch(
        new Request("http://bot/activate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            userId,
            symbols: ["XRP/USDT"],
            strategy: "ScalperV2",
            positionSize: 25,
            approvalGeneration: 2,
            config: {
              riskParameters: {
                riskMode: "PERCENTAGE",
                stopLossPercent: 1.5,
                takeProfitPercent: 3.0,
                atrStopLossMultiplier: 1.5,
                atrTakeProfitMultiplier: 2.0,
              },
            },
          }),
        })
      );
      expect(actResp.status).toBe(200);
      expect(doState._store.get("isActive")).toBe(true);
      expect(doState._store.get("positionSize")).toBe(25);
      expect(doState._store.get("strategyConfig")?.riskParameters?.riskMode).toBe("PERCENTAGE");
      expect(doState._store.get("strategyConfig")?.riskParameters?.stopLossPercent).toBe(1.5);
      expect(doState._store.get("strategyConfig")?.riskParameters?.takeProfitPercent).toBe(3.0);

      // 2. User edits permanent preferences in D1 via PUT /api/user/risk-preferences
      const app = new Hono<{ Bindings: any }>();
      app.use("*", async (c, next) => {
        c.set("jwtPayload" as any, { sub: userId });
        await next();
      });
      app.put("/api/user/risk-preferences", handleUpdateRiskPreferences);

      const updateResp = await app.request(
        "/api/user/risk-preferences",
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            riskMode: "ATR",
            stopLossPercent: 4.5,
            takeProfitPercent: 12.0,
            atrStopLossMultiplier: 3.0,
            atrTakeProfitMultiplier: 4.5,
          }),
        },
        env
      );
      expect(updateResp.status).toBe(200);

      // 3. Verify D1 has the NEW preferences...
      expect(d1.prefs.get(userId)?.risk_mode).toBe("ATR");
      expect(d1.prefs.get(userId)?.stop_loss_percent).toBe(4.5);

      // ...AND verify the ACTIVE Durable Object snapshot is 100% UNCHANGED!
      const frozenDoConfig = doState._store.get("strategyConfig");
      expect(frozenDoConfig.riskParameters.riskMode).toBe("PERCENTAGE");
      expect(frozenDoConfig.riskParameters.stopLossPercent).toBe(1.5);
      expect(frozenDoConfig.riskParameters.takeProfitPercent).toBe(3.0);
    });
  });
});
