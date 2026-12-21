import { AsyncLocalStorage } from 'node:async_hooks';
import {
  GrafanaOtlpConfig,
  HttpIngestServiceBinding,
  PipelineJourney,
  PipelineStage,
  PipelineTelemetryEvent,
  ProducerDeliveryStats,
  SpanSeverity,
  SpanStatus,
  TelemetryEmitter,
  TelemetryFlushResult,
  TelemetryIngestBinding,
  TelemetrySelfDiagnosticTracker,
  TelemetrySinkMode,
  TelemetryTier,
  createEmptyProducerDeliveryStats,
  mergeProducerDeliveryStats,
  normalizeEnvironmentMode,
  scrubSensitiveString,
} from '../../../../shared/monitoring';

export {
  TelemetrySelfDiagnosticTracker,
  createEmptyProducerDeliveryStats,
  mergeProducerDeliveryStats,
};

export type BackendProducerName =
  | 'crypto-pulse-backend'
  | 'trading-bot-do'
  | 'public-market-coordinator'
  | 'android-app';

export interface PipelineTraceContext {
  journey?: PipelineJourney;
  environment?: string;
  userId?: string;
  botId?: string;
  discoveryCycleId?: string;
  approvalGeneration?: number;
  parentApprovalGeneration?: number;
  cycleId?: string;
  traceId?: string;
  candleDatasetId?: string;
  emitter?: TelemetryEmitter;
  waitUntil?: (p: Promise<unknown>) => void;
  disabled?: boolean;
}

export interface ScopedTelemetryEmitterOptions {
  selfDiagnosticTracker?: TelemetrySelfDiagnosticTracker | null;
  includeSelfDiagnostic?: boolean;
  onFlushComplete?: (delta: ProducerDeliveryStats, result: TelemetryFlushResult) => void;
}

export type StageSpanInput = Omit<
  Partial<PipelineTelemetryEvent>,
  'schemaVersion' | 'journey' | 'stage' | 'eventType' | 'status' | 'component' | 'message'
> & {
  stage: PipelineStage;
  eventType: string;
  status: SpanStatus;
  component: string;
  message: string;
  journey?: PipelineJourney;
  tier?: TelemetryTier;
  severity?: SpanSeverity;
};

export interface TelemetryBindingEnv {
  TELEMETRY_QUEUE?: unknown;
  MONITOR_INGEST_SERVICE?: unknown;
  INTERNAL_INGEST_SECRET?: unknown;
  GRAFANA_OTLP_ENDPOINT?: unknown;
  GRAFANA_INSTANCE_ID?: unknown;
  GRAFANA_API_TOKEN?: unknown;
  GRAFANA_OTLP_PROTOCOL?: unknown;
  TELEMETRY_SINK_MODE?: unknown;
  TELEMETRY_DEPLOYMENT_ENVIRONMENT?: unknown;
  STAGING_ISOLATION_MODE?: unknown;
  TELEMETRY_FALLBACK_ON_ERROR?: unknown;
  TELEMETRY_QUEUE_FALLBACK_ON_GRAFANA_ERROR?: unknown;
  ENVIRONMENT?: string;
  DISABLE_MONITORING_TELEMETRY?: string;
}

const traceStorage = new AsyncLocalStorage<PipelineTraceContext>();
/**
 * Local in-memory fallback buffers used ONLY when emitStageSpan() is invoked outside
 * runWithTelemetryContext(). Never holds secrets, Grafana credentials, or request-scoped
 * Cloudflare Fetcher/Queue bindings across requests.
 */
const fallbackEmitters = new Map<BackendProducerName, TelemetryEmitter>();
/**
 * Concurrency-safe, counter-only self-diagnostic trackers for stateless HTTP Worker producers.
 * Stores ONLY integer failure/overflow counters, timestamps, stable diagnostic `spanId`, and
 * scrubbed error summaries — NEVER secrets, headers, request payloads, or bindings.
 */
const workerSelfDiagnosticTrackers = new Map<BackendProducerName, TelemetrySelfDiagnosticTracker>();
const warnedUnboundSites = new Set<string>();
const MAX_WARNED_UNBOUND_SITES = 100;

const SAFE_TRACE_ID_REGEX = /^[A-Za-z0-9._:-]{1,80}$/;

/**
 * Validates and bounds an incoming trace / correlation identifier.
 * Rejects control characters (including CR/LF), whitespace, and values > 80 chars.
 */
export function sanitizeTraceId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 80) return null;
  if (!SAFE_TRACE_ID_REGEX.test(trimmed)) return null;
  return trimmed;
}

/**
 * Resolves a validated, bounded traceId from incoming HTTP headers (`X-Trace-Id`,
 * `X-Correlation-Id`, `cf-ray`), generating a fresh `trc_<uuid>` if absent or invalid.
 */
export function resolveRequestTraceId(headers?: Headers | null): string {
  if (headers && typeof headers.get === 'function') {
    for (const key of ['x-trace-id', 'x-correlation-id', 'cf-ray']) {
      const valid = sanitizeTraceId(headers.get(key));
      if (valid) return valid;
    }
  }
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `trc_${crypto.randomUUID()}`;
    }
  } catch {}
  return `trc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Attaches validated `X-Trace-Id` and `X-Correlation-Id` headers from the active
 * `PipelineTraceContext` onto an outbound Request or `(url, init)` pair while strictly
 * preserving all existing HTTP methods, headers, and unread request bodies.
 */
export function withTraceHeaders(
  input: RequestInfo | URL,
  init?: RequestInit
): { input: RequestInfo | URL; init?: RequestInit } {
  const traceId = sanitizeTraceId(getTelemetryContext()?.traceId);
  if (!traceId) {
    return { input, init };
  }

  if (typeof Request !== 'undefined' && input instanceof Request) {
    const mergedHeaders = new Headers(input.headers);
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        mergedHeaders.set(key, value);
      });
    }
    if (!mergedHeaders.has('x-trace-id')) {
      mergedHeaders.set('X-Trace-Id', traceId);
    }
    if (!mergedHeaders.has('x-correlation-id')) {
      mergedHeaders.set('X-Correlation-Id', traceId);
    }
    return {
      input: new Request(input, { ...(init ?? {}), headers: mergedHeaders }),
      init: undefined,
    };
  }

  const mergedHeaders = new Headers(init?.headers);
  if (!mergedHeaders.has('x-trace-id')) {
    mergedHeaders.set('X-Trace-Id', traceId);
  }
  if (!mergedHeaders.has('x-correlation-id')) {
    mergedHeaders.set('X-Correlation-Id', traceId);
  }
  return {
    input,
    init: { ...(init ?? {}), headers: mergedHeaders },
  };
}

/**
 * Executes an outbound Durable Object or Service stub `.fetch()` with active trace context
 * propagated via validated `X-Trace-Id` / `X-Correlation-Id` headers.
 */
export function fetchWithTraceContext(
  stub: { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> },
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<Response> {
  const prepared = withTraceHeaders(input, init);
  return prepared.init !== undefined
    ? stub.fetch(prepared.input, prepared.init)
    : stub.fetch(prepared.input);
}

export function getWorkerSelfDiagnosticTracker(
  producer: BackendProducerName = 'crypto-pulse-backend'
): TelemetrySelfDiagnosticTracker {
  let tracker = workerSelfDiagnosticTrackers.get(producer);
  if (!tracker) {
    tracker = new TelemetrySelfDiagnosticTracker(producer);
    workerSelfDiagnosticTrackers.set(producer, tracker);
  }
  return tracker;
}

export function isTelemetryDisabled(env?: { DISABLE_MONITORING_TELEMETRY?: string } | null): boolean {
  return env?.DISABLE_MONITORING_TELEMETRY === 'true';
}

function readIngestSecret(env?: { INTERNAL_INGEST_SECRET?: unknown } | null): string | null {
  const s = env?.INTERNAL_INGEST_SECRET;
  return typeof s === 'string' && s.length > 0 ? s : null;
}

function readGrafanaOtlpConfig(env?: TelemetryBindingEnv | null): GrafanaOtlpConfig | null {
  if (!env) return null;
  const endpoint = typeof env.GRAFANA_OTLP_ENDPOINT === 'string' ? env.GRAFANA_OTLP_ENDPOINT.trim() : '';
  const instanceId = typeof env.GRAFANA_INSTANCE_ID === 'string' ? env.GRAFANA_INSTANCE_ID.trim() : '';
  const apiToken = typeof env.GRAFANA_API_TOKEN === 'string' ? env.GRAFANA_API_TOKEN.trim() : '';
  const protocol = typeof env.GRAFANA_OTLP_PROTOCOL === 'string' ? env.GRAFANA_OTLP_PROTOCOL.trim() : undefined;

  if (!endpoint && !instanceId && !apiToken) {
    return null;
  }

  return {
    endpoint: endpoint || null,
    instanceId: instanceId || null,
    apiToken: apiToken || null,
    protocol: protocol || undefined,
    environment:
      (typeof env.TELEMETRY_DEPLOYMENT_ENVIRONMENT === 'string'
        ? env.TELEMETRY_DEPLOYMENT_ENVIRONMENT.trim()
        : '') || env.ENVIRONMENT,
  };
}

function readTelemetrySinkMode(env?: TelemetryBindingEnv | null): TelemetrySinkMode | undefined {
  const raw = typeof env?.TELEMETRY_SINK_MODE === 'string' ? env.TELEMETRY_SINK_MODE.trim().toLowerCase() : '';
  if (raw === 'grafana' || raw === 'worker' || raw === 'both') {
    return raw;
  }
  return undefined;
}

function readFallbackOnError(env?: TelemetryBindingEnv | null): boolean | undefined {
  if (!env || !('TELEMETRY_FALLBACK_ON_ERROR' in env)) return undefined;
  const raw = typeof env.TELEMETRY_FALLBACK_ON_ERROR === 'string' ? env.TELEMETRY_FALLBACK_ON_ERROR.trim().toLowerCase() : '';
  if (raw === 'false' || raw === '0') return false;
  if (raw === 'true' || raw === '1') return true;
  return undefined;
}

function readQueueFallbackOnGrafanaError(env?: TelemetryBindingEnv | null): boolean {
  return String(env?.TELEMETRY_QUEUE_FALLBACK_ON_GRAFANA_ERROR ?? '').trim().toLowerCase() === 'true';
}

function getOrCreateFallbackEmitter(producer: BackendProducerName): TelemetryEmitter {
  let existing = fallbackEmitters.get(producer);
  if (!existing) {
    existing = new TelemetryEmitter({
      producer,
      queue: null,
      httpFallback: null,
      httpIngestSecret: null,
      grafanaOtlp: null,
      sinkMode: undefined,
      fallbackOnError: false,
      maxBufferSize: 200,
      maxBatchSize: 50,
    });
    fallbackEmitters.set(producer, existing);
  }
  return existing;
}

/**
 * Constructs a strictly request-/DO-scoped TelemetryEmitter exclusively from the supplied `env`.
 * Never inherits secrets, Grafana tokens, or Cloudflare Fetcher/Queue bindings from any prior
 * request or module-global state in the V8 isolate.
 */
// Fixed-window, per-isolate staging counters. No timers or durable state are used.
const STAGING_CONSOLE_WINDOW_MS = 60_000;
const STAGING_CONSOLE_MAX_ERRORS = 10;
let stagingConsoleWindow: { startedAt: number; emitted: number; suppressed: number; invalid: number } | undefined;

function currentStagingConsoleWindow() {
  const now = Date.now();
  if (!stagingConsoleWindow || now - stagingConsoleWindow.startedAt >= STAGING_CONSOLE_WINDOW_MS) {
    const previous = stagingConsoleWindow;
    stagingConsoleWindow = { startedAt: now, emitted: 0, suppressed: 0, invalid: 0 };
    if (previous && (previous.suppressed || previous.invalid)) {
      try {
        console.error("[staging-telemetry-summary]", JSON.stringify({
          suppressed: previous.suppressed, invalid: previous.invalid,
        }));
      } catch { /* Logging must not interrupt the caller. */ }
    }
  }
  return stagingConsoleWindow;
}

// The scoped emitter validates the fields needed by the staging console path.
class StagingConsoleTelemetryEmitter extends TelemetryEmitter {
  override emit(input: Parameters<TelemetryEmitter["emit"]>[0]): ReturnType<TelemetryEmitter["emit"]> {
    try {
      const window = currentStagingConsoleWindow();
      if (!input || typeof input !== 'object' || !Number.isInteger(input.stage) ||
          input.stage! < 1 || input.stage! > 9 ||
          typeof input.eventType !== 'string' || !input.eventType.trim() ||
          typeof input.component !== 'string' || !input.component.trim() ||
          typeof input.message !== 'string' || !input.message.trim() ||
          typeof input.status !== 'string' || !['PASS', 'WARN', 'FAIL', 'SKIPPED', 'UNKNOWN'].includes(input.status) ||
          (input.journey !== undefined && !['SYSTEM', 'JOURNEY_A_DISCOVERY', 'JOURNEY_B_AUTONOMOUS'].includes(input.journey)) ||
          (input.tier !== undefined && !['TIER_1', 'TIER_2', 'TIER_3'].includes(input.tier)) ||
          (input.environment !== undefined && !['realnet', 'demo', 'unknown'].includes(input.environment)) ||
          (input.severity !== undefined && !['INFO', 'WARNING', 'ERROR', 'CRITICAL'].includes(input.severity))) {
        window.invalid += 1;
        return null;
      }
      const event = super.emit(input);
      if (event && (event.severity === 'ERROR' || event.severity === 'CRITICAL')) {
        if (window.emitted >= STAGING_CONSOLE_MAX_ERRORS) {
          window.suppressed += 1;
        } else {
          window.emitted += 1;
          try {
            console.error("[staging-telemetry]", JSON.stringify({
              stage: event.stage, eventType: event.eventType,
              component: event.component, severity: event.severity,
            }));
          } catch { /* Logging must not interrupt the caller. */ }
        }
      }
      return event;
    } catch { return null; }
  }
}

export function createScopedTelemetryEmitter(
  producer: BackendProducerName,
  env?: TelemetryBindingEnv | null,
  options?: ScopedTelemetryEmitterOptions
): TelemetryEmitter {
  const isDisabled = isTelemetryDisabled(env);
  if (!env || isDisabled) {
    return new TelemetryEmitter({
      producer,
      queue: null,
      httpFallback: null,
      httpIngestSecret: null,
      grafanaOtlp: null,
      sinkMode: undefined,
      fallbackOnError: false,
      maxBufferSize: 200,
      maxBatchSize: 50,
      disabled: isDisabled,
    });
  }

  // Strictly exclude Android Stage 9 strict synchronous batches from backend self-diagnostics.
  const isAndroidClient = producer === 'android-app';
  const resolvedTracker = isAndroidClient
    ? null
    : options?.selfDiagnosticTracker !== undefined
      ? options.selfDiagnosticTracker
      : producer === 'crypto-pulse-backend'
        ? getWorkerSelfDiagnosticTracker('crypto-pulse-backend')
        : null;
  const resolvedIncludeDiag =
    !isAndroidClient &&
    Boolean(resolvedTracker) &&
    options?.includeSelfDiagnostic !== false;

  // Explicit staging worker mode is console-only. Never forward it to a
  // remotely bound sink, even if an unrelated binding is present.
  if (env.TELEMETRY_DEPLOYMENT_ENVIRONMENT === 'staging' && readTelemetrySinkMode(env) === 'worker') {
    return new StagingConsoleTelemetryEmitter({
      producer, sinkMode: 'worker', fallbackOnError: false,
      queue: null, httpFallback: null, grafanaOtlp: null,
      maxBufferSize: 200, maxBatchSize: 50,
      onFlushComplete: options?.onFlushComplete,
    });
  }

  return new TelemetryEmitter({
    producer,
    queue: (env.TELEMETRY_QUEUE as TelemetryIngestBinding | undefined) ?? null,
    httpFallback: (env.MONITOR_INGEST_SERVICE as HttpIngestServiceBinding | undefined) ?? null,
    httpFallbackUrl: env.MONITOR_INGEST_SERVICE && env.ENVIRONMENT === 'demo' && env.STAGING_ISOLATION_MODE === 'demo'
      ? 'https://monitoring.internal/internal/ingest' : undefined,
    httpIngestSecret: readIngestSecret(env),
    grafanaOtlp: readGrafanaOtlpConfig(env),
    sinkMode: readTelemetrySinkMode(env),
    fallbackOnError: readFallbackOnError(env),
    queueFallbackOnError: readQueueFallbackOnGrafanaError(env),
    maxBufferSize: 200,
    maxBatchSize: 50,
    disabled: false,
    selfDiagnosticTracker: resolvedTracker,
    includeSelfDiagnostic: resolvedIncludeDiag,
    onFlushComplete: options?.onFlushComplete,
  });
}

/**
 * Isolate-safe no-op binder retained for caller compatibility.
 * Deliberately does NOT cache Grafana API tokens, INTERNAL_INGEST_SECRET, or request-scoped
 * Cloudflare Fetcher/Queue bindings in module-global isolate state. When telemetry is disabled,
 * clears any unbound fallback emitters and self-diagnostic counters as defense-in-depth.
 */
export function bindTelemetryEnv(
  env?: TelemetryBindingEnv | null,
  _producer: BackendProducerName = 'crypto-pulse-backend'
): void {
  try {
    if (isTelemetryDisabled(env)) {
      for (const emitter of fallbackEmitters.values()) {
        emitter.updateBindings(null, null, null, null, undefined, false);
      }
      fallbackEmitters.clear();
      for (const tracker of workerSelfDiagnosticTrackers.values()) {
        tracker.reset();
      }
      workerSelfDiagnosticTrackers.clear();
    }
  } catch {
    // Strictly fail-open
  }
}

export function runWithTelemetryContext<T>(ctx: PipelineTraceContext, fn: () => T): T {
  try {
    const parent = traceStorage.getStore();
    if (!parent) {
      return traceStorage.run(ctx, fn);
    }
    const merged: PipelineTraceContext = { ...parent };
    for (const [key, value] of Object.entries(ctx) as Array<
      [keyof PipelineTraceContext, PipelineTraceContext[keyof PipelineTraceContext]]
    >) {
      if (value !== undefined) {
        (merged as any)[key] = value;
      }
    }
    return traceStorage.run(merged, fn);
  } catch {
    return fn();
  }
}

export function getTelemetryContext(): PipelineTraceContext | undefined {
  try {
    return traceStorage.getStore();
  } catch {
    return undefined;
  }
}

export function resetTelemetryBindingsForTesting(): void {
  fallbackEmitters.clear();
  for (const tracker of workerSelfDiagnosticTrackers.values()) {
    tracker.reset();
  }
  workerSelfDiagnosticTrackers.clear();
  warnedUnboundSites.clear();
}

export function emitStageSpan(
  input: StageSpanInput,
  overrideEnv?: TelemetryBindingEnv | null
): PipelineTelemetryEvent | null {
  try {
    const ctx = getTelemetryContext();
    if (ctx?.disabled || isTelemetryDisabled(overrideEnv)) {
      return null;
    }

    let emitter = ctx?.emitter;
    if (!emitter) {
      // Never spawn a floating detached fetch outside context; surface missing context visibly.
      const siteKey = `${input.component}:${input.eventType}`;
      if (!warnedUnboundSites.has(siteKey) && warnedUnboundSites.size < MAX_WARNED_UNBOUND_SITES) {
        warnedUnboundSites.add(siteKey);
        try {
          console.warn(
            '[TELEMETRY_UNBOUND_CONTEXT]',
            JSON.stringify({
              stage: input.stage,
              component: input.component,
              eventType: input.eventType,
            })
          );
        } catch {}
      }
      emitter = getOrCreateFallbackEmitter('crypto-pulse-backend');
    }
    if (emitter.isDisabled()) {
      return null;
    }
    // Keep infrastructure deployment environment separate from per-event trading session environment:
    // never fall back to overrideEnv.ENVIRONMENT (e.g. "production"). Missing/invalid becomes "unknown".
    const resolvedEnv = input.environment
      ? normalizeEnvironmentMode(input.environment)
      : normalizeEnvironmentMode(ctx?.environment);

    return emitter.emit({
      ...input,
      journey: input.journey ?? ctx?.journey ?? 'SYSTEM',
      tier: input.tier ?? (input.stage === 7 || input.stage >= 8 ? 'TIER_1' : 'TIER_2'),
      environment: resolvedEnv,
      userId: input.userId ?? ctx?.userId,
      botId: input.botId ?? ctx?.botId,
      discoveryCycleId: input.discoveryCycleId ?? ctx?.discoveryCycleId,
      approvalGeneration: input.approvalGeneration ?? ctx?.approvalGeneration,
      parentApprovalGeneration: input.parentApprovalGeneration ?? ctx?.parentApprovalGeneration,
      cycleId: input.cycleId ?? ctx?.cycleId,
      traceId: input.traceId ?? ctx?.traceId,
      candleDatasetId: input.candleDatasetId ?? ctx?.candleDatasetId,
    });
  } catch {
    return null;
  }
}

const reportedErrors = new WeakSet<object>();
const REPORTED_ERROR_SYMBOL = Symbol.for('cryptopulse.telemetry.errorReported');
let isEmittingBackendErrorSpan = false;

const EXPECTED_BUSINESS_REJECTION_CODES = new Set([
  'SYMBOL_NOT_APPROVED',
  'SYMBOL_INELIGIBLE_AT_CURRENT_PRICE',
  'SYMBOL_NOT_ELIGIBLE_FOR_BUDGET',
  'INVALID_BUDGET',
  'INVALID_TIMEFRAME',
  'INVALID_SYMBOLS',
  'STALE_APPROVAL_GENERATION',
  'STALE_AUTONOMOUS_GENERATION',
  'STALE_EMPTY_GENERATION',
  'POSITION_SIZE_BUDGET_MISMATCH',
  'DUPLICATE_ORDER',
  'PRICE_BREACHED_STOP_LOSS',
  'PRICE_BREACHED_TAKE_PROFIT',
  'BUDGET_EXCEEDED_AT_EXECUTION',
  'BOT_INACTIVE_AUTONOMOUS_REJECTED',
  'ALERT_CONCURRENTLY_INVALIDATED',
  'FENCE_B_ABORTED',
  'MOCK_TRADING_DISABLED',
  'NO_EXCHANGE_CONNECTED',
]);

export function markErrorAsReported(err: unknown): void {
  try {
    if (err && typeof err === 'object') {
      reportedErrors.add(err);
      try {
        (err as any)[REPORTED_ERROR_SYMBOL] = true;
      } catch {
        // Frozen error objects are tracked via WeakSet
      }
    }
  } catch {
    // Fail-open
  }
}

export function isErrorAlreadyReported(err: unknown): boolean {
  try {
    if (!err || typeof err !== 'object') return false;
    return reportedErrors.has(err) || Boolean((err as any)[REPORTED_ERROR_SYMBOL]);
  } catch {
    return false;
  }
}

export function isExpectedBusinessOrSafetyRejection(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const anyErr = err as Record<string, any>;
  if (anyErr.isFenceBAbort === true || anyErr.__isExpectedBusinessRejection === true) {
    return true;
  }
  const code = typeof anyErr.code === 'string' ? anyErr.code.trim().toUpperCase() : '';
  if (code && EXPECTED_BUSINESS_REJECTION_CODES.has(code)) {
    return true;
  }
  const status = Number(anyErr.status ?? anyErr.httpStatus ?? 0);
  if ((status === 400 || status === 404 || status === 409) && !code.includes('AUTH') && !code.includes('PERMISSION')) {
    if (anyErr.name === 'HTTPException') return true;
  }
  return false;
}

export interface BackendErrorSpanOptions {
  error?: unknown;
  component: string;
  sourceFile: string;
  eventType?: string;
  stage?: PipelineStage;
  tier?: TelemetryTier;
  severity?: SpanSeverity;
  journey?: PipelineJourney;
  errorCategory?:
    | 'WORKER_UNHANDLED'
    | 'DURABLE_OBJECT'
    | 'MARKET_DATA_COORDINATOR'
    | 'MARKET_DATA_SERVICE'
    | 'EXCHANGE_ADAPTER'
    | 'EXCHANGE_ORCHESTRATOR'
    | 'MARKET_DATA_ENGINE'
    | 'RECONCILIATION'
    | 'AUTH_SECURITY'
    | 'HANDLER';
  errorCode?: string;
  exchange?: string;
  environment?: string;
  statusCode?: number;
  extraDetails?: Record<string, unknown>;
  symbol?: string;
  timeframe?: string;
  strategyId?: string;
  userId?: string;
  botId?: string;
  cycleId?: string;
  discoveryCycleId?: string;
  alertId?: string;
  intentId?: string;
  orderId?: string;
  durationMs?: number;
  inputSummary?: Record<string, unknown>;
  outputSummary?: Record<string, unknown>;
  allowExpectedRejection?: boolean;
}

function extractSafeStackPreview(stack: unknown): string | undefined {
  if (typeof stack !== 'string' || !stack.trim()) return undefined;
  const lines = stack
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 5)
    .join(' | ');
  return scrubSensitiveString(lines).slice(0, 480);
}

/**
 * Shared, recursion-free, deduplicated backend operational error emitter.
 *
 * Guarantees:
 * - Never reports expected trading safety gate blocks or business rejections as software failures.
 * - Deduplicates errors across nested catch boundaries via WeakSet so an error crossing
 *   BybitAdapter -> PublicMarketDataService -> Handler -> app.onError emits at most ONE span.
 * - Scrubs credentials, tokens, headers, and query strings from message, code, and stack trace.
 * - Strictly fail-open and non-recursive.
 */
export function emitBackendErrorSpan(
  errOrOptions: unknown,
  optionsOrEnv?: BackendErrorSpanOptions | TelemetryBindingEnv | null,
  maybeOverrideEnv?: TelemetryBindingEnv | null
): PipelineTelemetryEvent | null {
  if (isEmittingBackendErrorSpan) return null;
  isEmittingBackendErrorSpan = true;
  try {
    const isSingleObjectCall =
      Boolean(
        errOrOptions &&
          typeof errOrOptions === 'object' &&
          'component' in (errOrOptions as Record<string, unknown>) &&
          'sourceFile' in (errOrOptions as Record<string, unknown>) &&
          !(errOrOptions instanceof Error)
      );
    const options: BackendErrorSpanOptions = isSingleObjectCall
      ? (errOrOptions as BackendErrorSpanOptions)
      : (optionsOrEnv as BackendErrorSpanOptions);
    if (!options || typeof options !== 'object') {
      return null;
    }
    const err: unknown = isSingleObjectCall ? options.error : errOrOptions;
    const overrideEnv: TelemetryBindingEnv | null | undefined = isSingleObjectCall
      ? (optionsOrEnv as TelemetryBindingEnv | null | undefined)
      : maybeOverrideEnv;

    if (isErrorAlreadyReported(err)) {
      return null;
    }
    if (!options.allowExpectedRejection && isExpectedBusinessOrSafetyRejection(err)) {
      return null;
    }

    const anyErr = err && typeof err === 'object' ? (err as Record<string, any>) : null;
    const rawName = (anyErr && typeof anyErr.name === 'string' && anyErr.name) || 'Error';
    const rawMsg =
      (anyErr && typeof anyErr.message === 'string' && anyErr.message) ||
      (typeof err === 'string' ? err : 'Unexpected backend error');
    const rawCode =
      options.errorCode ||
      (anyErr && typeof anyErr.code === 'string' && anyErr.code) ||
      (anyErr && typeof anyErr.rawCode !== 'undefined' && `EXCHANGE_${String(anyErr.rawCode)}`) ||
      'BACKEND_OPERATIONAL_ERROR';

    const safeName = scrubSensitiveString(rawName).slice(0, 80);
    const safeMsg = scrubSensitiveString(rawMsg).slice(0, 300);
    const safeCode = scrubSensitiveString(String(rawCode)).slice(0, 80);
    const safeStack = extractSafeStackPreview(anyErr?.stack);
    const httpStatus =
      Number(options.statusCode ?? anyErr?.httpStatus ?? anyErr?.rawStatus ?? anyErr?.status ?? 0) || undefined;

    markErrorAsReported(err);

    return emitStageSpan(
      {
        stage: options.stage ?? 1,
        tier: options.tier ?? 'TIER_1',
        journey: options.journey,
        eventType: options.eventType ?? 'BACKEND_OPERATIONAL_ERROR',
        status: 'FAIL',
        severity: options.severity ?? (httpStatus === 429 ? 'CRITICAL' : 'ERROR'),
        component: options.component,
        sourceFile: options.sourceFile,
        errorCode: safeCode,
        symbol: options.symbol,
        timeframe: options.timeframe,
        strategyId: options.strategyId,
        userId: options.userId,
        botId: options.botId,
        cycleId: options.cycleId,
        discoveryCycleId: options.discoveryCycleId,
        alertId: options.alertId,
        intentId: options.intentId,
        orderId: options.orderId,
        durationMs: options.durationMs,
        message: `${options.component} [${safeCode}]: ${safeMsg}`,
        inputSummary: options.inputSummary,
        outputSummary: {
          errorName: safeName,
          errorCode: safeCode,
          errorCategory: options.errorCategory ?? 'HANDLER',
          ...(httpStatus ? { httpStatus } : {}),
          ...(options.exchange ? { exchange: options.exchange } : {}),
          ...(options.environment ? { exchangeEnvironment: options.environment } : {}),
          ...(options.extraDetails ?? {}),
          ...(options.outputSummary ?? {}),
        },
        metadata: {
          errorName: safeName,
          errorCategory: options.errorCategory ?? 'HANDLER',
          ...(safeStack ? { errorStack: safeStack } : {}),
        },
      },
      overrideEnv
    );
  } catch {
    return null;
  } finally {
    isEmittingBackendErrorSpan = false;
  }
}

export function flushTelemetry(
  waitUntilFn?: (p: Promise<unknown>) => void,
  explicitEmitter?: TelemetryEmitter
): void {
  try {
    const ctx = getTelemetryContext();
    const target = explicitEmitter ?? ctx?.emitter ?? fallbackEmitters.get('crypto-pulse-backend');
    if (!target || target.isDisabled()) return;
    if (ctx?.disabled && !explicitEmitter) return;
    const effectiveWaitUntil = waitUntilFn ?? ctx?.waitUntil;
    target.scheduleFlush(effectiveWaitUntil);
  } catch {
    // Strictly fail-open
  }
}

/**
 * Bounded single-flight flush for fatal crash paths or runtimes lacking `waitUntil`.
 * Shares the exact same single-flight promise with `waitUntilFn` (if provided) so
 * there is zero duplicate delivery, zero concurrent draining, and zero blocking past `timeoutMs`.
 */
export async function flushTelemetryBounded(
  timeoutMs = 1000,
  waitUntilFn?: (p: Promise<unknown>) => void,
  explicitEmitter?: TelemetryEmitter
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const ctx = getTelemetryContext();
    const target = explicitEmitter ?? ctx?.emitter ?? fallbackEmitters.get('crypto-pulse-backend');
    if (!target || target.isDisabled()) return;
    if (ctx?.disabled && !explicitEmitter) return;
    const effectiveWaitUntil = waitUntilFn ?? ctx?.waitUntil;
    const flushPromise = target.flushSingleFlight(effectiveWaitUntil);
    if (!flushPromise) return;
    const clampedMs = Math.max(50, Math.min(timeoutMs, 5000));
    await Promise.race([
      flushPromise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, clampedMs);
      }),
    ]);
  } catch {
    // Strictly fail-open
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function getEmitterStatsSnapshot(producer: BackendProducerName): ProducerDeliveryStats | null {
  const emitter = fallbackEmitters.get(producer);
  return emitter ? emitter.getHealthStats() : null;
}

export function getBufferedSnapshot(producer: BackendProducerName): readonly PipelineTelemetryEvent[] {
  const emitter = fallbackEmitters.get(producer);
  return emitter ? emitter.getBufferedEventsSnapshot() : [];
}

export interface StagingIsolationEnv {
  ENVIRONMENT?: unknown;
  STAGING_ISOLATION_MODE?: unknown;
}

export interface StagingConfigValidation {
  isStaging: boolean;
  valid: boolean;
  allowedExchangeEnv: 'demo' | 'realnet' | null;
  status: number;
  code: string;
  error: string | null;
  productionRealnetRequiresAuthorization: boolean;
}

/**
 * Determines whether the Worker environment has explicit staging isolation configured,
 * and validates that the staging configuration is present and valid ('demo').
 *
 * Production (ENVIRONMENT === 'production' and no STAGING_ISOLATION_MODE) returns
 * { isStaging: true, valid: true, allowedExchangeEnv: 'demo',
 *   productionRealnetRequiresAuthorization: true } so production Demo trading is
 *  allowed by default but Realnet is blocked unless explicit, secure authorization
 *  is implemented at a higher layer. Missing or unknown ENVIRONMENT values remain
 *  unrestricted (pre-existing behavior); trading-environment validation is handled
 *  by checkStagingExchangeEnvironment.
 */
export function validateStagingIsolationEnv(env?: StagingIsolationEnv | null): StagingConfigValidation {
  if (!env || typeof env !== 'object') {
    return { isStaging: true, valid: true, allowedExchangeEnv: null, status: 200, code: 'OK', error: null, productionRealnetRequiresAuthorization: false };
  }

  const hasExplicitStagingKey = 'STAGING_ISOLATION_MODE' in env;
  const rawEnv = env.ENVIRONMENT;
  const rawEnvStr = typeof rawEnv === 'string' ? rawEnv.trim().toLowerCase() : null;

  if (hasExplicitStagingKey) {
    const modeStr = typeof env.STAGING_ISOLATION_MODE === 'string' ? env.STAGING_ISOLATION_MODE.trim().toLowerCase() : '';
    if (modeStr !== 'demo' && modeStr !== 'realnet') {
      return {
        isStaging: true,
        valid: false,
        allowedExchangeEnv: null,
        status: 400,
        code: 'INVALID_ENVIRONMENT',
        error: 'Invalid or missing staging environment configuration. Failing closed to prevent Realnet routing.',
        productionRealnetRequiresAuthorization: false,
      };
    }
    if (rawEnv !== undefined && rawEnvStr !== modeStr) {
      return {
        isStaging: true,
        valid: false,
        allowedExchangeEnv: null,
        status: 400,
        code: 'INVALID_ENVIRONMENT',
        error: 'Invalid or missing staging environment configuration. Failing closed to prevent Realnet routing.',
        productionRealnetRequiresAuthorization: false,
      };
    }
    return {
      isStaging: true,
      valid: true,
      allowedExchangeEnv: modeStr,
      status: 200,
      code: 'OK',
      error: null,
      productionRealnetRequiresAuthorization: false,
    };
  }

  // No STAGING_ISOLATION_MODE key — classify by ENVIRONMENT value
  if (rawEnvStr === 'demo') {
    return {
      isStaging: true,
      valid: true,
      allowedExchangeEnv: 'demo',
      status: 200,
      code: 'OK',
      error: null,
      productionRealnetRequiresAuthorization: false,
    };
  }

  if (rawEnvStr === 'realnet') {
    return {
      isStaging: true,
      valid: true,
      allowedExchangeEnv: 'realnet',
      status: 200,
      code: 'OK',
      error: null,
      productionRealnetRequiresAuthorization: false,
    };
  }

  if (rawEnvStr === 'production') {
    return {
      isStaging: true,
      valid: true,
      allowedExchangeEnv: 'demo',
      status: 200,
      code: 'OK',
      error: null,
      productionRealnetRequiresAuthorization: true,
    };
  }

  // ENVIRONMENT is explicitly set but to an unknown/invalid value → fail closed
  if (rawEnv !== undefined) {
    return {
      isStaging: true,
      valid: false,
      allowedExchangeEnv: null,
      status: 400,
      code: 'INVALID_ENVIRONMENT',
      error: `Invalid or missing deployment ENVIRONMENT ('${String(rawEnv ?? '')}'). Failing closed to prevent Realnet routing.`,
      productionRealnetRequiresAuthorization: false,
    };
  }

  // ENVIRONMENT not set at all → Worker-level unrestricted, but candidate exchange environments
  // are still validated by checkStagingExchangeEnvironment (fail closed on invalid candidates)
  return { isStaging: true, valid: true, allowedExchangeEnv: null, status: 200, code: 'OK', error: null, productionRealnetRequiresAuthorization: false };
}

/**
 * Validates a requested or stored exchange environment against the staging isolation policy.
 * When in staging/demo mode, only 'demo' is permitted; 'realnet', 'mainnet', missing, null, or invalid values fail closed.
 * When in production mode (ENVIRONMENT === 'production', no STAGING_ISOLATION_MODE), only 'demo' is permitted by default;
 * 'realnet' is blocked because no explicit secure REALNET authorization mechanism exists at this layer.
 * When in realnet mode (ENVIRONMENT === 'realnet'), only 'realnet' is permitted; 'demo', missing, null, or invalid values fail closed.
 */
export function checkStagingExchangeEnvironment(
  env: StagingIsolationEnv | null | undefined,
  candidateExchangeEnv: unknown,
  options?: { allowUndefined?: boolean }
): { allowed: boolean; status: number; code: string; error: string | null } {
  const cfg = validateStagingIsolationEnv(env);
  if (!cfg.isStaging) {
    return { allowed: true, status: 200, code: 'OK', error: null };
  }
  if (!cfg.valid) {
    return {
      allowed: false,
      status: cfg.status,
      code: cfg.code,
      error: cfg.error || 'Invalid staging environment configuration.',
    };
  }

  if (candidateExchangeEnv === undefined && options?.allowUndefined) {
    return { allowed: true, status: 200, code: 'OK', error: null };
  }

  const norm = typeof candidateExchangeEnv === 'string' ? candidateExchangeEnv.trim().toLowerCase() : '';
  if (!norm) {
    return {
      allowed: false,
      status: 400,
      code: 'INVALID_ENVIRONMENT',
      error: 'Missing or null exchange environment; failing closed to prevent unintended environment routing.',
    };
  }

  // When Worker ENVIRONMENT is unset (allowedExchangeEnv === null), accept any canonical
  // exchange environment (demo or realnet) but reject invalid ones. This preserves
  // backward compatibility while still failing closed on invalid candidate values.
  const modeLabel = cfg.productionRealnetRequiresAuthorization ? 'production' : (cfg.allowedExchangeEnv === 'demo' ? 'staging' : 'realnet');

  const isRealnetLike = norm === 'realnet' || norm === 'mainnet' || norm === 'real' || norm === 'live';
  if (isRealnetLike) {
    // Only exact 'realnet' is a valid realnet value; mainnet/real/live are legacy aliases → block as realnet
    if (norm !== 'realnet') {
      // Legacy alias for realnet: block with STAGING_REALNET_BLOCKED (not INVALID_ENVIRONMENT)
      const permitted = cfg.allowedExchangeEnv === 'demo' ? 'demo' : (cfg.allowedExchangeEnv ?? 'demo');
      const modeLabel = cfg.productionRealnetRequiresAuthorization ? 'production' : (cfg.allowedExchangeEnv === 'demo' ? 'staging' : 'realnet');
      return {
        allowed: false,
        status: 403,
        code: 'STAGING_REALNET_BLOCKED',
        error: `${modeLabel} environment only permits Bybit '${permitted}' connections. '${String(candidateExchangeEnv)}' is a legacy realnet alias and is blocked in ${modeLabel} mode.`,
      };
    }
    // norm === 'realnet'
    if (cfg.allowedExchangeEnv === 'realnet') {
      // Realnet deployment mode: allow realnet (no additional authorization required at this layer)
      if (cfg.productionRealnetRequiresAuthorization) {
        return {
          allowed: false,
          status: 403,
          code: 'STAGING_REALNET_BLOCKED',
          error: `Realnet requires explicit server-side authorization. No authorization mechanism is configured. Failing closed.`,
        };
      }
      return { allowed: true, status: 200, code: 'OK', error: null };
    }
    // cfg.allowedExchangeEnv is 'demo' or null (Worker unrestricted)
    if (cfg.allowedExchangeEnv === null) {
      // Worker unrestricted: allow realnet candidate
      return { allowed: true, status: 200, code: 'OK', error: null };
    }
    // cfg.allowedExchangeEnv === 'demo': staging/production mode blocks realnet
    return {
      allowed: false,
      status: 403,
      code: 'STAGING_REALNET_BLOCKED',
      error: `${modeLabel} environment only permits Bybit 'demo' connections. Realnet is blocked in ${modeLabel} mode.`,
    };
  }

  // norm is 'demo' (or other non-realnet-like)
  if (norm === 'demo') {
    if (cfg.allowedExchangeEnv === null || cfg.allowedExchangeEnv === 'demo' || cfg.allowedExchangeEnv === 'realnet') {
      // Worker unrestricted, staging/demo, or realnet mode: demo is always allowed
      return { allowed: true, status: 200, code: 'OK', error: null };
    }
    // Should not reach here (cfg.allowedExchangeEnv is only null/demo/realnet)
    return {
      allowed: false,
      status: 400,
      code: 'INVALID_ENVIRONMENT',
      error: `Unsupported exchange environment '${String(candidateExchangeEnv)}' for ${modeLabel} mode.`,
    };
  }

  // Non-canonical value → fail closed
  return {
    allowed: false,
    status: 400,
    code: 'INVALID_ENVIRONMENT',
    error: `Unsupported exchange environment '${String(candidateExchangeEnv)}'. Only 'demo' and 'realnet' are supported. Failing closed.`,
  };
}

/**
 * Asserts that a requested or stored exchange environment is allowed under the staging/realnet isolation policy.
 * Throws when the exchange environment is not permitted — fail-closed to prevent Realnet routing.
 * This is the assertion variant of checkStagingExchangeEnvironment for callers that must enforce the policy synchronously.
 */
export function assertStagingExchangeAllowed(
  env: StagingIsolationEnv | null | undefined,
  candidateExchangeEnv: unknown,
  options?: { allowUndefined?: boolean }
): void {
  const check = checkStagingExchangeEnvironment(env, candidateExchangeEnv, options);
  if (!check.allowed) {
    throw new Error(check.error || 'Staging/testnet exchange environment rejected. Failing closed.');
  }
}
