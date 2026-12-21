import {
  GrafanaOtlpProtocol,
  HttpIngestServiceBinding,
  PipelineTelemetryEvent,
  ProducerDeliveryStats,
  TelemetryDeliveryMilestone,
  TelemetryDeliveryStatus,
  TelemetryDeliveryTarget,
  TelemetryIngestBinding,
  TelemetryQueueEnvelope,
  TelemetrySinkMode,
} from './contracts';
import {
  GrafanaOtlpConfig,
  forwardToGrafana,
  getGrafanaOtlpConfigError,
  isGrafanaOtlpConfigured,
} from './grafana-otlp';
import {
  generateSpanId,
  normalizeEnvironmentMode,
  sanitizeTelemetryEvent,
  scrubSensitiveString,
} from './sanitizer';

export interface PendingTelemetryDiagnosticSnapshot {
  readonly token: number;
  readonly version: number;
  readonly spanId: string;
  readonly firstFailureAtMs: number;
  readonly lastFailureAtMs: number;
  readonly overflowDrops: number;
  readonly tier3Sheds: number;
  readonly deadlineRequeues: number;
  readonly deliveryFailures: number;
  readonly attemptNumber: number;
  readonly lastError: string | null;
}

interface MutablePendingDiagnostic {
  spanId: string;
  firstFailureAtMs: number;
  lastFailureAtMs: number;
  overflowDrops: number;
  tier3Sheds: number;
  deadlineRequeues: number;
  deliveryFailures: number;
  retryFlushAttempts: number;
  lastError: string | null;
}

/**
 * Concurrency-safe, secret-free self-diagnostic tracker.
 *
 * Guarantees:
 * - At most ONE outstanding diagnostic summary per accumulated failure period.
 * - Stable `spanId` across all retries and repeated failed flushes until confirmed
 *   DELIVERED or STORED_FOR_FORWARDING.
 * - Single in-flight flush lease (`inFlightToken`) prevents concurrent flushes from
 *   double-sending or double-clearing the same diagnostic summary.
 * - Generation/snapshot-delta acknowledgement ensures concurrent failures recorded
 *   after a snapshot is taken are NEVER lost when the earlier snapshot succeeds.
 * - Stores only integer counters, timestamps, `spanId`, and scrubbed error text
 *   (zero secrets, headers, credentials, bindings, or user/request payloads).
 */
export class TelemetrySelfDiagnosticTracker {
  private readonly producer: string;
  private pending: MutablePendingDiagnostic | null = null;
  private version = 0;
  private tokenSeq = 0;
  private inFlightToken: number | null = null;
  private inFlightNewFailureFirstAtMs: number | null = null;

  constructor(producer: string) {
    this.producer = producer;
  }

  private ensurePending(nowMs: number, error?: string | null): MutablePendingDiagnostic {
    if (!this.pending) {
      this.pending = {
        spanId: generateSpanId('diag'),
        firstFailureAtMs: nowMs,
        lastFailureAtMs: nowMs,
        overflowDrops: 0,
        tier3Sheds: 0,
        deadlineRequeues: 0,
        deliveryFailures: 0,
        retryFlushAttempts: 0,
        lastError: null,
      };
    } else {
      this.pending.lastFailureAtMs = nowMs;
      if (this.inFlightToken !== null && this.inFlightNewFailureFirstAtMs === null) {
        this.inFlightNewFailureFirstAtMs = nowMs;
      }
    }
    if (error) {
      this.pending.lastError = scrubSensitiveString(error).slice(0, 200);
    }
    return this.pending;
  }

  public recordOverflow(isTier3Shed: boolean, count = 1, nowMs = Date.now()): void {
    if (count <= 0) return;
    const p = this.ensurePending(nowMs, isTier3Shed ? 'buffer_tier3_shed' : 'buffer_overflow_drop');
    if (isTier3Shed) {
      p.tier3Sheds += count;
    } else {
      p.overflowDrops += count;
    }
    this.version += 1;
  }

  public recordDeadlineRequeue(count: number, error = 'flush_deadline_exceeded', nowMs = Date.now()): void {
    if (count <= 0) return;
    const p = this.ensurePending(nowMs, error);
    p.deadlineRequeues += count;
    this.version += 1;
  }

  public recordDeliveryFailure(count: number, error?: string | null, nowMs = Date.now()): void {
    if (count <= 0) return;
    const p = this.ensurePending(nowMs, error || 'telemetry_delivery_failed');
    p.deliveryFailures += count;
    this.version += 1;
  }

  public peekState(): Readonly<MutablePendingDiagnostic> | null {
    return this.pending ? { ...this.pending } : null;
  }

  public getProducer(): string {
    return this.producer;
  }

  public getVersion(): number {
    return this.version;
  }

  public isInFlight(): boolean {
    return this.inFlightToken !== null;
  }

  /**
   * Atomically leases the current pending diagnostic summary for a single outgoing flush.
   * Returns `null` if nothing is pending or another concurrent flush already holds the lease.
   */
  public acquireForFlush(): PendingTelemetryDiagnosticSnapshot | null {
    if (!this.pending || this.inFlightToken !== null) {
      return null;
    }
    const token = ++this.tokenSeq;
    this.inFlightToken = token;
    this.inFlightNewFailureFirstAtMs = null;
    this.pending.retryFlushAttempts += 1;

    return {
      token,
      version: this.version,
      spanId: this.pending.spanId,
      firstFailureAtMs: this.pending.firstFailureAtMs,
      lastFailureAtMs: this.pending.lastFailureAtMs,
      overflowDrops: this.pending.overflowDrops,
      tier3Sheds: this.pending.tier3Sheds,
      deadlineRequeues: this.pending.deadlineRequeues,
      deliveryFailures: this.pending.deliveryFailures,
      attemptNumber: this.pending.retryFlushAttempts,
      lastError: this.pending.lastError,
    };
  }

  /**
   * Clears ONLY the snapshotted counts after confirmed DELIVERED or STORED_FOR_FORWARDING.
   * If concurrent requests recorded additional failures after `snapshot` was taken, those
   * remaining counts are strictly preserved under a fresh `spanId` for the next period.
   */
  public acknowledgeDelivered(snapshot: PendingTelemetryDiagnosticSnapshot, nowMs = Date.now()): void {
    if (this.inFlightToken !== snapshot.token) {
      return;
    }
    const residualFirstAtMs = this.inFlightNewFailureFirstAtMs;
    this.inFlightToken = null;
    this.inFlightNewFailureFirstAtMs = null;
    if (!this.pending) {
      return;
    }

    const remOverflow = Math.max(0, this.pending.overflowDrops - snapshot.overflowDrops);
    const remTier3 = Math.max(0, this.pending.tier3Sheds - snapshot.tier3Sheds);
    const remRequeue = Math.max(0, this.pending.deadlineRequeues - snapshot.deadlineRequeues);
    const remDelivery = Math.max(0, this.pending.deliveryFailures - snapshot.deliveryFailures);

    if (remOverflow === 0 && remTier3 === 0 && remRequeue === 0 && remDelivery === 0) {
      this.pending = null;
      this.version += 1;
      return;
    }

    // Newer concurrent failures arrived while snapshot was in flight: preserve exact remainder
    // under a fresh spanId (since snapshot.spanId has already been durably delivered/stored).
    this.pending = {
      spanId: generateSpanId('diag'),
      firstFailureAtMs: residualFirstAtMs ?? this.pending.lastFailureAtMs ?? nowMs,
      lastFailureAtMs: this.pending.lastFailureAtMs || nowMs,
      overflowDrops: remOverflow,
      tier3Sheds: remTier3,
      deadlineRequeues: remRequeue,
      deliveryFailures: remDelivery,
      retryFlushAttempts: 0,
      lastError: this.pending.lastError,
    };
    this.version += 1;
  }

  /**
   * Releases the in-flight lease after a failed or unconfirmed flush while preserving
   * the exact same `spanId` and all accumulated failure counters for retry idempotency.
   */
  public releaseFailedAttempt(
    snapshot: PendingTelemetryDiagnosticSnapshot,
    error?: string | null,
    nowMs = Date.now()
  ): void {
    if (this.inFlightToken !== snapshot.token) {
      return;
    }
    this.inFlightToken = null;
    this.inFlightNewFailureFirstAtMs = null;
    if (!this.pending) {
      return;
    }
    this.pending.lastFailureAtMs = nowMs;
    if (error) {
      this.pending.lastError = scrubSensitiveString(error).slice(0, 200);
    }
    this.version += 1;
  }

  public reset(): void {
    this.pending = null;
    this.inFlightToken = null;
    this.inFlightNewFailureFirstAtMs = null;
    this.version += 1;
  }
}

export function createEmptyProducerDeliveryStats(): ProducerDeliveryStats {
  return {
    eventsCreated: 0,
    queueSendAttempted: 0,
    queueAccepted: 0,
    queueSendFailed: 0,
    httpFallbackSucceeded: 0,
    httpFallbackFailed: 0,
    grafanaDirectAttempted: 0,
    grafanaDirectSucceeded: 0,
    grafanaDirectFailed: 0,
    tier3ShedCount: 0,
    overflowDropCount: 0,
    lastEventCreatedAtMs: null,
    lastQueueAttemptAtMs: null,
    lastQueueAcceptedAtMs: null,
    lastError: null,
  };
}

export function mergeProducerDeliveryStats(
  target: ProducerDeliveryStats,
  delta: Partial<ProducerDeliveryStats>
): void {
  target.eventsCreated += delta.eventsCreated ?? 0;
  target.queueSendAttempted += delta.queueSendAttempted ?? 0;
  target.queueAccepted += delta.queueAccepted ?? 0;
  target.queueSendFailed += delta.queueSendFailed ?? 0;
  target.httpFallbackSucceeded += delta.httpFallbackSucceeded ?? 0;
  target.httpFallbackFailed += delta.httpFallbackFailed ?? 0;
  target.grafanaDirectAttempted = (target.grafanaDirectAttempted ?? 0) + (delta.grafanaDirectAttempted ?? 0);
  target.grafanaDirectSucceeded = (target.grafanaDirectSucceeded ?? 0) + (delta.grafanaDirectSucceeded ?? 0);
  target.grafanaDirectFailed = (target.grafanaDirectFailed ?? 0) + (delta.grafanaDirectFailed ?? 0);
  target.tier3ShedCount += delta.tier3ShedCount ?? 0;
  target.overflowDropCount += delta.overflowDropCount ?? 0;
  if (
    typeof delta.lastEventCreatedAtMs === 'number' &&
    (target.lastEventCreatedAtMs === null || delta.lastEventCreatedAtMs > target.lastEventCreatedAtMs)
  ) {
    target.lastEventCreatedAtMs = delta.lastEventCreatedAtMs;
  }
  if (
    typeof delta.lastQueueAttemptAtMs === 'number' &&
    (target.lastQueueAttemptAtMs === null || delta.lastQueueAttemptAtMs > target.lastQueueAttemptAtMs)
  ) {
    target.lastQueueAttemptAtMs = delta.lastQueueAttemptAtMs;
  }
  if (
    typeof delta.lastQueueAcceptedAtMs === 'number' &&
    (target.lastQueueAcceptedAtMs === null || delta.lastQueueAcceptedAtMs > target.lastQueueAcceptedAtMs)
  ) {
    target.lastQueueAcceptedAtMs = delta.lastQueueAcceptedAtMs;
  }
  if (typeof delta.lastError === 'string' && delta.lastError.length > 0) {
    target.lastError = delta.lastError;
  }
}

async function cancelResponseBody(res: Response | null | undefined): Promise<void> {
  try {
    if (res && res.body && !res.bodyUsed) {
      await res.body.cancel();
    }
  } catch {
    // Ignore stream cancellation errors
  }
}

export interface TelemetryEmitterOptions {
  producer: TelemetryQueueEnvelope['producer'];
  queue?: TelemetryIngestBinding | null;
  httpFallback?: HttpIngestServiceBinding | null;
  httpFallbackUrl?: string;
  /** Shared secret sent as X-Internal-Ingest-Secret on queue-free service-binding ingest. */
  httpIngestSecret?: string | null;
  /** Hard upper bound for a single best-effort ingest/OTLP attempt (default 3000ms, clamped 250..10000ms). */
  httpTimeoutMs?: number;
  /** Total wall-clock budget for a multi-chunk flush (default 20000ms, clamped 250..25000ms). */
  flushDeadlineMs?: number;
  /** Direct Grafana Cloud OTLP configuration (staging/direct mode). */
  grafanaOtlp?: GrafanaOtlpConfig | null;
  /**
   * Sink routing mode:
   * - 'grafana' (default when grafanaOtlp is configured): single-path direct Grafana OTLP primary,
   *   with optional error-only fallback to MONITOR_INGEST_SERVICE.
   * - 'worker': legacy Queue / MONITOR_INGEST_SERVICE path only.
   * - 'both': deliberate dual-write to direct Grafana AND MONITOR_INGEST_SERVICE.
   */
  sinkMode?: TelemetrySinkMode;
  /**
   * When direct Grafana OTLP fails, fall back once to MONITOR_INGEST_SERVICE if bound (default: true).
   * NOTE: Delivery under timeout/error fallback is best-effort at-least-once (NOT exactly-once).
   * If Grafana accepted a batch before a timeout/lost response, retry or Monitoring Worker fallback
   * (when Monitoring Worker runs MONITORING_SINK="both") can produce duplicate log records in Loki.
   * Original `spanId` and `batchId` are preserved across retry and fallback for deduplication.
   */
  fallbackOnError?: boolean;
  /** When direct Grafana OTLP fails, fall back to TELEMETRY_QUEUE with bounded retries if bound (default: false). */
  queueFallbackOnError?: boolean;
  maxBufferSize?: number;
  maxBatchSize?: number;
  disabled?: boolean;
  /** Optional concurrency-safe self-diagnostic tracker shared across flushes for this producer/DO. */
  selfDiagnosticTracker?: TelemetrySelfDiagnosticTracker | null;
  /**
   * When true (with a `selfDiagnosticTracker`), attaches at most one idempotent
   * `TELEMETRY_SELF_DIAGNOSTIC` summary span onto Chunk 0 when prior drops/requeues/failures
   * occurred. Must remain false for strict synchronous client batches (e.g., Android Stage 9).
   */
  includeSelfDiagnostic?: boolean;
  /** Fail-open stats delta callback invoked after each flush completes (for DO aggregate stats). */
  onFlushComplete?: (delta: ProducerDeliveryStats, result: TelemetryFlushResult) => void;
}

export interface TelemetryFlushResult {
  /** Backward-compatible total events accepted by a downstream sink (deliveredEvents + storedEvents). */
  sentEvents: number;
  /** Events whose receipt was synchronously confirmed by Grafana Cloud OTLP Gateway (HTTP 200/202/204). */
  deliveredEvents: number;
  /** Events confirmed stored by Monitoring Worker / Queue for async forwarding (Grafana receipt NOT confirmed). */
  storedEvents: number;
  /** Events that failed delivery across all attempted sinks. */
  failedEvents: number;
  deliveryStatus: TelemetryDeliveryStatus;
  deliveryTarget: TelemetryDeliveryTarget;
  deliveryMilestone: TelemetryDeliveryMilestone;
  deliveryProtocol?: GrafanaOtlpProtocol;
  retryAfterSeconds?: number;
  lastError: string | null;
}

/** Queue-free Free-plan delivery mode: best-effort, bounded, NOT durable. */
export const TELEMETRY_DELIVERY_MODE = 'BEST_EFFORT_SERVICE_BINDING_WAITUNTIL' as const;

/**
 * Bounded, strictly fail-open telemetry emitter for Workers and Durable Objects.
 *
 * Guarantees:
 * 1. Never throws into caller trading paths.
 * 2. Bounded RAM buffer (drops TIER_3 first under backpressure, never grows unboundedly).
 * 3. Single-path on normal HTTP 200/202/204 Grafana success; best-effort at-least-once on
 *    error/timeout fallback with preserved `spanId` and `batchId` for duplicate identification.
 */
export class TelemetryEmitter {
  private readonly producer: TelemetryQueueEnvelope['producer'];
  private queue: TelemetryIngestBinding | null;
  private httpFallback: HttpIngestServiceBinding | null;
  private readonly httpFallbackUrl: string | null;
  private httpIngestSecret: string | null;
  private readonly httpTimeoutMs: number;
  private readonly flushDeadlineMs: number;
  private grafanaOtlp: GrafanaOtlpConfig | null;
  private sinkMode: TelemetrySinkMode | undefined;
  private fallbackOnError: boolean;
  private queueFallbackOnError: boolean;
  private readonly maxBufferSize: number;
  private readonly maxBatchSize: number;
  private readonly disabled: boolean;
  private readonly selfDiagnosticTracker: TelemetrySelfDiagnosticTracker | null;
  private readonly includeSelfDiagnostic: boolean;
  private readonly onFlushComplete: ((delta: ProducerDeliveryStats, result: TelemetryFlushResult) => void) | null;

  private buffer: PipelineTelemetryEvent[] = [];
  private seqCounter = 0;
  private activeFlushPromise: Promise<TelemetryFlushResult> | null = null;
  private waitUntilRegisteredForActiveFlush = false;
  private followUpFlushPromise: Promise<TelemetryFlushResult> | null = null;
  private followUpDeferredResolve: ((result: TelemetryFlushResult) => void) | null = null;
  private waitUntilRegisteredForFollowUp = false;
  private lastReportedStats: ProducerDeliveryStats = createEmptyProducerDeliveryStats();

  private stats: ProducerDeliveryStats = createEmptyProducerDeliveryStats();

  constructor(options: TelemetryEmitterOptions) {
    this.producer = options.producer;
    this.queue = options.queue ?? null;
    this.httpFallback = options.httpFallback ?? null;
    this.httpFallbackUrl = options.httpFallbackUrl ?? null;
    this.httpIngestSecret = options.httpIngestSecret ?? null;
    this.httpTimeoutMs = Math.max(250, Math.min(options.httpTimeoutMs ?? 3000, 10_000));
    this.flushDeadlineMs = Math.max(250, Math.min(options.flushDeadlineMs ?? 20_000, 25_000));
    this.grafanaOtlp = options.grafanaOtlp ?? null;
    this.sinkMode = options.sinkMode;
    this.fallbackOnError = options.fallbackOnError !== false;
    this.queueFallbackOnError = options.queueFallbackOnError === true;
    this.maxBufferSize = options.maxBufferSize ?? 100;
    this.maxBatchSize = options.maxBatchSize ?? 25;
    this.disabled = options.disabled === true;
    this.selfDiagnosticTracker = options.selfDiagnosticTracker ?? null;
    this.includeSelfDiagnostic = Boolean(
      this.selfDiagnosticTracker && options.includeSelfDiagnostic === true
    );
    this.onFlushComplete = typeof options.onFlushComplete === 'function' ? options.onFlushComplete : null;
  }

  public isDisabled(): boolean {
    return this.disabled;
  }

  public updateBindings(
    queue?: TelemetryIngestBinding | null,
    httpFallback?: HttpIngestServiceBinding | null,
    httpIngestSecret?: string | null,
    grafanaOtlp?: GrafanaOtlpConfig | null,
    sinkMode?: TelemetrySinkMode,
    fallbackOnError?: boolean,
    queueFallbackOnError?: boolean
  ): void {
    if (queue !== undefined) this.queue = queue;
    if (httpFallback !== undefined) this.httpFallback = httpFallback;
    if (httpIngestSecret !== undefined) this.httpIngestSecret = httpIngestSecret;
    if (grafanaOtlp !== undefined) this.grafanaOtlp = grafanaOtlp;
    if (sinkMode !== undefined) this.sinkMode = sinkMode;
    if (fallbackOnError !== undefined) this.fallbackOnError = fallbackOnError;
    if (queueFallbackOnError !== undefined) this.queueFallbackOnError = queueFallbackOnError;
  }

  public nextSeq(): number {
    this.seqCounter += 1;
    return this.seqCounter;
  }

  public emit(raw: Omit<Partial<PipelineTelemetryEvent>, 'schemaVersion'>): PipelineTelemetryEvent | null {
    if (this.disabled) return null;
    try {
      const event = sanitizeTelemetryEvent({
        ...raw,
        stageSeq: typeof raw.stageSeq === 'number' ? raw.stageSeq : this.nextSeq(),
        emittedAtMs: typeof raw.emittedAtMs === 'number' ? raw.emittedAtMs : Date.now(),
        deliveryMilestone: 'EVENT_CREATED',
      });
      if (!event) return null;

      this.stats.eventsCreated += 1;
      this.stats.lastEventCreatedAtMs = event.emittedAtMs;

      if (this.buffer.length >= this.maxBufferSize) {
        this.makeRoomFor(event);
      }

      if (this.buffer.length < this.maxBufferSize) {
        this.buffer.push(event);
      } else {
        this.stats.overflowDropCount += 1;
        this.selfDiagnosticTracker?.recordOverflow(false, 1, event.emittedAtMs);
      }

      return event;
    } catch (err: any) {
      this.stats.lastError = err?.message || 'emit_failed';
      return null;
    }
  }

  private makeRoomFor(incoming: PipelineTelemetryEvent): void {
    // 1. Shed lowest-priority TIER_3 first
    const tier3Idx = this.buffer.findIndex((e) => e.tier === 'TIER_3');
    if (tier3Idx !== -1) {
      this.buffer.splice(tier3Idx, 1);
      this.stats.tier3ShedCount += 1;
      this.selfDiagnosticTracker?.recordOverflow(true, 1, incoming.emittedAtMs);
      return;
    }

    // 2. If incoming is TIER_3 and buffer has higher priority events, shed incoming cleanly
    if (incoming.tier === 'TIER_3') {
      this.stats.tier3ShedCount += 1;
      this.selfDiagnosticTracker?.recordOverflow(true, 1, incoming.emittedAtMs);
      return;
    }

    // 3. Evict oldest TIER_2 before ever touching TIER_1
    const tier2Idx = this.buffer.findIndex((e) => e.tier === 'TIER_2');
    if (tier2Idx !== -1) {
      this.buffer.splice(tier2Idx, 1);
      this.stats.overflowDropCount += 1;
      this.selfDiagnosticTracker?.recordOverflow(false, 1, incoming.emittedAtMs);
      return;
    }

    // 4. Buffer full of TIER_1 — evict oldest event so memory stays strictly bounded
    this.buffer.shift();
    this.stats.overflowDropCount += 1;
    this.selfDiagnosticTracker?.recordOverflow(false, 1, incoming.emittedAtMs);
  }

  public getBufferSize(): number {
    return this.buffer.length;
  }

  public getBufferedEventsSnapshot(): readonly PipelineTelemetryEvent[] {
    return [...this.buffer];
  }

  public getHealthStats(): ProducerDeliveryStats {
    return { ...this.stats, lastError: this.stats.lastError };
  }

  private hasAnySinkConfigured(): boolean {
    // Explicit grafana/both modes must still run flush() when credentials are missing
    // so error fallback or explicit DELIVERY_FAILED diagnostics execute instead of silently stalling.
    if (this.sinkMode === 'grafana' || this.sinkMode === 'both') {
      return true;
    }
    if (this.sinkMode === 'worker') {
      return Boolean(this.queue || this.httpFallback);
    }
    return Boolean(this.queue || this.httpFallback || isGrafanaOtlpConfigured(this.grafanaOtlp));
  }

  private requeueUnprocessed(events: PipelineTelemetryEvent[]): void {
    if (events.length === 0) return;
    const existing = this.buffer;
    this.buffer = [];
    for (const ev of [...events, ...existing]) {
      if (this.buffer.length >= this.maxBufferSize) {
        this.makeRoomFor(ev);
      }
      if (this.buffer.length < this.maxBufferSize) {
        this.buffer.push(ev);
      } else {
        this.stats.overflowDropCount += 1;
        this.selfDiagnosticTracker?.recordOverflow(false, 1);
      }
    }
  }

  private computeStatsDeltaAndAdvance(): ProducerDeliveryStats {
    const cur = this.stats;
    const prev = this.lastReportedStats;
    const delta: ProducerDeliveryStats = {
      eventsCreated: Math.max(0, cur.eventsCreated - prev.eventsCreated),
      queueSendAttempted: Math.max(0, cur.queueSendAttempted - prev.queueSendAttempted),
      queueAccepted: Math.max(0, cur.queueAccepted - prev.queueAccepted),
      queueSendFailed: Math.max(0, cur.queueSendFailed - prev.queueSendFailed),
      httpFallbackSucceeded: Math.max(0, cur.httpFallbackSucceeded - prev.httpFallbackSucceeded),
      httpFallbackFailed: Math.max(0, cur.httpFallbackFailed - prev.httpFallbackFailed),
      grafanaDirectAttempted: Math.max(0, (cur.grafanaDirectAttempted ?? 0) - (prev.grafanaDirectAttempted ?? 0)),
      grafanaDirectSucceeded: Math.max(0, (cur.grafanaDirectSucceeded ?? 0) - (prev.grafanaDirectSucceeded ?? 0)),
      grafanaDirectFailed: Math.max(0, (cur.grafanaDirectFailed ?? 0) - (prev.grafanaDirectFailed ?? 0)),
      tier3ShedCount: Math.max(0, cur.tier3ShedCount - prev.tier3ShedCount),
      overflowDropCount: Math.max(0, cur.overflowDropCount - prev.overflowDropCount),
      lastEventCreatedAtMs: cur.lastEventCreatedAtMs,
      lastQueueAttemptAtMs: cur.lastQueueAttemptAtMs,
      lastQueueAcceptedAtMs: cur.lastQueueAcceptedAtMs,
      lastError: cur.lastError,
    };
    this.lastReportedStats = { ...cur };
    return delta;
  }

  private buildSelfDiagnosticEvent(
    snapshot: PendingTelemetryDiagnosticSnapshot,
    attemptTs: number
  ): PipelineTelemetryEvent {
    const summaryParts: string[] = [];
    if (snapshot.deliveryFailures > 0) summaryParts.push(`deliveryFailures=${snapshot.deliveryFailures}`);
    if (snapshot.overflowDrops > 0) summaryParts.push(`overflowDrops=${snapshot.overflowDrops}`);
    if (snapshot.tier3Sheds > 0) summaryParts.push(`tier3Sheds=${snapshot.tier3Sheds}`);
    if (snapshot.deadlineRequeues > 0) summaryParts.push(`deadlineRequeues=${snapshot.deadlineRequeues}`);

    return {
      schemaVersion: 2,
      spanId: snapshot.spanId,
      attemptNumber: snapshot.attemptNumber,
      journey: 'SYSTEM',
      stage: 1,
      tier: 'TIER_2',
      eventType: 'TELEMETRY_SELF_DIAGNOSTIC',
      status: 'WARN',
      severity: 'WARNING',
      environment: normalizeEnvironmentMode(this.grafanaOtlp?.environment),
      stageSeq: this.nextSeq(),
      emittedAtMs: attemptTs,
      deliveryMilestone: 'QUEUE_SEND_ATTEMPTED',
      component: 'TelemetryEmitter',
      sourceFile: 'shared/monitoring/emitter.ts',
      errorCode: 'TELEMETRY_DELIVERY_DEGRADED',
      message: `Telemetry self-diagnostic (${this.producer}): ${summaryParts.join(', ') || 'degraded'}`,
      outputSummary: {
        producer: this.producer,
        deliveryFailures: snapshot.deliveryFailures,
        overflowDrops: snapshot.overflowDrops,
        tier3Sheds: snapshot.tier3Sheds,
        deadlineRequeues: snapshot.deadlineRequeues,
        retryFlushAttempts: snapshot.attemptNumber,
        firstFailureAtMs: snapshot.firstFailureAtMs,
        lastFailureAtMs: snapshot.lastFailureAtMs,
        lastError: snapshot.lastError,
      },
      metadata: {
        internalDiagnostic: true,
        producer: this.producer,
      },
    };
  }

  private logDegradedFlushIfNeeded(
    result: TelemetryFlushResult,
    statsDelta: ProducerDeliveryStats
  ): void {
    try {
      const isDegradedStatus =
        result.deliveryStatus === 'DELIVERY_FAILED' ||
        result.deliveryStatus === 'PARTIAL_FAILURE' ||
        result.deliveryStatus === 'ACCEPTED_ASYNC';
      const hadBackpressure = statsDelta.overflowDropCount > 0 || statsDelta.tier3ShedCount > 0;
      if (!isDegradedStatus && !hadBackpressure) {
        return;
      }
      const pending = this.selfDiagnosticTracker?.peekState() ?? null;
      console.error(
        '[TELEMETRY_DELIVERY_DEGRADED]',
        JSON.stringify({
          producer: this.producer,
          deliveryStatus: result.deliveryStatus,
          deliveryTarget: result.deliveryTarget,
          deliveredEvents: result.deliveredEvents,
          storedEvents: result.storedEvents,
          failedEvents: result.failedEvents,
          overflowDrops: statsDelta.overflowDropCount,
          tier3Sheds: statsDelta.tier3ShedCount,
          diagnosticSpanId: pending?.spanId ?? null,
          pendingDeliveryFailures: pending?.deliveryFailures ?? 0,
          pendingDeadlineRequeues: pending?.deadlineRequeues ?? 0,
          lastError: result.lastError ? scrubSensitiveString(result.lastError).slice(0, 200) : null,
        })
      );
    } catch {
      // Strictly fail-open, zero recursion
    }
  }

  private hasUnreportedStatsDelta(): boolean {
    const cur = this.stats;
    const prev = this.lastReportedStats;
    return (
      cur.eventsCreated !== prev.eventsCreated ||
      cur.queueSendAttempted !== prev.queueSendAttempted ||
      cur.queueAccepted !== prev.queueAccepted ||
      cur.queueSendFailed !== prev.queueSendFailed ||
      cur.httpFallbackSucceeded !== prev.httpFallbackSucceeded ||
      cur.httpFallbackFailed !== prev.httpFallbackFailed ||
      (cur.grafanaDirectAttempted ?? 0) !== (prev.grafanaDirectAttempted ?? 0) ||
      (cur.grafanaDirectSucceeded ?? 0) !== (prev.grafanaDirectSucceeded ?? 0) ||
      (cur.grafanaDirectFailed ?? 0) !== (prev.grafanaDirectFailed ?? 0) ||
      cur.tier3ShedCount !== prev.tier3ShedCount ||
      cur.overflowDropCount !== prev.overflowDropCount ||
      cur.lastError !== prev.lastError
    );
  }

  private reportStatsDelta(result: TelemetryFlushResult): ProducerDeliveryStats {
    const delta = this.computeStatsDeltaAndAdvance();
    this.logDegradedFlushIfNeeded(result, delta);
    if (this.onFlushComplete) {
      try {
        this.onFlushComplete(delta, result);
      } catch {
        // Strictly fail-open
      }
    }
    return delta;
  }

  private runTrackedFlush(): Promise<TelemetryFlushResult> {
    const buildFallback = (err: any): TelemetryFlushResult => {
      const msg = scrubSensitiveString(err?.message || 'flush_rejected').slice(0, 200);
      this.stats.lastError = msg;
      const fallbackResult: TelemetryFlushResult = {
        sentEvents: 0,
        deliveredEvents: 0,
        storedEvents: 0,
        failedEvents: 0,
        deliveryStatus: 'DELIVERY_FAILED',
        deliveryTarget: 'none',
        deliveryMilestone: 'GRAFANA_OTLP_FAILED',
        lastError: msg,
      };
      this.reportStatsDelta(fallbackResult);
      return fallbackResult;
    };

    try {
      return this.flushWithDetails()
        .then((res) => {
          this.reportStatsDelta(res);
          return res;
        })
        .catch((err: any) => buildFallback(err));
    } catch (err: any) {
      return Promise.resolve(buildFallback(err));
    }
  }

  private registerWaitUntil(
    promise: Promise<unknown>,
    waitUntilFn?: (promise: Promise<unknown>) => void
  ): boolean {
    if (typeof waitUntilFn !== 'function') return false;
    try {
      waitUntilFn(promise);
      return true;
    } catch (err: any) {
      this.stats.lastError = err?.message || 'waitUntil_rejected';
      return false;
    }
  }

  /**
   * Starts a single active flush wave and owns the atomic state handoff to any queued
   * follow-up wave strictly BEFORE resolving the wave's public promise. This guarantees
   * no external `.then()` continuation on wave N can ever observe an idle emitter while
   * wave N+1 is queued or start a concurrent transport / duplicate `waitUntil` registration.
   */
  private startFlushWave(
    waitUntilFn?: (promise: Promise<unknown>) => void,
    existingWave?: {
      promise: Promise<TelemetryFlushResult>;
      resolve: (result: TelemetryFlushResult) => void;
      waitUntilRegistered: boolean;
    }
  ): Promise<TelemetryFlushResult> {
    let resolvePublic!: (result: TelemetryFlushResult) => void;
    const publicPromise = existingWave
      ? ((resolvePublic = existingWave.resolve), existingWave.promise)
      : new Promise<TelemetryFlushResult>((resolve) => {
          resolvePublic = resolve;
        });

    this.activeFlushPromise = publicPromise;
    this.waitUntilRegisteredForActiveFlush = existingWave?.waitUntilRegistered ?? false;

    if (!this.waitUntilRegisteredForActiveFlush && this.registerWaitUntil(publicPromise, waitUntilFn)) {
      this.waitUntilRegisteredForActiveFlush = true;
    }

    void this.runTrackedFlush().then((res) => {
      // Atomic handoff strictly before resolving wave N's publicPromise
      const queuedFollowUp = this.followUpFlushPromise;
      const queuedResolve = this.followUpDeferredResolve;
      const followUpWasRegistered = this.waitUntilRegisteredForFollowUp;

      this.followUpFlushPromise = null;
      this.followUpDeferredResolve = null;
      this.waitUntilRegisteredForFollowUp = false;

      if (queuedFollowUp && queuedResolve) {
        if (this.buffer.length > 0 && this.hasAnySinkConfigured() && !this.disabled) {
          // Promote queued follow-up directly to activeFlushPromise (preserving exact Promise identity
          // and waitUntil coverage) and synchronously drain the buffer before wave N callers wake up.
          this.startFlushWave(undefined, {
            promise: queuedFollowUp,
            resolve: queuedResolve,
            waitUntilRegistered: followUpWasRegistered,
          });
        } else {
          if (this.activeFlushPromise === publicPromise) {
            this.activeFlushPromise = null;
            this.waitUntilRegisteredForActiveFlush = false;
          }
          if (this.buffer.length > 0 && !this.hasAnySinkConfigured() && !this.disabled) {
            const noSinkResult: TelemetryFlushResult = {
              sentEvents: 0,
              deliveredEvents: 0,
              storedEvents: 0,
              failedEvents: 0,
              deliveryStatus: 'ACCEPTED_NO_SINK',
              deliveryTarget: 'none',
              deliveryMilestone: 'EVENT_CREATED',
              lastError: this.stats.lastError,
            };
            if (this.hasUnreportedStatsDelta()) {
              this.reportStatsDelta(noSinkResult);
            }
            queuedResolve(noSinkResult);
          } else {
            queuedResolve(res);
          }
        }
      } else if (this.activeFlushPromise === publicPromise) {
        this.activeFlushPromise = null;
        this.waitUntilRegisteredForActiveFlush = false;
      }

      resolvePublic(res);
    });

    return publicPromise;
  }

  /**
   * Single-flight flush coordinator:
   * - Never drains the same buffer concurrently or registers duplicate waitUntil tasks.
   * - At most ONE active flush and ONE queued follow-up drain while a flush is in flight.
   * - Handoff from active wave N to queued follow-up wave N+1 executes atomically before
   *   wave N's promise settles, preventing microtask reaction-order races.
   * - Reports stats deltas cleanly across successful, failed/rejected, and no-sink paths without double-counting.
   * - Never rejects (all errors caught internally and logged as `[TELEMETRY_DELIVERY_DEGRADED]`).
   */
  public flushSingleFlight(
    waitUntilFn?: (promise: Promise<unknown>) => void
  ): Promise<TelemetryFlushResult | null> {
    if (this.disabled) return Promise.resolve(null);

    if (this.buffer.length === 0) {
      if (this.followUpFlushPromise) {
        if (!this.waitUntilRegisteredForFollowUp && this.registerWaitUntil(this.followUpFlushPromise, waitUntilFn)) {
          this.waitUntilRegisteredForFollowUp = true;
        }
        return this.followUpFlushPromise;
      }
      if (this.activeFlushPromise) {
        if (!this.waitUntilRegisteredForActiveFlush && this.registerWaitUntil(this.activeFlushPromise, waitUntilFn)) {
          this.waitUntilRegisteredForActiveFlush = true;
        }
        return this.activeFlushPromise;
      }
      if (this.hasUnreportedStatsDelta()) {
        const emptyResult: TelemetryFlushResult = {
          sentEvents: 0,
          deliveredEvents: 0,
          storedEvents: 0,
          failedEvents: 0,
          deliveryStatus: 'ACCEPTED_NO_SINK',
          deliveryTarget: 'none',
          deliveryMilestone: 'EVENT_CREATED',
          lastError: this.stats.lastError,
        };
        this.reportStatsDelta(emptyResult);
      }
      return Promise.resolve(null);
    }

    if (!this.hasAnySinkConfigured()) {
      const noSinkResult: TelemetryFlushResult = {
        sentEvents: 0,
        deliveredEvents: 0,
        storedEvents: 0,
        failedEvents: 0,
        deliveryStatus: 'ACCEPTED_NO_SINK',
        deliveryTarget: 'none',
        deliveryMilestone: 'EVENT_CREATED',
        lastError: this.stats.lastError,
      };
      if (this.hasUnreportedStatsDelta()) {
        this.reportStatsDelta(noSinkResult);
      }
      return Promise.resolve(noSinkResult);
    }

    if (this.followUpFlushPromise) {
      if (!this.waitUntilRegisteredForFollowUp && this.registerWaitUntil(this.followUpFlushPromise, waitUntilFn)) {
        this.waitUntilRegisteredForFollowUp = true;
      }
      return this.followUpFlushPromise;
    }

    if (this.activeFlushPromise) {
      let resolveFollowUp!: (result: TelemetryFlushResult) => void;
      const followUp = new Promise<TelemetryFlushResult>((resolve) => {
        resolveFollowUp = resolve;
      });
      this.followUpFlushPromise = followUp;
      this.followUpDeferredResolve = resolveFollowUp;
      this.waitUntilRegisteredForFollowUp = this.registerWaitUntil(followUp, waitUntilFn);
      return followUp;
    }

    return this.startFlushWave(waitUntilFn);
  }

  /**
   * Synchronously schedules a single-flight asynchronous flush on waitUntil if provided,
   * guaranteeing zero blocking latency on trading hot paths and observable failure logging.
   */
  public scheduleFlush(waitUntilFn?: (promise: Promise<unknown>) => void): void {
    void this.flushSingleFlight(waitUntilFn);
  }

  /**
   * Drains buffered events in bounded chunks to the configured sink(s). Never throws.
   * Preserves exact backward-compatible `{ sentEvents, failedEvents }` return shape.
   * Use `flushWithDetails()` for full delivery status/target/milestone visibility.
   */
  public async flush(): Promise<{ sentEvents: number; failedEvents: number }> {
    const res = await this.flushWithDetails();
    return { sentEvents: res.sentEvents, failedEvents: res.failedEvents };
  }

  /**
   * Drains buffered events in bounded chunks and returns the full delivery outcome
   * distinguishing DELIVERED (synchronous Grafana receipt), STORED_FOR_FORWARDING
   * (Monitoring Worker D1 storage + async forwarding), ACCEPTED_NO_SINK, PARTIAL_FAILURE,
   * and DELIVERY_FAILED. Never throws.
   *
   * Routing policy:
   * - Direct Grafana primary ('grafana', default when grafanaOtlp is configured):
   *   Sends directly to Grafana Cloud OTLP. On synchronous 200/202/204, stops without calling
   *   MONITOR_INGEST_SERVICE. On error/timeout, optionally falls back once to MONITOR_INGEST_SERVICE
   *   (which stores to Monitoring D1 and schedules async Grafana forwarding via ctx.waitUntil;
   *   reported as STORED_FOR_FORWARDING, NOT DELIVERED, unless synchronous Grafana receipt is proven).
   * - Legacy worker ('worker' or when Grafana is unconfigured): Queue -> MONITOR_INGEST_SERVICE.
   */
  public async flushWithDetails(): Promise<TelemetryFlushResult> {
    if (this.disabled || this.buffer.length === 0) {
      return {
        sentEvents: 0,
        deliveredEvents: 0,
        storedEvents: 0,
        failedEvents: 0,
        deliveryStatus: 'ACCEPTED_NO_SINK',
        deliveryTarget: 'none',
        deliveryMilestone: 'EVENT_CREATED',
        lastError: null,
      };
    }

    // Atomic buffer drain prevents concurrent flushes from double-draining the same events.
    const drained = this.buffer.splice(0, this.buffer.length);

    const explicitGrafanaMode = this.sinkMode === 'grafana' || this.sinkMode === 'both';
    const grafanaConfigError = getGrafanaOtlpConfigError(this.grafanaOtlp);
    const hasDirectGrafana = grafanaConfigError === null;
    const effectiveMode: TelemetrySinkMode =
      this.sinkMode === 'worker'
        ? 'worker'
        : explicitGrafanaMode
          ? this.sinkMode!
          : hasDirectGrafana
            ? 'grafana'
            : 'worker';

    // Only unconfigured implicit/worker modes may return ACCEPTED_NO_SINK (e.g., production no-op).
    // Explicit grafana/both modes with missing credentials NEVER silently discard telemetry.
    if (effectiveMode === 'worker' && !this.queue && !this.httpFallback) {
      return {
        sentEvents: 0,
        deliveredEvents: 0,
        storedEvents: 0,
        failedEvents: 0,
        deliveryStatus: 'ACCEPTED_NO_SINK',
        deliveryTarget: 'none',
        deliveryMilestone: 'EVENT_CREATED',
        lastError: null,
      };
    }

    const flushDeadlineAtMs = Date.now() + this.flushDeadlineMs;

    let sentEvents = 0;
    let deliveredEvents = 0;
    let storedEvents = 0;
    let asyncAcceptedEvents = 0;
    let failedEvents = 0;
    let usedFallback = false;
    let usedQueueFallback = false;
    let attemptedGrafana = false;
    let deliveryProtocol: GrafanaOtlpProtocol | undefined;
    let retryAfterSeconds: number | undefined;
    let lastError: string | null = null;

    for (let i = 0; i < drained.length; i += this.maxBatchSize) {
      if (i > 0) {
        const remainingBudgetMs = flushDeadlineAtMs - Date.now();
        if (remainingBudgetMs < 250) {
          // Bound multi-chunk background flush to Workers execution window without silently dropping
          // unprocessed chunks: re-enqueue with original spanIds and account as failed in this flush.
          const remaining = drained.slice(i);
          this.requeueUnprocessed(remaining);
          this.selfDiagnosticTracker?.recordDeadlineRequeue(remaining.length, 'flush_deadline_exceeded');
          failedEvents += remaining.length;
          lastError = 'flush_deadline_exceeded';
          this.stats.lastError = lastError;
          break;
        }
      }

      const chunk = drained.slice(i, i + this.maxBatchSize);
      const attemptTs = Date.now();
      this.stats.lastQueueAttemptAtMs = attemptTs;
      this.stats.queueSendAttempted += chunk.length;

      const diagSnap =
        i === 0 && this.includeSelfDiagnostic && this.selfDiagnosticTracker
          ? this.selfDiagnosticTracker.acquireForFlush()
          : null;
      const chunkEvents = chunk.map((e) => ({ ...e, deliveryMilestone: 'QUEUE_SEND_ATTEMPTED' as const }));
      const envelopeEvents = diagSnap
        ? [...chunkEvents, this.buildSelfDiagnosticEvent(diagSnap, attemptTs)]
        : chunkEvents;

      // Preserve deterministic batchId & per-event spanId across retries and fallback.
      const envelope: TelemetryQueueEnvelope = {
        batchId: generateSpanId('bat'),
        producer: this.producer,
        producedAtMs: attemptTs,
        producerStats: this.getHealthStats(),
        events: envelopeEvents,
      };

      let diagSettled = false;
      const settleDiagConfirmed = () => {
        if (diagSnap && !diagSettled) {
          diagSettled = true;
          this.selfDiagnosticTracker?.acknowledgeDelivered(diagSnap);
        }
      };
      const settleDiagFailed = (errMsg: string | null) => {
        if (diagSnap && !diagSettled) {
          diagSettled = true;
          this.selfDiagnosticTracker?.releaseFailedAttempt(diagSnap, errMsg);
        }
      };

      try {
        if (effectiveMode === 'grafana' || effectiveMode === 'both') {
          attemptedGrafana = true;

          if (!hasDirectGrafana) {
            // Incomplete/missing Grafana credentials: rejected BEFORE any outbound Grafana HTTP request.
            this.stats.grafanaDirectFailed = (this.stats.grafanaDirectFailed ?? 0) + chunk.length;
            const cfgErr = grafanaConfigError || 'Incomplete Grafana OTLP configuration';
            this.stats.lastError = cfgErr;
            lastError = cfgErr;

            if ((effectiveMode === 'both' || this.fallbackOnError) && this.httpFallback) {
              const fbBudgetMs = Math.max(250, Math.min(this.httpTimeoutMs, Math.max(250, flushDeadlineAtMs - Date.now())));
              const fbRes = await this.trySendHttpFallback(envelope, fbBudgetMs);
              if (fbRes.ok) {
                this.stats.httpFallbackSucceeded += chunk.length;
                usedFallback = true;
                if (fbRes.grafanaConfirmed) {
                  this.stats.queueAccepted += chunk.length;
                  this.stats.lastQueueAcceptedAtMs = Date.now();
                  deliveredEvents += chunk.length;
                  sentEvents += chunk.length;
                  settleDiagConfirmed();
                } else if (fbRes.durableStorageConfirmed) {
                  this.stats.queueAccepted += chunk.length;
                  this.stats.lastQueueAcceptedAtMs = Date.now();
                  storedEvents += chunk.length;
                  sentEvents += chunk.length;
                  settleDiagConfirmed();
                } else {
                  asyncAcceptedEvents += chunk.length;
                  const asyncErr = `${cfgErr}; ${fbRes.error || 'fallback_storage_unconfirmed'}`;
                  lastError = asyncErr;
                  settleDiagFailed(asyncErr);
                  this.selfDiagnosticTracker?.recordDeliveryFailure(chunk.length, asyncErr);
                }
                continue;
              }
              this.stats.httpFallbackFailed += chunk.length;
              lastError = `${cfgErr}; ${fbRes.error || this.stats.lastError || 'http_fallback_failed'}`;
            }

            failedEvents += chunk.length;
            settleDiagFailed(lastError);
            this.selfDiagnosticTracker?.recordDeliveryFailure(chunk.length, lastError);
            continue;
          }

          this.stats.grafanaDirectAttempted = (this.stats.grafanaDirectAttempted ?? 0) + chunk.length;
          const configuredAttemptMs = this.grafanaOtlp?.timeoutMs ?? this.httpTimeoutMs;
          const grafanaTimeoutMs = Math.max(
            250,
            Math.min(configuredAttemptMs, Math.max(250, flushDeadlineAtMs - Date.now()))
          );

          const gRes = await forwardToGrafana(envelope, this.grafanaOtlp, grafanaTimeoutMs);
          deliveryProtocol = gRes.protocol;
          if (gRes.retryAfterSeconds !== undefined) {
            retryAfterSeconds = gRes.retryAfterSeconds;
          }

          if (gRes.ok && !gRes.skipped) {
            this.stats.grafanaDirectSucceeded = (this.stats.grafanaDirectSucceeded ?? 0) + chunk.length;
            this.stats.lastQueueAcceptedAtMs = Date.now();
            deliveredEvents += chunk.length;
            sentEvents += chunk.length;
            settleDiagConfirmed();

            if (effectiveMode === 'both' && this.httpFallback) {
              const mirrorBudgetMs = Math.max(250, Math.min(this.httpTimeoutMs, Math.max(250, flushDeadlineAtMs - Date.now())));
              const mirrorRes = await this.trySendHttpFallback(envelope, mirrorBudgetMs);
              if (mirrorRes.ok) {
                this.stats.httpFallbackSucceeded += chunk.length;
              } else {
                this.stats.httpFallbackFailed += chunk.length;
              }
            }
            continue;
          }

          // Direct Grafana OTLP failed
          this.stats.grafanaDirectFailed = (this.stats.grafanaDirectFailed ?? 0) + chunk.length;
          const gErr = gRes.error || 'grafana_otlp_failed';
          this.stats.lastError = gErr;
          lastError = gErr;

          // Durable queue fallback on Grafana error (reconciled with live production Worker)
          if (this.queueFallbackOnError && this.queue) {
            const queuedEnvelope: TelemetryQueueEnvelope = {
              ...envelope,
              events: envelope.events.map((event) => ({
                ...event,
                deliveryMilestone: 'QUEUE_ACCEPTED' as const,
              })),
            };
            const queueAccepted = await this.trySendQueueWithRetry(
              queuedEnvelope,
              flushDeadlineAtMs - Date.now()
            );
            if (queueAccepted) {
              this.stats.queueAccepted += chunk.length;
              this.stats.lastQueueAcceptedAtMs = Date.now();
              storedEvents += chunk.length;
              sentEvents += chunk.length;
              usedQueueFallback = true;
              settleDiagConfirmed();
              continue;
            }
            lastError = 'grafana_and_queue_delivery_failed';
          }

          // Error-only fallback to Monitoring Worker (at-least-once; requires confirmed durable D1 commit)
          if ((effectiveMode === 'both' || this.fallbackOnError) && this.httpFallback) {
            const fbBudgetMs = Math.max(250, Math.min(this.httpTimeoutMs, Math.max(250, flushDeadlineAtMs - Date.now())));
            const fbRes = await this.trySendHttpFallback(envelope, fbBudgetMs);
            if (fbRes.ok) {
              this.stats.httpFallbackSucceeded += chunk.length;
              usedFallback = true;
              if (fbRes.grafanaConfirmed) {
                this.stats.queueAccepted += chunk.length;
                this.stats.lastQueueAcceptedAtMs = Date.now();
                deliveredEvents += chunk.length;
                sentEvents += chunk.length;
                settleDiagConfirmed();
              } else if (fbRes.durableStorageConfirmed) {
                this.stats.queueAccepted += chunk.length;
                this.stats.lastQueueAcceptedAtMs = Date.now();
                storedEvents += chunk.length;
                sentEvents += chunk.length;
                settleDiagConfirmed();
              } else {
                asyncAcceptedEvents += chunk.length;
                const asyncErr = fbRes.error || 'fallback_storage_unconfirmed';
                lastError = asyncErr;
                settleDiagFailed(asyncErr);
                this.selfDiagnosticTracker?.recordDeliveryFailure(chunk.length, asyncErr);
              }
              continue;
            }
            this.stats.httpFallbackFailed += chunk.length;
            lastError = fbRes.error || this.stats.lastError || gErr;
          }

          failedEvents += chunk.length;
          settleDiagFailed(lastError);
          this.selfDiagnosticTracker?.recordDeliveryFailure(chunk.length, lastError);
          continue;
        }

        // Legacy worker / queue mode
        const sentViaQueue = await this.trySendQueue(envelope);
        if (sentViaQueue) {
          this.stats.queueAccepted += chunk.length;
          this.stats.lastQueueAcceptedAtMs = Date.now();
          storedEvents += chunk.length;
          sentEvents += chunk.length;
          settleDiagConfirmed();
          continue;
        }

        const fbBudgetMs = Math.max(250, Math.min(this.httpTimeoutMs, Math.max(250, flushDeadlineAtMs - Date.now())));
        const fbRes = await this.trySendHttpFallback(envelope, fbBudgetMs);
        if (fbRes.ok) {
          this.stats.httpFallbackSucceeded += chunk.length;
          if (fbRes.grafanaConfirmed) {
            this.stats.queueAccepted += chunk.length;
            this.stats.lastQueueAcceptedAtMs = Date.now();
            deliveredEvents += chunk.length;
            sentEvents += chunk.length;
            settleDiagConfirmed();
          } else if (fbRes.durableStorageConfirmed) {
            this.stats.queueAccepted += chunk.length;
            this.stats.lastQueueAcceptedAtMs = Date.now();
            storedEvents += chunk.length;
            sentEvents += chunk.length;
            settleDiagConfirmed();
          } else {
            asyncAcceptedEvents += chunk.length;
            const asyncErr = fbRes.error || 'fallback_storage_unconfirmed';
            lastError = asyncErr;
            settleDiagFailed(asyncErr);
            this.selfDiagnosticTracker?.recordDeliveryFailure(chunk.length, asyncErr);
          }
          continue;
        }

        failedEvents += chunk.length;
        if (this.queue) this.stats.queueSendFailed += chunk.length;
        if (this.httpFallback) this.stats.httpFallbackFailed += chunk.length;
        lastError = fbRes.error || this.stats.lastError;
        settleDiagFailed(lastError);
        this.selfDiagnosticTracker?.recordDeliveryFailure(chunk.length, lastError);
      } finally {
        if (diagSnap && !diagSettled) {
          this.selfDiagnosticTracker?.releaseFailedAttempt(diagSnap, lastError);
        }
      }
    }

    let deliveryStatus: TelemetryDeliveryStatus;
    let deliveryTarget: TelemetryDeliveryTarget;
    let deliveryMilestone: TelemetryDeliveryMilestone;

    if (failedEvents > 0 && (deliveredEvents > 0 || storedEvents > 0 || asyncAcceptedEvents > 0)) {
      deliveryStatus = 'PARTIAL_FAILURE';
      deliveryTarget = 'partial';
      deliveryMilestone = attemptedGrafana ? 'GRAFANA_OTLP_FAILED' : 'QUEUE_SEND_FAILED';
    } else if (failedEvents > 0) {
      deliveryStatus = 'DELIVERY_FAILED';
      deliveryTarget = 'none';
      deliveryMilestone = attemptedGrafana ? 'GRAFANA_OTLP_FAILED' : 'QUEUE_SEND_FAILED';
    } else if (deliveredEvents === drained.length && storedEvents === 0 && asyncAcceptedEvents === 0) {
      deliveryStatus = 'DELIVERED';
      deliveryTarget = usedFallback ? 'monitoring_worker_fallback' : 'grafana_direct';
      deliveryMilestone = 'GRAFANA_OTLP_DELIVERED';
    } else if (storedEvents > 0 && asyncAcceptedEvents === 0 && deliveredEvents + storedEvents === drained.length) {
      deliveryStatus = 'STORED_FOR_FORWARDING';
      deliveryTarget = usedQueueFallback
        ? 'cloudflare_queue'
        : usedFallback
          ? 'monitoring_worker_fallback'
          : 'monitoring_worker';
      deliveryMilestone = 'QUEUE_ACCEPTED';
    } else if (asyncAcceptedEvents > 0) {
      deliveryStatus = 'ACCEPTED_ASYNC';
      deliveryTarget = 'async_background';
      deliveryMilestone = attemptedGrafana ? 'GRAFANA_OTLP_FAILED' : 'EVENT_CREATED';
    } else {
      deliveryStatus = 'ACCEPTED_NO_SINK';
      deliveryTarget = 'none';
      deliveryMilestone = 'EVENT_CREATED';
    }

    return {
      sentEvents,
      deliveredEvents,
      storedEvents,
      failedEvents,
      deliveryStatus,
      deliveryTarget,
      deliveryMilestone,
      deliveryProtocol,
      retryAfterSeconds,
      lastError: lastError ? scrubSensitiveString(lastError).slice(0, 200) : null,
    };
  }

  private async trySendQueue(envelope: TelemetryQueueEnvelope): Promise<boolean> {
    if (!this.queue) return false;
    try {
      await this.queue.send(envelope);
      return true;
    } catch (err: any) {
      this.stats.lastError = err?.message || 'queue_send_failed';
      return false;
    }
  }

  private async trySendQueueWithRetry(envelope: TelemetryQueueEnvelope, budgetMs: number): Promise<boolean> {
    if (!this.queue) return false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await this.queue.send(envelope);
        return true;
      } catch {
        this.stats.queueSendFailed += envelope.events.length;
        if (attempt === 2) return false;
        const delayMs = 100 * 2 ** attempt;
        if (budgetMs - delayMs < 250) return false;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        budgetMs -= delayMs;
      }
    }
    return false;
  }

  /**
   * Sends envelope to Monitoring Worker /internal/ingest via Service Binding and verifies
   * the response body to distinguish:
   * - `grafanaConfirmed`: synchronous Grafana delivery proven (`outcome.grafanaDelivered >= events.length && !grafanaFailed`).
   * - `durableStorageConfirmed`: synchronous D1 commit proven (`ok === true`, `d1CommittedAtMs > 0`,
   *   `sinkMode !== 'grafana'`, `inserted + deduped >= events.length`, `dlqRouted === 0`).
   * - `asyncAccepted`: HTTP 2xx + `{ ok: true }` without durable D1 commit (e.g., Monitoring Worker
   *   running `MONITORING_SINK="grafana"` with `ctx.waitUntil()` only, or an outcome-free ack).
   *   Never promoted to `STORED_FOR_FORWARDING`.
   * - `ok: false`: non-2xx, invalid/empty JSON, `{ ok: false }`, or incomplete D1 persistence.
   */
  private async trySendHttpFallback(
    envelope: TelemetryQueueEnvelope,
    timeoutMsOverride?: number
  ): Promise<{
    ok: boolean;
    grafanaConfirmed: boolean;
    durableStorageConfirmed: boolean;
    asyncAccepted: boolean;
    error?: string;
  }> {
    if (!this.httpFallback || !this.httpFallbackUrl) {
      return {
        ok: false,
        grafanaConfirmed: false,
        durableStorageConfirmed: false,
        asyncAccepted: false,
      };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const effectiveTimeoutMs = Math.max(250, Math.min(timeoutMsOverride ?? this.httpTimeoutMs, 10_000));
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (this.httpIngestSecret) headers['X-Internal-Ingest-Secret'] = this.httpIngestSecret;
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          try {
            controller?.abort();
          } catch {}
          reject(new Error('http_ingest_timeout'));
        }, effectiveTimeoutMs);
      });
      const res = await Promise.race([
        this.httpFallback.fetch(this.httpFallbackUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify(envelope),
          ...(controller ? { signal: controller.signal } : {}),
        } as RequestInit),
        timeout,
      ]);
      if (!res.ok) {
        await cancelResponseBody(res);
        const err = `http_fallback_status_${res.status}`;
        this.stats.lastError = err;
        return {
          ok: false,
          grafanaConfirmed: false,
          durableStorageConfirmed: false,
          asyncAccepted: false,
          error: err,
        };
      }

      type ParsedFallbackBody = {
        ok?: unknown;
        outcome?: {
          inserted?: unknown;
          deduped?: unknown;
          dlqRouted?: unknown;
          d1CommittedAtMs?: unknown;
          sinkMode?: unknown;
          grafanaDelivered?: unknown;
          grafanaFailed?: unknown;
        };
      };
      let parsed: ParsedFallbackBody | null = null;
      try {
        parsed = (await res.json()) as ParsedFallbackBody | null;
      } catch {
        await cancelResponseBody(res);
        const err = 'http_fallback_invalid_json_response';
        this.stats.lastError = err;
        return {
          ok: false,
          grafanaConfirmed: false,
          durableStorageConfirmed: false,
          asyncAccepted: false,
          error: err,
        };
      }

      if (!parsed || parsed.ok !== true) {
        const err = 'http_fallback_not_ok';
        this.stats.lastError = err;
        return {
          ok: false,
          grafanaConfirmed: false,
          durableStorageConfirmed: false,
          asyncAccepted: false,
          error: err,
        };
      }

      const outcome = parsed.outcome && typeof parsed.outcome === 'object' ? parsed.outcome : null;
      const grafanaDelivered =
        typeof outcome?.grafanaDelivered === 'number' ? outcome.grafanaDelivered : 0;
      const grafanaFailed =
        typeof outcome?.grafanaFailed === 'number' ? outcome.grafanaFailed : 0;
      const grafanaConfirmed =
        grafanaDelivered >= envelope.events.length && grafanaFailed === 0;

      if (grafanaConfirmed) {
        return {
          ok: true,
          grafanaConfirmed: true,
          durableStorageConfirmed: false,
          asyncAccepted: false,
        };
      }

      if (!outcome) {
        const err = 'fallback_storage_unconfirmed';
        this.stats.lastError = err;
        return {
          ok: true,
          grafanaConfirmed: false,
          durableStorageConfirmed: false,
          asyncAccepted: true,
          error: err,
        };
      }

      const sinkMode = typeof outcome.sinkMode === 'string' ? outcome.sinkMode.trim().toLowerCase() : '';
      const d1CommittedAtMs =
        typeof outcome.d1CommittedAtMs === 'number' && Number.isFinite(outcome.d1CommittedAtMs)
          ? outcome.d1CommittedAtMs
          : 0;
      const inserted =
        typeof outcome.inserted === 'number' && Number.isFinite(outcome.inserted)
          ? outcome.inserted
          : -1;
      const deduped =
        typeof outcome.deduped === 'number' && Number.isFinite(outcome.deduped)
          ? outcome.deduped
          : 0;
      const dlqRouted =
        typeof outcome.dlqRouted === 'number' && Number.isFinite(outcome.dlqRouted)
          ? outcome.dlqRouted
          : 0;

      // Live Monitoring Worker with MONITORING_SINK="grafana" skips D1 (d1CommittedAtMs: 0)
      // and forwards asynchronously via ctx.waitUntil(): never report durable STORED_FOR_FORWARDING.
      if (sinkMode === 'grafana' && d1CommittedAtMs <= 0) {
        const err = 'fallback_async_only_no_durable_storage';
        this.stats.lastError = err;
        return {
          ok: true,
          grafanaConfirmed: false,
          durableStorageConfirmed: false,
          asyncAccepted: true,
          error: err,
        };
      }

      const persistedCount = inserted >= 0 ? inserted + Math.max(0, deduped) : -1;
      const durableStorageConfirmed =
        d1CommittedAtMs > 0 &&
        persistedCount >= envelope.events.length &&
        dlqRouted === 0;

      if (durableStorageConfirmed) {
        return {
          ok: true,
          grafanaConfirmed: false,
          durableStorageConfirmed: true,
          asyncAccepted: false,
        };
      }

      const err = 'fallback_durable_storage_incomplete';
      this.stats.lastError = err;
      return {
        ok: false,
        grafanaConfirmed: false,
        durableStorageConfirmed: false,
        asyncAccepted: false,
        error: err,
      };
    } catch (err: any) {
      const msg = err?.message || 'http_fallback_error';
      this.stats.lastError = msg;
      return {
        ok: false,
        grafanaConfirmed: false,
        durableStorageConfirmed: false,
        asyncAccepted: false,
        error: msg,
      };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
