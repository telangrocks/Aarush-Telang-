import { Context } from "hono";
import { Env } from "../index";
import { BackendDiagnosticSink } from "../telemetry/BackendDiagnosticSink";
import { emitStageSpan } from "../infrastructure/monitoring/PipelineTelemetry";

export type DispatchOutcome = 'SUCCESS' | 'PRE_DISPATCH_FAILURE' | 'EXPLICIT_REJECTION' | 'AMBIGUOUS';

export interface FcmDispatchResult {
  success: boolean;
  outcome: DispatchOutcome;
  httpStatus: number;
  errorCode?: string | null;
  error?: string;
  messageId?: string | null;
}

async function extractFcmMessageId(response: Response): Promise<string | undefined> {
  try {
    const cloned = typeof response.clone === 'function' ? response.clone() : response;
    if (typeof (cloned as any).json === 'function') {
      const json = await (cloned as any).json() as { name?: unknown };
      if (json && typeof json.name === 'string' && json.name.length > 0) {
        return json.name;
      }
    }
  } catch {
    // Non-JSON or mocked response without .json()
  }
  return undefined;
}

function emitStage8NotificationSpan(params: {
  env: Env;
  userId: string;
  alertId: string;
  orderId?: string;
  notificationType: 'TRADE_ALERT' | 'TRADE_SUBMITTED' | 'TRADE_FILLED';
  symbol: string;
  side: string;
  strategy: string;
  timeframe?: string;
  price: number;
  stopLoss?: number;
  takeProfit?: number;
  estimatedPnl?: number | null;
  requestedTtlSec?: number;
  isExecutable?: boolean;
  transport: 'fcm_v1' | 'fcm_legacy' | 'none';
  httpStatus: number;
  success: boolean;
  fcmMessageId?: string;
  errorCode?: string | null;
  errorMessage?: string;
  durationMs: number;
}): void {
  const eventType = params.success
    ? params.notificationType === 'TRADE_ALERT'
      ? 'FCM_ALERT_DISPATCHED'
      : params.notificationType === 'TRADE_SUBMITTED'
        ? 'FCM_SUBMITTED_DISPATCHED'
        : 'FCM_FILL_DISPATCHED'
    : 'FCM_DISPATCH_FAILED';
  const hasTimeframe = Boolean(params.timeframe && params.timeframe.trim().length > 0);
  const hasPlaceholderPnl3 = params.estimatedPnl === 3;

  emitStageSpan(
    {
      stage: 8,
      tier: 'TIER_1',
      eventType,
      status: params.success ? 'PASS' : 'FAIL',
      severity: params.success ? 'INFO' : 'ERROR',
      component: 'notifications',
      sourceFile: 'backend/src/handlers/notifications.ts',
      userId: params.userId,
      symbol: params.symbol,
      strategyId: params.strategy || undefined,
      timeframe: params.timeframe || undefined,
      alertId: params.alertId,
      orderId: params.orderId || undefined,
      fcmMessageId: params.fcmMessageId,
      durationMs: params.durationMs,
      errorCode: params.errorCode ?? undefined,
      message: params.success
        ? `${params.notificationType} dispatched via ${params.transport} for ${params.symbol}`
        : `${params.notificationType} dispatch failed (${params.errorCode || `HTTP_${params.httpStatus}`}) for ${params.symbol}`,
      inputSummary: {
        notificationType: params.notificationType,
        symbol: params.symbol,
        side: params.side,
        strategy: params.strategy,
        timeframe: params.timeframe ?? null,
        requestedTtlSec: params.requestedTtlSec ?? null,
        transport: params.transport,
      },
      outputSummary: {
        notificationType: params.notificationType,
        fcmHttpStatus: params.httpStatus,
        fcmDispatchStatus: params.success ? 'SENT' : 'FAILED',
        hasTimeframe,
        hasPlaceholderPnl3,
        symbol: params.symbol,
        strategyId: params.strategy || null,
        timeframe: params.timeframe ?? null,
        price: params.price,
        stopLoss: params.stopLoss ?? null,
        takeProfit: params.takeProfit ?? null,
        transport: params.transport,
        fcmMessageId: params.fcmMessageId ?? null,
        ttlSeconds: params.requestedTtlSec ?? null,
        isExecutable: params.isExecutable ?? null,
        errorMessage: params.errorMessage ?? null,
      },
    },
    params.env
  );
}

export const FILL_FCM_MAX_TIMEOUT_MS = 5_000;
export const ALERT_FCM_MAX_TIMEOUT_MS = 10_000;

export interface FcmTokenPayload {
  fcmToken: string;
}

// Global cache for OAuth2 access token, keyed by credential fingerprint so rotations/tests never reuse stale tokens
let cachedAccessToken: string | null = null;
let cachedExpiry = 0;
let cachedCredentialKey: string | null = null;

export function resetOAuthTokenCacheForTesting(): void {
  cachedAccessToken = null;
  cachedExpiry = 0;
  cachedCredentialKey = null;
}

function normalizePemInput(rawPem: string): string {
  let trimmed = rawPem.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function computeCredentialCacheKey(clientEmail: string, rawPem: string): string {
  const normalized = normalizePemInput(rawPem)
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\\r|\\n/g, "")
    .replace(/\s+/g, "");
  let hash = 2166136261;
  for (let i = 0; i < normalized.length; i++) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${clientEmail.trim().toLowerCase()}:${normalized.length}:${(hash >>> 0).toString(16)}`;
}

function pemToDer(pem: string): Uint8Array {
  const pemHeader = "-----BEGIN PRIVATE KEY-----";
  const pemFooter = "-----END PRIVATE KEY-----";
  const normalized = normalizePemInput(pem);
  const pemContents = normalized
    .replace(pemHeader, "")
    .replace(pemFooter, "")
    .replace(/\\r/g, "")
    .replace(/\\n/g, "")
    .replace(/\s+/g, "");
  if (!pemContents) {
    throw new Error("FCM_PRIVATE_KEY is empty after PEM normalization");
  }
  const binary = atob(pemContents);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function importPrivateKey(pem: string): Promise<CryptoKey> {
  const der = pemToDer(pem);
  return crypto.subtle.importKey(
    "pkcs8",
    der.buffer as ArrayBuffer,
    {
      name: "RSASSA-PKCS1-v1_5",
      hash: "SHA-256",
    },
    false,
    ["sign"],
  );
}

function base64url(arr: Uint8Array | string): string {
  const str = typeof arr === "string" ? arr : String.fromCharCode(...arr);
  return btoa(str)
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function formatSafeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? "Unknown error");
  return raw
    .replace(/-----BEGIN[\s\S]*?-----END[^\n]*-----/g, "[REDACTED_PEM]")
    .replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, "Bearer [REDACTED]")
    .replace(/assertion=[A-Za-z0-9._\-]+/gi, "assertion=[REDACTED]")
    .slice(0, 500);
}

function isAbortOrTimeoutError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!err) return false;
  const name = (err as any)?.name;
  const msg = err instanceof Error ? err.message : String(err);
  return (
    name === "AbortError" ||
    msg.includes("DISPATCH_TIMEOUT_EXCEEDED") ||
    msg.toLowerCase().includes("aborted")
  );
}

/**
 * Runs an async operation under a single hard deadline.
 * Even if an underlying fetch or crypto operation ignores AbortSignal,
 * the caller regains control strictly at <= timeoutMs with zero timer or listener leaks.
 */
async function withHardDeadline<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
  let onExternalAbort: (() => void) | null = null;

  const deadlinePromise = new Promise<never>((_, reject) => {
    const triggerAbort = (reason: unknown) => {
      try {
        if (!controller.signal.aborted) {
          controller.abort(reason);
        }
      } catch {
        // Ignore secondary abort errors
      }
      const err = new Error(
        typeof reason === "string" && reason.length > 0 ? reason : "DISPATCH_TIMEOUT_EXCEEDED",
      );
      err.name = "AbortError";
      reject(err);
    };

    if (externalSignal) {
      if (externalSignal.aborted) {
        triggerAbort(externalSignal.reason || "EXTERNAL_ABORT");
        return;
      }
      onExternalAbort = () => triggerAbort(externalSignal.reason || "EXTERNAL_ABORT");
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }

    timeoutHandle = setTimeout(() => {
      triggerAbort("DISPATCH_TIMEOUT_EXCEEDED");
    }, timeoutMs);
  });

  const workPromise = Promise.resolve().then(() => work(controller.signal));
  // Suppress unhandled rejection if work settles after deadline wins the race
  workPromise.catch(() => {});

  try {
    return await Promise.race([workPromise, deadlinePromise]);
  } finally {
    if (timeoutHandle !== null) {
      clearTimeout(timeoutHandle);
    }
    if (externalSignal && onExternalAbort) {
      try {
        externalSignal.removeEventListener("abort", onExternalAbort);
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}

interface ParsedFcmV1Error {
  errorCode: string;
  isUnregistered: boolean;
  isSenderIdMismatch: boolean;
  isInvalidArgument: boolean;
}

function parseFcmV1Error(httpStatus: number, errorText: string): ParsedFcmV1Error {
  let fcmDetailCode: string | null = null;
  let grpcStatus: string | null = null;
  try {
    const parsed = JSON.parse(errorText) as {
      error?: {
        status?: string;
        details?: Array<{ errorCode?: string }>;
      };
    };
    grpcStatus = typeof parsed?.error?.status === "string" ? parsed.error.status.toUpperCase() : null;
    if (Array.isArray(parsed?.error?.details)) {
      for (const detail of parsed.error.details) {
        if (typeof detail?.errorCode === "string" && detail.errorCode.length > 0) {
          fcmDetailCode = detail.errorCode.toUpperCase();
          break;
        }
      }
    }
  } catch {
    // Non-JSON error body; fall back to HTTP status classification
  }

  const effectiveCode = fcmDetailCode || grpcStatus;
  const isUnregistered = httpStatus === 404 && effectiveCode === "UNREGISTERED";
  const isSenderIdMismatch = httpStatus === 403 && effectiveCode === "SENDER_ID_MISMATCH";
  const isInvalidArgument = httpStatus === 400 && effectiveCode === "INVALID_ARGUMENT";

  const errorCode = isUnregistered
    ? "FCM_UNREGISTERED"
    : isSenderIdMismatch
      ? "FCM_SENDER_ID_MISMATCH"
      : isInvalidArgument
        ? "FCM_INVALID_ARGUMENT"
        : `HTTP_${httpStatus}`;

  return { errorCode, isUnregistered, isSenderIdMismatch, isInvalidArgument };
}

/**
 * Compare-and-swap cleanup executed ONLY on confirmed HTTP 404 UNREGISTERED from FCM HTTP v1.
 * Never deletes a newer token registered concurrently, and never throws.
 */
async function clearUnregisteredFcmToken(env: Env, userId: string, deadToken: string): Promise<void> {
  try {
    await env.DB.prepare(
      "UPDATE users SET fcm_token = NULL WHERE id = ? AND fcm_token = ?",
    )
      .bind(userId, deadToken)
      .run();
  } catch (cleanupErr) {
    console.warn(`[FCM] Failed to clear UNREGISTERED token for user ${userId}: ${formatSafeErrorMessage(cleanupErr)}`);
  }
}

async function generateGoogleAccessToken(
  clientEmail: string,
  privateKeyPem: string,
  signal?: AbortSignal,
): Promise<string> {
  const trimmedEmail = clientEmail.trim();
  const credentialKey = computeCredentialCacheKey(trimmedEmail, privateKeyPem);

  // Check memory cache (reuse token only for matching credentials if valid for >60 seconds)
  if (
    cachedAccessToken &&
    cachedCredentialKey === credentialKey &&
    Date.now() < cachedExpiry - 60000
  ) {
    return cachedAccessToken;
  }

  const key = await importPrivateKey(privateKeyPem);

  const header = {
    alg: "RS256",
    typ: "JWT",
  };
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + 3600; // 1 hour token validity
  const claim = {
    iss: trimmedEmail,
    scope: "https://www.googleapis.com/auth/firebase.messaging",
    aud: "https://oauth2.googleapis.com/token",
    exp,
    iat,
  };

  const headerEncoded = base64url(JSON.stringify(header));
  const claimEncoded = base64url(JSON.stringify(claim));
  const signatureInput = `${headerEncoded}.${claimEncoded}`;

  const encoder = new TextEncoder();
  const signatureInputBytes = encoder.encode(signatureInput);

  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    signatureInputBytes,
  );

  const signatureEncoded = base64url(new Uint8Array(signature));
  const assertion = `${signatureInput}.${signatureEncoded}`;

  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${assertion}`,
    ...(signal ? { signal } : {}),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Google token exchange failed: ${response.status} ${errorText}`);
  }

  const data = await response.json() as { access_token: string; expires_in?: number };
  if (!data?.access_token) {
    throw new Error("Google token exchange returned empty access_token");
  }
  cachedAccessToken = data.access_token;
  cachedCredentialKey = credentialKey;
  cachedExpiry = Date.now() + (data.expires_in ?? 3600) * 1000;

  return cachedAccessToken;
}

export async function handleRegisterFcmToken(
  c: Context<{ Bindings: Env }>,
): Promise<Response> {
  try {
    const payload = c.get("jwtPayload") as { sub: string } | undefined;
    const userId = payload?.sub;

    if (!userId) {
      c.status(401);
      return c.json({ error: "Unauthorized" });
    }

    const { fcmToken } = await c.req.json<FcmTokenPayload>();
    const cleanToken = typeof fcmToken === "string" ? fcmToken.trim() : "";

    if (!cleanToken) {
      c.status(400);
      return c.json({ error: "fcmToken is required" });
    }

    await c.env.DB.prepare(
      "UPDATE users SET fcm_token = ? WHERE id = ?",
    )
      .bind(cleanToken, userId)
      .run();

    return c.json({ success: true, message: "FCM token registered" });
  } catch (e: unknown) {
    const error = e as Error;
    c.status(500);
    return c.json({ error: "Failed to register FCM token", message: error.message });
  }
}


export interface TradeFillNotificationPayload {
  alertId: string;
  orderId?: string | null;
  symbol: string;
  side: "BUY" | "SELL";
  entryPrice: number;
  targetEntryPrice?: number;
  signalPrice?: number;
  stopLoss?: number;
  takeProfit?: number;
  estimatedPnl?: number;
  positionSize?: number;
  strategy?: string;
  timeframe?: string;
  actionType?: "TRADE_SUBMITTED" | "TRADE_FILLED";
  timestamp?: string;
}

export async function sendTradeFillNotification(
  env: Env,
  userId: string,
  fillDetails: TradeFillNotificationPayload,
  sink?: BackendDiagnosticSink,
  timeoutMs: number = FILL_FCM_MAX_TIMEOUT_MS,
  externalSignal?: AbortSignal,
): Promise<FcmDispatchResult> {
  const startMs = Date.now();
  const effectiveTimeoutMs = Math.max(
    50,
    Math.min(
      typeof timeoutMs === "number" && Number.isFinite(timeoutMs) ? timeoutMs : FILL_FCM_MAX_TIMEOUT_MS,
      FILL_FCM_MAX_TIMEOUT_MS,
    ),
  );
  const alertId = fillDetails.alertId;
  const orderId = fillDetails.orderId || "";
  const isSubmitted = fillDetails.actionType === "TRADE_SUBMITTED";
  const eventType: "TRADE_SUBMITTED" | "TRADE_FILLED" = isSubmitted ? "TRADE_SUBMITTED" : "TRADE_FILLED";

  const emitFillStage8 = (params: {
    transport: 'fcm_v1' | 'fcm_legacy' | 'none';
    httpStatus: number;
    success: boolean;
    fcmMessageId?: string;
    errorCode?: string | null;
    errorMessage?: string;
    durationMs: number;
  }) => {
    emitStage8NotificationSpan({
      env,
      userId,
      alertId,
      orderId,
      notificationType: eventType,
      symbol: fillDetails.symbol,
      side: fillDetails.side,
      strategy: fillDetails.strategy || '',
      timeframe: (fillDetails as { timeframe?: string }).timeframe,
      price: fillDetails.entryPrice,
      stopLoss: fillDetails.stopLoss,
      takeProfit: fillDetails.takeProfit,
      estimatedPnl: fillDetails.estimatedPnl ?? null,
      ...params,
    });
  };

  let fcmToken: string | null = null;
  try {
    const user = await env.DB.prepare(
      "SELECT fcm_token FROM users WHERE id = ?",
    )
      .bind(userId)
      .first<{ fcm_token: string | null }>();
    fcmToken = user?.fcm_token?.trim() || null;
  } catch (dbErr: unknown) {
    const durationMs = Date.now() - startMs;
    const safeMsg = formatSafeErrorMessage(dbErr);
    console.error(`[FCM] Fill notification DB token lookup failed: ${safeMsg}`);
    sink?.emit({
      userId,
      category: "NOTIFICATION",
      component: "notifications",
      eventName: "FCM_DISPATCH_RESULT",
      severity: "ERROR",
      correlationId: alertId,
      symbol: fillDetails.symbol,
      strategyId: fillDetails.strategy,
      durationMs,
      payload: {
        alertId,
        orderId,
        success: false,
        transport: "none",
        httpStatus: 0,
        errorCode: "DB_ERROR",
      },
    });
    emitFillStage8({
      transport: "none",
      httpStatus: 0,
      success: false,
      errorCode: "DB_ERROR",
      errorMessage: safeMsg,
      durationMs,
    });
    return {
      success: false,
      outcome: "PRE_DISPATCH_FAILURE",
      httpStatus: 0,
      errorCode: "DB_ERROR",
      error: safeMsg,
    };
  }

  if (!fcmToken) {
    sink?.emit({
      userId,
      category: "NOTIFICATION",
      component: "notifications",
      eventName: "FCM_DISPATCH_RESULT",
      severity: "WARN",
      correlationId: alertId,
      symbol: fillDetails.symbol,
      strategyId: fillDetails.strategy,
      durationMs: 0,
      payload: {
        alertId,
        orderId,
        success: false,
        transport: "fcm_v1",
        httpStatus: 0,
        errorCode: "MISSING_FCM_TOKEN",
      },
    });
    emitFillStage8({
      transport: 'none',
      httpStatus: 0,
      success: false,
      errorCode: 'MISSING_FCM_TOKEN',
      errorMessage: 'User has no registered FCM token',
      durationMs: 0,
    });
    return {
      success: false,
      outcome: 'PRE_DISPATCH_FAILURE',
      httpStatus: 0,
      errorCode: 'MISSING_FCM_TOKEN',
      error: 'User has no registered FCM token',
    };
  }

  const title = isSubmitted
    ? `Order Submitted: ${fillDetails.side} ${fillDetails.symbol}`
    : `Order Filled: ${fillDetails.side} ${fillDetails.symbol}`;
  const body = isSubmitted
    ? `${fillDetails.side} ${fillDetails.symbol} order submitted at $${fillDetails.entryPrice.toFixed(4)}`
    : `${fillDetails.side} ${fillDetails.symbol} filled at $${fillDetails.entryPrice.toFixed(4)} | Strategy: ${fillDetails.strategy || 'Autonomous'}`;

  const dataPayload: Record<string, string> = {
    type: eventType,
    alertType: eventType,
    title,
    body,
    id: alertId,
    alertId: alertId,
    orderId: orderId,
    exchangeOrderId: orderId,
    status: isSubmitted ? "submitted" : "filled",
    entryStatus: isSubmitted ? "SUBMITTED" : "FILLED",
    isTerminal: isSubmitted ? "false" : "true",
    extra_alert: "false",
    symbol: fillDetails.symbol,
    side: fillDetails.side,
    strategy: fillDetails.strategy || "",
    entryPrice: fillDetails.entryPrice.toString(),
    stopLoss: (fillDetails.stopLoss || 0).toString(),
    takeProfit: (fillDetails.takeProfit || 0).toString(),
    serverTimestamp: (fillDetails.timestamp ? new Date(fillDetails.timestamp).getTime() : Date.now()).toString(),
  };

  if (fillDetails.estimatedPnl != null && Number.isFinite(fillDetails.estimatedPnl)) {
    dataPayload.estimatedPnl = fillDetails.estimatedPnl.toString();
  }
  if (fillDetails.timeframe) {
    dataPayload.timeframe = fillDetails.timeframe;
  }

  if (fillDetails.targetEntryPrice != null) {
    dataPayload.targetEntryPrice = fillDetails.targetEntryPrice.toString();
  }
  if (fillDetails.signalPrice != null) {
    dataPayload.signalPrice = fillDetails.signalPrice.toString();
  }
  if (fillDetails.positionSize != null) {
    dataPayload.positionSize = fillDetails.positionSize.toString();
  }

  // 1. Try FCM v1 HTTP API if keys are provided (data-only payload + high priority + strict <=5s shared deadline)
  const fcmProjectId = env.FCM_PROJECT_ID?.trim();
  const fcmClientEmail = env.FCM_CLIENT_EMAIL?.trim();
  const fcmPrivateKey = env.FCM_PRIVATE_KEY?.trim();

  if (fcmProjectId && fcmClientEmail && fcmPrivateKey) {
    let endpointContacted = false;
    try {
      const response = await withHardDeadline(async (signal) => {
        const accessToken = await generateGoogleAccessToken(fcmClientEmail, fcmPrivateKey, signal);

        // Data-only payload ensures Android FcmService.onMessageReceived() executes in foreground, background, and terminated states
        const payload = {
          message: {
            token: fcmToken,
            data: dataPayload,
            android: {
              priority: "high",
            },
          },
        };

        endpointContacted = true;
        return await fetch(`https://fcm.googleapis.com/v1/projects/${fcmProjectId}/messages:send`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
          signal,
        });
      }, effectiveTimeoutMs, externalSignal);

      const durationMs = Date.now() - startMs;
      if (!response.ok) {
        const errorText = await response.text();
        const parsedErr = parseFcmV1Error(response.status, errorText);
        const safeErrText = formatSafeErrorMessage(errorText);
        console.error(`FCM v1 fill notification send failed (${parsedErr.errorCode}): HTTP ${response.status} ${safeErrText}`);

        if (parsedErr.isUnregistered) {
          await clearUnregisteredFcmToken(env, userId, fcmToken);
        }

        sink?.emit({
          userId,
          category: "NOTIFICATION",
          component: "notifications",
          eventName: "FCM_DISPATCH_RESULT",
          severity: "ERROR",
          correlationId: alertId,
          symbol: fillDetails.symbol,
          strategyId: fillDetails.strategy,
          durationMs,
          payload: {
            alertId,
            orderId,
            success: false,
            transport: "fcm_v1",
            httpStatus: response.status,
            errorCode: parsedErr.errorCode,
          },
        });
        emitFillStage8({
          transport: 'fcm_v1',
          httpStatus: response.status,
          success: false,
          errorCode: parsedErr.errorCode,
          errorMessage: safeErrText,
          durationMs,
        });

        const outcome: DispatchOutcome =
          response.status >= 400 && response.status < 500 ? 'EXPLICIT_REJECTION' : 'AMBIGUOUS';
        return {
          success: false,
          outcome,
          httpStatus: response.status,
          errorCode: parsedErr.errorCode,
          error: safeErrText,
        };
      }

      const fcmMessageId = await extractFcmMessageId(response);
      console.log(`FCM v1 fill notification accepted by Firebase for user ${userId} (messageId=${fcmMessageId || 'unknown'})`);
      sink?.emit({
        userId,
        category: "NOTIFICATION",
        component: "notifications",
        eventName: "FCM_DISPATCH_RESULT",
        severity: "INFO",
        correlationId: alertId,
        symbol: fillDetails.symbol,
        strategyId: fillDetails.strategy,
        durationMs,
        payload: {
          alertId,
          orderId,
          success: true,
          transport: "fcm_v1",
          httpStatus: response.status,
          errorCode: null,
        },
      });
      emitFillStage8({
        transport: 'fcm_v1',
        httpStatus: response.status,
        success: true,
        fcmMessageId,
        errorCode: null,
        durationMs,
      });
      return {
        success: true,
        outcome: 'SUCCESS',
        httpStatus: response.status,
        errorCode: null,
        ...(fcmMessageId ? { messageId: fcmMessageId } : {}),
      };
    } catch (err: unknown) {
      const durationMs = Date.now() - startMs;
      const safeMsg = formatSafeErrorMessage(err);
      const isTimeout = isAbortOrTimeoutError(err);
      const errorCode = !endpointContacted
        ? (isTimeout ? "DISPATCH_TIMEOUT_EXCEEDED" : "OAUTH_TOKEN_ERROR")
        : (isTimeout ? "DISPATCH_TIMEOUT_EXCEEDED" : "NETWORK_TIMEOUT_OR_RESET");
      const outcome: DispatchOutcome = endpointContacted ? "AMBIGUOUS" : "PRE_DISPATCH_FAILURE";

      console.error(`FCM v1 fill notification failed (${errorCode}, endpointContacted=${endpointContacted}): ${safeMsg}`);
      sink?.emit({
        userId,
        category: "NOTIFICATION",
        component: "notifications",
        eventName: "FCM_DISPATCH_RESULT",
        severity: "ERROR",
        correlationId: alertId,
        symbol: fillDetails.symbol,
        strategyId: fillDetails.strategy,
        durationMs,
        payload: {
          alertId,
          orderId,
          success: false,
          transport: "fcm_v1",
          httpStatus: 0,
          errorCode,
        },
      });
      emitFillStage8({
        transport: 'fcm_v1',
        httpStatus: 0,
        success: false,
        errorCode,
        errorMessage: safeMsg,
        durationMs,
      });
      return {
        success: false,
        outcome,
        httpStatus: 0,
        errorCode,
        error: safeMsg,
      };
    }
  }

  // 2. Fallback to legacy FCM if legacy keys are configured (under the same strict <=5s deadline)
  if (env.FCM_SERVER_KEY) {
    try {
      const response = await withHardDeadline(async (signal) => {
        return await fetch("https://fcm.googleapis.com/fcm/send", {
          method: "POST",
          headers: {
            Authorization: `key=${env.FCM_SERVER_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            to: fcmToken,
            notification: {
              title,
              body,
              sound: "default",
              priority: "normal",
            },
            data: dataPayload,
          }),
          signal,
        });
      }, effectiveTimeoutMs, externalSignal);

      const durationMs = Date.now() - startMs;
      if (!response.ok) {
        const errorText = await response.text();
        const safeErrText = formatSafeErrorMessage(errorText);
        console.error(`FCM Legacy fill notification send failed: ${response.status} ${safeErrText}`);
        sink?.emit({
          userId,
          category: "NOTIFICATION",
          component: "notifications",
          eventName: "FCM_DISPATCH_RESULT",
          severity: "ERROR",
          correlationId: alertId,
          symbol: fillDetails.symbol,
          strategyId: fillDetails.strategy,
          durationMs,
          payload: {
            alertId,
            orderId,
            success: false,
            transport: "fcm_legacy",
            httpStatus: response.status,
            errorCode: "HTTP_ERROR",
          },
        });
        emitFillStage8({
          transport: 'fcm_legacy',
          httpStatus: response.status,
          success: false,
          errorCode: `HTTP_${response.status}`,
          errorMessage: safeErrText,
          durationMs,
        });
        return {
          success: false,
          outcome: response.status >= 400 && response.status < 500 ? 'EXPLICIT_REJECTION' : 'AMBIGUOUS',
          httpStatus: response.status,
          errorCode: `HTTP_${response.status}`,
          error: safeErrText,
        };
      }

      sink?.emit({
        userId,
        category: "NOTIFICATION",
        component: "notifications",
        eventName: "FCM_DISPATCH_RESULT",
        severity: "INFO",
        correlationId: alertId,
        symbol: fillDetails.symbol,
        strategyId: fillDetails.strategy,
        durationMs,
        payload: {
          alertId,
          orderId,
          success: true,
          transport: "fcm_legacy",
          httpStatus: response.status,
          errorCode: null,
        },
      });
      emitFillStage8({
        transport: 'fcm_legacy',
        httpStatus: response.status,
        success: true,
        errorCode: null,
        durationMs,
      });
      return {
        success: true,
        outcome: 'SUCCESS',
        httpStatus: response.status,
        errorCode: null,
      };
    } catch (error: unknown) {
      const durationMs = Date.now() - startMs;
      const safeMsg = formatSafeErrorMessage(error);
      const errorCode = isAbortOrTimeoutError(error) ? "DISPATCH_TIMEOUT_EXCEEDED" : "NETWORK_TIMEOUT_OR_RESET";
      console.error(`FCM Legacy fill notification failed (${errorCode}): ${safeMsg}`);
      sink?.emit({
        userId,
        category: "NOTIFICATION",
        component: "notifications",
        eventName: "FCM_DISPATCH_RESULT",
        severity: "ERROR",
        correlationId: alertId,
        symbol: fillDetails.symbol,
        strategyId: fillDetails.strategy,
        durationMs,
        payload: {
          alertId,
          orderId,
          success: false,
          transport: "fcm_legacy",
          httpStatus: 0,
          errorCode,
        },
      });
      emitFillStage8({
        transport: 'fcm_legacy',
        httpStatus: 0,
        success: false,
        errorCode,
        errorMessage: safeMsg,
        durationMs,
      });
      return {
        success: false,
        outcome: 'AMBIGUOUS',
        httpStatus: 0,
        errorCode,
        error: safeMsg,
      };
    }
  }

  const noCredDurationMs = Date.now() - startMs;
  console.warn("FCM fill notification skipped: neither FCM v1 nor FCM Legacy credentials configured.");
  sink?.emit({
    userId,
    category: "NOTIFICATION",
    component: "notifications",
    eventName: "FCM_DISPATCH_RESULT",
    severity: "WARN",
    correlationId: alertId,
    symbol: fillDetails.symbol,
    strategyId: fillDetails.strategy,
    durationMs: 0,
    payload: {
      alertId,
      orderId,
      success: false,
      transport: "none",
      httpStatus: 0,
      errorCode: "NO_FCM_CREDENTIALS",
    },
  });
  emitFillStage8({
    transport: 'none',
    httpStatus: 0,
    success: false,
    errorCode: 'NO_FCM_CREDENTIALS',
    errorMessage: 'Neither FCM v1 nor FCM Legacy credentials configured',
    durationMs: noCredDurationMs,
  });
  return {
    success: false,
    outcome: 'PRE_DISPATCH_FAILURE',
    httpStatus: 0,
    errorCode: 'NO_FCM_CREDENTIALS',
    error: 'Neither FCM v1 nor FCM Legacy credentials configured',
  };
}

export async function sendTradeNotification(
  env: Env,
  userId: string,
  alertId: string,
  opportunity: {
    symbol: string;
    side: "BUY" | "SELL";
    entryPrice: number;
    targetEntryPrice?: number;
    signalPrice?: number;
    stopLoss: number;
    takeProfit: number;
    estimatedPnl?: number;
    positionSize?: number;
    quantity?: number;
    isExecutable?: boolean;
    ineligibilityReason?: string;
    requestedBudget?: number;
    effectiveNotional?: number;
    strategy: string;
    timeframe?: string;
    timestamp?: string;
    confidenceScore?: number;
    requiredScore?: number;
    reasoning?: string[];
    approvalGeneration?: number;
  },
  sink?: BackendDiagnosticSink,
  remainingTtlSec?: number,
  externalSignal?: AbortSignal,
): Promise<FcmDispatchResult> {
  const startMs = Date.now();
  const dispatchController = new AbortController();
  const timeoutHandle = setTimeout(() => {
    dispatchController.abort("DISPATCH_TIMEOUT_EXCEEDED");
  }, 10_000);

  if (externalSignal) {
    if (externalSignal.aborted) {
      dispatchController.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener("abort", () => dispatchController.abort(externalSignal.reason));
    }
  }

  let endpointContacted = false;

  try {
    let fcmToken: string | null = null;
    try {
      const user = await env.DB.prepare(
        "SELECT fcm_token FROM users WHERE id = ?",
      )
        .bind(userId)
        .first<{ fcm_token: string | null }>();
      fcmToken = user?.fcm_token ?? null;
    } catch (dbErr: any) {
      clearTimeout(timeoutHandle);
      return {
        success: false,
        outcome: 'PRE_DISPATCH_FAILURE',
        httpStatus: 0,
        errorCode: 'DB_ERROR',
        error: dbErr?.message || 'Database query failed',
      };
    }

    let fcmIsExecutable = Boolean(opportunity.isExecutable);
    const emitAlertStage8 = (params: {
      transport: 'fcm_v1' | 'fcm_legacy' | 'none';
      httpStatus: number;
      success: boolean;
      fcmMessageId?: string;
      errorCode?: string | null;
      errorMessage?: string;
      durationMs: number;
    }) => {
      emitStage8NotificationSpan({
        env,
        userId,
        alertId,
        notificationType: 'TRADE_ALERT',
        symbol: opportunity.symbol,
        side: opportunity.side,
        strategy: opportunity.strategy,
        timeframe: opportunity.timeframe,
        price: opportunity.entryPrice,
        stopLoss: opportunity.stopLoss,
        takeProfit: opportunity.takeProfit,
        estimatedPnl: opportunity.estimatedPnl ?? null,
        requestedTtlSec: remainingTtlSec,
        isExecutable: fcmIsExecutable,
        ...params,
      });
    };

    if (!fcmToken) {
      clearTimeout(timeoutHandle);
      sink?.emit({
        userId,
        category: "NOTIFICATION",
        component: "notifications",
        eventName: "FCM_DISPATCH_RESULT",
        severity: "WARN",
        correlationId: alertId,
        symbol: opportunity.symbol,
        strategyId: opportunity.strategy,
        durationMs: 0,
        payload: {
          alertId,
          success: false,
          transport: "fcm_v1",
          httpStatus: 0,
          errorCode: "MISSING_FCM_TOKEN",
        }
      });
      emitAlertStage8({
        transport: 'none',
        httpStatus: 0,
        success: false,
        errorCode: 'MISSING_FCM_TOKEN',
        errorMessage: 'User has no registered FCM token',
        durationMs: Date.now() - startMs,
      });
      return {
        success: false,
        outcome: 'PRE_DISPATCH_FAILURE',
        httpStatus: 0,
        errorCode: 'MISSING_FCM_TOKEN',
        error: 'User has no registered FCM token',
      };
    }

    const title = `Trade Signal: ${opportunity.side} ${opportunity.symbol}`;
    const body = `${opportunity.side} ${opportunity.symbol} | Strategy: ${opportunity.strategy} | Entry: $${opportunity.entryPrice.toFixed(4)} | SL: $${opportunity.stopLoss.toFixed(4)} | TP: $${opportunity.takeProfit.toFixed(4)}`;

    const dataPayload: Record<string, string> = {
      type: "TRADE_ALERT",
      alertType: "TRADE_ALERT",
      title,
      body,
      id: alertId,
      alertId: alertId,
      extra_alert: "true",
      symbol: opportunity.symbol,
      side: opportunity.side,
      strategy: opportunity.strategy,
      entryPrice: opportunity.entryPrice.toString(),
      stopLoss: opportunity.stopLoss.toString(),
      takeProfit: opportunity.takeProfit.toString(),
      serverTimestamp: (opportunity.timestamp ? new Date(opportunity.timestamp).getTime() : Date.now()).toString(),
    };
    if (opportunity.estimatedPnl != null && Number.isFinite(opportunity.estimatedPnl)) {
      dataPayload.estimatedPnl = opportunity.estimatedPnl.toString();
    }
    if (opportunity.timeframe) {
      dataPayload.timeframe = opportunity.timeframe;
    }
    if (opportunity.targetEntryPrice != null) {
      dataPayload.targetEntryPrice = opportunity.targetEntryPrice.toString();
    }
    if (opportunity.signalPrice != null) {
      dataPayload.signalPrice = opportunity.signalPrice.toString();
    }
    if (opportunity.positionSize != null) {
      dataPayload.positionSize = opportunity.positionSize.toString();
    }
    // Authoritative Executability & Quantity Serialization:
    fcmIsExecutable = false;
    let fcmQuantity: string | undefined = undefined;

    if (opportunity.isExecutable === false) {
      // Explicit false: serialize false and omit quantity
      fcmIsExecutable = false;
    } else if (opportunity.isExecutable === true) {
      // Explicit true: serialize true ONLY when authoritative stored quantity is positive and finite
      if (typeof opportunity.quantity === 'number' && Number.isFinite(opportunity.quantity) && opportunity.quantity > 0) {
        fcmIsExecutable = true;
        fcmQuantity = opportunity.quantity.toString();
      } else {
        fcmIsExecutable = false;
      }
    } else {
      // Legacy undefined: derive executability from the positive finite quantity on the stored alert
      if (typeof opportunity.quantity === 'number' && Number.isFinite(opportunity.quantity) && opportunity.quantity > 0) {
        fcmIsExecutable = true;
        fcmQuantity = opportunity.quantity.toString();
      } else {
        fcmIsExecutable = false;
      }
    }

    dataPayload.isExecutable = fcmIsExecutable ? "true" : "false";
    if (fcmIsExecutable && fcmQuantity) {
      dataPayload.quantity = fcmQuantity;
    }
    if (!fcmIsExecutable && opportunity.ineligibilityReason) {
      dataPayload.ineligibilityReason = opportunity.ineligibilityReason;
    }
    if (opportunity.requestedBudget != null && Number.isFinite(opportunity.requestedBudget) && opportunity.requestedBudget > 0) {
      dataPayload.requestedBudget = opportunity.requestedBudget.toString();
    }
    if (opportunity.effectiveNotional != null && Number.isFinite(opportunity.effectiveNotional) && opportunity.effectiveNotional > 0) {
      dataPayload.effectiveNotional = opportunity.effectiveNotional.toString();
    }
    if (opportunity.confidenceScore != null) {
      dataPayload.confidenceScore = opportunity.confidenceScore.toString();
    }
    if (opportunity.requiredScore != null && Number.isFinite(opportunity.requiredScore) && opportunity.requiredScore > 0) {
      dataPayload.requiredScore = opportunity.requiredScore.toString();
    }
    if (opportunity.reasoning && opportunity.reasoning.length > 0) {
      dataPayload.reasoning = JSON.stringify(opportunity.reasoning);
    }
    if (opportunity.approvalGeneration != null && Number.isFinite(opportunity.approvalGeneration)) {
      dataPayload.approvalGeneration = opportunity.approvalGeneration.toString();
    }

    const ttlString = remainingTtlSec != null && remainingTtlSec > 0 ? `${remainingTtlSec}s` : undefined;

    // 1. Try FCM v1 HTTP API if keys are provided (data-only payload + high priority + shared hard deadline)
    const fcmProjectId = env.FCM_PROJECT_ID?.trim();
    const fcmClientEmail = env.FCM_CLIENT_EMAIL?.trim();
    const fcmPrivateKey = env.FCM_PRIVATE_KEY?.trim();

    if (fcmProjectId && fcmClientEmail && fcmPrivateKey) {
      let response: Response;
      try {
        response = await withHardDeadline(async (signal) => {
          const accessToken = await generateGoogleAccessToken(fcmClientEmail, fcmPrivateKey, signal);

          // Data-only payload ensures Android FcmService.onMessageReceived() runs in foreground, background, and terminated states
          const payload = {
            message: {
              token: fcmToken,
              data: dataPayload,
              android: {
                priority: "high",
                ...(ttlString ? { ttl: ttlString } : {}),
              },
            },
          };

          endpointContacted = true;
          return await fetch(`https://fcm.googleapis.com/v1/projects/${fcmProjectId}/messages:send`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${accessToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(payload),
            signal,
          });
        }, ALERT_FCM_MAX_TIMEOUT_MS, dispatchController.signal);
      } catch (dispatchErr: unknown) {
        clearTimeout(timeoutHandle);
        const durationMs = Date.now() - startMs;
        const safeMsg = formatSafeErrorMessage(dispatchErr);
        const isTimeout = isAbortOrTimeoutError(dispatchErr, dispatchController.signal);

        if (!endpointContacted) {
          const errorCode = isTimeout ? "DISPATCH_TIMEOUT_EXCEEDED" : "OAUTH_TOKEN_ERROR";
          console.error(`FCM v1 OAuth token generation failed (${errorCode}): ${safeMsg}`);
          sink?.emit({
            userId,
            category: "NOTIFICATION",
            component: "notifications",
            eventName: "FCM_DISPATCH_RESULT",
            severity: "ERROR",
            correlationId: alertId,
            symbol: opportunity.symbol,
            strategyId: opportunity.strategy,
            durationMs,
            payload: {
              alertId,
              success: false,
              transport: "fcm_v1",
              httpStatus: 0,
              errorCode,
            }
          });
          emitAlertStage8({
            transport: 'fcm_v1',
            httpStatus: 0,
            success: false,
            errorCode,
            errorMessage: safeMsg,
            durationMs,
          });
          return {
            success: false,
            outcome: 'PRE_DISPATCH_FAILURE',
            httpStatus: 0,
            errorCode,
            error: safeMsg,
          };
        }

        const errorCode = isTimeout ? "DISPATCH_TIMEOUT_EXCEEDED" : "NETWORK_TIMEOUT_OR_RESET";
        console.error(`FCM v1 trade notification failed in flight (${errorCode}): ${safeMsg}`);
        sink?.emit({
          userId,
          category: "NOTIFICATION",
          component: "notifications",
          eventName: "FCM_DISPATCH_RESULT",
          severity: "ERROR",
          correlationId: alertId,
          symbol: opportunity.symbol,
          strategyId: opportunity.strategy,
          durationMs,
          payload: {
            alertId,
            success: false,
            transport: "fcm_v1",
            httpStatus: 0,
            errorCode,
          }
        });
        emitAlertStage8({
          transport: 'fcm_v1',
          httpStatus: 0,
          success: false,
          errorCode,
          errorMessage: safeMsg,
          durationMs,
        });
        return {
          success: false,
          outcome: 'AMBIGUOUS',
          httpStatus: 0,
          errorCode,
          error: safeMsg,
        };
      }

      const durationMs = Date.now() - startMs;
      if (!response.ok) {
        const errorText = await response.text();
        const parsedErr = parseFcmV1Error(response.status, errorText);
        const safeErrText = formatSafeErrorMessage(errorText);
        console.error(`FCM v1 trade notification send failed (${parsedErr.errorCode}): HTTP ${response.status} ${safeErrText}`);

        if (parsedErr.isUnregistered) {
          await clearUnregisteredFcmToken(env, userId, fcmToken);
        }

        sink?.emit({
          userId,
          category: "NOTIFICATION",
          component: "notifications",
          eventName: "FCM_DISPATCH_RESULT",
          severity: "ERROR",
          correlationId: alertId,
          symbol: opportunity.symbol,
          strategyId: opportunity.strategy,
          durationMs,
          payload: {
            alertId,
            success: false,
            transport: "fcm_v1",
            httpStatus: response.status,
            errorCode: parsedErr.errorCode,
          }
        });
        emitAlertStage8({
          transport: 'fcm_v1',
          httpStatus: response.status,
          success: false,
          errorCode: parsedErr.errorCode,
          errorMessage: safeErrText,
          durationMs,
        });

        if (response.status >= 400 && response.status < 500) {
          return {
            success: false,
            outcome: 'EXPLICIT_REJECTION',
            httpStatus: response.status,
            errorCode: parsedErr.errorCode,
            error: safeErrText,
          };
        } else {
          return {
            success: false,
            outcome: 'AMBIGUOUS',
            httpStatus: response.status,
            errorCode: parsedErr.errorCode,
            error: safeErrText,
          };
        }
      }

      const fcmMessageId = await extractFcmMessageId(response);
      console.log(`FCM v1 trade notification accepted by Firebase for user ${userId} (messageId=${fcmMessageId || 'unknown'})`);
      sink?.emit({
        userId,
        category: "NOTIFICATION",
        component: "notifications",
        eventName: "FCM_DISPATCH_RESULT",
        severity: "INFO",
        correlationId: alertId,
        symbol: opportunity.symbol,
        strategyId: opportunity.strategy,
        durationMs,
        payload: {
          alertId,
          success: true,
          transport: "fcm_v1",
          httpStatus: response.status,
          errorCode: null,
        }
      });
      emitAlertStage8({
        transport: 'fcm_v1',
        httpStatus: response.status,
        success: true,
        fcmMessageId,
        errorCode: null,
        durationMs,
      });
      return {
        success: true,
        outcome: 'SUCCESS',
        httpStatus: response.status,
        errorCode: null,
        ...(fcmMessageId ? { messageId: fcmMessageId } : {}),
      };
    }

    // 2. Fallback to legacy FCM if legacy keys are configured
    if (env.FCM_SERVER_KEY) {
      try {
        endpointContacted = true;
        const response = await fetch("https://fcm.googleapis.com/fcm/send", {
          method: "POST",
          headers: {
            Authorization: `key=${env.FCM_SERVER_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            to: fcmToken,
            notification: {
              title,
              body,
              sound: "default",
              priority: "high",
              android_channel_id: "trading_bot_channel_v2",
            },
            data: dataPayload,
            ...(ttlString && remainingTtlSec ? { time_to_live: remainingTtlSec } : {}),
          }),
          signal: dispatchController.signal,
        });

        const durationMs = Date.now() - startMs;
        if (!response.ok) {
          const errorText = await response.text();
          console.error(`FCM Legacy trade notification send failed: ${response.status} ${errorText}`);
          sink?.emit({
            userId,
            category: "NOTIFICATION",
            component: "notifications",
            eventName: "FCM_DISPATCH_RESULT",
            severity: "ERROR",
            correlationId: alertId,
            symbol: opportunity.symbol,
            strategyId: opportunity.strategy,
            durationMs,
            payload: {
              alertId,
              success: false,
              transport: "fcm_legacy",
              httpStatus: response.status,
              errorCode: "HTTP_ERROR",
            }
          });
          emitAlertStage8({
            transport: 'fcm_legacy',
            httpStatus: response.status,
            success: false,
            errorCode: `HTTP_${response.status}`,
            errorMessage: errorText,
            durationMs,
          });

          if (response.status >= 400 && response.status < 500) {
            return {
              success: false,
              outcome: 'EXPLICIT_REJECTION',
              httpStatus: response.status,
              errorCode: `HTTP_${response.status}`,
              error: errorText,
            };
          } else {
            return {
              success: false,
              outcome: 'AMBIGUOUS',
              httpStatus: response.status,
              errorCode: `HTTP_${response.status}`,
              error: errorText,
            };
          }
        } else {
          sink?.emit({
            userId,
            category: "NOTIFICATION",
            component: "notifications",
            eventName: "FCM_DISPATCH_RESULT",
            severity: "INFO",
            correlationId: alertId,
            symbol: opportunity.symbol,
            strategyId: opportunity.strategy,
            durationMs,
            payload: {
              alertId,
              success: true,
              transport: "fcm_legacy",
              httpStatus: response.status,
              errorCode: null,
            }
          });
          emitAlertStage8({
            transport: 'fcm_legacy',
            httpStatus: response.status,
            success: true,
            errorCode: null,
            durationMs,
          });
          return {
            success: true,
            outcome: 'SUCCESS',
            httpStatus: response.status,
            errorCode: null,
          };
        }
      } catch (error: any) {
        const durationMs = Date.now() - startMs;
        console.error("FCM Legacy notification failed in flight:", error);
        sink?.emit({
          userId,
          category: "NOTIFICATION",
          component: "notifications",
          eventName: "FCM_DISPATCH_RESULT",
          severity: "ERROR",
          correlationId: alertId,
          symbol: opportunity.symbol,
          strategyId: opportunity.strategy,
          durationMs,
          payload: {
            alertId,
            success: false,
            transport: "fcm_legacy",
            httpStatus: 0,
            errorCode: "NETWORK_ERROR",
          }
        });
        emitAlertStage8({
          transport: 'fcm_legacy',
          httpStatus: 0,
          success: false,
          errorCode: 'NETWORK_TIMEOUT_OR_RESET',
          errorMessage: error?.message || 'Network error during legacy FCM fetch',
          durationMs,
        });
        return {
          success: false,
          outcome: 'AMBIGUOUS',
          httpStatus: 0,
          errorCode: 'NETWORK_TIMEOUT_OR_RESET',
          error: error?.message || 'Network error during legacy FCM fetch',
        };
      }
    }

    const noCredDurationMs = Date.now() - startMs;
    console.warn("FCM notification skipped: neither FCM v1 nor FCM Legacy credentials configured.");
    sink?.emit({
      userId,
      category: "NOTIFICATION",
      component: "notifications",
      eventName: "FCM_DISPATCH_RESULT",
      severity: "WARN",
      correlationId: alertId,
      symbol: opportunity.symbol,
      strategyId: opportunity.strategy,
      durationMs: noCredDurationMs,
      payload: {
        alertId,
        success: false,
        transport: "fcm_v1",
        httpStatus: 0,
        errorCode: "NO_FCM_CREDENTIALS",
      }
    });
    emitAlertStage8({
      transport: 'none',
      httpStatus: 0,
      success: false,
      errorCode: 'NO_FCM_CREDENTIALS',
      errorMessage: 'Neither FCM v1 nor FCM Legacy credentials configured',
      durationMs: noCredDurationMs,
    });
    return {
      success: false,
      outcome: 'PRE_DISPATCH_FAILURE',
      httpStatus: 0,
      errorCode: 'NO_FCM_CREDENTIALS',
      error: 'Neither FCM v1 nor FCM Legacy credentials configured',
    };
  } finally {
    clearTimeout(timeoutHandle);
  }
}
