import { AsyncLocalStorage } from 'node:async_hooks';
import {
  EnvironmentMode,
  GrafanaOtlpConfig,
  PipelineJourney,
  PipelineStage,
  PipelineTelemetryEvent,
  ProducerDeliveryStats,
  SpanSeverity,
  SpanStatus,
  TelemetryEmitter,
  TelemetryFlushResult,
  TelemetryQueueEnvelope,
  TelemetrySelfDiagnosticTracker,
  TelemetrySinkMode,
  TelemetryTier,
  generateTraceId,
  normalizeEnvironmentMode,
  normalizeOtelTraceId,
  scrubSensitiveString,
} from '../../../../shared/monitoring';

export type TelemetryProducer = TelemetryQueueEnvelope['producer'];
export type TelemetryQueueBinding = { send(message: TelemetryQueueEnvelope): Promise<unknown> };
export type TelemetryServiceBinding = { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> };
export type TelemetryEventInput = Partial<PipelineTelemetryEvent> & {
  stage: PipelineStage;
  eventType: string;
  status: SpanStatus;
  component: string;
  message: string;
};

export type BackendProducerName =
  | 'crypto-pulse-backend'
  | 'trading-bot-do'
  | 'public-market-coordinator'
  | 'android-app';

export interface TelemetryEnvLike {
  ENVIRONMENT?: string;
  TELEMETRY_QUEUE?: TelemetryQueueBinding;
  MONITOR_INGEST_SERVICE?: TelemetryServiceBinding;
  INTERNAL_INGEST_SECRET?: string;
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

export interface PipelineTelemetryContext {
  traceId: string;
  journey?: PipelineJourney;
  environment?: string;
  userId?: string;
  botId?: string;
  discoveryCycleId?: string;
  approvalGeneration?: number;
  parentApprovalGeneration?: number;
  cycleId?: string;
  candleDatasetId?: string;
  emitter?: TelemetryEmitter;
  waitUntil?: (promise: Promise<unknown>) => void;
  disabled?: boolean;
}

export interface ScopedEmitterOptions {
  selfDiagnosticTracker?: TelemetrySelfDiagnosticTracker | null;
  includeSelfDiagnostic?: boolean;
  onFlushComplete?: (delta: ProducerDeliveryStats, result: TelemetryFlushResult) => void;
}

export interface StageSpanInput extends Omit<TelemetryEventInput, 'stage' | 'environment'> {
  stage: PipelineStage;
  environment?: string | null;
}

export interface BackendErrorSpanOptions {
  error?: unknown;
  eventType?: string;
  stage?: PipelineStage;
  tier?: TelemetryTier;
  journey?: PipelineJourney;
  severity?: SpanSeverity;
  component: string;
  sourceFile: string;
  errorCode?: string;
  errorCategory?: string;
  statusCode?: number;
  exchange?: string;
  environment?: string;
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
  allowExpectedRejection?: boolean;
  inputSummary?: Record<string, unknown>;
  outputSummary?: Record<string, unknown>;
  extraDetails?: Record<string, unknown>;
}

const traceStorage = new AsyncLocalStorage<PipelineTelemetryContext>();
const fallbackEmitters = new Map<TelemetryProducer, TelemetryEmitter>();
const workerSelfDiagnosticTrackers = new Map<string, TelemetrySelfDiagnosticTracker>();
const warnedUnboundSites = new Set<string>();
const MAX_WARNED_UNBOUND_SITES = 100;
const SAFE_TRACE_ID_REGEX = /^[A-Za-z0-9._:-]{1,80}$/;

export function sanitizeTraceId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 80) return null;
  if (!SAFE_TRACE_ID_REGEX.test(trimmed)) return null;
  return trimmed;
}

export function resolveRequestTraceId(headers?: Headers | null): string {
  if (headers && typeof headers.get === 'function') {
    for (const key of ['x-trace-id', 'x-correlation-id']) {
      const valid = sanitizeTraceId(headers.get(key));
      if (valid) return valid;
    }
    const rayTraceId = normalizeOtelTraceId(headers.get('cf-ray'));
    if (rayTraceId) return rayTraceId;
  }
  return generateTraceId();
}

function hasInvalidTraceHeaders(headers: Headers): boolean {
  return ['x-trace-id', 'x-correlation-id'].some(
    (key) => headers.has(key) && sanitizeTraceId(headers.get(key)) === null
  );
}

function sanitizeOutboundTraceHeaders(headers: Headers, activeTraceId: string | null): void {
  const existingTraceId = sanitizeTraceId(headers.get('x-trace-id'));
  const existingCorrelationId = sanitizeTraceId(headers.get('x-correlation-id'));
  if (activeTraceId) {
    headers.set('X-Trace-Id', activeTraceId);
  } else if (existingTraceId) {
    headers.set('X-Trace-Id', existingTraceId);
  } else {
    headers.delete('X-Trace-Id');
  }
  if (existingCorrelationId) {
    headers.set('X-Correlation-Id', existingCorrelationId);
  } else if (activeTraceId) {
    headers.set('X-Correlation-Id', activeTraceId);
  } else {
    headers.delete('X-Correlation-Id');
  }
}

export function withTraceHeaders(
  input: RequestInfo | URL,
  init?: RequestInit
): { input: RequestInfo | URL; init?: RequestInit } {
  const traceId = sanitizeTraceId(getTelemetryContext()?.traceId);
  if (typeof Request !== 'undefined' && input instanceof Request) {
    const mergedHeaders = new Headers(input.headers);
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        mergedHeaders.set(key, value);
      });
    }
    if (!traceId && !hasInvalidTraceHeaders(mergedHeaders)) {
      return { input, init };
    }
    sanitizeOutboundTraceHeaders(mergedHeaders, traceId);
    return {
      input: new Request(input, { ...(init ?? {}), headers: mergedHeaders }),
      init: undefined,
    };
  }
  const mergedHeaders = new Headers(init?.headers);
  if (!traceId && !hasInvalidTraceHeaders(mergedHeaders)) {
    return { input, init };
  }
  sanitizeOutboundTraceHeaders(mergedHeaders, traceId);
  return {
    input,
    init: { ...(init ?? {}), headers: mergedHeaders },
  };
}

export function fetchWithTraceContext(
  stub: { fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> },
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<Response> {
  const prepared = withTraceHeaders(input, init);
  return prepared.init !== undefined
    ? stub.fetch(prepared.input, prepared.init)
    : stub.fetch(prepared.input);
}

export function getWorkerSelfDiagnosticTracker(
  producer: TelemetryProducer = 'crypto-pulse-backend'
): TelemetrySelfDiagnosticTracker {
  let tracker = workerSelfDiagnosticTrackers.get(producer);
  if (!tracker) {
    tracker = new TelemetrySelfDiagnosticTracker(producer);
    workerSelfDiagnosticTrackers.set(producer, tracker);
  }
  return tracker;
}

function isTelemetryDisabled(env?: TelemetryEnvLike): boolean {
  return env?.DISABLE_MONITORING_TELEMETRY === 'true';
}

function readIngestSecret(env?: TelemetryEnvLike): string | null {
  const s = env?.INTERNAL_INGEST_SECRET;
  return typeof s === 'string' && s.length > 0 ? s : null;
}

function readGrafanaOtlpConfig(env?: TelemetryEnvLike): GrafanaOtlpConfig | null {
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

function readTelemetrySinkMode(env?: TelemetryEnvLike): TelemetrySinkMode | undefined {
  const raw = typeof env?.TELEMETRY_SINK_MODE === 'string' ? env.TELEMETRY_SINK_MODE.trim().toLowerCase() : '';
  if (raw === 'grafana' || raw === 'worker' || raw === 'both') {
    return raw;
  }
  return undefined;
}

function readFallbackOnError(env?: TelemetryEnvLike): boolean | undefined {
  if (!env || !('TELEMETRY_FALLBACK_ON_ERROR' in env)) return undefined;
  const raw =
    typeof env.TELEMETRY_FALLBACK_ON_ERROR === 'string'
      ? env.TELEMETRY_FALLBACK_ON_ERROR.trim().toLowerCase()
      : '';
  if (raw === 'false' || raw === '0') return false;
  if (raw === 'true' || raw === '1') return true;
  return undefined;
}

function readQueueFallbackOnGrafanaError(env?: TelemetryEnvLike): boolean {
  return String(env?.TELEMETRY_QUEUE_FALLBACK_ON_GRAFANA_ERROR ?? '').trim().toLowerCase() === 'true';
}

function getOrCreateFallbackEmitter(producer: TelemetryProducer): TelemetryEmitter {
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
      queueFallbackOnError: false,
      maxBufferSize: 200,
      maxBatchSize: 50,
    });
    fallbackEmitters.set(producer, existing);
  }
  return existing;
}

/**
 * Legacy helper retained for test harnesses that bind an env to the fallback emitter.
 */
export function bindTelemetryEnv(
  env?: TelemetryEnvLike,
  producer: BackendProducerName = 'crypto-pulse-backend'
): TelemetryEmitter {
  const emitter = getOrCreateFallbackEmitter(producer);
  if (env) {
    emitter.updateBindings(
      env.TELEMETRY_QUEUE ?? null,
      env.MONITOR_INGEST_SERVICE ?? null,
      readIngestSecret(env),
      readGrafanaOtlpConfig(env),
      readTelemetrySinkMode(env),
      readFallbackOnError(env),
      readQueueFallbackOnGrafanaError(env)
    );
  }
  return emitter;
}

export function createScopedTelemetryEmitter(
  producer: BackendProducerName,
  env?: TelemetryEnvLike,
  options?: ScopedEmitterOptions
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
      queueFallbackOnError: false,
      maxBufferSize: 200,
      maxBatchSize: 50,
      disabled: isDisabled,
    });
  }
  const isAndroidClient = producer === 'android-app';
  const resolvedTracker = isAndroidClient
    ? null
    : options?.selfDiagnosticTracker !== undefined
      ? options.selfDiagnosticTracker
      : producer === 'crypto-pulse-backend'
        ? getWorkerSelfDiagnosticTracker('crypto-pulse-backend')
        : null;
  const resolvedIncludeDiag =
    !isAndroidClient && Boolean(resolvedTracker) && options?.includeSelfDiagnostic !== false;

  return new TelemetryEmitter({
    producer,
    queue: env.TELEMETRY_QUEUE ?? null,
    httpFallback: env.MONITOR_INGEST_SERVICE ?? null,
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

export function runWithTelemetryContext<T>(ctx: PipelineTelemetryContext, fn: () => T): T {
  let callbackInvoked = false;
  const invokeOnce = (): T => {
    callbackInvoked = true;
    return fn();
  };
  try {
    const parent = traceStorage.getStore();
    if (!parent) {
      return traceStorage.run(ctx, invokeOnce);
    }
    const merged: PipelineTelemetryContext = { ...parent };
    for (const [key, value] of Object.entries(ctx)) {
      if (value !== undefined) {
        (merged as any)[key] = value;
      }
    }
    return traceStorage.run(merged, invokeOnce);
  } catch (error) {
    if (callbackInvoked) {
      throw error;
    }
    return invokeOnce();
  }
}

export function getTelemetryContext(): PipelineTelemetryContext | undefined {
  try {
    return traceStorage.getStore();
  } catch {
    return undefined;
  }
}

export function emitStageSpan(input: StageSpanInput, overrideEnv?: TelemetryEnvLike): unknown | null {
  try {
    const ctx = getTelemetryContext();
    if (ctx?.disabled || isTelemetryDisabled(overrideEnv)) {
      return null;
    }
    let emitter = ctx?.emitter;
    if (!emitter) {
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
        } catch {
          // ignore console errors
        }
      }
      emitter = getOrCreateFallbackEmitter('crypto-pulse-backend');
    }
    if (emitter.isDisabled()) {
      return null;
    }

    // D2: Keep infrastructure deployment environment strictly separate from per-event trading session environment.
    // Never fall back to overrideEnv.ENVIRONMENT (e.g., "production").
    const resolvedEnv: EnvironmentMode = normalizeEnvironmentMode(input.environment ?? ctx?.environment);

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

const EXPECTED_BUSINESS_REJECTION_CODES = new Set<string>([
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

function markErrorAsReported(err: unknown): void {
  try {
    if (err && typeof err === 'object') {
      reportedErrors.add(err);
      try {
        (err as any)[REPORTED_ERROR_SYMBOL] = true;
      } catch {
        // ignore read-only error objects
      }
    }
  } catch {
    // ignore
  }
}

function isErrorAlreadyReported(err: unknown): boolean {
  try {
    if (!err || typeof err !== 'object') return false;
    return reportedErrors.has(err) || Boolean((err as any)[REPORTED_ERROR_SYMBOL]);
  } catch {
    return false;
  }
}

function isExpectedBusinessOrSafetyRejection(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const anyErr = err as any;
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

export function emitBackendErrorSpan(
  errOrOptions: unknown,
  optionsOrEnv?: BackendErrorSpanOptions | TelemetryEnvLike,
  maybeOverrideEnv?: TelemetryEnvLike
): unknown | null {
  if (isEmittingBackendErrorSpan) return null;
  isEmittingBackendErrorSpan = true;
  try {
    const isSingleObjectCall = Boolean(
      errOrOptions &&
        typeof errOrOptions === 'object' &&
        'component' in (errOrOptions as Record<string, unknown>) &&
        'sourceFile' in (errOrOptions as Record<string, unknown>) &&
        !(errOrOptions instanceof Error)
    );
    const options = (isSingleObjectCall ? errOrOptions : optionsOrEnv) as BackendErrorSpanOptions | undefined;
    if (!options || typeof options !== 'object') {
      return null;
    }
    const err = isSingleObjectCall ? options.error : errOrOptions;
    const overrideEnv = (isSingleObjectCall ? optionsOrEnv : maybeOverrideEnv) as TelemetryEnvLike | undefined;

    if (isErrorAlreadyReported(err)) {
      return null;
    }
    if (!options.allowExpectedRejection && isExpectedBusinessOrSafetyRejection(err)) {
      return null;
    }

    const anyErr = err && typeof err === 'object' ? (err as any) : null;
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
        status: 'FAIL' as SpanStatus,
        severity: options.severity ?? (httpStatus === 429 ? 'CRITICAL' : 'ERROR'),
        component: options.component,
        sourceFile: options.sourceFile,
        errorCode: safeCode,
        environment: options.environment,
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
  waitUntilFn?: (promise: Promise<unknown>) => void,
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

export function resetPipelineTelemetryForTesting(): void {
  fallbackEmitters.clear();
  workerSelfDiagnosticTrackers.clear();
  warnedUnboundSites.clear();
}

export const resetTelemetryBindingsForTesting = resetPipelineTelemetryForTesting;
