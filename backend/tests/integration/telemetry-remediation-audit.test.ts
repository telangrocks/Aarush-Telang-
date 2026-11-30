import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildOtlpLogsPayload,
  normalizeEnvironmentMode,
  sanitizeTelemetryEvent,
  TelemetryEmitter,
  TelemetryQueueEnvelope,
  TelemetrySelfDiagnosticTracker,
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
import worker, { app as namedApp } from '../../src/index';
import { PublicMarketDataService } from '../../src/infrastructure/market-data/PublicMarketDataService';
import { PublicMarketDataCoordinator } from '../../src/infrastructure/market-data/PublicMarketDataCoordinator';
import { MarketOpportunityScanner } from '../../src/engine/scanner/MarketOpportunityScanner';
import { ExchangeManager } from '../../src/exchanges';

function buildClientTelemetryApp() {
  const testApp = new Hono<{ Bindings: any }>();
  testApp.use('/api/client/telemetry', async (c, next) => {
    (c.set as any)('jwtPayload', { sub: 'usr_remediation_001' });
    await next();
  });
  testApp.post('/api/client/telemetry', handleReportClientIncident);
  return testApp;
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

describe('Telemetry Remediation Audit — Complete D2, D3 & D4 Verification', () => {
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

  describe('D2 — Environment normalization & strict infrastructure separation', () => {
    it('canonicalizes telemetry environments to demo/realnet/unknown, safely maps legacy mainnet, and never defaults missing/invalid to demo', () => {
      expect(normalizeEnvironmentMode('demo')).toBe('demo');
      expect(normalizeEnvironmentMode('DEMO')).toBe('demo');
      expect(normalizeEnvironmentMode('realnet')).toBe('realnet');
      expect(normalizeEnvironmentMode('REALNET')).toBe('realnet');
      // Safe migration of legacy persisted live value
      expect(normalizeEnvironmentMode('mainnet')).toBe('realnet');
      expect(normalizeEnvironmentMode('MAINNET')).toBe('realnet');

      // Infrastructure labels, testnet, ambiguous aliases, missing, and invalid must become unknown
      for (const bad of ['production', 'PRODUCTION', 'staging', 'testnet', 'live', 'real', 'paper', 'sandbox', '', '   ', undefined, null]) {
        expect(normalizeEnvironmentMode(bad as any)).toBe('unknown');
      }
    });

    it('never defaults missing deployment.environment in OTLP resource attributes to demo', () => {
      const ev = sanitizeTelemetryEvent({
        spanId: 'spn_missing_dep_env',
        stage: 1,
        eventType: 'SYSTEM_HEARTBEAT',
        status: 'PASS',
        component: 'Worker',
        message: 'Check default deployment env',
      })!;

      const payload = buildOtlpLogsPayload([ev], { environment: '' }, 'crypto-pulse-backend', 'bat_dep_1');
      const resAttrs = new Map<string, string>(
        payload.resourceLogs[0].resource.attributes.map((a) => [a.key, a.value.stringValue || ''])
      );
      expect(resAttrs.get('deployment.environment')).toBe('unknown');
      expect(resAttrs.get('deployment.environment.name')).toBe('unknown');
      expect(ev.environment).toBe('unknown');
    });

    it('emits self-diagnostic spans with environment=unknown even when deployment config is demo', async () => {
      let capturedPayload: any = null;
      globalThis.fetch = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        capturedPayload = JSON.parse(String(init?.body || '{}'));
        return new Response(null, { status: 204 });
      }) as any;

      const tracker = new TelemetrySelfDiagnosticTracker('crypto-pulse-backend');
      tracker.recordDeliveryFailure(2, 'prior_failure');

      const emitter = new TelemetryEmitter({
        producer: 'crypto-pulse-backend',
        grafanaOtlp: {
          endpoint: prodLikeGrafanaEnv.GRAFANA_OTLP_ENDPOINT,
          instanceId: prodLikeGrafanaEnv.GRAFANA_INSTANCE_ID,
          apiToken: prodLikeGrafanaEnv.GRAFANA_API_TOKEN,
          protocol: 'http/json',
          environment: 'demo',
        },
        sinkMode: 'grafana',
        fallbackOnError: false,
        selfDiagnosticTracker: tracker,
        includeSelfDiagnostic: true,
      });

      emitter.emit({
        stage: 1,
        eventType: 'TEST_PING',
        status: 'PASS',
        environment: 'realnet',
        component: 'Test',
        message: 'Ping',
      });
      await emitter.flushWithDetails();

      const records = capturedPayload.resourceLogs[0].scopeLogs[0].logRecords;
      const diagRec = records.find((r: any) =>
        r.attributes.some((a: any) => a.key === 'event.type' && a.value?.stringValue === 'TELEMETRY_SELF_DIAGNOSTIC')
      );
      expect(diagRec).toBeDefined();
      const diagEnv = diagRec.attributes.find((a: any) => a.key === 'environment')?.value?.stringValue;
      expect(diagEnv).toBe('unknown');
    });

    it('preserves Android demo/realnet/legacy-mainnet, maps missing/production to unknown, separates deployment.environment=production, and executes 0 D1 reads', async () => {
      let capturedPayload: any = null;
      globalThis.fetch = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        capturedPayload = JSON.parse(String(init?.body || '{}'));
        return new Response(null, { status: 200 });
      }) as any;

      const dbPrepareSpy = vi.fn(() => {
        throw new Error('D1 MUST NOT be queried for telemetry environment metadata');
      });

      const testApp = buildClientTelemetryApp();
      const res = await testApp.fetch(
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
            spanId: 'spn_env_legacy_mainnet_3',
            stage: 9,
            eventType: 'ANDROID_POLL_RECEIVED',
            status: 'PASS',
            severity: 'INFO',
            environment: 'mainnet',
            component: 'BackgroundMonitoringService',
            message: 'Legacy persisted mainnet maps safely to realnet',
          },
          {
            schemaVersion: 2,
            spanId: 'spn_env_missing_4',
            stage: 9,
            eventType: 'ANDROID_ALERT_VALIDATED',
            status: 'PASS',
            severity: 'INFO',
            component: 'MainActivity.validateAlertData',
            message: 'Missing environment fails closed to unknown',
          },
          {
            schemaVersion: 2,
            spanId: 'spn_env_prod_5',
            stage: 9,
            eventType: 'ANDROID_DEDUP_DECISION',
            status: 'PASS',
            severity: 'INFO',
            environment: 'production',
            component: 'TradeAlertManager',
            message: 'Infrastructure production string must not become realnet',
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
      expect(records).toHaveLength(5);

      const getAttr = (rec: any, key: string) =>
        rec.attributes.find((a: any) => a.key === key)?.value?.stringValue;

      expect(getAttr(records[0], 'environment')).toBe('demo');
      expect(getAttr(records[0], 'cryptopulse.event_id')).toBe('legacy:spn_env_demo_1');
      expect(getAttr(records[1], 'environment')).toBe('realnet');
      expect(getAttr(records[2], 'environment')).toBe('realnet');
      expect(getAttr(records[3], 'environment')).toBe('unknown');
      expect(getAttr(records[4], 'environment')).toBe('unknown');
    });

    it('emitStageSpan never falls back to infrastructure overrideEnv.ENVIRONMENT', () => {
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
    });
  });

  describe('D3 — Clean type-safe Cloudflare Worker export & app.request() compatibility', () => {
    it('exports a pure plain ExportedHandler default object with only fetch and queue (no leaked Hono methods)', () => {
      expect(Object.getPrototypeOf(worker)).toBe(Object.prototype);
      expect(Object.keys(worker).sort()).toEqual(['fetch', 'queue']);
      expect(typeof worker.fetch).toBe('function');
      expect(typeof worker.queue).toBe('function');
      expect((worker as any).get).toBeUndefined();
      expect((worker as any).post).toBeUndefined();
      expect((worker as any).route).toBeUndefined();
      expect((worker as any).request).toBeUndefined();
    });

    it('preserves named Hono app export with app.request() test compatibility', async () => {
      expect(typeof namedApp.request).toBe('function');
      const res = await namedApp.request('/health', { method: 'GET' }, {
        ENVIRONMENT: 'production',
        JWT_SECRET: 'test-jwt-secret-key-32-chars-long!',
        ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef',
        RESEND_API_KEY: 're_test_123456789',
        ALLOWED_ORIGINS: 'https://app.cryptopulse.io',
        DB: {},
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.status).toBe('ok');
    });
  });

  describe('D4 — Queue fallback, retryable vs permanent classification, counters & scrubbed diagnostics', () => {
    it('falls back to TELEMETRY_QUEUE on retryable Grafana 429/5xx, returning QUEUE_ACCEPTED and HTTP 202', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(
        new Response('Rate limited', { status: 429, headers: { 'Retry-After': '17' } })
      ) as any;

      const sentEnvelopes: TelemetryQueueEnvelope[] = [];
      const mockQueue = {
        send: vi.fn(async (env: TelemetryQueueEnvelope) => {
          sentEnvelopes.push(env);
        }),
      };

      const testApp = buildClientTelemetryApp();
      const res = await testApp.fetch(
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

    it('does NOT enqueue permanent Grafana 4xx errors into TELEMETRY_QUEUE and surfaces HTTP 503 DELIVERY_FAILED', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(
        new Response('Unauthorized: invalid Basic credentials', { status: 401 })
      ) as any;
      const mockQueue = { send: vi.fn() };

      const testApp = buildClientTelemetryApp();
      const res = await testApp.fetch(
        makeClientTelemetryRequest([
          {
            schemaVersion: 2,
            spanId: 'spn_perm_401',
            stage: 9,
            eventType: 'ANDROID_FCM_RECEIVED',
            status: 'PASS',
            severity: 'INFO',
            environment: 'demo',
            component: 'FcmService',
            message: 'Permanent auth error must not flood queue',
          },
        ]),
        {
          ...prodLikeGrafanaEnv,
          TELEMETRY_QUEUE: mockQueue,
        }
      );

      expect(res.status).toBe(503);
      expect(mockQueue.send).not.toHaveBeenCalled();
      const body = (await res.json()) as any;
      expect(body.success).toBe(false);
      expect(body.deliveryStatus).toBe('DELIVERY_FAILED');
      expect(body.storedInFallback).toBe(false);
    });

    it('increments queueSendFailed once per failed batch (not per retry attempt) and preserves max Retry-After across chunks', async () => {
      // Two chunks (maxBatchSize = 1): chunk 0 gets Retry-After: 45, chunk 1 gets Retry-After: 5
      globalThis.fetch = vi
        .fn()
        // Chunk 0 (attempt 1 + 1 retry)
        .mockResolvedValueOnce(new Response('Too Many Requests', { status: 429, headers: { 'Retry-After': '45' } }))
        .mockResolvedValueOnce(new Response('Too Many Requests', { status: 429, headers: { 'Retry-After': '45' } }))
        // Chunk 1 (attempt 1 + 1 retry)
        .mockResolvedValueOnce(new Response('Too Many Requests', { status: 429, headers: { 'Retry-After': '5' } }))
        .mockResolvedValueOnce(new Response('Too Many Requests', { status: 429, headers: { 'Retry-After': '5' } })) as any;

      const failingQueue = {
        send: vi.fn().mockRejectedValue(new Error('queue_down access_token=secret123456')),
      };

      const emitter = new TelemetryEmitter({
        producer: 'crypto-pulse-backend',
        queue: failingQueue,
        grafanaOtlp: {
          endpoint: prodLikeGrafanaEnv.GRAFANA_OTLP_ENDPOINT,
          instanceId: prodLikeGrafanaEnv.GRAFANA_INSTANCE_ID,
          apiToken: prodLikeGrafanaEnv.GRAFANA_API_TOKEN,
          protocol: 'http/json',
          environment: 'production',
        },
        sinkMode: 'grafana',
        fallbackOnError: false,
        queueFallbackOnError: true,
        maxBatchSize: 1,
      });

      emitter.emit({ stage: 1, eventType: 'E1', status: 'PASS', component: 'Test', message: 'Event 1' });
      emitter.emit({ stage: 1, eventType: 'E2', status: 'PASS', component: 'Test', message: 'Event 2' });

      const result = await emitter.flushWithDetails();
      const stats = emitter.getHealthStats();

      // 2 chunks * 3 queue attempts = 6 calls, but exactly 2 failed events counted (NOT 6)
      expect(failingQueue.send).toHaveBeenCalledTimes(6);
      expect(stats.queueSendFailed).toBe(2);
      expect(result.failedEvents).toBe(2);
      expect(result.retryable).toBe(true);
      expect(result.retryAfterSeconds).toBe(45);
      expect(result.lastError).not.toContain('secret123456');
      expect(result.lastError).toContain('[REDACTED]');
    });

    it('worker.queue() handles ack, retryable Retry-After, permanent 4xx fast DLQ retry, scrubbed malformed diagnostics, and zero recursion', async () => {
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const fetchMock = vi
        .fn()
        // Message 1: succeeds -> ack()
        .mockResolvedValueOnce(new Response(null, { status: 204 }))
        // Message 2: retryable 429 with Retry-After: 42 (2 attempts inside forwardToGrafana)
        .mockResolvedValueOnce(new Response('Too Many Requests', { status: 429, headers: { 'Retry-After': '42' } }))
        .mockResolvedValueOnce(new Response('Too Many Requests', { status: 429, headers: { 'Retry-After': '42' } }))
        // Message 3: permanent 401 (no internal retry inside forwardToGrafana)
        .mockResolvedValueOnce(new Response('Invalid Bearer super_secret_token_999', { status: 401 }));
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

      const ackOk = vi.fn();
      const retryOk = vi.fn();
      const ackRateLimit = vi.fn();
      const retryRateLimit = vi.fn();
      const ackPerm = vi.fn();
      const retryPerm = vi.fn();
      const ackMalformed = vi.fn();
      const retryMalformed = vi.fn();

      const batch: any = {
        messages: [
          {
            id: 'msg_ok_1',
            attempts: 1,
            body: { batchId: 'bat_q_1', producer: 'android-app', producedAtMs: Date.now(), events: [makeEvent('spn_q_1')] },
            ack: ackOk,
            retry: retryOk,
          },
          {
            id: 'msg_429_2',
            attempts: 2,
            body: { batchId: 'bat_q_2', producer: 'crypto-pulse-backend', producedAtMs: Date.now(), events: [makeEvent('spn_q_2')] },
            ack: ackRateLimit,
            retry: retryRateLimit,
          },
          {
            id: 'msg_401_3',
            attempts: 1,
            body: { batchId: 'bat_q_3', producer: 'trading-bot-do', producedAtMs: Date.now(), events: [makeEvent('spn_q_3')] },
            ack: ackPerm,
            retry: retryPerm,
          },
          {
            id: 'msg_malformed_4',
            attempts: 1,
            body: { batchId: 'bat_q_4', producer: 'evil Bearer leaked_jwt_token_12345', producedAtMs: Date.now(), events: [makeEvent('spn_q_4')] },
            ack: ackMalformed,
            retry: retryMalformed,
          },
        ],
      };

      const recursiveQueueSpy = vi.fn();
      await worker.queue!(
        batch,
        {
          ...(prodLikeGrafanaEnv as any),
          TELEMETRY_QUEUE: { send: recursiveQueueSpy },
        },
        {} as ExecutionContext
      );

      // Message 1: delivered and acked
      expect(ackOk).toHaveBeenCalledTimes(1);
      expect(retryOk).not.toHaveBeenCalled();

      // Message 2: retryable 429 honors Retry-After: 42
      expect(ackRateLimit).not.toHaveBeenCalled();
      expect(retryRateLimit).toHaveBeenCalledWith({ delaySeconds: 42 });

      // Message 3: permanent 401 routes swiftly toward DLQ (delaySeconds: 0, NOT ack/silently dropped)
      expect(ackPerm).not.toHaveBeenCalled();
      expect(retryPerm).toHaveBeenCalledWith({ delaySeconds: 0 });

      // Message 4: malformed producer logs scrubbed diagnostic and routes swiftly toward DLQ (delaySeconds: 0)
      expect(ackMalformed).not.toHaveBeenCalled();
      expect(retryMalformed).toHaveBeenCalledWith({ delaySeconds: 0 });

      // Zero recursive queue sends
      expect(recursiveQueueSpy).not.toHaveBeenCalled();

      // All diagnostic logs must be scrubbed (zero secret leakage)
      const allLogged = consoleErrorSpy.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(allLogged).toContain('[TELEMETRY_QUEUE_FORWARD_FAILED]');
      expect(allLogged).toContain('[TELEMETRY_QUEUE_FORWARD_PERMANENT_FAILURE]');
      expect(allLogged).toContain('[TELEMETRY_QUEUE_MALFORMED_MESSAGE]');
      expect(allLogged).not.toContain('super_secret_token_999');
      expect(allLogged).not.toContain('leaked_jwt_token_12345');
    });

    it('reconciles backend/wrangler.toml top-level production bindings with existing production Worker configuration', () => {
      const wranglerPath = path.resolve(__dirname, '../../wrangler.toml');
      const toml = fs.readFileSync(wranglerPath, 'utf8');

      expect(toml).toContain('TELEMETRY_SINK_MODE = "grafana"');
      expect(toml).toContain('GRAFANA_OTLP_PROTOCOL = "http/protobuf"');
      expect(toml).toContain('TELEMETRY_DEPLOYMENT_ENVIRONMENT = "production"');
      expect(toml).toContain('TELEMETRY_FALLBACK_ON_ERROR = "false"');
      expect(toml).toContain('TELEMETRY_QUEUE_FALLBACK_ON_GRAFANA_ERROR = "true"');
      expect(toml).toContain('[[queues.producers]]');
      expect(toml).toContain('[[queues.consumers]]');
      expect(toml).toContain('queue = "cryptopulse-telemetry-production"');
      expect(toml).toContain('dead_letter_queue = "cryptopulse-telemetry-production-dlq"');
      expect(toml).not.toContain('STAGING_ISOLATION_MODE');
      expect(toml).not.toContain('MONITORING_SERVICE');
    });
  });

  describe('Option A — Live #499 Direct Market-Data Fallback & Telemetry Helper Preservation', () => {
    it('preserves PublicMarketDataService direct adapter fallback when PUBLIC_MARKET_COORDINATOR fails', async () => {
      const mockMarkets = [{ symbol: 'BTC/USDT:USDT', id: 'BTCUSDT', base: 'BTC', quote: 'USDT', active: true }];
      const fetchMarketsSpy = vi.fn().mockResolvedValue(mockMarkets);
      const getProviderSpy = vi.spyOn(ExchangeManager, 'getProvider').mockResolvedValue({
        fetchMarkets: fetchMarketsSpy,
      } as any);

      const failingCoordinatorEnv: any = {
        ENVIRONMENT: 'production',
        PUBLIC_MARKET_COORDINATOR: {
          idFromName: vi.fn().mockReturnValue('coord-id'),
          get: vi.fn().mockReturnValue({
            fetch: vi.fn().mockRejectedValue(new Error('Simulated Coordinator DO outage')),
          }),
        },
      };

      const service = new (PublicMarketDataService as any)();
      const result = await service.getMarkets(failingCoordinatorEnv, 'bybit', 'mainnet', 'india');

      expect(result).toEqual(mockMarkets);
      expect(getProviderSpy).toHaveBeenCalledTimes(1);
      expect(fetchMarketsSpy).toHaveBeenCalledTimes(1);
    });

    it('preserves live #499 MarketOpportunityScanner Stage 2 and Stage 4 telemetry helpers', async () => {
      const captured: any[] = [];
      const emitter = new TelemetryEmitter({
        producer: 'crypto-pulse-backend',
        grafanaOtlp: null,
        queue: null,
        httpFallback: null,
      });
      const emitSpy = vi.spyOn(emitter, 'emit').mockImplementation((ev: any) => {
        captured.push(ev);
        return { ...ev, spanId: 'spn_mock' };
      });

      const mockProvider: any = {
        fetchMarkets: vi.fn().mockResolvedValue([]),
        fetchTickers: vi.fn().mockResolvedValue([]),
        fetchCandles: vi.fn().mockResolvedValue([]),
        fetchKlines: vi.fn().mockResolvedValue([]),
      };
      const scanner = new MarketOpportunityScanner(mockProvider);

      await runWithTelemetryContext(
        { traceId: 'trc_scanner_opt_a', environment: 'demo', emitter },
        async () => {
          await scanner.scan({
            markets: [
              { symbol: 'BTC/USDT:USDT', id: 'BTCUSDT', base: 'BTC', quote: 'USDT', active: true, linear: true, type: 'swap', precision: { amount: 0.001, price: 0.1 }, limits: { amount: { min: 0.001 }, cost: { min: 5 } } },
              { symbol: 'MISS/USDT:USDT', id: 'MISSUSDT', base: 'MISS', quote: 'USDT', active: true, linear: true, type: 'swap', precision: { amount: 0.1, price: 0.01 }, limits: { amount: { min: 0.1 }, cost: { min: 5 } } },
            ],
            tickers: [
              { symbol: 'BTC/USDT:USDT', last: 65000, bid: 64999, ask: 65001, high: 67000, low: 63000, quoteVolume: 50_000_000, percentage: 2.1 },
            ],
          });
        }
      );

      expect(emitSpy).toHaveBeenCalled();
      const types = captured.map((e) => e.eventType);
      expect(types).toContain('TICKER_REJECTED');
      expect(types).toContain('TICKER_ELIGIBLE');
      expect(types).toContain('STAGE2_FILTER_SUMMARY');
      expect(types).toContain('STAGE4_TA_ANALYSIS');
      expect(captured.every((e) => e.environment === 'demo')).toBe(true);
    });

    it('preserves live #499 PublicMarketDataCoordinator PUBLIC_MARKET_COORDINATOR_REQUEST_FAILED error span without inheriting production env', async () => {
      const otlpBodies: any[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
          if (typeof init?.body === 'string') otlpBodies.push(JSON.parse(init.body));
          return new Response(null, { status: 204 });
        })
      );

      const waitUntilPromises: Promise<unknown>[] = [];
      const mockState: any = {
        waitUntil: (p: Promise<unknown>) => waitUntilPromises.push(p),
      };
      const coordinator = new PublicMarketDataCoordinator(mockState, {
        ...(prodLikeGrafanaEnv as any),
        GRAFANA_OTLP_PROTOCOL: 'http/json',
      });
      vi.spyOn(coordinator, 'getMarkets').mockRejectedValue(new Error('Upstream Bybit timeout'));

      const res = await coordinator.fetch(new Request('https://coordinator/markets?environment=demo&region=india'));
      expect(res.status).toBe(500);
      await Promise.allSettled(waitUntilPromises);

      expect(otlpBodies.length).toBeGreaterThanOrEqual(1);
      const allRecords = otlpBodies.flatMap((p) => p.resourceLogs[0].scopeLogs[0].logRecords);
      const errRec = allRecords.find((r: any) =>
        r.attributes.some((a: any) => a.key === 'event.type' && a.value.stringValue === 'PUBLIC_MARKET_COORDINATOR_REQUEST_FAILED')
      );
      expect(errRec).toBeDefined();
      const envAttr = errRec.attributes.find((a: any) => a.key === 'environment');
      expect(envAttr?.value?.stringValue).toBe('demo');
    });
  });
});
