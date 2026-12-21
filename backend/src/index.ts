import { Hono, type Context } from "hono";
import { isManagedBybitRealnetScope, isProductionBybitRealnet } from "./infrastructure/position/BybitRealnetSessionAuthorization";
import { LINEAR_OBSERVATION_SCANNER } from "./infrastructure/position/LinearRiskReadOnlyDiscovery";
import { parseMultiUserLinearRiskSettings } from "./infrastructure/position/MultiUserLinearRisk";
import { cors } from "hono/cors";
import { jwt, sign as signJwt } from "hono/jwt";
import { secureHeaders } from "hono/secure-headers";
import { HTTPException } from "hono/http-exception";
import {
  handleGetProfile,
  handleLogin,
  handleRegister,
  handleResendVerification,
  handleVerifyEmail,
  handleLogout,
  handleDeleteFcmToken,
  handleForgotPassword,
  handleResetPassword,
  handleRefresh,
  handleDeleteAccount,
  handleRegisterDevice,
  handleListDevices,
  handleRemoveDevice,
  handleEnableMfa,
  handleDisableMfa,
  handleSetPin,
  handleVerifyPin,
  handleRequestPinReset,
  handleConfirmPinReset,
} from "./handlers/user";
import {
  handleValidateExchange,
  handleConnectExchange,
  handleGetExchangeStatus,
  handleGetExchangeBalances,
  handleGetPersonalizedMarketCandidates,
  handleGetMarketOpportunities,
  handleGetStrategies,
  handleGetTechnicalAnalysis,
  handleGetTicker,
  handleGetKlines,
  handleActivateTradingBot,
  handleGetTradingBotStatus,
  handleGetAnalysisStatus,
  handleExecuteTrade,
  handleMockTrade,
  handleDeactivateTradingBot,
  handleStopTradingBot,
  handleGetBotAlerts,
  handleAcknowledgeAlert,
  handleDismissAlert,
  handleGetExecutionStatus,
} from "./handlers/exchange";
import { handleRegisterFcmToken } from "./handlers/notifications";
import {
  handleGetRiskPreferences,
  handleUpdateRiskPreferences,
} from "./handlers/riskPreferences";
import {
  handleGetFleetOverview,
  handleGetUsersList,
  handleGetBotFleet,
  handleGetIncidents,
  handleGetIncidentDetail,
  handleUpdateIncidentStatus,
  handleGetBotTimeline,
  handleGetComponentHealth,
  handleGetQuotaStatus,
  handleReportClientIncident,
} from "./handlers/admin-monitoring";
import {
  adminAuthMiddleware,
  handleAdminLogin,
  handleCreateActivationToken,
  handleActivateDevice,
  handleRefreshDeviceSession,
  handleRevokeDeviceSession,
} from "./infrastructure/monitoring/AdminAuth";

import { isTokenRevoked } from "./handlers/auth";
import { handleChat } from "./handlers/chat";
import { OPENROUTER_DEFAULT_FREE_MODEL } from "./services/openrouter";
import { LruTtlCache } from "./infrastructure/cache/LruTtlCache";
import {
  BackendProducerName,
  bindTelemetryEnv,
  checkStagingExchangeEnvironment,
  createScopedTelemetryEmitter,
  emitBackendErrorSpan,
  flushTelemetry,
  getTelemetryContext,
  resolveRequestTraceId,
  runWithTelemetryContext,
  validateStagingIsolationEnv,
} from "./infrastructure/monitoring/PipelineTelemetry";
import { TelemetryQueueEnvelope } from "../../shared/monitoring";

export interface Env {
  DB: D1Database;
  ENCRYPTION_KEY: string;
  JWT_SECRET: string;
  RESEND_API_KEY: string;
  RESEND_FROM_EMAIL?: string;
  ALLOWED_ORIGINS: string;
  FCM_SERVER_KEY?: string;
  FCM_PROJECT_ID?: string;
  FCM_CLIENT_EMAIL?: string;
  GLOBAL_TRADING_HALT?: string;
  /** Legacy account policy, retained for recovery of previously reserved positions. */
  ADAPTIVE_LINEAR_RISK_POLICY?: string;
  /** Shared approved calculation settings, without account or symbol provisioning. */
  ADAPTIVE_LINEAR_RISK_SETTINGS?: string;
  RISK_ACCOUNT_COORDINATOR?: DurableObjectNamespace;
  FCM_PRIVATE_KEY?: string;
  TRADING_BOTS: DurableObjectNamespace;
  PUBLIC_MARKET_COORDINATOR?: DurableObjectNamespace;
  /** Workers AI binding — used to call Moonshot AI Kimi K3 (moonshotai/kimi-k3). Optional so non-AI routes/tests don't require it. */
  AI?: Ai;
  /** OpenRouter API key (secret). When set, /api/chat uses OpenRouter free models instead of Workers AI. */
  OPENROUTER_API_KEY?: string;
  /** Optional OpenRouter model override. Must be a free model (id ending in ':free'). */
  OPENROUTER_MODEL?: string;
  ENVIRONMENT?: string;
  SIGNAL_MANAGER_MODE?: string;
  /** Feature flag for PositionHoldingManager (default false/disabled). */
  ENABLE_HOLDING_MANAGER?: string;
  /** Explicit staging-only exchange isolation constraint (e.g. "demo"); never set in production. */
  STAGING_ISOLATION_MODE?: string;
  ADMIN_API_KEY?: string;
  ADMIN_EMAILS?: string;
  ADMIN_PASSWORD_HASH?: string;
  TELEMETRY_QUEUE?: Queue<any>;
  MONITOR_INGEST_SERVICE?: Fetcher;
  MONITORING_SERVICE?: Fetcher;
  /** Shared secret for queue-free service-binding telemetry ingest (staging/monitoring only). */
  INTERNAL_INGEST_SECRET?: string;
  /** Direct Grafana Cloud OTLP configuration (built-in telemetry pipeline). */
  GRAFANA_OTLP_ENDPOINT?: string;
  GRAFANA_INSTANCE_ID?: string;
  GRAFANA_API_TOKEN?: string;
  GRAFANA_OTLP_PROTOCOL?: string;
  TELEMETRY_SINK_MODE?: string;
  TELEMETRY_DEPLOYMENT_ENVIRONMENT?: string;
  TELEMETRY_FALLBACK_ON_ERROR?: string;
  TELEMETRY_QUEUE_FALLBACK_ON_GRAFANA_ERROR?: string;
  DISABLE_MONITORING_TELEMETRY?: string;
}

function validateEnv(env: Env): void {
  const missing: string[] = [];
  if (!env.JWT_SECRET || typeof env.JWT_SECRET !== "string") {
    missing.push("JWT_SECRET");
  } else if (env.JWT_SECRET.length < 32) {
    throw new Error("JWT_SECRET must be at least 32 characters long");
  }
  if (!env.DB) {
    missing.push("DB");
  }
  if (!env.ENCRYPTION_KEY || typeof env.ENCRYPTION_KEY !== "string") {
    missing.push("ENCRYPTION_KEY");
  } else if (env.ENCRYPTION_KEY.length < 32) {
    throw new Error("ENCRYPTION_KEY must be at least 32 characters long");
  }
  if (!env.RESEND_API_KEY || typeof env.RESEND_API_KEY !== "string") {
    missing.push("RESEND_API_KEY");
  }
  if (!env.ALLOWED_ORIGINS || env.ALLOWED_ORIGINS.trim() === "") {
    missing.push("ALLOWED_ORIGINS");
  }
  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variables: ${missing.join(", ")}`,
    );
  }
}

function validateCorsOrigins(origins: string[]): void {
  for (const origin of origins) {
    if (origin === "*") {
      throw new Error("Wildcard origin (*) is not allowed in ALLOWED_ORIGINS");
    }
    if (origin.startsWith("http://") && !origin.startsWith("http://localhost") && !origin.startsWith("http://127.0.0.1")) {
      throw new Error(`Non-localhost HTTP origin is not allowed: ${origin}. Use HTTPS in production.`);
    }
  }
}

let envValidated = false;
function ensureEnvValidated(env: Env): void {
  if (!envValidated) {
    validateEnv(env);
    envValidated = true;
  }
}

function getSafeExecutionWaitUntil(c: { executionCtx?: { waitUntil?: (p: Promise<unknown>) => void } }): ((p: Promise<unknown>) => void) | undefined {
  try {
    const ctx = c.executionCtx;
    if (ctx && typeof ctx.waitUntil === "function") {
      return (p: Promise<unknown>) => ctx.waitUntil!(p);
    }
  } catch {
    // Hono throws when accessing c.executionCtx outside Cloudflare Workers runtime (e.g., unit tests)
  }
  return undefined;
}

const app = new Hono<{ Bindings: Env }>();

// Apply security headers, outermost request telemetry context, and CORS middleware to all routes
app.use("*", secureHeaders());
app.use("*", async (c, next) => {
  const traceId = resolveRequestTraceId(c.req.raw.headers);
  c.set("correlationId" as any, traceId);
  c.header("X-Correlation-Id", traceId);
  c.header("X-Trace-Id", traceId);
  bindTelemetryEnv(c.env, "crypto-pulse-backend");
  const reqEmitter = createScopedTelemetryEmitter("crypto-pulse-backend", c.env);
  const waitUntil = getSafeExecutionWaitUntil(c);
  return runWithTelemetryContext(
    {
      // Keep infrastructure deployment environment separate from per-event trading session environment.
      traceId,
      emitter: reqEmitter,
      waitUntil,
    },
    async () => {
      try {
        await next();
      } finally {
        flushTelemetry(waitUntil, reqEmitter);
      }
    }
  );
});
app.use("*", async (c, next) => {
  ensureEnvValidated(c.env);
  const allowedOrigins = c.env.ALLOWED_ORIGINS.split(",")
    .map((o) => o.trim())
    .filter(Boolean);
  if (allowedOrigins.length === 0) {
    c.status(500);
    return c.json({
      status: "error",
      message: "ALLOWED_ORIGINS must be configured",
    });
  }
  validateCorsOrigins(allowedOrigins);
  const middleware = cors({
    origin: allowedOrigins,
    credentials: true,
    allowHeaders: [
      "Content-Type",
      "Authorization",
      "X-Admin-Key",
      "X-CryptoPulse-Admin",
      "X-Device-Session",
      "X-Correlation-Id",
    ],
    exposeHeaders: [
      "X-Empty-Reason",
      "X-Eligible-Market-Count",
      "X-Discovery-Mode",
    ],
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  });
  return middleware(c, next);
});

// ==========================================
// PUBLIC ENDPOINTS
// ==========================================
const jsonEndpoints = ["/api/register", "/api/login", "/api/resend-verification", "/api/verify-email", "/api/forgot-password", "/api/reset-password", "/api/refresh", "/api/verify-pin", "/api/reset-pin", "/api/confirm-pin-reset"];

app.get("/health", (c) => {
  const stagingCfg = validateStagingIsolationEnv(c.env);
  if (stagingCfg.isStaging && !stagingCfg.valid) {
    c.status(stagingCfg.status as any);
    return c.json({
      status: "error",
      code: stagingCfg.code,
      error: stagingCfg.error,
      message: stagingCfg.error,
    });
  }
  return c.json({
    status: "ok",
    service: "Crypto Pulse Backend",
    environment: c.env?.ENVIRONMENT || "production",
    stagingIsolationMode: c.env?.STAGING_ISOLATION_MODE || null,
    chatProvider: c.env.OPENROUTER_API_KEY ? "openrouter" : c.env.AI ? "workers-ai" : "none",
    chatModel: c.env.OPENROUTER_API_KEY
      ? c.env.OPENROUTER_MODEL || OPENROUTER_DEFAULT_FREE_MODEL
      : "moonshotai/kimi-k3",
    timestamp: new Date().toISOString(),
  });
});

app.use("*", async (c, next) => {
  const stagingCfg = validateStagingIsolationEnv(c.env);
  if (stagingCfg.isStaging && !stagingCfg.valid) {
    c.status(stagingCfg.status as any);
    return c.json({
      success: false,
      code: stagingCfg.code,
      error: stagingCfg.error,
      message: stagingCfg.error,
    });
  }
  if (
    c.req.method === "POST" &&
    jsonEndpoints.some((ep) => c.req.path.endsWith(ep))
  ) {
    const contentType = c.req.header("content-type");
    if (!contentType || !contentType.includes("application/json")) {
      c.status(415);
      return c.json({
        error: "Unsupported Media Type",
        message: "Content-Type must be application/json",
      });
    }
  }
  return next();
});

const DB_STATUS_CACHE = new LruTtlCache<string, { status: string; message: string; tablesChecked: string[] }>(5, 60_000);

app.get("/db-status", async (c) => {
  const cached = DB_STATUS_CACHE.get("status");
  if (cached) {
    return c.json(cached);
  }

  try {
    await c.env.DB.prepare("SELECT 1").run();
    const requiredTables = [
      "users",
      "watchlist",
      "portfolio_transactions",
      "jwt_blacklist",
      "refresh_tokens",
      "login_attempts",
      "registration_attempts",
      "password_reset_tokens",
      "audit_log",
    ];

    const missingTables: string[] = [];
    for (const tableName of requiredTables) {
      const table = await c.env.DB.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
      )
        .bind(tableName)
        .first<{ name: string }>();

      if (!table) {
        missingTables.push(tableName);
      }
    }

    if (missingTables.length > 0) {
      c.status(500);
      return c.json({
        status: "error",
        message: "Database schema is incomplete",
        missingTables,
      });
    }

    const result = {
      status: "ok",
      message: "Database connection successful",
      tablesChecked: requiredTables,
    };
    DB_STATUS_CACHE.set("status", result);
    return c.json(result);
  } catch (err: unknown) {
    const error = err as Error;
    console.error("Database connection check failed:", error);
    c.status(500);
    return c.json({
      status: "error",
      message: "Database connection failed",
      details: error.message,
    });
  }
});

// Chat (POST /api/chat) is registered on the JWT-protected `api` router
// below via handleChat (see handlers/chat.ts): OpenRouter free models when
// OPENROUTER_API_KEY is configured, otherwise the legacy Workers AI Kimi K3
// fallback, always behind authentication and D1-backed rate limiting.

// User routes (some are public, some need JWT)
const api = new Hono<{ Bindings: Env }>();

const PUBLIC_AUTH_PATHS = new Set([
  "/api/register",
  "/api/login",
  "/api/resend-verification",
  "/api/verify-email",
  "/api/refresh",
  "/api/forgot-password",
  "/api/reset-password",
  "/api/verify-pin",
  "/api/reset-pin",
  "/api/confirm-pin-reset",
]);

api.use("*", async (c, next) => {
  const incomingCorrId =
    getTelemetryContext()?.traceId || resolveRequestTraceId(c.req.raw.headers);
  c.set("correlationId" as any, incomingCorrId);
  c.header("X-Correlation-Id", incomingCorrId);
  c.header("X-Trace-Id", incomingCorrId);
  await next();
});

api.use("*", (c, next) => {
  if (c.req.path.startsWith("/api/admin") || PUBLIC_AUTH_PATHS.has(c.req.path)) {
    return next();
  }
  const jwtMiddleware = jwt({
    secret: c.env.JWT_SECRET,
    cookie: "auth_token",
    headerName: "Authorization",
    alg: "HS256",
  });
  return jwtMiddleware(c, next);
});

api.use("*", async (c, next) => {
  if (c.req.path.startsWith("/api/admin") || PUBLIC_AUTH_PATHS.has(c.req.path)) {
    return next();
  }
  const payload = c.get("jwtPayload") as { sub: string; jti?: string; type?: string } | undefined;
  if (payload?.type && payload.type !== "access") {
    c.status(401);
    return c.json({ error: "Invalid token type. Access token required." });
  }
  const isHighStakes =
    c.req.path.includes("/execute-trade") ||
    c.req.path.includes("/credentials") ||
    c.req.path.includes("/password") ||
    c.req.path.includes("/exchange/connect") ||
    c.req.path.includes("/trading-bot/activate") ||
    c.req.path.includes("/trading-bot/deactivate") ||
    c.req.path.includes("/account") ||
    c.req.path.includes("/set-pin") ||
    c.req.path.includes("/mfa/disable");
  try {
    if (payload?.jti && await isTokenRevoked(c, payload.jti, { failClosed: isHighStakes })) {
      c.status(401);
      return c.json({ error: "Token has been revoked" });
    }
  } catch (_err) {
    if (isHighStakes) {
      emitBackendErrorSpan(
        {
          error: _err,
          eventType: "HIGH_STAKES_AUTH_REVOCATION_CHECK_ERROR",
          stage: 1,
          component: "authRevocationMiddleware",
          sourceFile: "backend/src/index.ts",
          userId: payload?.sub,
          statusCode: 503,
          extraDetails: {
            path: c.req.path,
            method: c.req.method,
          },
        },
        c.env
      );
      c.status(503);
      return c.json({ error: "Authentication verification service temporarily unavailable. Operation locked for safety." });
    }
  }
  await next();
});

/** Route only authenticated Bybit requests needed for explicit linear session authorization.
 * Trading remains gated again inside the user-owned bot object.
 */
async function isScopedBybitRealnetRequest(c: Context<{ Bindings: Env }>, path: string): Promise<boolean> {
  const userId = (c.get("jwtPayload") as { sub?: string } | undefined)?.sub;
  if (!userId || !isProductionBybitRealnet(c.env, "bybit", "realnet")) return false;
  const method = c.req.method;
  const safetyOnly = (method === "GET" && ["/exchange/status", "/trading-bot/status", "/trading-bot/analysis-status"].includes(path)) ||
    (method === "POST" && ["/trading-bot/stop", "/trading-bot/deactivate"].includes(path));
  if (!safetyOnly && !isManagedBybitRealnetScope(c.env, "bybit", "realnet")) return false;
  if (method === "POST" && (path === "/exchange/validate" || path === "/exchange/connect")) {
    const body = await c.req.raw.clone().json().catch(() => null) as Record<string, unknown> | null;
    return typeof body?.exchangeName === "string" && body.exchangeName.toLowerCase() === "bybit" &&
      body.environment === "realnet";
  }
  const readRoutes = ["/exchange/status", "/exchange/balance", "/trading-bot/status", "/trading-bot/analysis-status", "/trading-bot/alerts"];
  const controlRoutes = ["/trading-bot/stop", "/trading-bot/deactivate", "/trading-bot/execute-trade"];
  let eligible = (method === "GET" && readRoutes.includes(path)) || (method === "POST" && controlRoutes.includes(path));
  if ((method === "GET" && ["/market/candidates", "/market/opportunities", "/market/ticker", "/market/klines", "/market/strategies"].includes(path)) ||
      (method === "POST" && path === "/market/technical-analysis")) {
    const environment = c.req.query("environment"), product = c.req.query("product");
    eligible = (environment === undefined || environment === "realnet") && (product === undefined || product === "linear");
    if (eligible && method === "POST") {
      const body = await c.req.raw.clone().json().catch(() => null) as { config?: { environment?: unknown; product?: unknown } } | null;
      eligible = !!body && (body.config?.environment === undefined || body.config.environment === "realnet") &&
        (body.config?.product === undefined || body.config.product === "linear");
    }
  }
  if ((method === "GET" && /^\/trading-bot\/execution-status\/[^/]+$/.test(path)) ||
      (method === "POST" && (/^\/trading-bot\/alerts\/[^/]+\/(ack|dismiss)$/.test(path) ||
        ["/trading-bot/alerts/acknowledge", "/trading-bot/alerts/dismiss"].includes(path)))) eligible = true;
  if (method === "POST" && path === "/trading-bot/activate") {
    const body = await c.req.raw.clone().json().catch(() => null) as { config?: { environment?: unknown; product?: unknown }; approvalGeneration?: unknown } | null;
    eligible = !!body && (body.config?.environment === undefined || body.config.environment === "realnet") &&
      (body.config?.product === undefined || body.config.product === "linear") && Number.isSafeInteger(body.approvalGeneration);
  }
  if (!eligible) return false;
  const user = await c.env.DB.prepare(
    "SELECT exchange_name, exchange_environment, exchange_connection_status FROM users WHERE id = ?"
  ).bind(userId).first<{ exchange_name: string; exchange_environment: string; exchange_connection_status: string }>().catch(() => null);
  return user?.exchange_name?.toLowerCase() === "bybit" && user.exchange_environment === "realnet" &&
    (safetyOnly || user.exchange_connection_status?.trim().toUpperCase() === "CONNECTED");
}

// Exchange environment isolation. Realnet remains denied unless the narrowly scoped
// authenticated Bybit route above is followed by the bot's durable session checks.
api.use("*", async (c, next) => {
  const stagingCfg = validateStagingIsolationEnv(c.env);
  if (!stagingCfg.isStaging) {
    return await next();
  }
  if (!stagingCfg.valid) {
    c.status(stagingCfg.status as any);
    return c.json({
      success: false,
      code: stagingCfg.code,
      error: stagingCfg.error,
      message: stagingCfg.error,
    });
  }

  const subPath = c.req.path.replace(/^\/api/, "");
  const isExchangeOrMarketOrBot =
    subPath.startsWith("/exchange/") ||
    subPath.startsWith("/market/") ||
    subPath.startsWith("/trading-bot/");

  if (isExchangeOrMarketOrBot) {
    const scopedRealnet = await isScopedBybitRealnetRequest(c, subPath);
    const checkRequestEnvironment = (value: unknown) => {
      const result = checkStagingExchangeEnvironment(c.env, value);
      return !result.allowed && scopedRealnet && value === "realnet"
        ? { allowed: true, status: 200, code: "OK", error: null } : result;
    };
    const queryEnv = c.req.query("environment");
    if (queryEnv !== undefined) {
      const qCheck = checkRequestEnvironment(queryEnv);
      if (!qCheck.allowed) {
        c.status(qCheck.status as any);
        return c.json({ success: false, code: qCheck.code, error: qCheck.error, message: qCheck.error });
      }
    }
    const headerEnv = c.req.header("x-exchange-environment");
    if (headerEnv !== undefined) {
      const hCheck = checkRequestEnvironment(headerEnv);
      if (!hCheck.allowed) {
        c.status(hCheck.status as any);
        return c.json({ success: false, code: hCheck.code, error: hCheck.error, message: hCheck.error });
      }
    }

    if (c.req.method === "POST" && (subPath === "/exchange/validate" || subPath === "/exchange/connect")) {
      const rawBody = await c.req.raw.clone().json().catch(() => null) as Record<string, unknown> | null;
      const bodyEnvCheck = checkRequestEnvironment(rawBody?.environment);
      if (!bodyEnvCheck.allowed) {
        c.status(bodyEnvCheck.status as any);
        return c.json({
          success: false,
          code: bodyEnvCheck.code,
          error: bodyEnvCheck.error,
          message: bodyEnvCheck.error,
        });
      }
    } else if (c.req.method === "POST" && subPath === "/trading-bot/activate") {
      const rawBody = await c.req.raw.clone().json().catch(() => null) as Record<string, any> | null;
      if (rawBody?.config && "environment" in rawBody.config) {
        const cfgEnvCheck = checkRequestEnvironment(rawBody.config.environment);
        if (!cfgEnvCheck.allowed) {
          c.status(cfgEnvCheck.status as any);
          return c.json({
            success: false,
            code: cfgEnvCheck.code,
            error: cfgEnvCheck.error,
            message: cfgEnvCheck.error,
          });
        }
      }
    }

    if (
      subPath !== "/exchange/validate" &&
      subPath !== "/exchange/connect" &&
      subPath !== "/market/strategies" &&
      c.env.DB
    ) {
      const payload = c.get("jwtPayload") as { sub?: string } | undefined;
      if (payload?.sub) {
        const userRow = await c.env.DB.prepare(
          "SELECT exchange_name, exchange_environment FROM users WHERE id = ?"
        )
          .bind(payload.sub)
          .first<{ exchange_name: string | null; exchange_environment: string | null }>()
          .catch(() => null);
        if (userRow?.exchange_name) {
          const storedEnvCheck = checkRequestEnvironment(userRow.exchange_environment);
          if (!storedEnvCheck.allowed) {
            c.status(storedEnvCheck.status as any);
            return c.json({
              success: false,
              code: storedEnvCheck.code,
              error: storedEnvCheck.error,
              message: storedEnvCheck.error,
            });
          }
        }
      }
    }
  }

  return await next();
});

// AI Chat (JWT-protected by the middleware above; D1 rate-limited in the handler)
api.post("/chat", handleChat);

api.get("/profile", handleGetProfile);

api.get("/watchlist", async (c) => {
  const payload = c.get("jwtPayload") as { sub: string };
  const userId = payload.sub;

  const { results } = await c.env.DB.prepare(
    "SELECT * FROM watchlist WHERE user_id = ? ORDER BY added_at DESC",
  )
    .bind(userId)
    .all();

  return c.json(results);
});

api.post("/watchlist", async (c) => {
  const payload = c.get("jwtPayload") as { sub: string };
  const userId = payload.sub;
  const { token_id } = await c.req.json<{ token_id: string }>();

  if (!token_id) {
    c.status(400);
    return c.json({ error: "token_id is required" });
  }

  const id = crypto.randomUUID();
  const added_at = new Date().toISOString();

  await c.env.DB.prepare(
    "INSERT INTO watchlist (id, user_id, token_id, added_at) VALUES (?, ?, ?, ?)",
  )
    .bind(id, userId, token_id, added_at)
    .run();

  return c.json({ success: true, id, token_id });
});

api.delete("/watchlist/:id", async (c) => {
  const payload = c.get("jwtPayload") as { sub: string };
  const userId = payload.sub;
  const id = c.req.param("id");

  await c.env.DB.prepare(
    "DELETE FROM watchlist WHERE id = ? AND user_id = ?",
  )
    .bind(id, userId)
    .run();

  return c.json({ success: true });
});

// Exchange Routes
api.post("/exchange/validate", handleValidateExchange);
api.post("/exchange/connect", handleConnectExchange);
api.get("/exchange/status", handleGetExchangeStatus);
api.get("/exchange/balance", handleGetExchangeBalances);

// Market Discovery Routes
api.get("/market/candidates", handleGetPersonalizedMarketCandidates);
api.get("/market/opportunities", handleGetMarketOpportunities);
api.get("/market/strategies", handleGetStrategies);
api.get("/strategies", handleGetStrategies); // backward-compatible alias for older APK versions
api.post("/market/technical-analysis", handleGetTechnicalAnalysis);
api.get("/market/ticker", handleGetTicker);
api.get("/market/klines", handleGetKlines);

// Trading Bot Execution & Monitoring Routes
api.post("/trading-bot/activate", handleActivateTradingBot);
api.get("/trading-bot/status", handleGetTradingBotStatus);
api.get("/trading-bot/analysis-status", handleGetAnalysisStatus);
api.post("/trading-bot/execute-trade", handleExecuteTrade);
api.post("/trading-bot/mock-trade", handleMockTrade);
api.post("/trading-bot/deactivate", handleDeactivateTradingBot);
api.post("/trading-bot/stop", handleStopTradingBot);
api.get("/trading-bot/alerts", handleGetBotAlerts);
api.post("/trading-bot/alerts/:alertId/ack", handleAcknowledgeAlert);
api.post("/trading-bot/alerts/acknowledge", handleAcknowledgeAlert);
api.post("/trading-bot/alerts/:alertId/dismiss", handleDismissAlert);
api.post("/trading-bot/alerts/dismiss", handleDismissAlert);
api.get("/trading-bot/execution-status/:positionId", handleGetExecutionStatus);

// Permanent User Risk Management Preferences (D1-backed, isolated from active DO sessions)
api.get("/user/risk-preferences", handleGetRiskPreferences);
api.put("/user/risk-preferences", handleUpdateRiskPreferences);
// POST alias (same upsert semantics as PUT) for clients/tools that save via POST.
api.post("/user/risk-preferences", handleUpdateRiskPreferences);

// FCM token registration for push notifications
api.post("/fcm/register", handleRegisterFcmToken);
api.delete("/fcm/register", handleDeleteFcmToken);

// Authentication Routes
api.post("/register", handleRegister);
api.post("/login", handleLogin);
api.post("/resend-verification", handleResendVerification);
api.get("/verify-email", handleVerifyEmail);
api.post("/logout", handleLogout);
api.post("/forgot-password", handleForgotPassword);
api.post("/reset-password", handleResetPassword);
api.post("/refresh", handleRefresh);
api.delete("/account", handleDeleteAccount);

// Device management routes
api.post("/devices", handleRegisterDevice);
api.get("/devices", handleListDevices);
api.delete("/devices/:id", handleRemoveDevice);

// MFA routes
api.post("/mfa/enable", handleEnableMfa);
api.post("/mfa/disable", handleDisableMfa);

// PIN routes
api.post("/set-pin", handleSetPin);
api.post("/verify-pin", handleVerifyPin);
api.post("/reset-pin", handleRequestPinReset);
api.post("/confirm-pin-reset", handleConfirmPinReset);

// Client Diagnostic Telemetry (Authenticated Mobile & Web User Sessions)
api.post("/client/telemetry", handleReportClientIncident);

app.route("/api", api);

// ==========================================
// CENTRALIZED ADMIN MONITORING ROUTES
// ==========================================
const adminApi = new Hono<{ Bindings: Env }>();

// Public admin login and device enrollment
adminApi.post("/login", handleAdminLogin);
adminApi.post("/activate-device", handleActivateDevice);
adminApi.post("/session/refresh", handleRefreshDeviceSession);
adminApi.post("/session/revoke", handleRevokeDeviceSession);

// Protected monitoring endpoints (strictly guarded by adminAuthMiddleware)
adminApi.use("/monitoring/*", adminAuthMiddleware);
adminApi.post("/create-activation-token", adminAuthMiddleware, handleCreateActivationToken);

adminApi.get("/monitoring/overview", handleGetFleetOverview);
adminApi.get("/monitoring/users", handleGetUsersList);
adminApi.get("/monitoring/bots", handleGetBotFleet);
adminApi.get("/monitoring/incidents", handleGetIncidents);
adminApi.get("/monitoring/incidents/:id", handleGetIncidentDetail);
adminApi.patch("/monitoring/incidents/:id/status", handleUpdateIncidentStatus);
adminApi.get("/monitoring/timeline", handleGetBotTimeline);
adminApi.get("/monitoring/health", handleGetComponentHealth);
adminApi.get("/monitoring/quotas", handleGetQuotaStatus);
adminApi.post("/monitoring/report-incident", handleReportClientIncident);


app.route("/api/admin", adminApi);

// Generic error handler
app.onError((err, c) => {
  console.error(`${err}`);
  const traceId = getTelemetryContext()?.traceId || resolveRequestTraceId(c.req.raw.headers);
  const status = err instanceof HTTPException ? err.status : 500;
  if (status >= 500) {
    emitBackendErrorSpan(
      {
        error: err,
        eventType: "UNHANDLED_WORKER_EXCEPTION",
        stage: 1,
        component: "app.onError",
        sourceFile: "backend/src/index.ts",
        statusCode: status,
        extraDetails: {
          path: c.req.path,
          method: c.req.method,
        },
      },
      c.env
    );
  }
  if (err instanceof HTTPException) {
    const res = err.getResponse();
    const headers = new Headers(res.headers);
    if (!headers.has("X-Trace-Id")) headers.set("X-Trace-Id", traceId);
    if (!headers.has("X-Correlation-Id")) headers.set("X-Correlation-Id", traceId);
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  }
  c.header("X-Trace-Id", traceId);
  c.header("X-Correlation-Id", traceId);
  c.status(500);
  return c.json({ error: "Internal Server Error", message: err.message });
});

// 404 Handler
app.notFound((c) => {
  c.status(404);
  return c.json({
    error: "Not Found",
    message: `Endpoint '${c.req.path}' not found.`,
  });
});

const worker = Object.assign(app, {
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    if (!env.RISK_ACCOUNT_COORDINATOR || !parseMultiUserLinearRiskSettings(env.ADAPTIVE_LINEAR_RISK_SETTINGS)) return;
    const scanner = env.RISK_ACCOUNT_COORDINATOR.get(env.RISK_ACCOUNT_COORDINATOR.idFromName(LINEAR_OBSERVATION_SCANNER));
    const response = await scanner.fetch('https://risk-account.internal/observe-scan', { method: 'POST' });
    if (!response.ok) throw new Error('Linear risk observation discovery unavailable');
  },
  async queue(batch: MessageBatch<TelemetryQueueEnvelope>, env: Env): Promise<void> {
    const allowedProducers: readonly BackendProducerName[] = [
      "crypto-pulse-backend",
      "trading-bot-do",
      "public-market-coordinator",
      "android-app",
    ];
    for (const message of batch.messages) {
      const exponentialDelay = Math.min(300, 2 ** Math.min(message.attempts, 8));
      try {
        const envelope = message.body;
        if (
          !envelope ||
          !Array.isArray(envelope.events) ||
          envelope.events.length === 0 ||
          !allowedProducers.includes(envelope.producer as BackendProducerName)
        ) {
          message.retry({ delaySeconds: exponentialDelay });
          continue;
        }
        const producer = envelope.producer as BackendProducerName;
        const emitter = createScopedTelemetryEmitter(
          producer,
          {
            ...env,
            TELEMETRY_SINK_MODE: "grafana",
            TELEMETRY_FALLBACK_ON_ERROR: "false",
            TELEMETRY_QUEUE_FALLBACK_ON_GRAFANA_ERROR: "false",
            TELEMETRY_QUEUE: undefined,
            MONITOR_INGEST_SERVICE: undefined,
          },
          { includeSelfDiagnostic: false }
        );
        const acceptedCount = envelope.events.reduce(
          (count, event) => count + (emitter.emit(event) ? 1 : 0),
          0
        );
        if (acceptedCount !== envelope.events.length) {
          message.retry({ delaySeconds: exponentialDelay });
          continue;
        }
        const result = await emitter.flushWithDetails();
        if (result.failedEvents === 0 && result.deliveredEvents === envelope.events.length) {
          message.ack();
          continue;
        }
        console.error(
          "[TELEMETRY_QUEUE_FORWARD_FAILED]",
          JSON.stringify({
            messageId: message.id,
            eventCount: envelope.events.length,
            deliveryStatus: result.deliveryStatus,
          })
        );
        message.retry({
          delaySeconds: result.retryAfterSeconds ?? exponentialDelay,
        });
      } catch {
        console.error(
          "[TELEMETRY_QUEUE_CONSUMER_ERROR]",
          JSON.stringify({ messageId: message.id })
        );
        message.retry({ delaySeconds: exponentialDelay });
      }
    }
  },
});

export default worker;

export { TradingBot } from "./trading-bot";
export { PublicMarketDataCoordinator } from "./infrastructure/market-data/PublicMarketDataCoordinator";
export { RiskAccountCoordinator } from "./infrastructure/position/MultiUserLinearRisk";
export interface Env { USE_NEW_ENGINE?: string; }
