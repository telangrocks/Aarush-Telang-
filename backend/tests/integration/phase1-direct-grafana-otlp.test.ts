import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import protobuf from 'protobufjs';
import {
  GrafanaOtlpConfig,
  PipelineTelemetryEvent,
  TelemetryEmitter,
  TelemetryQueueEnvelope,
  buildGrafanaAuthHeader,
  buildOtlpLogsPayload,
  encodeOtlpLogsProtobuf,
  forwardToGrafana,
  getGrafanaOtlpConfigError,
  isGrafanaOtlpConfigured,
  msToUnixNanoString,
  resolveGrafanaLogsEndpoint,
  resolveGrafanaOtlpProtocol,
  severityToOtlpSeverityNumber,
} from '../../../shared/monitoring';
import {
  bindTelemetryEnv,
  createScopedTelemetryEmitter,
  emitStageSpan,
  flushTelemetry,
  resetTelemetryBindingsForTesting,
  runWithTelemetryContext,
} from '../../src/infrastructure/monitoring/PipelineTelemetry';
import {
  handleReportClientIncident,
  resetClientTelemetryLimiterForTesting,
} from '../../src/handlers/admin-monitoring';

/**
 * Official OpenTelemetry OTLP Logs protobuf schema definition used strictly in tests
 * to decode and mathematically verify our zero-dependency Workers binary wire encoder.
 */
function buildOtlpDecoder() {
  const root = protobuf.Root.fromJSON({
    nested: {
      opentelemetry: {
        nested: {
          proto: {
            nested: {
              common: {
                nested: {
                  v1: {
                    nested: {
                      AnyValue: {
                        oneofs: {
                          value: {
                            oneof: ['string_value', 'bool_value', 'int_value', 'double_value'],
                          },
                        },
                        fields: {
                          string_value: { type: 'string', id: 1 },
                          bool_value: { type: 'bool', id: 2 },
                          int_value: { type: 'int64', id: 3 },
                          double_value: { type: 'double', id: 4 },
                        },
                      },
                      KeyValue: {
                        fields: {
                          key: { type: 'string', id: 1 },
                          value: { type: 'AnyValue', id: 2 },
                        },
                      },
                      InstrumentationScope: {
                        fields: {
                          name: { type: 'string', id: 1 },
                          version: { type: 'string', id: 2 },
                        },
                      },
                    },
                  },
                },
              },
              resource: {
                nested: {
                  v1: {
                    nested: {
                      Resource: {
                        fields: {
                          attributes: { rule: 'repeated', type: 'opentelemetry.proto.common.v1.KeyValue', id: 1 },
                        },
                      },
                    },
                  },
                },
              },
              logs: {
                nested: {
                  v1: {
                    nested: {
                      LogRecord: {
                        fields: {
                          time_unix_nano: { type: 'fixed64', id: 1 },
                          severity_number: { type: 'int32', id: 2 },
                          severity_text: { type: 'string', id: 3 },
                          body: { type: 'opentelemetry.proto.common.v1.AnyValue', id: 5 },
                          attributes: { rule: 'repeated', type: 'opentelemetry.proto.common.v1.KeyValue', id: 6 },
                          trace_id: { type: 'bytes', id: 9 },
                          span_id: { type: 'bytes', id: 10 },
                          observed_time_unix_nano: { type: 'fixed64', id: 11 },
                        },
                      },
                      ScopeLogs: {
                        fields: {
                          scope: { type: 'opentelemetry.proto.common.v1.InstrumentationScope', id: 1 },
                          log_records: { rule: 'repeated', type: 'LogRecord', id: 2 },
                        },
                      },
                      ResourceLogs: {
                        fields: {
                          resource: { type: 'opentelemetry.proto.resource.v1.Resource', id: 1 },
                          scope_logs: { rule: 'repeated', type: 'ScopeLogs', id: 2 },
                        },
                      },
                    },
                  },
                },
              },
              collector: {
                nested: {
                  logs: {
                    nested: {
                      v1: {
                        nested: {
                          ExportLogsServiceRequest: {
                            fields: {
                              resource_logs: {
                                rule: 'repeated',
                                type: 'opentelemetry.proto.logs.v1.ResourceLogs',
                                id: 1,
                              },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  });
  return root.lookupType('opentelemetry.proto.collector.logs.v1.ExportLogsServiceRequest');
}

function makeMockEvent(overrides: Partial<PipelineTelemetryEvent> = {}): PipelineTelemetryEvent {
  return {
    schemaVersion: 2,
    spanId: '1234567890abcdef',
    traceId: '1234567890abcdef1234567890abcdef',
    journey: 'JOURNEY_B_AUTONOMOUS',
    stage: 7,
    tier: 'TIER_1',
    eventType: 'ORDER_SUBMITTED',
    status: 'PASS',
    severity: 'INFO',
    environment: 'demo',
    stageSeq: 1,
    emittedAtMs: 1795050769635,
    durationMs: 142.5,
    deliveryMilestone: 'EVENT_CREATED',
    symbol: 'BTC/USDT',
    timeframe: '15m',
    strategyId: 'ScalperV2',
    component: 'ExecutionEngine',
    message: 'Order submitted to Bybit demo',
    orderId: 'ord_stage7_001',
    clientOrderId: 'cp_stage7_001',
    userId: 'usr_demo_001',
    botId: 'bot_usr_demo',
    cycleId: 'CYC-1795050769635',
    ...overrides,
  };
}

describe('Phase 1 — Direct Staging Backend to Grafana Cloud OTLP', () => {
  const originalFetch = globalThis.fetch;
  const baseGrafanaConfig: GrafanaOtlpConfig = {
    endpoint: 'https://otlp-gateway-prod-ap-south-1.grafana.net/otlp',
    instanceId: '1929486',
    apiToken: 'glc_test_token_redacted',
    environment: 'demo',
    protocol: 'http/protobuf',
  };

  beforeEach(() => {
    resetTelemetryBindingsForTesting();
    resetClientTelemetryLimiterForTesting();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  describe('1. Shared OTLP Config, Precision Timestamps & Protocol Wire Encoding', () => {
    it('resolves endpoint formats, protocol defaults, Basic auth, and exact BigInt nanosecond timestamps', () => {
      expect(resolveGrafanaLogsEndpoint('https://otlp-gateway-prod-ap-south-1.grafana.net/otlp')).toBe(
        'https://otlp-gateway-prod-ap-south-1.grafana.net/otlp/v1/logs'
      );
      expect(resolveGrafanaLogsEndpoint('https://otlp-gateway-prod-ap-south-1.grafana.net/otlp/')).toBe(
        'https://otlp-gateway-prod-ap-south-1.grafana.net/otlp/v1/logs'
      );
      expect(resolveGrafanaLogsEndpoint('https://otlp-gateway-prod-ap-south-1.grafana.net/otlp/v1/logs')).toBe(
        'https://otlp-gateway-prod-ap-south-1.grafana.net/otlp/v1/logs'
      );
      expect(resolveGrafanaLogsEndpoint('')).toBeNull();

      expect(resolveGrafanaOtlpProtocol(undefined)).toBe('http/protobuf');
      expect(resolveGrafanaOtlpProtocol('http/protobuf')).toBe('http/protobuf');
      expect(resolveGrafanaOtlpProtocol('http/json')).toBe('http/json');

      const auth = buildGrafanaAuthHeader({ instanceId: '1929486', apiToken: 'tok_abc' });
      expect(auth).toBe(`Basic ${Buffer.from('1929486:tok_abc').toString('base64')}`);

      expect(severityToOtlpSeverityNumber('INFO')).toBe(9);
      expect(severityToOtlpSeverityNumber('WARNING')).toBe(13);
      expect(severityToOtlpSeverityNumber('ERROR')).toBe(17);
      expect(severityToOtlpSeverityNumber('CRITICAL')).toBe(21);

      // Exact BigInt nanoseconds: avoids IEEE-754 precision loss past Number.MAX_SAFE_INTEGER
      expect(msToUnixNanoString(1795050769635)).toBe('1795050769635000000');
      expect(msToUnixNanoString(1795050769637)).toBe('1795050769637000000');
    });

    it('encodes valid binary OTLP ExportLogsServiceRequest decoded identically by protobufjs', () => {
      const ExportLogsServiceRequest = buildOtlpDecoder();
      const ev = makeMockEvent({
        message: 'Order submitted with Bearer secret_token_1234567890abcdef',
      });
      const payload = buildOtlpLogsPayload([ev], baseGrafanaConfig, 'trading-bot-do', 'bat_proto_001');
      const wireBytes = encodeOtlpLogsProtobuf(payload);

      expect(wireBytes).toBeInstanceOf(Uint8Array);
      expect(wireBytes.length).toBeGreaterThan(100);

      const decoded = ExportLogsServiceRequest.decode(wireBytes);
      const obj = ExportLogsServiceRequest.toObject(decoded, { longs: String, bytes: Buffer }) as any;

      expect(obj.resource_logs).toHaveLength(1);
      const resAttrs = new Map<string, any>(
        obj.resource_logs[0].resource.attributes.map((a: any) => [a.key, a.value])
      );
      expect(resAttrs.get('service.name')?.string_value).toBe('cryptopulse-backend');
      expect(resAttrs.get('service.namespace')?.string_value).toBe('cryptopulse');
      expect(resAttrs.get('deployment.environment')?.string_value).toBe('demo');
      expect(resAttrs.get('deployment.environment.name')?.string_value).toBe('demo');
      expect(resAttrs.get('cryptopulse.producer')?.string_value).toBe('trading-bot-do');

      const scopeLogs = obj.resource_logs[0].scope_logs[0];
      expect(scopeLogs.scope.name).toBe('cryptopulse.monitoring.pipeline');
      expect(scopeLogs.scope.version).toBe('2.0.0');
      expect(scopeLogs.log_records).toHaveLength(1);

      const rec = scopeLogs.log_records[0];
      expect(rec.time_unix_nano).toBe('1795050769635000000');
      expect(rec.severity_number).toBe(9);
      expect(rec.severity_text).toBe('INFO');
      expect(rec.body.string_value).not.toContain('secret_token_1234567890abcdef');
      expect(rec.body.string_value).toContain('[REDACTED]');
      expect(Buffer.from(rec.trace_id).toString('hex')).toBe('1234567890abcdef1234567890abcdef');
      expect(Buffer.from(rec.span_id).toString('hex')).toBe('1234567890abcdef');

      const logAttrs = new Map<string, any>(rec.attributes.map((a: any) => [a.key, a.value]));
      expect(logAttrs.get('event.type')?.string_value).toBe('ORDER_SUBMITTED');
      expect(logAttrs.get('stage')?.int_value).toBe('7');
      expect(logAttrs.get('journey')?.string_value).toBe('JOURNEY_B_AUTONOMOUS');
      expect(logAttrs.get('status')?.string_value).toBe('PASS');
      expect(logAttrs.get('severity')?.string_value).toBe('INFO');
      expect(logAttrs.get('component')?.string_value).toBe('ExecutionEngine');
      expect(logAttrs.get('span.id')?.string_value).toBe('1234567890abcdef');
      expect(logAttrs.get('batch.id')?.string_value).toBe('bat_proto_001');
      expect(logAttrs.get('duration_ms')?.double_value).toBe(142.5);
    });

    it('supports both http/protobuf (default) and http/json with HTTP 200, 202, and 204 acceptance', async () => {
      const envelope: TelemetryQueueEnvelope = {
        batchId: 'bat_proto_http',
        producer: 'crypto-pulse-backend',
        producedAtMs: 1795050769635,
        events: [makeMockEvent()],
      };

      // 1. Default http/protobuf with HTTP 204
      const protoFetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
      globalThis.fetch = protoFetch as any;
      const protoRes = await forwardToGrafana(envelope, baseGrafanaConfig);
      expect(protoRes.ok).toBe(true);
      expect(protoRes.statusCode).toBe(204);
      expect(protoRes.protocol).toBe('http/protobuf');
      expect(protoRes.delivered).toBe(1);
      const [protoUrl, protoInit] = protoFetch.mock.calls[0];
      expect(protoUrl).toBe('https://otlp-gateway-prod-ap-south-1.grafana.net/otlp/v1/logs');
      expect(protoInit.headers['Content-Type']).toBe('application/x-protobuf');
      expect(protoInit.body).toBeInstanceOf(Uint8Array);

      // 2. Explicit http/json with HTTP 200 and 202
      for (const status of [200, 202, 204]) {
        const jsonFetch = vi
          .fn()
          .mockResolvedValue(new Response(status === 204 ? null : '{}', { status }));
        globalThis.fetch = jsonFetch as any;
        const jsonRes = await forwardToGrafana(envelope, {
          ...baseGrafanaConfig,
          protocol: 'http/json',
        });
        expect(jsonRes.ok).toBe(true);
        expect(jsonRes.statusCode).toBe(status);
        expect(jsonRes.protocol).toBe('http/json');
        const [, jsonInit] = jsonFetch.mock.calls[0];
        expect(jsonInit.headers['Content-Type']).toBe('application/json');
        const parsed = JSON.parse(jsonInit.body as string);
        expect(parsed.resourceLogs[0].scopeLogs[0].logRecords[0].timeUnixNano).toBe('1795050769635000000');
      }
    });

    it('retries once on 5xx/429/network error, does NOT retry non-retryable 4xx, and stays fail-open', async () => {
      const envelope: TelemetryQueueEnvelope = {
        batchId: 'bat_retry_policy',
        producer: 'crypto-pulse-backend',
        producedAtMs: Date.now(),
        events: [makeMockEvent()],
      };

      // 500 -> single retry -> 204 success
      const fetch500 = vi
        .fn()
        .mockResolvedValueOnce(new Response('Server Error', { status: 500 }))
        .mockResolvedValueOnce(new Response(null, { status: 204 }));
      globalThis.fetch = fetch500 as any;
      const res500 = await forwardToGrafana(envelope, baseGrafanaConfig);
      expect(res500.ok).toBe(true);
      expect(fetch500).toHaveBeenCalledTimes(2);

      // 429 -> single retry -> 200 success
      const fetch429 = vi
        .fn()
        .mockResolvedValueOnce(new Response('Rate limited', { status: 429 }))
        .mockResolvedValueOnce(new Response('{}', { status: 200 }));
      globalThis.fetch = fetch429 as any;
      const res429 = await forwardToGrafana(envelope, baseGrafanaConfig);
      expect(res429.ok).toBe(true);
      expect(fetch429).toHaveBeenCalledTimes(2);

      // Non-retryable 401/403/400/415 -> strictly 1 call, NO retry
      for (const status of [400, 401, 403, 415]) {
        const fetch4xx = vi.fn().mockResolvedValue(new Response('Client error', { status }));
        globalThis.fetch = fetch4xx as any;
        const res4xx = await forwardToGrafana(envelope, baseGrafanaConfig);
        expect(res4xx.ok).toBe(false);
        expect(res4xx.statusCode).toBe(status);
        expect(fetch4xx).toHaveBeenCalledTimes(1);
      }

      // Network failure -> retried once, never throws
      const fetchErr = vi.fn().mockRejectedValue(new Error('DNS lookup failed'));
      globalThis.fetch = fetchErr as any;
      const resErr = await forwardToGrafana(envelope, baseGrafanaConfig);
      expect(resErr.ok).toBe(false);
      expect(resErr.failed).toBe(1);
      expect(fetchErr).toHaveBeenCalledTimes(2);

      // Network failure followed by 503 -> capped at 1 retry total (strictly 2 attempts)
      const fetchNetThen503 = vi
        .fn()
        .mockRejectedValueOnce(new Error('Connection reset'))
        .mockResolvedValueOnce(new Response('Service Unavailable', { status: 503 }));
      globalThis.fetch = fetchNetThen503 as any;
      const resNetThen503 = await forwardToGrafana(envelope, baseGrafanaConfig);
      expect(resNetThen503.ok).toBe(false);
      expect(resNetThen503.statusCode).toBe(503);
      expect(fetchNetThen503).toHaveBeenCalledTimes(2);
    });
  });

  describe('2. Single-Path Direct Delivery & Honest Async Fallback Semantics', () => {
    it('normal success sends directly to Grafana ONLY (0 calls to MONITOR_INGEST_SERVICE)', async () => {
      const grafanaFetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
      globalThis.fetch = grafanaFetch as any;

      const workerFetch = vi.fn();
      const emitter = new TelemetryEmitter({
        producer: 'trading-bot-do',
        grafanaOtlp: baseGrafanaConfig,
        sinkMode: 'grafana',
        fallbackOnError: true,
        httpFallback: { fetch: workerFetch },
        httpIngestSecret: 'test-secret',
      });

      emitter.emit({
        spanId: 'spn_direct_only_1',
        journey: 'JOURNEY_B_AUTONOMOUS',
        stage: 7,
        tier: 'TIER_1',
        eventType: 'ORDER_SUBMITTED',
        status: 'PASS',
        severity: 'INFO',
        environment: 'demo',
        component: 'ExecutionEngine',
        message: 'Direct Grafana event',
      });

      const res = await emitter.flushWithDetails();
      expect(grafanaFetch).toHaveBeenCalledTimes(1);
      expect(workerFetch).not.toHaveBeenCalled();
      expect(res.deliveryStatus).toBe('DELIVERED');
      expect(res.deliveryTarget).toBe('grafana_direct');
      expect(res.deliveryMilestone).toBe('GRAFANA_OTLP_DELIVERED');
      expect(res.deliveredEvents).toBe(1);
      expect(res.storedEvents).toBe(0);
      expect(res.failedEvents).toBe(0);
    });

    it('preserves identical spanId and batchId across direct failure and Monitoring Worker fallback, reporting STORED_FOR_FORWARDING (not DELIVERED)', async () => {
      const ExportLogsServiceRequest = buildOtlpDecoder();
      const capturedProtoBodies: Uint8Array[] = [];
      const grafanaFetch = vi.fn().mockImplementation(async (_url, init) => {
        capturedProtoBodies.push(init.body as Uint8Array);
        return new Response('Gateway Timeout', { status: 504 });
      });
      globalThis.fetch = grafanaFetch as any;

      const capturedFallbackEnvelopes: TelemetryQueueEnvelope[] = [];
      // Simulates live Cloudflare Monitoring Worker: commits to D1, schedules Grafana via ctx.waitUntil()
      // so outcome.grafanaDelivered is absent in HTTP 200 response.
      const workerFetch = vi.fn().mockImplementation(async (_url, init) => {
        capturedFallbackEnvelopes.push(JSON.parse(init.body as string));
        return new Response(
          JSON.stringify({
            ok: true,
            outcome: {
              batchId: 'ignored',
              received: 1,
              inserted: 1,
              deduped: 0,
              dlqRouted: 0,
              consumerProcessedAtMs: Date.now(),
              d1CommittedAtMs: Date.now(),
              sinkMode: 'both',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      });

      const emitter = new TelemetryEmitter({
        producer: 'trading-bot-do',
        grafanaOtlp: baseGrafanaConfig,
        sinkMode: 'grafana',
        fallbackOnError: true,
        httpFallbackUrl: 'https://monitoring.internal/internal/ingest',
        httpFallback: { fetch: workerFetch },
        httpIngestSecret: 'test-secret',
      });

      emitter.emit({
        spanId: 'spn_fallback_id_01',
        journey: 'JOURNEY_B_AUTONOMOUS',
        stage: 7,
        tier: 'TIER_1',
        eventType: 'ORDER_SUBMITTED',
        status: 'PASS',
        severity: 'INFO',
        environment: 'demo',
        component: 'ExecutionEngine',
        message: 'Timeout fallback test',
      });

      const res = await emitter.flushWithDetails();
      expect(grafanaFetch).toHaveBeenCalledTimes(2); // initial + 1 retry on 504
      expect(workerFetch).toHaveBeenCalledTimes(1);

      // Verify exact spanId and batchId preserved across direct OTLP attempt, retry, and fallback envelope
      const decodedAttempt1 = ExportLogsServiceRequest.toObject(
        ExportLogsServiceRequest.decode(capturedProtoBodies[0])
      ) as any;
      const attrs1 = new Map<string, any>(
        decodedAttempt1.resource_logs[0].scope_logs[0].log_records[0].attributes.map((a: any) => [a.key, a.value])
      );
      const fallbackEnv = capturedFallbackEnvelopes[0];
      expect(attrs1.get('span.id')?.string_value).toBe('spn_fallback_id_01');
      expect(fallbackEnv.events[0].spanId).toBe('spn_fallback_id_01');
      expect(attrs1.get('batch.id')?.string_value).toBe(fallbackEnv.batchId);

      // CRITICAL CONTRACT: Monitoring Worker only confirmed D1 storage (Grafana is async waitUntil)
      expect(res.deliveryStatus).toBe('STORED_FOR_FORWARDING');
      expect(res.deliveryTarget).toBe('monitoring_worker_fallback');
      expect(res.deliveryMilestone).toBe('QUEUE_ACCEPTED');
      expect(res.deliveredEvents).toBe(0);
      expect(res.storedEvents).toBe(1);
      expect(res.failedEvents).toBe(0);
    });

    it('does not call Monitoring Worker when fallbackOnError=false and reports DELIVERY_FAILED', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(new Response('Unauthorized', { status: 401 })) as any;
      const workerFetch = vi.fn();

      const emitter = new TelemetryEmitter({
        producer: 'crypto-pulse-backend',
        grafanaOtlp: baseGrafanaConfig,
        sinkMode: 'grafana',
        fallbackOnError: false,
        httpFallback: { fetch: workerFetch },
      });

      emitter.emit({
        spanId: 'spn_no_fallback_01',
        journey: 'SYSTEM',
        stage: 1,
        tier: 'TIER_2',
        eventType: 'BYBIT_HTTP_OK',
        status: 'PASS',
        severity: 'INFO',
        environment: 'demo',
        component: 'BybitAdapter',
        message: 'No fallback check',
      });

      const res = await emitter.flushWithDetails();
      expect(workerFetch).not.toHaveBeenCalled();
      expect(res.deliveryStatus).toBe('DELIVERY_FAILED');
      expect(res.deliveryMilestone).toBe('GRAFANA_OTLP_FAILED');
      expect(res.deliveryTarget).toBe('none');
      expect(res.deliveredEvents).toBe(0);
      expect(res.storedEvents).toBe(0);
      expect(res.failedEvents).toBe(1);
    });
  });

  describe('3. Backend Stages 1–8 Direct Grafana Delivery & Production No-Op Isolation', () => {
    it('delivers backend Stages 1–8 directly to Grafana via PipelineTelemetry with 0 Monitoring Worker calls', async () => {
      const ExportLogsServiceRequest = buildOtlpDecoder();
      const wirePayloads: Uint8Array[] = [];
      globalThis.fetch = vi.fn().mockImplementation(async (_url, init) => {
        wirePayloads.push(init.body as Uint8Array);
        return new Response(null, { status: 204 });
      }) as any;

      const workerFetch = vi.fn();
      const stagingEnv = {
        ENVIRONMENT: 'demo',
        GRAFANA_OTLP_ENDPOINT: baseGrafanaConfig.endpoint,
        GRAFANA_INSTANCE_ID: baseGrafanaConfig.instanceId,
        GRAFANA_API_TOKEN: baseGrafanaConfig.apiToken,
        GRAFANA_OTLP_PROTOCOL: 'http/protobuf',
        TELEMETRY_SINK_MODE: 'grafana',
        TELEMETRY_FALLBACK_ON_ERROR: 'true',
        MONITOR_INGEST_SERVICE: { fetch: workerFetch },
        INTERNAL_INGEST_SECRET: 'staging-secret',
      };

      const emitter = createScopedTelemetryEmitter('trading-bot-do', stagingEnv);
      const pending: Promise<unknown>[] = [];

      runWithTelemetryContext({ environment: 'demo', emitter, userId: 'usr_stage_test' }, () => {
        for (const stage of [1, 2, 3, 4, 5, 6, 7, 8] as const) {
          emitStageSpan({
            spanId: `spn_stage_${stage}`,
            journey: stage <= 2 ? 'JOURNEY_A_DISCOVERY' : 'JOURNEY_B_AUTONOMOUS',
            stage,
            eventType: `STAGE_${stage}_TEST_EVENT`,
            status: 'PASS',
            severity: 'INFO',
            component: 'PipelineTest',
            message: `Stage ${stage} direct Grafana test`,
          });
        }
        flushTelemetry((p) => pending.push(p), emitter);
      });

      await Promise.all(pending);

      expect(workerFetch).not.toHaveBeenCalled();
      expect(wirePayloads).toHaveLength(1);

      const decoded = ExportLogsServiceRequest.toObject(
        ExportLogsServiceRequest.decode(wirePayloads[0])
      ) as any;
      const records = decoded.resource_logs[0].scope_logs[0].log_records;
      expect(records).toHaveLength(8);
      const stages = records.map((r: any) => {
        const attr = r.attributes.find((a: any) => a.key === 'stage');
        return Number(attr?.value?.int_value);
      });
      expect(stages).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    });

    it('makes zero outbound Grafana calls when GRAFANA_OTLP_ENDPOINT is unset (production safety)', async () => {
      const fetchSpy = vi.fn();
      globalThis.fetch = fetchSpy as any;

      const prodEnv = {
        ENVIRONMENT: 'production',
        MONITOR_INGEST_SERVICE: undefined,
        TELEMETRY_QUEUE: undefined,
      };
      const emitter = createScopedTelemetryEmitter('crypto-pulse-backend', prodEnv);
      emitter.emit({
        spanId: 'spn_prod_noop',
        journey: 'SYSTEM',
        stage: 1,
        tier: 'TIER_2',
        eventType: 'HEALTH_CHECK',
        status: 'PASS',
        severity: 'INFO',
        environment: 'realnet',
        component: 'Backend',
        message: 'Production no-op check',
      });

      const res = await emitter.flushWithDetails();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(res.deliveryStatus).toBe('ACCEPTED_NO_SINK');
      expect(res.deliveredEvents).toBe(0);
      expect(res.storedEvents).toBe(0);
      expect(res.failedEvents).toBe(0);
    });
  });

  describe('4. Android Stage 9 (/api/client/telemetry) Backward-Compatible & Honest Delivery Contract', () => {
    function buildStage9App() {
      const app = new Hono<any>();
      app.post(
        '/api/client/telemetry',
        async (c, next) => {
          c.set('jwtPayload', {
            sub: 'usr_android_stage9',
            androidDeviceSessionHash: 'dev_hash_stage9_001',
          });
          await next();
        },
        handleReportClientIncident
      );
      return app;
    }

    function makeStage9Request(events: Record<string, unknown>[]) {
      return new Request('https://staging.api.test/api/client/telemetry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ events }),
      });
    }

    it('reports DELIVERED (delivered: true, storedInFallback: false) when direct Grafana synchronously returns 204', async () => {
      const ExportLogsServiceRequest = buildOtlpDecoder();
      let sentBody: Uint8Array | null = null;
      globalThis.fetch = vi.fn().mockImplementation(async (_url, init) => {
        sentBody = init.body as Uint8Array;
        return new Response(null, { status: 204 });
      }) as any;

      const workerFetch = vi.fn();
      const env = {
        ENVIRONMENT: 'demo',
        GRAFANA_OTLP_ENDPOINT: baseGrafanaConfig.endpoint,
        GRAFANA_INSTANCE_ID: baseGrafanaConfig.instanceId,
        GRAFANA_API_TOKEN: baseGrafanaConfig.apiToken,
        GRAFANA_OTLP_PROTOCOL: 'http/protobuf',
        TELEMETRY_SINK_MODE: 'grafana',
        TELEMETRY_FALLBACK_ON_ERROR: 'true',
        MONITOR_INGEST_SERVICE: { fetch: workerFetch },
      };

      const app = buildStage9App();
      const res = await app.fetch(
        makeStage9Request([
          {
            schemaVersion: 2,
            spanId: 'spn_android_delivered_1',
            stage: 9,
            eventType: 'ANDROID_POPUP_RENDERED',
            component: 'AndroidStage9Observer',
            status: 'PASS',
            symbol: 'ETH/USDT',
            message: 'Popup rendered on staging Android device',
          },
        ]),
        env
      );

      expect(res.status).toBe(202);
      const json = (await res.json()) as any;
      expect(json.success).toBe(true);
      expect(json.accepted).toBe(1);
      expect(json.ids).toEqual(['spn_android_delivered_1']);
      expect(json.delivered).toBe(true);
      expect(json.storedInFallback).toBe(false);
      expect(json.deliveryStatus).toBe('DELIVERED');
      expect(json.deliveryMilestone).toBe('GRAFANA_OTLP_DELIVERED');
      expect(json.deliveryTarget).toBe('grafana_direct');
      expect(json.deliveryProtocol).toBe('http/protobuf');
      expect(json.deliveredCount).toBe(1);
      expect(json.storedCount).toBe(0);
      expect(json.failedCount).toBe(0);
      expect(workerFetch).not.toHaveBeenCalled();

      // Verify Android producer and Stage 9 attributes inside binary OTLP payload
      expect(sentBody).not.toBeNull();
      const decoded = ExportLogsServiceRequest.toObject(
        ExportLogsServiceRequest.decode(sentBody!),
        { longs: String, bytes: Buffer }
      ) as any;
      const resAttrs = new Map<string, any>(
        decoded.resource_logs[0].resource.attributes.map((a: any) => [a.key, a.value])
      );
      expect(resAttrs.get('service.name')?.string_value).toBe('cryptopulse-android');
      expect(resAttrs.get('cryptopulse.producer')?.string_value).toBe('android-app');
      const recAttrs = new Map<string, any>(
        decoded.resource_logs[0].scope_logs[0].log_records[0].attributes.map((a: any) => [a.key, a.value])
      );
      expect(recAttrs.get('stage')?.int_value).toBe('9');
      expect(recAttrs.get('event.type')?.string_value).toBe('ANDROID_POPUP_RENDERED');
      expect(recAttrs.get('user_id')?.string_value).toBe('usr_android_stage9');
    });

    it('reports STORED_FOR_FORWARDING (delivered: false, storedInFallback: true) when direct Grafana fails and Monitoring Worker stores for async waitUntil forwarding', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(new Response('Service Unavailable', { status: 503 })) as any;
      const workerFetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            ok: true,
            outcome: {
              received: 1,
              inserted: 1,
              deduped: 0,
              dlqRouted: 0,
              d1CommittedAtMs: Date.now(),
              sinkMode: 'both',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );

      const env = {
        ENVIRONMENT: 'demo',
        STAGING_ISOLATION_MODE: 'demo',
        GRAFANA_OTLP_ENDPOINT: baseGrafanaConfig.endpoint,
        GRAFANA_INSTANCE_ID: baseGrafanaConfig.instanceId,
        GRAFANA_API_TOKEN: baseGrafanaConfig.apiToken,
        TELEMETRY_SINK_MODE: 'grafana',
        TELEMETRY_FALLBACK_ON_ERROR: 'true',
        MONITOR_INGEST_SERVICE: { fetch: workerFetch },
      };

      const app = buildStage9App();
      const res = await app.fetch(
        makeStage9Request([
          {
            schemaVersion: 2,
            spanId: 'spn_android_fallback_1',
            stage: 9,
            eventType: 'ANDROID_ALERT_VALIDATED',
            component: 'AndroidStage9Observer',
            status: 'PASS',
            message: 'Alert validated',
          },
        ]),
        env
      );

      expect(res.status).toBe(202);
      const json = (await res.json()) as any;
      expect(json.success).toBe(true);
      expect(json.accepted).toBe(1);
      expect(json.ids).toEqual(['spn_android_fallback_1']);
      expect(json.delivered).toBe(false);
      expect(json.storedInFallback).toBe(true);
      expect(json.deliveryStatus).toBe('STORED_FOR_FORWARDING');
      expect(json.deliveryMilestone).toBe('QUEUE_ACCEPTED');
      expect(json.deliveryTarget).toBe('monitoring_worker_fallback');
      expect(json.deliveredCount).toBe(0);
      expect(json.storedCount).toBe(1);
      expect(json.failedCount).toBe(0);
    });

    it('reports DELIVERY_FAILED (success: false, delivered: false, storedInFallback: false) when BOTH direct Grafana and Monitoring Worker fail', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(new Response('Unauthorized', { status: 401 })) as any;
      const workerFetch = vi.fn().mockResolvedValue(new Response('Internal Error', { status: 500 }));

      const env = {
        ENVIRONMENT: 'demo',
        STAGING_ISOLATION_MODE: 'demo',
        GRAFANA_OTLP_ENDPOINT: baseGrafanaConfig.endpoint,
        GRAFANA_INSTANCE_ID: baseGrafanaConfig.instanceId,
        GRAFANA_API_TOKEN: baseGrafanaConfig.apiToken,
        TELEMETRY_SINK_MODE: 'grafana',
        TELEMETRY_FALLBACK_ON_ERROR: 'true',
        MONITOR_INGEST_SERVICE: { fetch: workerFetch },
      };

      const app = buildStage9App();
      const res = await app.fetch(
        makeStage9Request([
          {
            schemaVersion: 2,
            spanId: 'spn_android_both_fail_1',
            stage: 9,
            eventType: 'ANDROID_FCM_RECEIVED',
            component: 'AndroidStage9Observer',
            status: 'PASS',
            message: 'FCM received',
          },
        ]),
        env
      );

      // Total failure MUST return non-2xx (503) so existing Android APKs classify TransientFailure
      // and retain/retry their persisted batch instead of deleting it.
      expect(res.status).toBe(503);
      const json = (await res.json()) as any;
      expect(json.success).toBe(false);
      expect(json.accepted).toBe(1);
      expect(json.ids).toEqual(['spn_android_both_fail_1']);
      expect(json.delivered).toBe(false);
      expect(json.storedInFallback).toBe(false);
      expect(json.deliveryStatus).toBe('DELIVERY_FAILED');
      expect(json.deliveryMilestone).toBe('GRAFANA_OTLP_FAILED');
      expect(json.deliveryTarget).toBe('none');
      expect(json.deliveredCount).toBe(0);
      expect(json.storedCount).toBe(0);
      expect(json.failedCount).toBe(1);
      expect(typeof json.error).toBe('string');
      expect(json.error.length).toBeGreaterThan(0);
    });

    it('reports PARTIAL_FAILURE (success: false, delivered: false) when multi-chunk flush partially fails', async () => {
      // Trigger 2 chunks inside emitter by testing TelemetryEmitter with maxBatchSize=1 directly
      globalThis.fetch = vi
        .fn()
        .mockResolvedValueOnce(new Response(null, { status: 204 }))
        .mockResolvedValueOnce(new Response('Forbidden', { status: 403 })) as any;

      const emitter = new TelemetryEmitter({
        producer: 'android-app',
        grafanaOtlp: baseGrafanaConfig,
        sinkMode: 'grafana',
        fallbackOnError: false,
        maxBatchSize: 1,
      });
      emitter.emit({
        spanId: 'spn_partial_1',
        journey: 'JOURNEY_B_AUTONOMOUS',
        stage: 9,
        tier: 'TIER_1',
        eventType: 'ANDROID_FCM_RECEIVED',
        status: 'PASS',
        severity: 'INFO',
        environment: 'demo',
        component: 'AndroidStage9Observer',
        message: 'Chunk 1 ok',
      });
      emitter.emit({
        spanId: 'spn_partial_2',
        journey: 'JOURNEY_B_AUTONOMOUS',
        stage: 9,
        tier: 'TIER_1',
        eventType: 'ANDROID_POPUP_RENDERED',
        status: 'PASS',
        severity: 'INFO',
        environment: 'demo',
        component: 'AndroidStage9Observer',
        message: 'Chunk 2 fail',
      });

      const res = await emitter.flushWithDetails();
      expect(res.deliveryStatus).toBe('PARTIAL_FAILURE');
      expect(res.deliveryMilestone).toBe('GRAFANA_OTLP_FAILED');
      expect(res.deliveryTarget).toBe('partial');
      expect(res.deliveredEvents).toBe(1);
      expect(res.failedEvents).toBe(1);
    });

    it('returns HTTP 503 for ACCEPTED_ASYNC (delivered: false) if flush throws unexpectedly and only schedules waitUntil without durable storage', async () => {
      vi.spyOn(TelemetryEmitter.prototype, 'flushWithDetails').mockRejectedValueOnce(new Error('unexpected_runtime_error'));
      const scheduleSpy = vi.spyOn(TelemetryEmitter.prototype, 'scheduleFlush').mockImplementation(() => {});

      const app = buildStage9App();
      const res = await app.fetch(
        makeStage9Request([
          {
            schemaVersion: 2,
            spanId: 'spn_android_async_1',
            stage: 9,
            eventType: 'ANDROID_FCM_RECEIVED',
            component: 'AndroidStage9Observer',
            status: 'PASS',
            message: 'Async fallback test',
          },
        ]),
        { ENVIRONMENT: 'demo' }
      );

      // Must return non-2xx (503) so existing Android APKs retain and retry rather than deleting on unconfirmed waitUntil
      expect(res.status).toBe(503);
      const json = (await res.json()) as any;
      expect(json.success).toBe(false);
      expect(json.accepted).toBe(1);
      expect(json.delivered).toBe(false);
      expect(json.storedInFallback).toBe(false);
      expect(json.deliveryStatus).toBe('ACCEPTED_ASYNC');
      expect(json.deliveryTarget).toBe('async_background');
      expect(scheduleSpy).toHaveBeenCalledTimes(1);
    });

    it('returns HTTP 503 for ACCEPTED_NO_SINK (delivered: false) with 0 outbound calls when no sink is configured', async () => {
      const fetchSpy = vi.fn();
      globalThis.fetch = fetchSpy as any;

      const app = buildStage9App();
      const res = await app.fetch(
        makeStage9Request([
          {
            schemaVersion: 2,
            spanId: 'spn_android_nosink_1',
            stage: 9,
            eventType: 'ANDROID_FCM_RECEIVED',
            component: 'AndroidStage9Observer',
            status: 'PASS',
            message: 'No sink test',
          },
        ]),
        { ENVIRONMENT: 'production' }
      );

      // Must return non-2xx (503): never acknowledge telemetry with HTTP 2xx when no delivery/durable sink exists
      expect(res.status).toBe(503);
      const json = (await res.json()) as any;
      expect(json.success).toBe(false);
      expect(json.accepted).toBe(1);
      expect(json.delivered).toBe(false);
      expect(json.storedInFallback).toBe(false);
      expect(json.deliveryStatus).toBe('ACCEPTED_NO_SINK');
      expect(json.deliveryMilestone).toBe('EVENT_CREATED');
      expect(json.deliveryTarget).toBe('none');
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('does not route to the internal worker without explicit demo isolation', async () => {
      const worker = vi.fn();
      const response = await buildStage9App().fetch(makeStage9Request([{
        schemaVersion: 2, spanId: 'spn_no_isolation', stage: 9, eventType: 'ANDROID_FCM_RECEIVED',
        component: 'AndroidStage9Observer', status: 'PASS', message: 'No isolation',
      }]), { ENVIRONMENT: 'demo', MONITOR_INGEST_SERVICE: { fetch: worker }, TELEMETRY_SINK_MODE: 'worker' });
      expect(worker).not.toHaveBeenCalled();
      expect(response.status).toBe(503);
    });

    it('reports STORED_FOR_FORWARDING and DELIVERY_FAILED accurately in legacy worker-only mode', async () => {
      const fetchSpy = vi.fn();
      globalThis.fetch = fetchSpy as any;

      const workerOk = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            ok: true,
            outcome: {
              received: 1,
              inserted: 1,
              deduped: 0,
              dlqRouted: 0,
              d1CommittedAtMs: Date.now(),
              sinkMode: 'both',
            },
          }),
          { status: 200 }
        )
      );
      const app = buildStage9App();
      const resOk = await app.fetch(
        makeStage9Request([
          {
            schemaVersion: 2,
            spanId: 'spn_worker_only_ok',
            stage: 9,
            eventType: 'ANDROID_FCM_RECEIVED',
            component: 'AndroidStage9Observer',
            status: 'PASS',
            message: 'Worker only ok',
          },
        ]),
        {
          ENVIRONMENT: 'demo',
          STAGING_ISOLATION_MODE: 'demo',
          GRAFANA_OTLP_ENDPOINT: baseGrafanaConfig.endpoint,
          GRAFANA_INSTANCE_ID: baseGrafanaConfig.instanceId,
          GRAFANA_API_TOKEN: baseGrafanaConfig.apiToken,
          TELEMETRY_SINK_MODE: 'worker',
          MONITOR_INGEST_SERVICE: { fetch: workerOk },
        }
      );

      expect(resOk.status).toBe(202);
      const jsonOk = (await resOk.json()) as any;
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(workerOk).toHaveBeenCalledTimes(1);
      expect(jsonOk.success).toBe(true);
      expect(jsonOk.delivered).toBe(false);
      expect(jsonOk.storedInFallback).toBe(true);
      expect(jsonOk.deliveryStatus).toBe('STORED_FOR_FORWARDING');
      expect(jsonOk.deliveryTarget).toBe('monitoring_worker');

      const workerFail = vi.fn().mockResolvedValue(new Response('Down', { status: 503 }));
      const resFail = await app.fetch(
        makeStage9Request([
          {
            schemaVersion: 2,
            spanId: 'spn_worker_only_fail',
            stage: 9,
            eventType: 'ANDROID_FCM_RECEIVED',
            component: 'AndroidStage9Observer',
            status: 'PASS',
            message: 'Worker only fail',
          },
        ]),
        {
          ENVIRONMENT: 'demo',
          STAGING_ISOLATION_MODE: 'demo',
          TELEMETRY_SINK_MODE: 'worker',
          MONITOR_INGEST_SERVICE: { fetch: workerFail },
        }
      );

      // Worker-only total delivery failure returns 503 so existing Android APKs retain and retry
      expect(resFail.status).toBe(503);
      const jsonFail = (await resFail.json()) as any;
      expect(jsonFail.success).toBe(false);
      expect(jsonFail.delivered).toBe(false);
      expect(jsonFail.storedInFallback).toBe(false);
      expect(jsonFail.deliveryStatus).toBe('DELIVERY_FAILED');
      expect(jsonFail.deliveryMilestone).toBe('QUEUE_SEND_FAILED');

      // Worker-only mode with Grafana secrets present but NO worker binding -> ACCEPTED_NO_SINK + HTTP 503 (0 calls)
      const fetchSpyNoWorker = vi.fn();
      globalThis.fetch = fetchSpyNoWorker as any;
      const resNoWorker = await app.fetch(
        makeStage9Request([
          {
            schemaVersion: 2,
            spanId: 'spn_worker_only_nosink',
            stage: 9,
            eventType: 'ANDROID_FCM_RECEIVED',
            component: 'AndroidStage9Observer',
            status: 'PASS',
            message: 'Worker only no sink',
          },
        ]),
        {
          ENVIRONMENT: 'demo',
          GRAFANA_OTLP_ENDPOINT: baseGrafanaConfig.endpoint,
          GRAFANA_INSTANCE_ID: baseGrafanaConfig.instanceId,
          GRAFANA_API_TOKEN: baseGrafanaConfig.apiToken,
          TELEMETRY_SINK_MODE: 'worker',
        }
      );
      expect(resNoWorker.status).toBe(503);
      const jsonNoWorker = (await resNoWorker.json()) as any;
      expect(fetchSpyNoWorker).not.toHaveBeenCalled();
      expect(jsonNoWorker.success).toBe(false);
      expect(jsonNoWorker.delivered).toBe(false);
      expect(jsonNoWorker.deliveryStatus).toBe('ACCEPTED_NO_SINK');
    });
  });

  describe('5. Isolate Isolation, Auth Strictness, Missing-Credential Fallback, APK Loss Prevention & Deadline/Cleanup', () => {
    function buildStage9AppForRegressions() {
      const app = new Hono<any>();
      app.post(
        '/api/client/telemetry',
        async (c, next) => {
          c.set('jwtPayload', {
            sub: 'usr_android_hardening',
            androidDeviceSessionHash: 'dev_hash_hardening_01',
          });
          await next();
        },
        handleReportClientIncident
      );
      return app;
    }

    function makeStage9BatchReq(spanId: string) {
      return new Request('https://staging.api.test/api/client/telemetry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          events: [
            {
              schemaVersion: 2,
              spanId,
              stage: 9,
              eventType: 'ANDROID_POPUP_RENDERED',
              component: 'AndroidStage9Observer',
              status: 'PASS',
              message: `Hardening test ${spanId}`,
            },
          ],
        }),
      });
    }

    /**
     * Mirrors mobile/app/src/main/java/com/cryptopulse/app/telemetry/AndroidTelemetryClient.kt:48-59
     * to verify how an unmodified existing APK classifies the backend HTTP response code.
     */
    function classifyLikeExistingAndroidApk(httpCode: number): 'SENT_AND_DELETE' | 'DROPPED_INVALID_DELETE' | 'RATE_LIMITED_RETAIN' | 'TRANSIENT_FAILURE_RETAIN' {
      if (httpCode >= 200 && httpCode <= 299) return 'SENT_AND_DELETE';
      if (httpCode === 429) return 'RATE_LIMITED_RETAIN';
      if (httpCode >= 400 && httpCode <= 499 && httpCode !== 401 && httpCode !== 408) {
        return 'DROPPED_INVALID_DELETE';
      }
      return 'TRANSIENT_FAILURE_RETAIN';
    }

    it('strictly isolates two different request environments: zero secret, token, or service-binding leakage across requests', async () => {
      const capturedGrafanaAuths: string[] = [];
      globalThis.fetch = vi.fn().mockImplementation(async (_url, init) => {
        capturedGrafanaAuths.push(String(init?.headers?.Authorization || ''));
        return new Response(null, { status: 204 });
      }) as any;

      const workerFetchA = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            ok: true,
            outcome: { received: 1, inserted: 1, deduped: 0, dlqRouted: 0, d1CommittedAtMs: Date.now(), sinkMode: 'both' },
          }),
          { status: 200 }
        )
      );
      const workerFetchBHeaders: Array<string | null> = [];
      const workerFetchB = vi.fn().mockImplementation(async (_url, init) => {
        const headers = new Headers(init?.headers);
        workerFetchBHeaders.push(headers.get('X-Internal-Ingest-Secret'));
        return new Response(
          JSON.stringify({
            ok: true,
            outcome: { received: 1, inserted: 1, deduped: 0, dlqRouted: 0, d1CommittedAtMs: Date.now(), sinkMode: 'both' },
          }),
          { status: 200 }
        );
      });

      // Request A has full Grafana secrets + INTERNAL_INGEST_SECRET + workerFetchA
      const envA = {
        ENVIRONMENT: 'demo',
        GRAFANA_OTLP_ENDPOINT: baseGrafanaConfig.endpoint,
        GRAFANA_INSTANCE_ID: '1929486',
        GRAFANA_API_TOKEN: 'glc_secret_request_A',
        TELEMETRY_SINK_MODE: 'grafana',
        INTERNAL_INGEST_SECRET: 'secret_from_request_A',
        MONITOR_INGEST_SERVICE: { fetch: workerFetchA },
      };

      bindTelemetryEnv(envA, 'crypto-pulse-backend');
      const emitterA = createScopedTelemetryEmitter('crypto-pulse-backend', envA);
      emitterA.emit({
        spanId: 'spn_env_a_1',
        journey: 'SYSTEM',
        stage: 1,
        tier: 'TIER_2',
        eventType: 'REQ_A',
        status: 'PASS',
        severity: 'INFO',
        environment: 'demo',
        component: 'Test',
        message: 'Req A',
      });
      const resA = await emitterA.flushWithDetails();
      expect(resA.deliveryStatus).toBe('DELIVERED');
      expect(capturedGrafanaAuths).toHaveLength(1);
      expect(workerFetchA).not.toHaveBeenCalled();

      // Request B has NO Grafana credentials and NO worker binding (e.g., production env) -> must NOT inherit envA!
      const envB = { ENVIRONMENT: 'production' };
      const emitterB = createScopedTelemetryEmitter('crypto-pulse-backend', envB);
      emitterB.emit({
        spanId: 'spn_env_b_1',
        journey: 'SYSTEM',
        stage: 1,
        tier: 'TIER_2',
        eventType: 'REQ_B',
        status: 'PASS',
        severity: 'INFO',
        environment: 'realnet',
        component: 'Test',
        message: 'Req B',
      });
      const resB = await emitterB.flushWithDetails();
      expect(resB.deliveryStatus).toBe('ACCEPTED_NO_SINK');
      expect(capturedGrafanaAuths).toHaveLength(1); // Zero Grafana calls from Request B
      expect(workerFetchA).not.toHaveBeenCalled(); // Zero Fetcher A calls from Request B

      // Request C has its own workerFetchB WITHOUT INTERNAL_INGEST_SECRET -> must NOT inherit secret_from_request_A!
      const envC = {
        ENVIRONMENT: 'demo',
        STAGING_ISOLATION_MODE: 'demo',
        TELEMETRY_SINK_MODE: 'worker',
        MONITOR_INGEST_SERVICE: { fetch: workerFetchB },
      };
      const emitterC = createScopedTelemetryEmitter('crypto-pulse-backend', envC);
      emitterC.emit({
        spanId: 'spn_env_c_1',
        journey: 'SYSTEM',
        stage: 1,
        tier: 'TIER_2',
        eventType: 'REQ_C',
        status: 'PASS',
        severity: 'INFO',
        environment: 'demo',
        component: 'Test',
        message: 'Req C',
      });
      const resC = await emitterC.flushWithDetails();
      expect(resC.deliveryStatus).toBe('STORED_FOR_FORWARDING');
      expect(workerFetchB).toHaveBeenCalledTimes(1);
      expect(workerFetchBHeaders[0]).toBeNull();

      // Request D with DISABLE_MONITORING_TELEMETRY='true' cannot leave cached bindings active
      bindTelemetryEnv({ ...envA, DISABLE_MONITORING_TELEMETRY: 'true' }, 'crypto-pulse-backend');
      const emitterD = createScopedTelemetryEmitter('crypto-pulse-backend', {
        ...envA,
        DISABLE_MONITORING_TELEMETRY: 'true',
      });
      expect(emitterD.isDisabled()).toBe(true);
      expect(
        emitterD.emit({
          spanId: 'spn_env_d_1',
          journey: 'SYSTEM',
          stage: 1,
          tier: 'TIER_2',
          eventType: 'REQ_D',
          status: 'PASS',
          severity: 'INFO',
          environment: 'demo',
          component: 'Test',
          message: 'Req D disabled',
        })
      ).toBeNull();
      expect(capturedGrafanaAuths).toHaveLength(1);
    });

    it('rejects missing instance ID, missing API token, and Bearer tokens BEFORE making any HTTP request while preserving Basic auth', async () => {
      // Valid Basic auth
      const validAuth = buildGrafanaAuthHeader({ instanceId: '1929486', apiToken: 'glc_valid_tok' });
      expect(validAuth).toBe(`Basic ${Buffer.from('1929486:glc_valid_tok').toString('base64')}`);
      expect(isGrafanaOtlpConfigured(baseGrafanaConfig)).toBe(true);
      expect(getGrafanaOtlpConfigError(baseGrafanaConfig)).toBeNull();

      // Missing instance ID -> must NOT synthesize Bearer token!
      expect(buildGrafanaAuthHeader({ instanceId: '', apiToken: 'glc_raw_only' })).toBeNull();
      expect(buildGrafanaAuthHeader({ instanceId: undefined, apiToken: 'glc_raw_only' })).toBeNull();
      expect(
        isGrafanaOtlpConfigured({
          endpoint: baseGrafanaConfig.endpoint,
          instanceId: '',
          apiToken: 'glc_raw_only',
        })
      ).toBe(false);
      expect(
        getGrafanaOtlpConfigError({
          endpoint: baseGrafanaConfig.endpoint,
          instanceId: '',
          apiToken: 'glc_raw_only',
        })
      ).toContain('GRAFANA_INSTANCE_ID');

      // Missing token
      expect(buildGrafanaAuthHeader({ instanceId: '1929486', apiToken: '' })).toBeNull();
      expect(
        getGrafanaOtlpConfigError({
          endpoint: baseGrafanaConfig.endpoint,
          instanceId: '1929486',
          apiToken: '',
        })
      ).toContain('GRAFANA_API_TOKEN');

      // Explicit Bearer token rejected
      expect(buildGrafanaAuthHeader({ instanceId: '1929486', apiToken: 'Bearer some_token' })).toBeNull();
      expect(
        isGrafanaOtlpConfigured({
          endpoint: baseGrafanaConfig.endpoint,
          instanceId: '1929486',
          apiToken: 'Bearer some_token',
        })
      ).toBe(false);

      // forwardToGrafana must reject incomplete credentials with 0 outbound HTTP calls
      const fetchSpy = vi.fn();
      globalThis.fetch = fetchSpy as any;
      const envelope: TelemetryQueueEnvelope = {
        batchId: 'bat_missing_inst',
        producer: 'crypto-pulse-backend',
        producedAtMs: Date.now(),
        events: [makeMockEvent()],
      };
      const missingInstRes = await forwardToGrafana(envelope, {
        endpoint: baseGrafanaConfig.endpoint,
        instanceId: null,
        apiToken: 'glc_raw_only',
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(missingInstRes.ok).toBe(false);
      expect(missingInstRes.failed).toBe(1);
      expect(missingInstRes.error).toContain('GRAFANA_INSTANCE_ID');

      const missingTokRes = await forwardToGrafana(envelope, {
        endpoint: baseGrafanaConfig.endpoint,
        instanceId: '1929486',
        apiToken: null,
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(missingTokRes.ok).toBe(false);
      expect(missingTokRes.failed).toBe(1);
      expect(missingTokRes.error).toContain('GRAFANA_API_TOKEN');
    });

    it('handles missing Grafana credentials with fallback enabled + worker available: routes to fallback, reports STORED_FOR_FORWARDING + config error', async () => {
      const fetchSpy = vi.fn();
      globalThis.fetch = fetchSpy as any;
      const workerFetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            ok: true,
            outcome: {
              received: 1,
              inserted: 1,
              deduped: 0,
              dlqRouted: 0,
              d1CommittedAtMs: Date.now(),
              sinkMode: 'both',
            },
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        )
      );

      const app = buildStage9AppForRegressions();
      const res = await app.fetch(makeStage9BatchReq('spn_missing_creds_fb_on'), {
        ENVIRONMENT: 'demo',
        STAGING_ISOLATION_MODE: 'demo',
        TELEMETRY_SINK_MODE: 'grafana',
        TELEMETRY_FALLBACK_ON_ERROR: 'true',
        GRAFANA_OTLP_ENDPOINT: baseGrafanaConfig.endpoint,
        GRAFANA_API_TOKEN: 'glc_missing_instance_id',
        // GRAFANA_INSTANCE_ID intentionally missing
        MONITOR_INGEST_SERVICE: { fetch: workerFetch },
      });

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(workerFetch).toHaveBeenCalledTimes(1);
      expect(res.status).toBe(202);
      expect(classifyLikeExistingAndroidApk(res.status)).toBe('SENT_AND_DELETE');
      const json = (await res.json()) as any;
      expect(json.success).toBe(true);
      expect(json.delivered).toBe(false);
      expect(json.storedInFallback).toBe(true);
      expect(json.deliveryStatus).toBe('STORED_FOR_FORWARDING');
      expect(json.deliveryTarget).toBe('monitoring_worker_fallback');
      expect(json.error).toContain('GRAFANA_INSTANCE_ID');
    });

    it('handles missing Grafana credentials with fallback DISABLED: does NOT call Monitoring Worker, returns 503 DELIVERY_FAILED', async () => {
      const fetchSpy = vi.fn();
      globalThis.fetch = fetchSpy as any;
      const workerFetch = vi.fn();

      const app = buildStage9AppForRegressions();
      const res = await app.fetch(makeStage9BatchReq('spn_missing_creds_fb_off'), {
        ENVIRONMENT: 'demo',
        STAGING_ISOLATION_MODE: 'demo',
        TELEMETRY_SINK_MODE: 'grafana',
        TELEMETRY_FALLBACK_ON_ERROR: 'false',
        MONITOR_INGEST_SERVICE: { fetch: workerFetch },
      });

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(workerFetch).not.toHaveBeenCalled();
      expect(res.status).toBe(503);
      expect(classifyLikeExistingAndroidApk(res.status)).toBe('TRANSIENT_FAILURE_RETAIN');
      const json = (await res.json()) as any;
      expect(json.success).toBe(false);
      expect(json.delivered).toBe(false);
      expect(json.storedInFallback).toBe(false);
      expect(json.deliveryStatus).toBe('DELIVERY_FAILED');
      expect(json.deliveryMilestone).toBe('GRAFANA_OTLP_FAILED');
      expect(json.deliveryStatus).not.toBe('ACCEPTED_NO_SINK');
      expect(json.error).toContain('Incomplete Grafana OTLP configuration');
    });

    it('handles missing Grafana credentials with NO worker binding: never silently discards, returns 503 DELIVERY_FAILED', async () => {
      const fetchSpy = vi.fn();
      globalThis.fetch = fetchSpy as any;

      const app = buildStage9AppForRegressions();
      const res = await app.fetch(makeStage9BatchReq('spn_missing_creds_no_worker'), {
        ENVIRONMENT: 'demo',
        TELEMETRY_SINK_MODE: 'grafana',
        TELEMETRY_FALLBACK_ON_ERROR: 'true',
      });

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(res.status).toBe(503);
      expect(classifyLikeExistingAndroidApk(res.status)).toBe('TRANSIENT_FAILURE_RETAIN');
      const json = (await res.json()) as any;
      expect(json.success).toBe(false);
      expect(json.delivered).toBe(false);
      expect(json.storedInFallback).toBe(false);
      expect(json.deliveryStatus).toBe('DELIVERY_FAILED');
      expect(json.deliveryMilestone).toBe('GRAFANA_OTLP_FAILED');
      expect(json.deliveryStatus).not.toBe('ACCEPTED_NO_SINK');
      expect(json.failedCount).toBe(1);
    });

    it('bounds multi-chunk flush by flushDeadlineMs, re-queues unprocessed chunks with original spanIds (no silent drop), and cancels unused response bodies', async () => {
      // 1. Response body cancellation on retry (503 -> 200) and failed fallback (500)
      const cancelFirst503 = vi.fn().mockResolvedValue(undefined);
      const cancelSecond200 = vi.fn().mockResolvedValue(undefined);
      const makeSpyResponse = (status: number, cancelFn: ReturnType<typeof vi.fn>) =>
        ({
          status,
          ok: status >= 200 && status < 300,
          bodyUsed: false,
          body: { cancel: cancelFn },
          text: vi.fn().mockResolvedValue('err'),
          json: vi.fn().mockResolvedValue({ ok: true }),
        }) as unknown as Response;

      globalThis.fetch = vi
        .fn()
        .mockResolvedValueOnce(makeSpyResponse(503, cancelFirst503))
        .mockResolvedValueOnce(makeSpyResponse(200, cancelSecond200)) as any;

      const retryRes = await forwardToGrafana(
        {
          batchId: 'bat_cleanup_1',
          producer: 'crypto-pulse-backend',
          producedAtMs: Date.now(),
          events: [makeMockEvent()],
        },
        baseGrafanaConfig,
        250
      );
      expect(retryRes.ok).toBe(true);
      expect(cancelFirst503).toHaveBeenCalledTimes(1);
      expect(cancelSecond200).toHaveBeenCalledTimes(1);

      const cancelFallback500 = vi.fn().mockResolvedValue(undefined);
      const cancelDirect401 = vi.fn().mockResolvedValue(undefined);
      globalThis.fetch = vi.fn().mockResolvedValue(makeSpyResponse(401, cancelDirect401)) as any;
      const cleanupEmitter = new TelemetryEmitter({
        producer: 'crypto-pulse-backend',
        grafanaOtlp: baseGrafanaConfig,
        sinkMode: 'grafana',
        fallbackOnError: true,
        httpFallbackUrl: 'https://monitoring.internal/internal/ingest',
        httpFallback: { fetch: vi.fn().mockResolvedValue(makeSpyResponse(500, cancelFallback500)) },
      });
      cleanupEmitter.emit({
        spanId: 'spn_fb_cancel_1',
        journey: 'SYSTEM',
        stage: 1,
        tier: 'TIER_2',
        eventType: 'CLEANUP_CHECK',
        status: 'PASS',
        severity: 'INFO',
        environment: 'demo',
        component: 'Test',
        message: 'Cleanup check',
      });
      const fbFailRes = await cleanupEmitter.flushWithDetails();
      expect(fbFailRes.deliveryStatus).toBe('DELIVERY_FAILED');
      expect(cancelFallback500).toHaveBeenCalledTimes(1);

      // 2. Multi-chunk deadline bound: chunk 1 exceeds flushDeadlineMs -> chunks 2 & 3 are NOT silently dropped
      let callIdx = 0;
      globalThis.fetch = vi.fn().mockImplementation(async () => {
        callIdx += 1;
        if (callIdx === 1) {
          await new Promise((r) => setTimeout(r, 120));
        }
        return new Response(null, { status: 204 });
      }) as any;

      const deadlineEmitter = new TelemetryEmitter({
        producer: 'trading-bot-do',
        grafanaOtlp: baseGrafanaConfig,
        sinkMode: 'grafana',
        fallbackOnError: false,
        maxBatchSize: 1,
        httpTimeoutMs: 250,
        flushDeadlineMs: 320, // remaining budget after 120ms chunk 1 is 200ms (< 250ms threshold) -> pauses cleanly; second flush has ~315ms (>= 250ms)
      });

      for (const id of ['spn_dl_1', 'spn_dl_2', 'spn_dl_3']) {
        deadlineEmitter.emit({
          spanId: id,
          journey: 'JOURNEY_B_AUTONOMOUS',
          stage: 7,
          tier: 'TIER_1',
          eventType: 'ORDER_SUBMITTED',
          status: 'PASS',
          severity: 'INFO',
          environment: 'demo',
          component: 'ExecutionEngine',
          message: `Deadline test ${id}`,
        });
      }

      const firstFlush = await deadlineEmitter.flushWithDetails();
      expect(callIdx).toBe(1); // Stopped after chunk 1 to respect flush deadline
      expect(firstFlush.deliveryStatus).toBe('PARTIAL_FAILURE');
      expect(firstFlush.deliveredEvents).toBe(1);
      expect(firstFlush.failedEvents).toBe(2);
      expect(firstFlush.lastError).toBe('flush_deadline_exceeded');

      // Unprocessed chunks MUST remain buffered with their original spanIds (zero silent drop)
      expect(deadlineEmitter.getBufferSize()).toBe(2);
      expect(deadlineEmitter.getBufferedEventsSnapshot().map((e) => e.spanId)).toEqual(['spn_dl_2', 'spn_dl_3']);

      // Subsequent flush delivers the preserved chunks cleanly
      const secondFlush = await deadlineEmitter.flushWithDetails();
      expect(secondFlush.deliveryStatus).toBe('DELIVERED');
      expect(secondFlush.deliveredEvents).toBe(2);
      expect(secondFlush.failedEvents).toBe(0);
      expect(deadlineEmitter.getBufferSize()).toBe(0);
    });

    it('strictly requires confirmed durable D1 storage for STORED_FOR_FORWARDING (HTTP 202) and returns HTTP 503 for unconfirmed/async/partial fallback, ACCEPTED_ASYNC, and ACCEPTED_NO_SINK', async () => {
      const app = buildStage9AppForRegressions();
      const baseFallbackEnv = (workerFetch: ReturnType<typeof vi.fn>) => ({
        ENVIRONMENT: 'demo',
        STAGING_ISOLATION_MODE: 'demo',
        GRAFANA_OTLP_ENDPOINT: baseGrafanaConfig.endpoint,
        GRAFANA_INSTANCE_ID: baseGrafanaConfig.instanceId,
        GRAFANA_API_TOKEN: baseGrafanaConfig.apiToken,
        TELEMETRY_SINK_MODE: 'grafana',
        TELEMETRY_FALLBACK_ON_ERROR: 'true',
        MONITOR_INGEST_SERVICE: { fetch: workerFetch },
      });

      // Simulate direct Grafana outage for all fallback tests
      globalThis.fetch = vi.fn().mockResolvedValue(new Response('Unauthorized', { status: 401 })) as any;

      // 1. Valid D1 commit (fresh insert) -> HTTP 202 STORED_FOR_FORWARDING
      const validInsertWorker = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            ok: true,
            outcome: { received: 1, inserted: 1, deduped: 0, dlqRouted: 0, d1CommittedAtMs: Date.now(), sinkMode: 'both' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
      const validInsertRes = await app.fetch(makeStage9BatchReq('spn_d1_valid_insert'), baseFallbackEnv(validInsertWorker));
      expect(validInsertRes.status).toBe(202);
      expect(classifyLikeExistingAndroidApk(validInsertRes.status)).toBe('SENT_AND_DELETE');
      const validInsertJson = (await validInsertRes.json()) as any;
      expect(validInsertJson.success).toBe(true);
      expect(validInsertJson.delivered).toBe(false);
      expect(validInsertJson.storedInFallback).toBe(true);
      expect(validInsertJson.deliveryStatus).toBe('STORED_FOR_FORWARDING');

      // 2. Valid D1 commit (deduplicated — already durably persisted in D1) -> HTTP 202 STORED_FOR_FORWARDING
      const validDedupWorker = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            ok: true,
            outcome: { received: 1, inserted: 0, deduped: 1, dlqRouted: 0, d1CommittedAtMs: Date.now(), sinkMode: 'both' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
      const validDedupRes = await app.fetch(makeStage9BatchReq('spn_d1_valid_dedup'), baseFallbackEnv(validDedupWorker));
      expect(validDedupRes.status).toBe(202);
      expect(classifyLikeExistingAndroidApk(validDedupRes.status)).toBe('SENT_AND_DELETE');
      const validDedupJson = (await validDedupRes.json()) as any;
      expect(validDedupJson.deliveryStatus).toBe('STORED_FOR_FORWARDING');
      expect(validDedupJson.storedInFallback).toBe(true);

      // 3. Live Monitoring Worker running MONITORING_SINK="grafana" (skips D1, d1CommittedAtMs: 0,
      //    schedules Grafana only inside ctx.waitUntil()) -> MUST NOT return 202; returns 503 ACCEPTED_ASYNC!
      const grafanaOnlyAsyncWorker = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            ok: true,
            outcome: { received: 1, inserted: 1, deduped: 0, dlqRouted: 0, d1CommittedAtMs: 0, sinkMode: 'grafana' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
      const asyncWorkerRes = await app.fetch(
        makeStage9BatchReq('spn_worker_grafana_only_async'),
        baseFallbackEnv(grafanaOnlyAsyncWorker)
      );
      expect(asyncWorkerRes.status).toBe(503);
      expect(classifyLikeExistingAndroidApk(asyncWorkerRes.status)).toBe('TRANSIENT_FAILURE_RETAIN');
      const asyncWorkerJson = (await asyncWorkerRes.json()) as any;
      expect(asyncWorkerJson.success).toBe(false);
      expect(asyncWorkerJson.delivered).toBe(false);
      expect(asyncWorkerJson.storedInFallback).toBe(false);
      expect(asyncWorkerJson.deliveryStatus).toBe('ACCEPTED_ASYNC');
      expect(asyncWorkerJson.error).toContain('fallback_async_only_no_durable_storage');

      // 4. Outcome-free HTTP 200 `{ ok: true }` (unverified storage) -> HTTP 503 ACCEPTED_ASYNC (APK retains)
      const outcomeFreeWorker = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      );
      const outcomeFreeRes = await app.fetch(
        makeStage9BatchReq('spn_worker_outcome_free'),
        baseFallbackEnv(outcomeFreeWorker)
      );
      expect(outcomeFreeRes.status).toBe(503);
      expect(classifyLikeExistingAndroidApk(outcomeFreeRes.status)).toBe('TRANSIENT_FAILURE_RETAIN');
      const outcomeFreeJson = (await outcomeFreeRes.json()) as any;
      expect(outcomeFreeJson.success).toBe(false);
      expect(outcomeFreeJson.storedInFallback).toBe(false);
      expect(outcomeFreeJson.deliveryStatus).toBe('ACCEPTED_ASYNC');

      // 5. Partial/zero D1 persistence (`inserted: 0, deduped: 0`) -> HTTP 503 DELIVERY_FAILED (APK retains)
      const partialPersistWorker = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            ok: true,
            outcome: { received: 1, inserted: 0, deduped: 0, dlqRouted: 0, d1CommittedAtMs: Date.now(), sinkMode: 'both' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
      const partialRes = await app.fetch(
        makeStage9BatchReq('spn_worker_partial_d1'),
        baseFallbackEnv(partialPersistWorker)
      );
      expect(partialRes.status).toBe(503);
      expect(classifyLikeExistingAndroidApk(partialRes.status)).toBe('TRANSIENT_FAILURE_RETAIN');
      const partialJson = (await partialRes.json()) as any;
      expect(partialJson.success).toBe(false);
      expect(partialJson.deliveryStatus).toBe('DELIVERY_FAILED');

      // 6. Empty / non-JSON HTTP 200 -> HTTP 503 DELIVERY_FAILED (APK retains)
      const empty200Worker = vi.fn().mockResolvedValue(new Response('', { status: 200 }));
      const empty200Res = await app.fetch(makeStage9BatchReq('spn_worker_empty_200'), baseFallbackEnv(empty200Worker));
      expect(empty200Res.status).toBe(503);
      expect(classifyLikeExistingAndroidApk(empty200Res.status)).toBe('TRANSIENT_FAILURE_RETAIN');
      const empty200Json = (await empty200Res.json()) as any;
      expect(empty200Json.success).toBe(false);
      expect(empty200Json.deliveryStatus).toBe('DELIVERY_FAILED');

      // 7. `{ ok: false }` HTTP 200 or `dlqRouted > 0` -> HTTP 503 DELIVERY_FAILED (APK retains)
      const dlqWorker = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            ok: true,
            outcome: { received: 1, inserted: 1, deduped: 0, dlqRouted: 1, d1CommittedAtMs: Date.now(), sinkMode: 'both' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
      const dlqRes = await app.fetch(makeStage9BatchReq('spn_worker_dlq_routed'), baseFallbackEnv(dlqWorker));
      expect(dlqRes.status).toBe(503);
      expect(classifyLikeExistingAndroidApk(dlqRes.status)).toBe('TRANSIENT_FAILURE_RETAIN');

      // 8. ACCEPTED_NO_SINK -> HTTP 503 (APK retains, never deletes unstored telemetry)
      const noSinkRes = await app.fetch(makeStage9BatchReq('spn_apk_nosink_503'), { ENVIRONMENT: 'production' });
      expect(noSinkRes.status).toBe(503);
      expect(classifyLikeExistingAndroidApk(noSinkRes.status)).toBe('TRANSIENT_FAILURE_RETAIN');
      const noSinkJson = (await noSinkRes.json()) as any;
      expect(noSinkJson.deliveryStatus).toBe('ACCEPTED_NO_SINK');
      expect(noSinkJson.success).toBe(false);

      // 9. ACCEPTED_ASYNC (catch -> waitUntil without durable storage) -> HTTP 503 (APK retains)
      vi.spyOn(TelemetryEmitter.prototype, 'flushWithDetails').mockRejectedValueOnce(new Error('flush_crashed'));
      vi.spyOn(TelemetryEmitter.prototype, 'scheduleFlush').mockImplementation(() => {});
      const asyncCatchRes = await app.fetch(makeStage9BatchReq('spn_apk_async_503'), { ENVIRONMENT: 'demo' });
      expect(asyncCatchRes.status).toBe(503);
      expect(classifyLikeExistingAndroidApk(asyncCatchRes.status)).toBe('TRANSIENT_FAILURE_RETAIN');
      const asyncCatchJson = (await asyncCatchRes.json()) as any;
      expect(asyncCatchJson.deliveryStatus).toBe('ACCEPTED_ASYNC');
      expect(asyncCatchJson.success).toBe(false);
    });
  });
});

