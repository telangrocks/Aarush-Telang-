import {
  GrafanaOtlpProtocol,
  PipelineTelemetryEvent,
  SpanSeverity,
  TelemetryQueueEnvelope,
} from './contracts';
import {
  normalizeOtelSpanId,
  normalizeOtelTraceId,
  scrubSensitiveString,
} from './sanitizer';

export interface GrafanaOtlpConfig {
  endpoint?: string | null;
  instanceId?: string | null;
  apiToken?: string | null;
  environment?: string | null;
  /** Defaults to 'http/protobuf' (recommended by Grafana Cloud OTLP Gateway). */
  protocol?: GrafanaOtlpProtocol | string | null;
  /** Per-request timeout in ms (clamped to 250..10000ms, default 3000ms). */
  timeoutMs?: number;
}

export interface GrafanaDeliveryResult {
  ok: boolean;
  delivered: number;
  failed: number;
  durationMs: number;
  protocol: GrafanaOtlpProtocol;
  skipped?: boolean;
  statusCode?: number;
  retryAfterSeconds?: number;
  error?: string;
}

export interface OtlpAnyValue {
  stringValue?: string;
  intValue?: string;
  doubleValue?: number;
  boolValue?: boolean;
}

export interface OtlpKeyValue {
  key: string;
  value: OtlpAnyValue;
}

export interface OtlpLogRecord {
  timeUnixNano: string;
  observedTimeUnixNano: string;
  severityNumber: number;
  severityText: string;
  body: OtlpAnyValue;
  attributes: OtlpKeyValue[];
  traceId?: string;
  spanId?: string;
}

export interface OtlpScopeLogs {
  scope: {
    name: string;
    version: string;
  };
  logRecords: OtlpLogRecord[];
}

export interface OtlpResourceLogs {
  resource: {
    attributes: OtlpKeyValue[];
  };
  scopeLogs: OtlpScopeLogs[];
}

export interface OtlpLogsPayload {
  resourceLogs: OtlpResourceLogs[];
}

/**
 * Converts epoch milliseconds to an exact uint64 nanosecond decimal string using BigInt,
 * avoiding IEEE-754 precision loss (Date.now() * 1_000_000 exceeds Number.MAX_SAFE_INTEGER).
 */
export function msToUnixNanoString(ms: number): string {
  const safeMs = typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? Math.trunc(ms) : Date.now();
  return (BigInt(safeMs) * 1_000_000n).toString();
}

/**
 * Maps CryptoPulse SpanSeverity to standard OpenTelemetry log severity number (1..24).
 * DEBUG: 5, INFO: 9, WARN/WARNING: 13, ERROR: 17, CRITICAL: 21
 */
export function severityToOtlpSeverityNumber(severity?: SpanSeverity | string): number {
  switch (severity?.toUpperCase()) {
    case 'DEBUG':
      return 5;
    case 'INFO':
      return 9;
    case 'WARN':
    case 'WARNING':
      return 13;
    case 'ERROR':
      return 17;
    case 'CRITICAL':
    case 'FATAL':
      return 21;
    default:
      return 9;
  }
}

/**
 * Resolves the target OTLP/HTTP Logs endpoint from user/environment configuration.
 * Supports base URLs, /otlp suffix, or direct /otlp/v1/logs.
 */
export function resolveGrafanaLogsEndpoint(endpoint?: string | null): string | null {
  if (!endpoint || typeof endpoint !== 'string') return null;
  const trimmed = endpoint.trim().replace(/\/+$/, '');
  if (!trimmed) return null;

  if (trimmed.endsWith('/v1/logs')) {
    return trimmed;
  }
  if (trimmed.endsWith('/otlp')) {
    return `${trimmed}/v1/logs`;
  }
  return `${trimmed}/otlp/v1/logs`;
}

/**
 * Resolves OTLP transport encoding. Defaults to 'http/protobuf' to match Grafana Cloud
 * OpenTelemetry configuration; accepts 'http/json' for explicit JSON debugging/testing.
 */
export function resolveGrafanaOtlpProtocol(protocol?: string | null): GrafanaOtlpProtocol {
  const norm = typeof protocol === 'string' ? protocol.trim().toLowerCase() : '';
  if (norm === 'http/json' || norm === 'json' || norm === 'application/json') {
    return 'http/json';
  }
  return 'http/protobuf';
}

/**
 * Builds HTTP Authorization header for Grafana Cloud OTLP Gateway.
 * Grafana Cloud strictly requires HTTP Basic Auth: base64(instance_id:api_token).
 * Rejects missing instanceId, missing apiToken, or Bearer tokens before any HTTP request;
 * never synthesizes `Bearer <raw_token>`.
 */
export function buildGrafanaAuthHeader(
  config?: Pick<GrafanaOtlpConfig, 'instanceId' | 'apiToken'> | null
): string | null {
  if (!config) return null;
  const token = (config.apiToken || '').trim();
  const instanceId = (config.instanceId || '').trim();

  if (!token) return null;

  // Reject Bearer tokens explicitly: Grafana Cloud OTLP Gateway requires HTTP Basic Auth.
  if (token.startsWith('Bearer ')) {
    return null;
  }

  // Accept explicit pre-formatted HTTP Basic header only when non-empty.
  if (token.startsWith('Basic ')) {
    const encodedPart = token.slice('Basic '.length).trim();
    return encodedPart.length > 0 ? `Basic ${encodedPart}` : null;
  }

  // Both GRAFANA_INSTANCE_ID and GRAFANA_API_TOKEN are required for Basic auth.
  if (!instanceId) {
    return null;
  }

  const encoded =
    typeof btoa === 'function'
      ? btoa(`${instanceId}:${token}`)
      : Buffer.from(`${instanceId}:${token}`).toString('base64');
  return `Basic ${encoded}`;
}

/**
 * Validates Grafana OTLP configuration and returns an explicit, secret-free diagnostic
 * error string if incomplete, or `null` when valid and ready for outbound OTLP requests.
 */
export function getGrafanaOtlpConfigError(config?: GrafanaOtlpConfig | null): string | null {
  if (!config) {
    return 'Incomplete Grafana OTLP configuration: missing GRAFANA_OTLP_ENDPOINT, GRAFANA_INSTANCE_ID, GRAFANA_API_TOKEN';
  }

  const missing: string[] = [];
  if (!resolveGrafanaLogsEndpoint(config.endpoint)) {
    missing.push('GRAFANA_OTLP_ENDPOINT');
  }

  const token = (config.apiToken || '').trim();
  const instanceId = (config.instanceId || '').trim();

  if (!token) {
    missing.push('GRAFANA_API_TOKEN');
  } else if (token.startsWith('Bearer ')) {
    return 'Invalid Grafana OTLP authentication: Grafana Cloud OTLP requires HTTP Basic auth (GRAFANA_INSTANCE_ID + GRAFANA_API_TOKEN), not Bearer';
  } else if (token.startsWith('Basic ')) {
    if (token.slice('Basic '.length).trim().length === 0) {
      missing.push('GRAFANA_API_TOKEN');
    }
  } else if (!instanceId) {
    missing.push('GRAFANA_INSTANCE_ID');
  }

  if (missing.length > 0) {
    return `Incomplete Grafana OTLP configuration: missing ${missing.join(', ')}`;
  }

  return null;
}

export function isGrafanaOtlpConfigured(config?: GrafanaOtlpConfig | null): boolean {
  return getGrafanaOtlpConfigError(config) === null;
}

function stringAttribute(key: string, val: unknown): OtlpKeyValue | null {
  if (val === undefined || val === null) return null;
  const str = String(val).trim();
  if (!str) return null;
  return {
    key,
    value: { stringValue: scrubSensitiveString(str).slice(0, 500) },
  };
}

function intAttribute(key: string, val: unknown): OtlpKeyValue | null {
  if (typeof val !== 'number' || !Number.isInteger(val)) return null;
  return {
    key,
    value: { intValue: val.toString() },
  };
}

function doubleAttribute(key: string, val: unknown): OtlpKeyValue | null {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  return {
    key,
    value: { doubleValue: val },
  };
}

/**
 * Transforms an array of CryptoPulse PipelineTelemetryEvents into the standard
 * OpenTelemetry OTLP Logs structure, preserving all dashboard/alert resource labels,
 * event attributes, and deterministic span/batch IDs for duplicate identification.
 */
export function buildOtlpLogsPayload(
  events: PipelineTelemetryEvent[],
  config?: Pick<GrafanaOtlpConfig, 'environment'> | null,
  producer?: string,
  batchId?: string
): OtlpLogsPayload {
  const environment = (config?.environment || '').trim() || 'demo';
  const observedTimeNano = msToUnixNanoString(Date.now());
  const isAndroidProducer = producer === 'android-app';

  const resourceAttributes: OtlpKeyValue[] = [
    { key: 'service.name', value: { stringValue: isAndroidProducer ? 'cryptopulse-android' : 'cryptopulse-backend' } },
    { key: 'service.namespace', value: { stringValue: 'cryptopulse' } },
    { key: 'deployment.environment', value: { stringValue: environment } },
    { key: 'deployment.environment.name', value: { stringValue: environment } },
  ];
  if (producer) {
    resourceAttributes.push({
      key: 'cryptopulse.producer',
      value: { stringValue: scrubSensitiveString(producer).slice(0, 120) },
    });
  }

  const logRecords: OtlpLogRecord[] = events.map((ev) => {
    const emittedNano = msToUnixNanoString(ev.emittedAtMs || Date.now());
    const severityText = ev.severity || 'INFO';
    const severityNumber = severityToOtlpSeverityNumber(severityText);

    const attributes: OtlpKeyValue[] = [];

    const addStr = (k: string, v: unknown) => {
      const a = stringAttribute(k, v);
      if (a) attributes.push(a);
    };
    const addInt = (k: string, v: unknown) => {
      const a = intAttribute(k, v);
      if (a) attributes.push(a);
    };
    const addDbl = (k: string, v: unknown) => {
      const a = doubleAttribute(k, v);
      if (a) attributes.push(a);
    };

    addStr('event.type', ev.eventType);
    addStr('cryptopulse.event_id', ev.eventId);
    addInt('stage', ev.stage);
    addStr('journey', ev.journey);
    addStr('status', ev.status);
    addStr('severity', severityText);
    addStr('tier', ev.tier);
    addStr('component', ev.component);
    addStr('span.id', ev.spanId);
    addStr('otel.span_id', ev.otelSpanId);
    addStr('parent.span.id', ev.parentSpanId);
    addStr('span.group_id', ev.spanGroupId);
    addStr('batch.id', batchId);
    addInt('stage_seq', ev.stageSeq);
    addStr('environment', ev.environment);

    addStr('symbol', ev.symbol);
    addStr('timeframe', ev.timeframe);
    addStr('strategy_id', ev.strategyId);
    addStr('cycle_id', ev.cycleId);
    addStr('trace_id', ev.traceId);
    addStr('user_id', ev.userId);
    addStr('bot_id', ev.botId);
    addStr('discovery_cycle_id', ev.discoveryCycleId);
    addStr('alert_id', ev.alertId);
    addStr('approval_id', ev.approvalId);
    addInt('attempt_number', ev.attemptNumber);
    addStr('intent_id', ev.intentId);
    addStr('client_order_id', ev.clientOrderId);
    addStr('order_id', ev.orderId);
    addStr('fcm_message_id', ev.fcmMessageId);
    addStr('android_device_session_hash', ev.androidDeviceSessionHash);
    addStr('delivery_milestone', ev.deliveryMilestone);
    addStr('error_code', ev.errorCode);
    addStr('source_file', ev.sourceFile);
    addDbl('duration_ms', ev.durationMs);

    if (ev.inputSummary && typeof ev.inputSummary === 'object') {
      addStr('input_summary', JSON.stringify(ev.inputSummary));
    }
    if (ev.outputSummary && typeof ev.outputSummary === 'object') {
      addStr('output_summary', JSON.stringify(ev.outputSummary));
    }
    if (ev.metadata && typeof ev.metadata === 'object') {
      addStr('metadata', JSON.stringify(ev.metadata));
    }

    const logRecord: OtlpLogRecord = {
      timeUnixNano: emittedNano,
      observedTimeUnixNano: observedTimeNano,
      severityNumber,
      severityText,
      body: {
        stringValue: scrubSensitiveString(ev.message || `Stage ${ev.stage} ${ev.eventType} [${ev.status}]`),
      },
      attributes,
    };

    const traceId = normalizeOtelTraceId(ev.traceId);
    if (traceId) {
      logRecord.traceId = traceId;
    }
    const spanId = normalizeOtelSpanId(ev.otelSpanId) ?? normalizeOtelSpanId(ev.spanId);
    if (spanId) {
      logRecord.spanId = spanId;
    }

    return logRecord;
  });

  return {
    resourceLogs: [
      {
        resource: { attributes: resourceAttributes },
        scopeLogs: [
          {
            scope: {
              name: 'cryptopulse.monitoring.pipeline',
              version: '2.0.0',
            },
            logRecords,
          },
        ],
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Zero-dependency Cloudflare Workers-safe OTLP Protobuf Wire Encoder
// Implements opentelemetry/proto/collector/logs/v1/logs_service.proto
// (no eval / new Function; safe under Workers CSP).
// ---------------------------------------------------------------------------

const utf8Encoder = new TextEncoder();

class ProtobufWriter {
  private chunks: Uint8Array[] = [];
  private totalLength = 0;

  private pushBytes(bytes: Uint8Array): void {
    if (bytes.length === 0) return;
    this.chunks.push(bytes);
    this.totalLength += bytes.length;
  }

  public writeVarint(value: number | bigint): void {
    let v = typeof value === 'bigint' ? BigInt.asUintN(64, value) : BigInt.asUintN(64, BigInt(Math.trunc(value)));
    const out: number[] = [];
    while (v >= 0x80n) {
      out.push(Number((v & 0x7fn) | 0x80n));
      v >>= 7n;
    }
    out.push(Number(v));
    this.pushBytes(new Uint8Array(out));
  }

  public writeTag(fieldNumber: number, wireType: 0 | 1 | 2): void {
    this.writeVarint((fieldNumber << 3) | wireType);
  }

  public writeFixed64(fieldNumber: number, decimalUint64: string): void {
    let v: bigint;
    try {
      v = BigInt.asUintN(64, BigInt(decimalUint64));
    } catch {
      return;
    }
    if (v === 0n) return;
    this.writeTag(fieldNumber, 1);
    const buf = new Uint8Array(8);
    const view = new DataView(buf.buffer);
    view.setBigUint64(0, v, true);
    this.pushBytes(buf);
  }

  public writeDouble(fieldNumber: number, value: number): void {
    this.writeTag(fieldNumber, 1);
    const buf = new Uint8Array(8);
    const view = new DataView(buf.buffer);
    view.setFloat64(0, value, true);
    this.pushBytes(buf);
  }

  public writeString(fieldNumber: number, value: string): void {
    const bytes = utf8Encoder.encode(value);
    if (bytes.length === 0) return;
    this.writeTag(fieldNumber, 2);
    this.writeVarint(bytes.length);
    this.pushBytes(bytes);
  }

  public writeBytes(fieldNumber: number, bytes: Uint8Array): void {
    if (bytes.length === 0) return;
    this.writeTag(fieldNumber, 2);
    this.writeVarint(bytes.length);
    this.pushBytes(bytes);
  }

  public writeMessage(fieldNumber: number, encodedMessage: Uint8Array): void {
    this.writeTag(fieldNumber, 2);
    this.writeVarint(encodedMessage.length);
    this.pushBytes(encodedMessage);
  }

  public finish(): Uint8Array<ArrayBuffer> {
    const result = new Uint8Array(new ArrayBuffer(this.totalLength));
    let offset = 0;
    for (const chunk of this.chunks) {
      result.set(chunk, offset);
      offset += chunk.length;
    }
    return result;
  }
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim();
  if (clean.length % 2 !== 0) return new Uint8Array(0);
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    const byte = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(byte)) return new Uint8Array(0);
    out[i] = byte;
  }
  return out;
}

function encodeAnyValue(val: OtlpAnyValue): Uint8Array {
  const w = new ProtobufWriter();
  if (val.stringValue !== undefined) {
    // AnyValue.string_value = 1 (encode even if empty string)
    const bytes = utf8Encoder.encode(val.stringValue);
    w.writeTag(1, 2);
    w.writeVarint(bytes.length);
    const prefix = w.finish();
    if (bytes.length > 0) {
      const combined = new Uint8Array(prefix.length + bytes.length);
      combined.set(prefix, 0);
      combined.set(bytes, prefix.length);
      return combined;
    }
    return prefix;
  }
  if (val.boolValue !== undefined) {
    // AnyValue.bool_value = 2
    w.writeTag(2, 0);
    w.writeVarint(val.boolValue ? 1 : 0);
    return w.finish();
  }
  if (val.intValue !== undefined) {
    // AnyValue.int_value = 3 (int64)
    w.writeTag(3, 0);
    w.writeVarint(BigInt(val.intValue));
    return w.finish();
  }
  if (val.doubleValue !== undefined) {
    // AnyValue.double_value = 4 (double)
    w.writeDouble(4, val.doubleValue);
    return w.finish();
  }
  return w.finish();
}

function encodeKeyValue(kv: OtlpKeyValue): Uint8Array {
  const w = new ProtobufWriter();
  // KeyValue.key = 1
  w.writeString(1, kv.key);
  // KeyValue.value = 2
  w.writeMessage(2, encodeAnyValue(kv.value));
  return w.finish();
}

function encodeLogRecord(rec: OtlpLogRecord): Uint8Array {
  const w = new ProtobufWriter();
  // LogRecord.time_unix_nano = 1 (fixed64)
  w.writeFixed64(1, rec.timeUnixNano);
  // LogRecord.severity_number = 2 (enum / varint)
  if (rec.severityNumber > 0) {
    w.writeTag(2, 0);
    w.writeVarint(rec.severityNumber);
  }
  // LogRecord.severity_text = 3 (string)
  if (rec.severityText) {
    w.writeString(3, rec.severityText);
  }
  // LogRecord.body = 5 (AnyValue)
  if (rec.body) {
    w.writeMessage(5, encodeAnyValue(rec.body));
  }
  // LogRecord.attributes = 6 (repeated KeyValue)
  for (const attr of rec.attributes) {
    w.writeMessage(6, encodeKeyValue(attr));
  }
  // LogRecord.trace_id = 9 (bytes, 16 bytes)
  if (rec.traceId) {
    const bytes = hexToBytes(rec.traceId);
    if (bytes.length === 16) {
      w.writeBytes(9, bytes);
    }
  }
  // LogRecord.span_id = 10 (bytes, 8 bytes)
  if (rec.spanId) {
    const bytes = hexToBytes(rec.spanId);
    if (bytes.length === 8) {
      w.writeBytes(10, bytes);
    }
  }
  // LogRecord.observed_time_unix_nano = 11 (fixed64)
  w.writeFixed64(11, rec.observedTimeUnixNano);
  return w.finish();
}

function encodeScopeLogs(sl: OtlpScopeLogs): Uint8Array {
  const w = new ProtobufWriter();
  // ScopeLogs.scope = 1 (InstrumentationScope: name = 1, version = 2)
  const scopeWriter = new ProtobufWriter();
  if (sl.scope.name) scopeWriter.writeString(1, sl.scope.name);
  if (sl.scope.version) scopeWriter.writeString(2, sl.scope.version);
  w.writeMessage(1, scopeWriter.finish());

  // ScopeLogs.log_records = 2 (repeated LogRecord)
  for (const rec of sl.logRecords) {
    w.writeMessage(2, encodeLogRecord(rec));
  }
  return w.finish();
}

function encodeResourceLogs(rl: OtlpResourceLogs): Uint8Array {
  const w = new ProtobufWriter();
  // ResourceLogs.resource = 1 (Resource: attributes = 1)
  const resWriter = new ProtobufWriter();
  for (const attr of rl.resource.attributes) {
    resWriter.writeMessage(1, encodeKeyValue(attr));
  }
  w.writeMessage(1, resWriter.finish());

  // ResourceLogs.scope_logs = 2 (repeated ScopeLogs)
  for (const sl of rl.scopeLogs) {
    w.writeMessage(2, encodeScopeLogs(sl));
  }
  return w.finish();
}

/**
 * Encodes an OtlpLogsPayload into binary OTLP ExportLogsServiceRequest wire bytes
 * (Content-Type: application/x-protobuf).
 */
export function encodeOtlpLogsProtobuf(payload: OtlpLogsPayload): Uint8Array<ArrayBuffer> {
  const w = new ProtobufWriter();
  // ExportLogsServiceRequest.resource_logs = 1 (repeated ResourceLogs)
  for (const rl of payload.resourceLogs) {
    w.writeMessage(1, encodeResourceLogs(rl));
  }
  return w.finish();
}

function isSuccessStatus(status: number): boolean {
  return status === 200 || status === 202 || status === 204;
}

async function cancelResponseBody(res: Response | null | undefined): Promise<void> {
  try {
    if (res && res.body && !res.bodyUsed) {
      await res.body.cancel();
    }
  } catch {
    // Ignore stream cancellation errors across Workers/Node fetch implementations
  }
}

async function readErrorTextAndCleanup(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    await cancelResponseBody(res);
    return '';
  }
}

export function parseRetryAfterSeconds(value: string | null): number | undefined {
  if (!value) return undefined;
  const asSeconds = Number(value.trim());
  if (Number.isFinite(asSeconds) && asSeconds >= 0) {
    return Math.max(1, Math.min(300, Math.ceil(asSeconds)));
  }
  const asDate = Date.parse(value);
  if (!Number.isFinite(asDate)) return undefined;
  return Math.max(1, Math.min(300, Math.ceil((asDate - Date.now()) / 1000)));
}

/**
 * Forwards a telemetry envelope directly to Grafana Cloud OTLP Gateway using Workers-native fetch().
 *
 * Delivery semantics (explicitly documented):
 * - Single-path on normal HTTP 200/202/204 success.
 * - Best-effort at-least-once on transient error/timeout: at most 1 retry (2 total attempts).
 *   A timeout or dropped response occurring AFTER Grafana commits a batch may result in a retry
 *   or downstream fallback re-delivering the same batch. Deterministic `span.id` and `batch.id`
 *   attributes are preserved so duplicate records can be identified in Loki.
 * - Incomplete credentials are rejected BEFORE any outbound HTTP request.
 * - Non-retryable 4xx (400/401/403/415, excluding 429) are NOT retried.
 * - Unused HTTP response bodies are cancelled/consumed on success, retry, and failure paths.
 * - Strictly fail-open: never throws into caller execution paths.
 */
export async function forwardToGrafana(
  envelope: TelemetryQueueEnvelope,
  config?: GrafanaOtlpConfig | null,
  timeoutMsOverride?: number
): Promise<GrafanaDeliveryResult> {
  const startMs = Date.now();
  const protocol = resolveGrafanaOtlpProtocol(config?.protocol);
  const rawEvents = Array.isArray(envelope?.events) ? envelope.events : [];
  if (rawEvents.length === 0) {
    return { ok: true, delivered: 0, failed: 0, durationMs: 0, protocol, skipped: true };
  }

  const configError = getGrafanaOtlpConfigError(config);
  const endpoint = resolveGrafanaLogsEndpoint(config?.endpoint);
  const authHeader = buildGrafanaAuthHeader(config);

  if (configError || !endpoint || !authHeader) {
    return {
      ok: false,
      delivered: 0,
      failed: rawEvents.length,
      durationMs: Date.now() - startMs,
      protocol,
      skipped: true,
      error: configError || 'Incomplete Grafana OTLP configuration',
    };
  }

  const timeoutMs = Math.max(
    250,
    Math.min(timeoutMsOverride ?? config?.timeoutMs ?? 3000, 10_000)
  );
  const retryDelayMs = Math.min(250, timeoutMs);

  const payload = buildOtlpLogsPayload(rawEvents, config, envelope.producer, envelope.batchId);
  const contentType = protocol === 'http/protobuf' ? 'application/x-protobuf' : 'application/json';
  const body: BodyInit =
    protocol === 'http/protobuf' ? encodeOtlpLogsProtobuf(payload) : JSON.stringify(payload);

  const sendOnce = async (): Promise<Response> => {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = setTimeout(() => {
      try {
        controller?.abort();
      } catch {
        // Ignore abort errors
      }
    }, timeoutMs);
    try {
      return await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': contentType,
          Authorization: authHeader,
          'User-Agent': 'CryptoPulse-Backend/2.0',
        },
        body,
        ...(controller ? { signal: controller.signal } : {}),
      });
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    let response: Response;
    let alreadyRetried = false;
    try {
      response = await sendOnce();
    } catch {
      // Transient network error or timeout: single retry (strictly max 2 attempts total)
      alreadyRetried = true;
      await new Promise((res) => setTimeout(res, retryDelayMs));
      response = await sendOnce();
    }

    if (isSuccessStatus(response.status)) {
      await cancelResponseBody(response);
      return {
        ok: true,
        delivered: rawEvents.length,
        failed: 0,
        durationMs: Date.now() - startMs,
        protocol,
        statusCode: response.status,
      };
    }

    // Retry at most once total on 5xx or 429 only; non-retryable 4xx (400/401/403/415) return immediately
    if (!alreadyRetried && (response.status >= 500 || response.status === 429)) {
      await cancelResponseBody(response);
      await new Promise((res) => setTimeout(res, retryDelayMs));
      const retryResponse = await sendOnce();
      if (isSuccessStatus(retryResponse.status)) {
        await cancelResponseBody(retryResponse);
        return {
          ok: true,
          delivered: rawEvents.length,
          failed: 0,
          durationMs: Date.now() - startMs,
          protocol,
          statusCode: retryResponse.status,
        };
      }
      const errText = await readErrorTextAndCleanup(retryResponse);
      return {
        ok: false,
        delivered: 0,
        failed: rawEvents.length,
        durationMs: Date.now() - startMs,
        protocol,
        statusCode: retryResponse.status,
        retryAfterSeconds: parseRetryAfterSeconds(retryResponse.headers.get('Retry-After')),
        error: `Grafana OTLP HTTP ${retryResponse.status}: ${scrubSensitiveString(errText).slice(0, 200)}`,
      };
    }

    const errText = await readErrorTextAndCleanup(response);
    return {
      ok: false,
      delivered: 0,
      failed: rawEvents.length,
      durationMs: Date.now() - startMs,
      protocol,
      statusCode: response.status,
      retryAfterSeconds: parseRetryAfterSeconds(response.headers.get('Retry-After')),
      error: `Grafana OTLP HTTP ${response.status}: ${scrubSensitiveString(errText).slice(0, 200)}`,
    };
  } catch (err: any) {
    return {
      ok: false,
      delivered: 0,
      failed: rawEvents.length,
      durationMs: Date.now() - startMs,
      protocol,
      error: scrubSensitiveString(err?.message || 'Network error').slice(0, 200),
    };
  }
}
