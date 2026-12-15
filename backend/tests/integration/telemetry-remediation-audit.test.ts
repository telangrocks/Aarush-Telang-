import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildOtlpLogsPayload,
  normalizeEnvironmentMode,
  sanitizeTelemetryEvent,
  TelemetryQueueEnvelope,
} from '../../../shared/monitoring';
import {
  handleReportClientIncident,
  resetClientTelemetryLimiterForTesting,
} from '../../src/handlers/admin-monitoring';
import {
  createScopedTelemetryEmitter,
  emitStageSpan,
  resetTelemetryBindingsForTesting,
  runWithTelemetryContext,
} from '../../src/infrastructure/monitoring/PipelineTelemetry';
import worker from '../../src/index';

function buildClientTelemetryApp() {
  const app = new Hono<{ Bindings: any }>();
  app.use('/api/client/telemetry', async (c, next) => {
    (c.set as any)('jwtPayload', { sub: 'usr_remediation_001' });
    await next();
  });
  app.post('/api/client/telemetry', handleReportClientIncident);
  return app;
}

function makeClientTelemetryRequest(events: Record<string, unknown>[], traceId?: string): Request {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (traceId) headers['X-Trace-Id'] = traceId;
  return new Request('https://crypto-pulse-backend.telangrocks.workers.dev/api/client/telemetry', {
    method: 'POST',
    headers,
    body: JSON.stringify({ events }),
  });
}

describe('Telemetry Remediation Audit — Findings 2 & 3', () => {
  const originalFetch = globalThis.fetch;

  const prodLikeGrafanaEnv = {
    ENVIRONMENT: 'production',
    TELEMETRY_DEPLOYMENT_ENVIRONMENT: 'production',
    TELEMETRY_SINK_MODE: 'grafana',
    GRAFANA_OTLP_PROTOCOL: 'http/json',
    TELEMETRY_FALLBACK_ON_ERROR: 'false',
    TELEMETRY_QUEUE_FALLBACK_ON_GRAFANA_ERROR: 'true',
    GRAFANA_OTLP_ENDPOINT: 'https://otlp-gateway-prod-ap-south-1.grafana.net/otlp',
    GRAFANA_INSTANCE_ID: '1929486',
    GRAFANA_API_TOKEN: 'glc_remediation_test_token',
  };

  beforeEach(() => {
    resetTelemetryBindingsForTesting();
    resetClientTelemetryLimiterForTesting();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  describe('Finding 2 — Environment metadata canonical separation', () => {
    it('maps only canonical trading session environments and converts production/missing/invalid to unknown', () => {
      expect(normalizeEnvironmentMode('demo')).toBe('demo');
      expect(normalizeEnvironmentMode('DEMO')).toBe('demo');
      expect(normalizeEnvironmentMode('realnet')).toBe('realnet');
      expect(normalizeEnvironmentMode('REALNET')).toBe('realnet');
      expect(normalizeEnvironmentMode('production')).toBe('unknown');
      expect(normalizeEnvironmentMode('PRODUCTION')).toBe('unknown');
      expect(normalizeEnvironmentMode('staging')).toBe('unknown');
      expect(normalizeEnvironmentMode('testnet')).toBe('unknown');
      expect(normalizeEnvironmentMode('')).toBe('unknown');
      expect(normalizeEnvironmentMode(undefined)).toBe('unknown');
      expect(normalizeEnvironmentMode(null)).toBe('unknown');
    });

    it('preserves Android demo/realnet session environments, maps missing/invalid to unknown, keeps deployment.environment=production separate, and performs 0 D1 reads', async () => {
      let capturedPayload: any = null;
      globalThis.fetch = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        capturedPayload = JSON.parse(String(init?.body || '{}'));
        return new Response(null, { status: 200 });
      }) as any;

      const dbPrepareSpy = vi.fn(() => {
        throw new Error('D1 MUST NOT be queried for telemetry environment metadata');
      });

      const app = buildClientTelemetryApp();
      const res = await app.fetch(
        makeClientTelemetryRequest([
          {
            schemaVersion: 2,
            spanId: 'spn_env_demo_1',
            stage: 9,
            eventType: 'ANDROID_FCM_RECEIVED',
            status: 'PASS',
            severity: 'INFO',
            environment: 'demo',
            component: 'FcmService.onMessageReceived',
            message: 'Demo alert received',
          },
          {
            schemaVersion: 2,
            spanId: 'spn_env_realnet_2',
            stage: 9,
            eventType: 'ANDROID_POPUP_RENDERED',
            status: 'PASS',
            severity: 'INFO',
            environment: 'realnet',
            component: 'TradeAlertScreen',
            message: 'Realnet popup rendered',
          },
          {
            schemaVersion: 2,
            spanId: 'spn_env_missing_3',
            stage: 9,
            eventType: 'ANDROID_ALERT_VALIDATED',
            status: 'PASS',
            severity: 'INFO',
            component: 'MainActivity.validateAlertData',
            message: 'Legacy APK without environment field',
          },
          {
            schemaVersion: 2,
            spanId: 'spn_env_prod_4',
            stage: 9,
            eventType: 'ANDROID_DEDUP_DECISION',
            status: 'PASS',
            severity: 'INFO',
            environment: 'production',
            component: 'TradeAlertManager',
            message: 'Invalid infrastructure string must not become realnet',
          },
        ]),
        {
          ...prodLikeGrafanaEnv,
          DB: { prepare: dbPrepareSpy },
        }
      );

      expect(res.status).toBe(202);
      expect(dbPrepareSpy).not.toHaveBeenCalled();
      expect(capturedPayload).not.toBeNull();

      const resAttrs = new Map<string, string>(
        capturedPayload.resourceLogs[0].resource.attributes.map((a: any) => [a.key, a.value.stringValue])
      );
      expect(resAttrs.get('service.name')).toBe('cryptopulse-android');
      expect(resAttrs.get('service.namespace')).toBe('cryptopulse');
      expect(resAttrs.get('deployment.environment')).toBe('production');
      expect(resAttrs.get('deployment.environment.name')).toBe('production');
      expect(resAttrs.get('cryptopulse.producer')).toBe('android-app');

      const records = capturedPayload.resourceLogs[0].scopeLogs[0].logRecords;
      expect(records).toHaveLength(4);

      const getAttr = (rec: any, key: string) =>
        rec.attributes.find((a: any) => a.key === key)?.value?.stringValue;

      expect(getAttr(records[0], 'environment')).toBe('demo');
      expect(getAttr(records[0], 'cryptopulse.event_id')).toBe('legacy:spn_env_demo_1');
      expect(getAttr(records[1], 'environment')).toBe('realnet');
      expect(getAttr(records[2], 'environment')).toBe('unknown');
      expect(getAttr(records[3], 'environment')).toBe('unknown');
    });

    it('emitStageSpan keeps infrastructure overrideEnv.ENVIRONMENT separate from per-event trading environment', () => {
      const emitter = createScopedTelemetryEmitter('crypto-pulse-backend', prodLikeGrafanaEnv);
      const emitted = runWithTelemetryContext({ emitter, traceId: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4' }, () =>
        emitStageSpan(
          {
            stage: 1,
            eventType: 'BACKEND_HEALTH_CHECK',
            status: 'PASS',
            component: 'HealthHandler',
            message: 'No trading session context',
          },
          { ENVIRONMENT: 'production' }
        )
      );

      expect(emitted).not.toBeNull();
      expect(emitted!.environment).toBe('unknown');

      const payload = buildOtlpLogsPayload([emitted!], { environment: 'production' }, 'crypto-pulse-backend', 'bat_sep_1');
      const resAttrs = new Map<string, string>(
        payload.resourceLogs[0].resource.attributes.map((a) => [a.key, a.value.stringValue || ''])
      );
      expect(resAttrs.get('service.name')).toBe('cryptopulse-backend');
      expect(resAttrs.get('deployment.environment')).toBe('production');
      const evEnvAttr = payload.resourceLogs[0].scopeLogs[0].logRecords[0].attributes.find(
        (a) => a.key === 'environment'
      );
      expect(evEnvAttr?.value.stringValue).toBe('unknown');
    });
  });

  describe('Finding 3 — Production OTLP schema, queue fallback & queue consumer reconciliation', () => {
    it('populates eventId, otelSpanId, parentSpanId and routes Android vs backend service.name identically to live production', () => {
      const sanitized = sanitizeTelemetryEvent({
        eventId: 'legacy:4c504bb8-4d6e-4391-b037-c395131f2e3a',
        spanId: '4c504bb8-4d6e-4391-b037-c395131f2e3a',
        parentSpanId: 'parent_span_01',
        traceId: '0123456789abcdef0123456789abcdef',
        stage: 9,
        eventType: 'ANDROID_FCM_RECEIVED',
        status: 'PASS',
        severity: 'INFO',
        environment: 'demo',
        component: 'FcmService',
        message: 'Test event',
      });
      expect(sanitized).not.toBeNull();
      expect(sanitized!.eventId).toBe('legacy:4c504bb8-4d6e-4391-b037-c395131f2e3a');
      expect(sanitized!.otelSpanId).toMatch(/^[0-9a-f]{16}$/);
      expect(sanitized!.parentSpanId).toBe('parent_span_01');

      const androidPayload = buildOtlpLogsPayload([sanitized!], { environment: 'production' }, 'android-app', 'bat_a1');
      const androidRes = new Map<string, string>(
        androidPayload.resourceLogs[0].resource.attributes.map((a) => [a.key, a.value.stringValue || ''])
      );
      expect(androidRes.get('service.name')).toBe('cryptopulse-android');
      expect(androidRes.get('cryptopulse.producer')).toBe('android-app');
      const logRec = androidPayload.resourceLogs[0].scopeLogs[0].logRecords[0];
      expect(logRec.traceId).toBe('0123456789abcdef0123456789abcdef');
      expect(logRec.spanId).toBe(sanitized!.otelSpanId);

      const backendPayload = buildOtlpLogsPayload([sanitized!], { environment: 'production' }, 'trading-bot-do', 'bat_b1');
      const backendRes = new Map<string, string>(
        backendPayload.resourceLogs[0].resource.attributes.map((a) => [a.key, a.value.stringValue || ''])
      );
      expect(backendRes.get('service.name')).toBe('cryptopulse-backend');
      expect(backendRes.get('cryptopulse.producer')).toBe('trading-bot-do');
    });

    it('falls back to TELEMETRY_QUEUE with QUEUE_ACCEPTED and HTTP 202 when Grafana OTLP returns 503', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(
        new Response('Rate limited', { status: 429, headers: { 'Retry-After': '17' } })
      ) as any;

      const sentEnvelopes: TelemetryQueueEnvelope[] = [];
      const mockQueue = {
        send: vi.fn(async (env: TelemetryQueueEnvelope) => {
          sentEnvelopes.push(env);
        }),
      };

      const app = buildClientTelemetryApp();
      const res = await app.fetch(
        makeClientTelemetryRequest([
          {
            schemaVersion: 2,
            spanId: 'spn_qfb_001',
            stage: 9,
            eventType: 'ANDROID_POPUP_RENDERED',
            status: 'PASS',
            severity: 'INFO',
            environment: 'demo',
            component: 'TradeAlertScreen',
            message: 'Queued fallback verification',
          },
        ]),
        {
          ...prodLikeGrafanaEnv,
          TELEMETRY_QUEUE: mockQueue,
        }
      );

      expect(res.status).toBe(202);
      const body = (await res.json()) as any;
      expect(body.success).toBe(true);
      expect(body.delivered).toBe(false);
      expect(body.storedInFallback).toBe(true);
      expect(body.deliveryStatus).toBe('STORED_FOR_FORWARDING');
      expect(body.deliveryTarget).toBe('cloudflare_queue');
      expect(body.deliveryMilestone).toBe('QUEUE_ACCEPTED');
      expect(mockQueue.send).toHaveBeenCalledTimes(1);
      expect(sentEnvelopes[0].producer).toBe('android-app');
      expect(sentEnvelopes[0].events[0].deliveryMilestone).toBe('QUEUE_ACCEPTED');
      expect(sentEnvelopes[0].events[0].environment).toBe('demo');
    });

    it('worker.queue() consumer delivers valid messages to Grafana and acks, or retries with Retry-After on failure', async () => {
      const ackOk = vi.fn();
      const retryOk = vi.fn();
      const ackFail = vi.fn();
      const retryFail = vi.fn();

      const fetchMock = vi
        .fn()
        // Message 1 succeeds immediately
        .mockResolvedValueOnce(new Response(null, { status: 204 }))
        // Message 2 fails twice (initial + 1 retry inside forwardToGrafana) with Retry-After: 42
        .mockResolvedValueOnce(new Response('Too Many Requests', { status: 429, headers: { 'Retry-After': '42' } }))
        .mockResolvedValueOnce(new Response('Too Many Requests', { status: 429, headers: { 'Retry-After': '42' } }));
      globalThis.fetch = fetchMock as any;

      const makeEvent = (id: string) =>
        sanitizeTelemetryEvent({
          spanId: id,
          stage: 9,
          eventType: 'ANDROID_FCM_RECEIVED',
          status: 'PASS',
          severity: 'INFO',
          environment: 'demo',
          component: 'FcmService',
          message: `Queued event ${id}`,
        })!;

      const batch: any = {
        messages: [
          {
            id: 'msg_ok_1',
            attempts: 1,
            body: {
              batchId: 'bat_q_1',
              producer: 'android-app',
              producedAtMs: Date.now(),
              events: [makeEvent('spn_q_ok_1')],
            },
            ack: ackOk,
            retry: retryOk,
          },
          {
            id: 'msg_fail_2',
            attempts: 2,
            body: {
              batchId: 'bat_q_2',
              producer: 'crypto-pulse-backend',
              producedAtMs: Date.now(),
              events: [makeEvent('spn_q_fail_2')],
            },
            ack: ackFail,
            retry: retryFail,
          },
        ],
      };

      const unusedQueueSend = vi.fn();
      await worker.queue(batch, {
        ...(prodLikeGrafanaEnv as any),
        TELEMETRY_QUEUE: { send: unusedQueueSend },
      });

      expect(ackOk).toHaveBeenCalledTimes(1);
      expect(retryOk).not.toHaveBeenCalled();
      expect(ackFail).not.toHaveBeenCalled();
      expect(retryFail).toHaveBeenCalledWith({ delaySeconds: 42 });
      // Consumer MUST disable recursive queue fallback so failed messages retry via Cloudflare Queues
      expect(unusedQueueSend).not.toHaveBeenCalled();
    });

    it('reconciles backend/wrangler.toml with authoritative production vars and queue consumer with zero legacy monitoring-worker bindings', () => {
      const wranglerPath = path.resolve(__dirname, '../../wrangler.toml');
      const toml = fs.readFileSync(wranglerPath, 'utf8');

      expect(toml).toContain('TELEMETRY_SINK_MODE = "grafana"');
      expect(toml).toContain('GRAFANA_OTLP_PROTOCOL = "http/protobuf"');
      expect(toml).toContain('TELEMETRY_DEPLOYMENT_ENVIRONMENT = "production"');
      expect(toml).toContain('TELEMETRY_FALLBACK_ON_ERROR = "false"');
      expect(toml).toContain('TELEMETRY_QUEUE_FALLBACK_ON_GRAFANA_ERROR = "true"');
      expect(toml).toContain('[[queues.consumers]]');
      expect(toml).toContain('queue = "cryptopulse-telemetry-production"');
      expect(toml).toContain('dead_letter_queue = "cryptopulse-telemetry-production-dlq"');
      expect(toml).not.toContain('cryptopulse-monitoring-worker');
      expect(toml).not.toContain('MONITOR_INGEST_SERVICE');
      expect(toml).not.toContain('MONITORING_SERVICE');
      // Staging remains strictly DEMO-isolated
      expect(toml).toContain('STAGING_ISOLATION_MODE = "demo"');
      expect(toml).toContain('TELEMETRY_DEPLOYMENT_ENVIRONMENT = "staging"');
    });
  });
});
