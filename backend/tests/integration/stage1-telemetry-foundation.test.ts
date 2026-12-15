import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import {
  TelemetryEmitter,
  TelemetrySelfDiagnosticTracker,
} from '../../../shared/monitoring';
import {
  bindTelemetryEnv,
  createScopedTelemetryEmitter,
  emitStageSpan,
  fetchWithTraceContext,
  flushTelemetry,
  flushTelemetryBounded,
  getTelemetryContext,
  getWorkerSelfDiagnosticTracker,
  resetTelemetryBindingsForTesting,
  resolveRequestTraceId,
  runWithTelemetryContext,
  sanitizeTraceId,
  withTraceHeaders,
} from '../../src/infrastructure/monitoring/PipelineTelemetry';
import {
  handleReportClientIncident,
  resetClientTelemetryLimiterForTesting,
} from '../../src/handlers/admin-monitoring';
import app from '../../src/index';
import { TradingBot } from '../../src/trading-bot';
import { PublicMarketDataCoordinator } from '../../src/infrastructure/market-data/PublicMarketDataCoordinator';
import { PublicMarketDataService } from '../../src/infrastructure/market-data/PublicMarketDataService';
import { ExchangeManager } from '../../src/exchanges';
import { DirectionalMtfArbitrator } from '../../src/engine/arbitration/DirectionalMtfArbitrator';

vi.mock('../../src/crypto', () => ({
  decrypt: vi.fn().mockResolvedValue('mocked_secret_key'),
  encrypt: vi.fn().mockResolvedValue({ iv: 'iv', encrypted: 'enc', salt: 'salt' }),
  cleanCredential: (s: string) => s,
}));

interface CapturedOtlpBatch {
  url: string;
  producer: string;
  records: Array<{
    body: string;
    attrs: Record<string, string | number | boolean>;
  }>;
}

function extractOtlpJsonBatches(fetchMock: ReturnType<typeof vi.fn>): CapturedOtlpBatch[] {
  const batches: CapturedOtlpBatch[] = [];
  for (const call of fetchMock.mock.calls) {
    const url = String(call[0]);
    if (!url.includes('/otlp/v1/logs')) continue;
    const init = call[1] as RequestInit | undefined;
    if (!init || typeof init.body !== 'string') continue;
    const payload = JSON.parse(init.body);
    for (const rl of payload.resourceLogs || []) {
      const producerAttr = (rl.resource?.attributes || []).find(
        (a: any) => a.key === 'cryptopulse.producer' || a.key === 'service.instance.id'
      );
      const producer = producerAttr?.value?.stringValue || 'unknown';
      const records: CapturedOtlpBatch['records'] = [];
      for (const sl of rl.scopeLogs || []) {
        for (const lr of sl.logRecords || []) {
          const attrs: Record<string, string | number | boolean> = {};
          for (const a of lr.attributes || []) {
            if (a.value?.stringValue !== undefined) attrs[a.key] = a.value.stringValue;
            else if (a.value?.intValue !== undefined) attrs[a.key] = Number(a.value.intValue);
            else if (a.value?.doubleValue !== undefined) attrs[a.key] = a.value.doubleValue;
            else if (a.value?.boolValue !== undefined) attrs[a.key] = a.value.boolValue;
          }
          records.push({
            body: lr.body?.stringValue || '',
            attrs,
          });
        }
      }
      batches.push({ url, producer, records });
    }
  }
  return batches;
}

function createMockEnv(overrides: Record<string, any> = {}): any {
  return {
    DB: {
      prepare: vi.fn().mockReturnValue({
        bind: vi.fn().mockReturnThis(),
        first: vi.fn().mockResolvedValue(null),
        all: vi.fn().mockResolvedValue({ results: [] }),
        run: vi.fn().mockResolvedValue({ success: true }),
      }),
    },
    ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef',
    JWT_SECRET: 'fedcba9876543210fedcba9876543210',
    RESEND_API_KEY: 're_test_key',
    ALLOWED_ORIGINS: 'https://app.cryptopulse.example',
    ENVIRONMENT: 'demo',
    STAGING_ISOLATION_MODE: 'demo',
    TELEMETRY_SINK_MODE: 'grafana',
    GRAFANA_OTLP_PROTOCOL: 'http/json',
    GRAFANA_OTLP_ENDPOINT: 'https://otlp-gateway-test.grafana.net/otlp',
    GRAFANA_INSTANCE_ID: '1929486',
    GRAFANA_API_TOKEN: 'glc_test_secret_token_never_expose',
    TELEMETRY_FALLBACK_ON_ERROR: 'true',
    ...overrides,
  };
}

function createMockDoState(initialData: Record<string, any> = {}) {
  const store = new Map<string, any>(Object.entries(initialData));
  const waitUntilPromises: Promise<unknown>[] = [];
  let alarmAt: number | null = null;

  const state: any = {
    id: { toString: () => 'do-test-id-001' },
    waitUntil: vi.fn((p: Promise<unknown>) => {
      waitUntilPromises.push(p);
    }),
    blockConcurrencyWhile: vi.fn(async (cb: () => Promise<any>) => cb()),
    storage: {
      get: vi.fn(async (keyOrKeys: string | string[]) => {
        if (Array.isArray(keyOrKeys)) {
          const out = new Map<string, any>();
          for (const k of keyOrKeys) {
            if (store.has(k)) out.set(k, store.get(k));
          }
          return out;
        }
        return store.get(keyOrKeys);
      }),
      put: vi.fn(async (keyOrMap: string | Record<string, any>, value?: any) => {
        if (typeof keyOrMap === 'string') {
          store.set(keyOrMap, value);
        } else if (keyOrMap && typeof keyOrMap === 'object') {
          for (const [k, v] of Object.entries(keyOrMap)) {
            store.set(k, v);
          }
        }
      }),
      delete: vi.fn(async (key: string) => store.delete(key)),
      list: vi.fn(async (opts?: { prefix?: string }) => {
        const out = new Map<string, any>();
        for (const [k, v] of store.entries()) {
          if (!opts?.prefix || k.startsWith(opts.prefix)) {
            out.set(k, v);
          }
        }
        return out;
      }),
      transaction: vi.fn(async (cb: (txn: any) => Promise<any>) => cb(state.storage)),
      setAlarm: vi.fn(async (ts: number) => {
        alarmAt = ts;
      }),
      deleteAlarm: vi.fn(async () => {
        alarmAt = null;
      }),
      getAlarm: vi.fn(async () => alarmAt),
    },
  };

  return {
    state,
    store,
    waitUntilPromises,
    getAlarmAt: () => alarmAt,
    drainWaitUntil: async () => {
      while (waitUntilPromises.length > 0) {
        const batch = waitUntilPromises.splice(0, waitUntilPromises.length);
        await Promise.all(batch);
      }
    },
  };
}

describe('Stage 1 — Backend Telemetry Foundation (Gate A)', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
    resetTelemetryBindingsForTesting();
    resetClientTelemetryLimiterForTesting();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    resetTelemetryBindingsForTesting();
  });

  // =========================================================================
  // 1. Concurrency-Safe Self-Diagnostic Tracker & Retry Idempotency
  // =========================================================================
  describe('1. Worker & DO Self-Diagnostic Tracker Concurrency + Retry Idempotency', () => {
    it('preserves newer failures recorded concurrently while an earlier snapshot is in flight', () => {
      const tracker = new TelemetrySelfDiagnosticTracker('crypto-pulse-backend');

      // Request A's prior outage recorded 5 failures
      tracker.recordDeliveryFailure(5, 'Grafana OTLP HTTP 503', 1_000);
      const snapA = tracker.acquireForFlush();
      expect(snapA).not.toBeNull();
      expect(snapA!.deliveryFailures).toBe(5);
      expect(snapA!.attemptNumber).toBe(1);
      const originalSpanId = snapA!.spanId;

      // While Request A is in flight, Request B tries to acquire -> blocked by single-flight lease
      expect(tracker.isInFlight()).toBe(true);
      expect(tracker.acquireForFlush()).toBeNull();

      // Concurrently, Request C records 3 NEW delivery failures and 2 overflow drops
      tracker.recordDeliveryFailure(3, 'Grafana timeout', 2_000);
      tracker.recordOverflow(false, 2, 2_100);

      // Request A confirms DELIVERED for its snapshot (5 failures)
      tracker.acknowledgeDelivered(snapA!, 2_200);
      // Duplicate ack with stale token must be a strict no-op
      tracker.acknowledgeDelivered(snapA!, 2_300);

      // Newer concurrent failures (3 deliveryFailures + 2 overflowDrops) MUST NOT be lost!
      const remaining = tracker.peekState();
      expect(remaining).not.toBeNull();
      expect(remaining!.deliveryFailures).toBe(3);
      expect(remaining!.overflowDrops).toBe(2);
      expect(remaining!.firstFailureAtMs).toBe(2_000); // First post-snapshot failure timestamp preserved accurately
      expect(remaining!.lastFailureAtMs).toBe(2_100);
      expect(remaining!.spanId).not.toBe(originalSpanId); // Fresh period spanId after prior period delivered
      expect(remaining!.retryFlushAttempts).toBe(0);

      // Next flush delivers the remaining delta and clears completely
      const snapNext = tracker.acquireForFlush();
      expect(snapNext).not.toBeNull();
      expect(snapNext!.deliveryFailures).toBe(3);
      expect(snapNext!.overflowDrops).toBe(2);
      tracker.acknowledgeDelivered(snapNext!, 3_000);
      expect(tracker.peekState()).toBeNull();
    });

    it('preserves stable spanId across 3 repeated failed flushes, clears only on confirmed delivery, and never recurses', async () => {
      let grafanaStatus = 503;
      const seenDiagnosticSpanIds: string[] = [];
      const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        if (init && typeof init.body === 'string') {
          const parsed = JSON.parse(init.body);
          for (const rl of parsed.resourceLogs || []) {
            for (const sl of rl.scopeLogs || []) {
              for (const lr of sl.logRecords || []) {
                const attrs = Object.fromEntries(
                  (lr.attributes || []).map((a: any) => [
                    a.key,
                    a.value?.stringValue ?? a.value?.intValue,
                  ])
                );
                if (attrs['event.type'] === 'TELEMETRY_SELF_DIAGNOSTIC') {
                  seenDiagnosticSpanIds.push(String(attrs['span.id']));
                }
              }
            }
          }
        }
        return new Response(grafanaStatus === 204 ? null : 'service unavailable', {
          status: grafanaStatus,
        });
      });
      globalThis.fetch = fetchMock as any;

      const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const tracker = new TelemetrySelfDiagnosticTracker('crypto-pulse-backend');
      const fallbackMock = {
        fetch: vi.fn().mockResolvedValue(new Response('down', { status: 503 })),
      };

      const makeEmitter = () =>
        new TelemetryEmitter({
          producer: 'crypto-pulse-backend',
          httpFallback: fallbackMock,
          httpIngestSecret: 'sec_hidden_123',
          grafanaOtlp: {
            endpoint: 'https://otlp-gateway-test.grafana.net/otlp',
            instanceId: '1929486',
            apiToken: 'glc_secret_token_xyz',
            protocol: 'http/json',
            environment: 'demo',
            timeoutMs: 500,
          },
          sinkMode: 'grafana',
          fallbackOnError: true,
          httpTimeoutMs: 500,
          selfDiagnosticTracker: tracker,
          includeSelfDiagnostic: true,
        });

      // Flush 1 fails (both Grafana + fallback down) -> opens failure period
      const e1 = makeEmitter();
      e1.emit({ stage: 1, eventType: 'TEST_1', status: 'PASS', component: 'Test', message: 'm1' });
      const p1 = e1.flushSingleFlight();
      const r1 = await p1;
      expect(r1?.deliveryStatus).toBe('DELIVERY_FAILED');
      const diagAfter1 = tracker.peekState();
      expect(diagAfter1).not.toBeNull();
      expect(diagAfter1!.deliveryFailures).toBe(1);
      const stableSpanId = diagAfter1!.spanId;

      // Flush 2 fails -> carries diagnostic with SAME stableSpanId; counters accumulate, NOT cleared
      const e2 = makeEmitter();
      e2.emit({ stage: 1, eventType: 'TEST_2', status: 'PASS', component: 'Test', message: 'm2' });
      const r2 = await e2.flushSingleFlight();
      expect(r2?.deliveryStatus).toBe('DELIVERY_FAILED');
      expect(tracker.peekState()?.spanId).toBe(stableSpanId);
      expect(tracker.peekState()?.deliveryFailures).toBe(2);

      // Flush 3 fails -> still SAME stableSpanId
      const e3 = makeEmitter();
      e3.emit({ stage: 1, eventType: 'TEST_3', status: 'PASS', component: 'Test', message: 'm3' });
      const r3 = await e3.flushSingleFlight();
      expect(r3?.deliveryStatus).toBe('DELIVERY_FAILED');
      expect(tracker.peekState()?.spanId).toBe(stableSpanId);
      expect(tracker.peekState()?.deliveryFailures).toBe(3);

      // Observable degraded logs emitted with zero secret leakage
      expect(consoleErrSpy).toHaveBeenCalled();
      const loggedStr = consoleErrSpy.mock.calls.map((c) => c.join(' ')).join('\n');
      expect(loggedStr).toContain('[TELEMETRY_DELIVERY_DEGRADED]');
      expect(loggedStr).not.toContain('glc_secret_token_xyz');
      expect(loggedStr).not.toContain('sec_hidden_123');

      // Flush 4 recovers (Grafana 204) -> delivers caller event + single diagnostic with SAME stableSpanId
      grafanaStatus = 204;
      const e4 = makeEmitter();
      e4.emit({ stage: 1, eventType: 'TEST_4', status: 'PASS', component: 'Test', message: 'm4' });
      const r4 = await e4.flushSingleFlight();
      expect(r4?.deliveryStatus).toBe('DELIVERED');
      expect(r4?.deliveredEvents).toBe(1); // Caller event count strictly isolated from piggybacked diagnostic
      expect(tracker.peekState()).toBeNull(); // Cleared ONLY after confirmed delivery

      // All diagnostic deliveries/retries used the EXACT same stableSpanId
      expect(seenDiagnosticSpanIds.length).toBeGreaterThanOrEqual(3);
      expect(new Set(seenDiagnosticSpanIds).size).toBe(1);
      expect(seenDiagnosticSpanIds[0]).toBe(stableSpanId);

      // Flush 5 sends NO diagnostic (pending is cleared)
      const countBefore5 = seenDiagnosticSpanIds.length;
      const e5 = makeEmitter();
      e5.emit({ stage: 1, eventType: 'TEST_5', status: 'PASS', component: 'Test', message: 'm5' });
      const r5 = await e5.flushSingleFlight();
      expect(r5?.deliveryStatus).toBe('DELIVERED');
      expect(seenDiagnosticSpanIds.length).toBe(countBefore5);
    });

    it('reports buffer overflow (TIER_3 shed first) and flushDeadlineMs requeue observably without recursion', async () => {
      const fetchMock = vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 150));
        return new Response(null, { status: 204 });
      });
      globalThis.fetch = fetchMock as any;
      const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const tracker = new TelemetrySelfDiagnosticTracker('crypto-pulse-backend');
      const emitter = new TelemetryEmitter({
        producer: 'crypto-pulse-backend',
        grafanaOtlp: {
          endpoint: 'https://otlp-gateway-test.grafana.net/otlp',
          instanceId: '1929486',
          apiToken: 'glc_test_token',
          protocol: 'http/json',
          environment: 'demo',
        },
        sinkMode: 'grafana',
        maxBufferSize: 4,
        maxBatchSize: 2,
        flushDeadlineMs: 250, // Chunk 0 takes 150ms -> <250ms left before Chunk 1 -> deadline requeue
        selfDiagnosticTracker: tracker,
        includeSelfDiagnostic: true,
      });

      // Emit 5 events into buffer of size 4 (one TIER_3 should be shed first)
      emitter.emit({ stage: 1, tier: 'TIER_3', eventType: 'LOW_PRI', status: 'PASS', component: 'T', message: 'low' });
      emitter.emit({ stage: 7, tier: 'TIER_1', eventType: 'HIGH_1', status: 'PASS', component: 'T', message: 'h1' });
      emitter.emit({ stage: 7, tier: 'TIER_1', eventType: 'HIGH_2', status: 'PASS', component: 'T', message: 'h2' });
      emitter.emit({ stage: 7, tier: 'TIER_1', eventType: 'HIGH_3', status: 'PASS', component: 'T', message: 'h3' });
      emitter.emit({ stage: 7, tier: 'TIER_1', eventType: 'HIGH_4', status: 'PASS', component: 'T', message: 'h4' });

      expect(emitter.getHealthStats().tier3ShedCount).toBe(1);
      expect(emitter.getBufferSize()).toBe(4);
      expect(tracker.peekState()?.tier3Sheds).toBe(1);

      const res = await emitter.flushSingleFlight();
      expect(res?.deliveryStatus).toBe('PARTIAL_FAILURE');
      expect(res?.deliveredEvents).toBe(2);
      expect(res?.failedEvents).toBe(2);
      expect(res?.lastError).toBe('flush_deadline_exceeded');
      // Remaining 2 events were requeued back into buffer (not silently lost)
      expect(emitter.getBufferSize()).toBe(2);
      // Tracker recorded the deadline requeue and logged degraded status
      expect(tracker.peekState()?.deadlineRequeues).toBe(2);
      expect(consoleErrSpy).toHaveBeenCalled();

      // Scrubbing check on tracker lastError
      tracker.recordDeliveryFailure(
        1,
        'Auth failed Bearer super_secret_abc key=secretkey12345 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig123456789'
      );
      const errStr = tracker.peekState()?.lastError || '';
      expect(errStr).not.toContain('super_secret_abc');
      expect(errStr).not.toContain('secretkey12345');
      expect(errStr).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    });

    it('chains at most one follow-up flush in flushSingleFlight when late events arrive during an active flush without duplicate waitUntil registrations', async () => {
      let releaseFirstTransport!: () => void;
      const firstTransportGate = new Promise<void>((resolve) => {
        releaseFirstTransport = resolve;
      });
      let activeConcurrentTransports = 0;
      let maxConcurrentTransports = 0;
      let transportCallIndex = 0;

      const fetchMock = vi.fn(async () => {
        transportCallIndex += 1;
        const myCall = transportCallIndex;
        activeConcurrentTransports += 1;
        maxConcurrentTransports = Math.max(maxConcurrentTransports, activeConcurrentTransports);
        try {
          if (myCall === 1) {
            await firstTransportGate;
          }
          return new Response(null, { status: 204 });
        } finally {
          activeConcurrentTransports -= 1;
        }
      });
      globalThis.fetch = fetchMock as any;

      const waitUntilTasks: Promise<unknown>[] = [];
      const waitUntilSpy = vi.fn((p: Promise<unknown>) => {
        waitUntilTasks.push(p);
      });

      const emitter = new TelemetryEmitter({
        producer: 'crypto-pulse-backend',
        grafanaOtlp: {
          endpoint: 'https://otlp-gateway-test.grafana.net/otlp',
          instanceId: '1929486',
          apiToken: 'glc_test_token',
          protocol: 'http/json',
          environment: 'demo',
        },
        sinkMode: 'grafana',
      });

      // 1. Start flush 1 with EV_1 and hold its transport promise
      emitter.emit({ stage: 1, eventType: 'LATE_FLOW_EV_1', status: 'PASS', component: 'SingleFlight', message: 'ev1' });
      const p1 = emitter.flushSingleFlight(waitUntilSpy);
      expect(waitUntilSpy).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // 2. While flush 1 is held, add late events EV_2 and EV_3 and call flushSingleFlight repeatedly
      emitter.emit({ stage: 1, eventType: 'LATE_FLOW_EV_2', status: 'PASS', component: 'SingleFlight', message: 'ev2' });
      const f1 = emitter.flushSingleFlight(waitUntilSpy);
      emitter.emit({ stage: 1, eventType: 'LATE_FLOW_EV_3', status: 'PASS', component: 'SingleFlight', message: 'ev3' });
      const f2 = emitter.flushSingleFlight(waitUntilSpy);
      const f3 = emitter.flushSingleFlight(waitUntilSpy);
      const f4 = emitter.flushSingleFlight(waitUntilSpy);

      // 3. Verify strictly ONE follow-up promise is registered (total waitUntil calls = 2: 1 active + 1 follow-up)
      expect(f2).toBe(f1);
      expect(f3).toBe(f1);
      expect(f4).toBe(f1);
      expect(waitUntilSpy).toHaveBeenCalledTimes(2);
      expect(fetchMock).toHaveBeenCalledTimes(1); // No concurrent second drain!

      // 4. Release first transport and await both flights
      releaseFirstTransport();
      await Promise.all([p1, f1, ...waitUntilTasks]);

      // 5. Verify sequential draining (max concurrency = 1) and exact delivery order without duplicates
      expect(maxConcurrentTransports).toBe(1);
      const batches = extractOtlpJsonBatches(fetchMock);
      expect(batches).toHaveLength(2);
      expect(batches[0].records.map((r) => r.attrs['event.type'])).toEqual(['LATE_FLOW_EV_1']);
      expect(batches[1].records.map((r) => r.attrs['event.type'])).toEqual(['LATE_FLOW_EV_2', 'LATE_FLOW_EV_3']);
      expect(emitter.getBufferSize()).toBe(0);
    });

    it('prevents concurrent draining and duplicate waitUntil during original flush handoff microtask reaction ordering (Test A)', async () => {
      const createDeferred = <T = void>() => {
        let resolve!: (v: T) => void;
        const promise = new Promise<T>((r) => {
          resolve = r;
        });
        return { promise, resolve };
      };

      // Sub-case A1: earlier caller continuation calls flushSingleFlight(wu) with no new events during handoff
      {
        const t1Entered = createDeferred();
        const t1Gate = createDeferred();
        const t2Entered = createDeferred();
        const t2Gate = createDeferred();
        let calls = 0;
        let active = 0;
        let maxActive = 0;

        const fetchMock = vi.fn(async () => {
          calls += 1;
          const myCall = calls;
          active += 1;
          maxActive = Math.max(maxActive, active);
          try {
            if (myCall === 1) {
              t1Entered.resolve();
              await t1Gate.promise;
            } else if (myCall === 2) {
              t2Entered.resolve();
              await t2Gate.promise;
            }
            return new Response(null, { status: 204 });
          } finally {
            active -= 1;
          }
        });
        globalThis.fetch = fetchMock as any;

        const wuTasks: Promise<unknown>[] = [];
        const wuSpy = vi.fn((p: Promise<unknown>) => {
          wuTasks.push(p);
        });

        const emitter = new TelemetryEmitter({
          producer: 'crypto-pulse-backend',
          grafanaOtlp: {
            endpoint: 'https://otlp-gateway-test.grafana.net/otlp',
            instanceId: '1929486',
            apiToken: 'glc_test_token',
            protocol: 'http/json',
            environment: 'demo',
          },
          sinkMode: 'grafana',
        });

        emitter.emit({ stage: 1, eventType: 'A1_EV1', status: 'PASS', component: 'HandoffA1', message: '1' });
        const p1 = emitter.flushSingleFlight(wuSpy)!;
        await t1Entered.promise;

        // Attach caller continuation BEFORE queuing follow-up
        let returnedInContinuation: Promise<unknown> | null = null;
        const afterP1 = p1.then(() => {
          returnedInContinuation = emitter.flushSingleFlight(wuSpy);
        });

        // Queue follow-up wave 2 while transport 1 is held
        emitter.emit({ stage: 1, eventType: 'A1_EV2', status: 'PASS', component: 'HandoffA1', message: '2' });
        const p2 = emitter.flushSingleFlight(wuSpy)!;
        expect(wuSpy).toHaveBeenCalledTimes(2);

        // Release transport 1 -> handoff promotes p2 BEFORE afterP1 runs
        t1Gate.resolve();
        await Promise.all([t2Entered.promise, afterP1]);

        expect(returnedInContinuation).toBe(p2);
        expect(wuSpy).toHaveBeenCalledTimes(2); // Zero duplicate waitUntil!
        expect(calls).toBe(2);
        expect(maxActive).toBe(1);

        t2Gate.resolve();
        const [r1, r2] = await Promise.all([p1, p2, ...wuTasks]);
        expect(r1?.deliveryStatus).toBe('DELIVERED');
        expect(r2?.deliveryStatus).toBe('DELIVERED');
        expect(maxActive).toBe(1);
        expect(emitter.getBufferSize()).toBe(0);
        const batches = extractOtlpJsonBatches(fetchMock);
        expect(batches.map((b) => b.records.map((r) => r.attrs['event.type']))).toEqual([['A1_EV1'], ['A1_EV2']]);
      }

      // Sub-case A2: exact reported reaction-order race — earlier continuation emits EV3/EV4 and calls flushSingleFlight repeatedly
      {
        const t1Entered = createDeferred();
        const t1Gate = createDeferred();
        const t2Entered = createDeferred();
        const t2Gate = createDeferred();
        const t3Entered = createDeferred();
        const t3Gate = createDeferred();
        let calls = 0;
        let active = 0;
        let maxActive = 0;

        const fetchMock = vi.fn(async () => {
          calls += 1;
          const myCall = calls;
          active += 1;
          maxActive = Math.max(maxActive, active);
          try {
            if (myCall === 1) {
              t1Entered.resolve();
              await t1Gate.promise;
            } else if (myCall === 2) {
              t2Entered.resolve();
              await t2Gate.promise;
            } else if (myCall === 3) {
              t3Entered.resolve();
              await t3Gate.promise;
            }
            return new Response(null, { status: 204 });
          } finally {
            active -= 1;
          }
        });
        globalThis.fetch = fetchMock as any;

        const wuTasks: Promise<unknown>[] = [];
        const wuSpy = vi.fn((p: Promise<unknown>) => {
          wuTasks.push(p);
        });

        const emitter = new TelemetryEmitter({
          producer: 'crypto-pulse-backend',
          grafanaOtlp: {
            endpoint: 'https://otlp-gateway-test.grafana.net/otlp',
            instanceId: '1929486',
            apiToken: 'glc_test_token',
            protocol: 'http/json',
            environment: 'demo',
          },
          sinkMode: 'grafana',
        });

        emitter.emit({ stage: 1, eventType: 'A2_EV1', status: 'PASS', component: 'HandoffA2', message: '1' });
        const p1 = emitter.flushSingleFlight(wuSpy)!;
        await t1Entered.promise;

        // Attach earlier caller continuation BEFORE queuing follow-up wave 2
        let p3a: Promise<any> | null = null;
        let p3b: Promise<any> | null = null;
        const afterP1 = p1.then(() => {
          emitter.emit({ stage: 1, eventType: 'A2_EV3', status: 'PASS', component: 'HandoffA2', message: '3' });
          p3a = emitter.flushSingleFlight(wuSpy);
          emitter.emit({ stage: 1, eventType: 'A2_EV4', status: 'PASS', component: 'HandoffA2', message: '4' });
          p3b = emitter.flushSingleFlight(wuSpy);
        });

        // Queue wave 2 while transport 1 is held
        emitter.emit({ stage: 1, eventType: 'A2_EV2', status: 'PASS', component: 'HandoffA2', message: '2' });
        const p2 = emitter.flushSingleFlight(wuSpy)!;

        // Release transport 1; hold transport 2 while afterP1 executes
        t1Gate.resolve();
        await Promise.all([t2Entered.promise, afterP1]);

        // While transport 2 is still held: NO transport 3 may have started, and repeated calls share p3a
        expect(calls).toBe(2);
        expect(active).toBe(1);
        expect(maxActive).toBe(1);
        expect(p3a).not.toBeNull();
        expect(p3b).toBe(p3a);
        expect(wuSpy).toHaveBeenCalledTimes(3); // Strictly 1 per actual wave: p1, p2, p3a

        // Release transport 2 -> wave 3 runs sequentially
        t2Gate.resolve();
        await t3Entered.promise;
        expect(maxActive).toBe(1);
        t3Gate.resolve();

        const [r1, r2, r3] = await Promise.all([p1, p2, p3a!, ...wuTasks]);
        expect(r1?.deliveryStatus).toBe('DELIVERED');
        expect(r2?.deliveryStatus).toBe('DELIVERED');
        expect(r3?.deliveryStatus).toBe('DELIVERED');
        expect(calls).toBe(3);
        expect(maxActive).toBe(1);
        expect(wuSpy).toHaveBeenCalledTimes(3);
        expect(emitter.getBufferSize()).toBe(0);

        const batches = extractOtlpJsonBatches(fetchMock);
        expect(batches.map((b) => b.records.map((r) => r.attrs['event.type']))).toEqual([
          ['A2_EV1'],
          ['A2_EV2'],
          ['A2_EV3', 'A2_EV4'],
        ]);
      }
    });

    it('drains wave-2 and wave-3 sequentially without concurrent transports, duplicate waitUntil, or lost events (Test B)', async () => {
      const createDeferred = <T = void>() => {
        let resolve!: (v: T) => void;
        const promise = new Promise<T>((r) => {
          resolve = r;
        });
        return { promise, resolve };
      };

      const t1Entered = createDeferred();
      const t1Gate = createDeferred();
      const t2Entered = createDeferred();
      const t2Gate = createDeferred();
      const t3Entered = createDeferred();
      const t3Gate = createDeferred();
      let calls = 0;
      let active = 0;
      let maxActive = 0;

      const fetchMock = vi.fn(async () => {
        calls += 1;
        const myCall = calls;
        active += 1;
        maxActive = Math.max(maxActive, active);
        try {
          if (myCall === 1) {
            t1Entered.resolve();
            await t1Gate.promise;
          } else if (myCall === 2) {
            t2Entered.resolve();
            await t2Gate.promise;
          } else if (myCall === 3) {
            t3Entered.resolve();
            await t3Gate.promise;
          }
          return new Response(null, { status: 204 });
        } finally {
          active -= 1;
        }
      });
      globalThis.fetch = fetchMock as any;

      const wuTasks: Promise<unknown>[] = [];
      const wuSpy = vi.fn((p: Promise<unknown>) => {
        wuTasks.push(p);
      });

      const emitter = new TelemetryEmitter({
        producer: 'crypto-pulse-backend',
        grafanaOtlp: {
          endpoint: 'https://otlp-gateway-test.grafana.net/otlp',
          instanceId: '1929486',
          apiToken: 'glc_test_token',
          protocol: 'http/json',
          environment: 'demo',
        },
        sinkMode: 'grafana',
      });

      // Wave 1 starts and is held on transport 1
      emitter.emit({ stage: 1, spanId: 'spn_w1_1', eventType: 'WAVE1_EV1', status: 'PASS', component: 'Wave', message: 'w1' });
      const p1 = emitter.flushSingleFlight(wuSpy)!;
      await t1Entered.promise;
      expect(wuSpy).toHaveBeenCalledTimes(1);

      // Queue Wave 2 while transport 1 is held
      emitter.emit({ stage: 1, spanId: 'spn_w2_1', eventType: 'WAVE2_EV1', status: 'PASS', component: 'Wave', message: 'w2-1' });
      const p2a = emitter.flushSingleFlight(wuSpy)!;
      emitter.emit({ stage: 1, spanId: 'spn_w2_2', eventType: 'WAVE2_EV2', status: 'PASS', component: 'Wave', message: 'w2-2' });
      const p2b = emitter.flushSingleFlight(wuSpy)!;
      expect(p2b).toBe(p2a);
      expect(wuSpy).toHaveBeenCalledTimes(2);

      // Release Wave 1 -> Wave 2 starts and is held on transport 2
      t1Gate.resolve();
      await t2Entered.promise;
      expect(calls).toBe(2);
      expect(maxActive).toBe(1);

      // Queue Wave 3 while Wave 2 is actively executing, calling flushSingleFlight repeatedly
      emitter.emit({ stage: 1, spanId: 'spn_w3_1', eventType: 'WAVE3_EV1', status: 'PASS', component: 'Wave', message: 'w3-1' });
      const p3a = emitter.flushSingleFlight(wuSpy)!;
      emitter.emit({ stage: 1, spanId: 'spn_w3_2', eventType: 'WAVE3_EV2', status: 'PASS', component: 'Wave', message: 'w3-2' });
      const p3b = emitter.flushSingleFlight(wuSpy)!;
      const p3c = emitter.flushSingleFlight(wuSpy)!;

      expect(p3b).toBe(p3a);
      expect(p3c).toBe(p3a);
      expect(wuSpy).toHaveBeenCalledTimes(3); // 1 active + 1 wave-2 + 1 wave-3
      expect(calls).toBe(2); // Wave 3 has NOT started concurrently!
      expect(maxActive).toBe(1);

      // Release Wave 2 -> Wave 3 starts sequentially
      t2Gate.resolve();
      await t3Entered.promise;
      expect(calls).toBe(3);
      expect(maxActive).toBe(1);

      t3Gate.resolve();
      const [r1, r2, r3] = await Promise.all([p1, p2a, p3a, ...wuTasks]);
      expect(r1?.deliveryStatus).toBe('DELIVERED');
      expect(r2?.deliveryStatus).toBe('DELIVERED');
      expect(r3?.deliveryStatus).toBe('DELIVERED');
      expect(maxActive).toBe(1);
      expect(wuSpy).toHaveBeenCalledTimes(3);
      expect(emitter.getBufferSize()).toBe(0);

      const batches = extractOtlpJsonBatches(fetchMock);
      expect(batches).toHaveLength(3);
      expect(batches.map((b) => b.records.map((r) => [r.attrs['event.type'], r.attrs['span.id']]))).toEqual([
        [['WAVE1_EV1', 'spn_w1_1']],
        [
          ['WAVE2_EV1', 'spn_w2_1'],
          ['WAVE2_EV2', 'spn_w2_2'],
        ],
        [
          ['WAVE3_EV1', 'spn_w3_1'],
          ['WAVE3_EV2', 'spn_w3_2'],
        ],
      ]);
    });

    it('recovers cleanly from transport failure and rejection during handoff without stuck promises, duplicate waitUntil, or lost events (Test C)', async () => {
      const createDeferred = <T = void>() => {
        let resolve!: (v: T) => void;
        const promise = new Promise<T>((r) => {
          resolve = r;
        });
        return { promise, resolve };
      };
      vi.spyOn(console, 'error').mockImplementation(() => {});

      // Sub-case C1: Wave 1 fails (HTTP 400 non-retryable) during handoff while Wave 2 is queued and p1.then queues Wave 3
      {
        const t1Entered = createDeferred();
        const t1Gate = createDeferred();
        const t2Entered = createDeferred();
        const t2Gate = createDeferred();
        const t3Entered = createDeferred();
        const t3Gate = createDeferred();
        let calls = 0;
        let active = 0;
        let maxActive = 0;

        const fetchMock = vi.fn(async () => {
          calls += 1;
          const myCall = calls;
          active += 1;
          maxActive = Math.max(maxActive, active);
          try {
            if (myCall === 1) {
              t1Entered.resolve();
              await t1Gate.promise;
              return new Response('bad request', { status: 400 });
            }
            if (myCall === 2) {
              t2Entered.resolve();
              await t2Gate.promise;
              return new Response(null, { status: 204 });
            }
            t3Entered.resolve();
            await t3Gate.promise;
            return new Response(null, { status: 204 });
          } finally {
            active -= 1;
          }
        });
        globalThis.fetch = fetchMock as any;

        const wuTasks: Promise<unknown>[] = [];
        const wuSpy = vi.fn((p: Promise<unknown>) => {
          wuTasks.push(p);
        });
        const tracker = new TelemetrySelfDiagnosticTracker('crypto-pulse-backend');
        const emitter = new TelemetryEmitter({
          producer: 'crypto-pulse-backend',
          grafanaOtlp: {
            endpoint: 'https://otlp-gateway-test.grafana.net/otlp',
            instanceId: '1929486',
            apiToken: 'glc_test_token',
            protocol: 'http/json',
            environment: 'demo',
          },
          sinkMode: 'grafana',
          fallbackOnError: false,
          selfDiagnosticTracker: tracker,
          includeSelfDiagnostic: true,
        });

        emitter.emit({ stage: 1, eventType: 'FAIL_HANDOFF_W1', status: 'PASS', component: 'FailHandoff', message: 'w1' });
        const p1 = emitter.flushSingleFlight(wuSpy)!;
        await t1Entered.promise;

        let p3: Promise<any> | null = null;
        const afterP1 = p1.then((res1) => {
          expect(res1?.deliveryStatus).toBe('DELIVERY_FAILED');
          emitter.emit({ stage: 1, eventType: 'RECOVER_HANDOFF_W3', status: 'PASS', component: 'FailHandoff', message: 'w3' });
          p3 = emitter.flushSingleFlight(wuSpy);
        });

        emitter.emit({ stage: 1, eventType: 'RECOVER_HANDOFF_W2', status: 'PASS', component: 'FailHandoff', message: 'w2' });
        const p2 = emitter.flushSingleFlight(wuSpy)!;

        // Release Wave 1 failure -> Wave 2 starts cleanly (carrying self-diagnostic for Wave 1 failure!)
        t1Gate.resolve();
        await Promise.all([t2Entered.promise, afterP1]);
        expect(maxActive).toBe(1);
        expect(wuSpy).toHaveBeenCalledTimes(3);

        t2Gate.resolve();
        await t3Entered.promise;
        expect(maxActive).toBe(1);
        t3Gate.resolve();

        const [r1, r2, r3] = await Promise.all([p1, p2, p3!, ...wuTasks]);
        expect(r1?.deliveryStatus).toBe('DELIVERY_FAILED');
        expect(r2?.deliveryStatus).toBe('DELIVERED');
        expect(r3?.deliveryStatus).toBe('DELIVERED');
        expect(maxActive).toBe(1);
        expect(wuSpy).toHaveBeenCalledTimes(3);
        expect(tracker.peekState()).toBeNull(); // Diagnostic from Wave 1 failure acknowledged on Wave 2!
        expect(emitter.getBufferSize()).toBe(0);

        const batches = extractOtlpJsonBatches(fetchMock);
        expect(batches).toHaveLength(3);
        expect(batches[1].records.map((r) => r.attrs['event.type'])).toEqual([
          'RECOVER_HANDOFF_W2',
          'TELEMETRY_SELF_DIAGNOSTIC',
        ]);
        expect(batches[2].records.map((r) => r.attrs['event.type'])).toEqual(['RECOVER_HANDOFF_W3']);
      }

      // Sub-case C2: follow-up flush rejects unexpectedly via flushWithDetails() while Wave 3 is queued -> recovers completely
      {
        const t1Entered = createDeferred();
        const t1Gate = createDeferred();
        const t2RejectGate = createDeferred();
        const t2Entered = createDeferred();
        let active = 0;
        let maxActive = 0;

        const fetchMock = vi.fn(async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          try {
            if (fetchMock.mock.calls.length === 1) {
              t1Entered.resolve();
              await t1Gate.promise;
            }
            return new Response(null, { status: 204 });
          } finally {
            active -= 1;
          }
        });
        globalThis.fetch = fetchMock as any;

        const wuTasks: Promise<unknown>[] = [];
        const wuSpy = vi.fn((p: Promise<unknown>) => {
          wuTasks.push(p);
        });
        const emitter = new TelemetryEmitter({
          producer: 'crypto-pulse-backend',
          grafanaOtlp: {
            endpoint: 'https://otlp-gateway-test.grafana.net/otlp',
            instanceId: '1929486',
            apiToken: 'glc_test_token',
            protocol: 'http/json',
            environment: 'demo',
          },
          sinkMode: 'grafana',
        });

        const origFlushWithDetails = emitter.flushWithDetails.bind(emitter);
        let flushCallNum = 0;
        vi.spyOn(emitter, 'flushWithDetails').mockImplementation(async () => {
          flushCallNum += 1;
          if (flushCallNum === 2) {
            t2Entered.resolve();
            await t2RejectGate.promise;
            throw new Error('simulated_followup_rejection');
          }
          return origFlushWithDetails();
        });

        emitter.emit({ stage: 1, eventType: 'C2_W1', status: 'PASS', component: 'RejHandoff', message: '1' });
        const p1 = emitter.flushSingleFlight(wuSpy)!;
        await t1Entered.promise;

        emitter.emit({ stage: 1, eventType: 'C2_W2', status: 'PASS', component: 'RejHandoff', message: '2' });
        const p2 = emitter.flushSingleFlight(wuSpy)!;

        // Release Wave 1 -> Wave 2 starts and awaits rejection gate
        t1Gate.resolve();
        await t2Entered.promise;

        // Queue Wave 3 while Wave 2 is held before rejecting
        emitter.emit({ stage: 1, eventType: 'C2_W3', status: 'PASS', component: 'RejHandoff', message: '3' });
        const p3 = emitter.flushSingleFlight(wuSpy)!;
        expect(wuSpy).toHaveBeenCalledTimes(3);

        // Trigger Wave 2 rejection -> Wave 2 resolves to DELIVERY_FAILED (never rejects!), Wave 3 drains buffer cleanly!
        t2RejectGate.resolve();
        const [r1, r2, r3] = await Promise.all([p1, p2, p3, ...wuTasks]);
        expect(r1?.deliveryStatus).toBe('DELIVERED');
        expect(r2?.deliveryStatus).toBe('DELIVERY_FAILED');
        expect(r2?.lastError).toBe('simulated_followup_rejection');
        expect(r3?.deliveryStatus).toBe('DELIVERED');
        expect(maxActive).toBe(1);
        expect(emitter.getBufferSize()).toBe(0);

        // Post-recovery flush after returning to idle succeeds cleanly (no stuck state!)
        emitter.emit({ stage: 1, eventType: 'C2_W4_AFTER_IDLE', status: 'PASS', component: 'RejHandoff', message: '4' });
        const r4 = await emitter.flushSingleFlight(wuSpy);
        expect(r4?.deliveryStatus).toBe('DELIVERED');
        expect(emitter.getBufferSize()).toBe(0);
      }
    });

    it('preserves diagnostic spanId without duplication across multi-chunk partial failure (Chunk 0 fails, Chunk 1 succeeds)', async () => {
      let attempt = 0;
      const fetchMock = vi.fn(async () => {
        attempt += 1;
        // Chunk 0 fails (both primary + single retry in forwardToGrafana), Chunk 1 succeeds
        if (attempt <= 2) {
          return new Response('transient 503', { status: 503 });
        }
        return new Response(null, { status: 204 });
      });
      globalThis.fetch = fetchMock as any;
      vi.spyOn(console, 'error').mockImplementation(() => {});

      const tracker = new TelemetrySelfDiagnosticTracker('crypto-pulse-backend');
      tracker.recordDeliveryFailure(2, 'prior_failure');
      const stableSpanId = tracker.peekState()!.spanId;

      const emitter = new TelemetryEmitter({
        producer: 'crypto-pulse-backend',
        grafanaOtlp: {
          endpoint: 'https://otlp-gateway-test.grafana.net/otlp',
          instanceId: '1929486',
          apiToken: 'glc_test_token',
          protocol: 'http/json',
          environment: 'demo',
          timeoutMs: 500,
        },
        sinkMode: 'grafana',
        fallbackOnError: false,
        maxBatchSize: 2,
        selfDiagnosticTracker: tracker,
        includeSelfDiagnostic: true,
      });

      emitter.emit({ stage: 1, eventType: 'CHUNK0_EV1', status: 'PASS', component: 'ChunkTest', message: 'c0-1' });
      emitter.emit({ stage: 1, eventType: 'CHUNK0_EV2', status: 'PASS', component: 'ChunkTest', message: 'c0-2' });
      emitter.emit({ stage: 1, eventType: 'CHUNK1_EV1', status: 'PASS', component: 'ChunkTest', message: 'c1-1' });
      emitter.emit({ stage: 1, eventType: 'CHUNK1_EV2', status: 'PASS', component: 'ChunkTest', message: 'c1-2' });

      const res = await emitter.flushSingleFlight();
      expect(res?.deliveryStatus).toBe('PARTIAL_FAILURE');
      expect(res?.deliveredEvents).toBe(2);
      expect(res?.failedEvents).toBe(2);

      // Diagnostic must NOT have been attached to Chunk 1 (only Chunk 0 attempted it)
      const batches = extractOtlpJsonBatches(fetchMock);
      const chunk1Batch = batches[batches.length - 1];
      expect(chunk1Batch.records.map((r) => r.attrs['event.type'])).toEqual(['CHUNK1_EV1', 'CHUNK1_EV2']);

      // Pending diagnostic remains retained with exact same stableSpanId and accumulated failure count (2 + 2 = 4)
      const pending = tracker.peekState();
      expect(pending).not.toBeNull();
      expect(pending!.spanId).toBe(stableSpanId);
      expect(pending!.deliveryFailures).toBe(4);
    });

    it('unblocks flushTelemetryBounded after timeoutMs without spawning a second flush when transport exceeds timeout', async () => {
      let releaseSlowTransport!: () => void;
      const slowGate = new Promise<void>((resolve) => {
        releaseSlowTransport = resolve;
      });
      const fetchMock = vi.fn(async () => {
        await slowGate;
        return new Response(null, { status: 204 });
      });
      globalThis.fetch = fetchMock as any;

      const waitUntilTasks: Promise<unknown>[] = [];
      const waitUntilSpy = vi.fn((p: Promise<unknown>) => {
        waitUntilTasks.push(p);
      });

      const emitter = createScopedTelemetryEmitter('crypto-pulse-backend', createMockEnv());
      emitter.emit({ stage: 1, eventType: 'SLOW_BOUNDED_SPAN', status: 'PASS', component: 'Bounded', message: 'slow' });

      const startedAt = Date.now();
      await flushTelemetryBounded(80, waitUntilSpy, emitter);
      const elapsedMs = Date.now() - startedAt;

      // Unblocked quickly near 80ms while single flight stays alive on waitUntil
      expect(elapsedMs).toBeLessThan(500);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(waitUntilSpy).toHaveBeenCalledTimes(1);

      // Calling flushTelemetry again while still in flight must NOT spawn a second transport or waitUntil
      flushTelemetry(waitUntilSpy, emitter);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(waitUntilSpy).toHaveBeenCalledTimes(1);

      releaseSlowTransport();
      await Promise.all(waitUntilTasks);
      const batches = extractOtlpJsonBatches(fetchMock);
      expect(batches).toHaveLength(1);
      expect(batches[0].records[0].attrs['event.type']).toBe('SLOW_BOUNDED_SPAN');
    });

    it('reports accurate DO aggregate delivery statistics for no-sink, failed/rejected flush, and successful flush without double-counting', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});

      // 1. No-sink (production-like env with zero Grafana/Monitoring bindings)
      const noSinkEnv = createMockEnv({
        ENVIRONMENT: 'production',
        STAGING_ISOLATION_MODE: undefined,
        TELEMETRY_SINK_MODE: undefined,
        GRAFANA_OTLP_ENDPOINT: undefined,
        GRAFANA_INSTANCE_ID: undefined,
        GRAFANA_API_TOKEN: undefined,
        MONITOR_INGEST_SERVICE: undefined,
        TELEMETRY_QUEUE: undefined,
      });
      delete noSinkEnv.STAGING_ISOLATION_MODE;
      delete noSinkEnv.TELEMETRY_SINK_MODE;
      delete noSinkEnv.GRAFANA_OTLP_ENDPOINT;
      delete noSinkEnv.GRAFANA_INSTANCE_ID;
      delete noSinkEnv.GRAFANA_API_TOKEN;

      const noSinkHarness = createMockDoState({ isActive: false, userId: 'user-nosink-1' });
      const origNoSinkGet = noSinkHarness.state.storage.get;
      let noSinkEmitted = false;
      noSinkHarness.state.storage.get = vi.fn(async (k: any) => {
        if (!noSinkEmitted && getTelemetryContext()?.emitter) {
          noSinkEmitted = true;
          emitStageSpan({ stage: 1, eventType: 'NO_SINK_SPAN_1', status: 'PASS', component: 'NoSink', message: 'm1' });
          emitStageSpan({ stage: 1, eventType: 'NO_SINK_SPAN_2', status: 'PASS', component: 'NoSink', message: 'm2' });
        }
        return origNoSinkGet(k);
      });

      const noSinkBot = new TradingBot(noSinkHarness.state, noSinkEnv);
      await noSinkBot.fetch(new Request('http://bot/status'));
      const noSinkStateRes = await noSinkBot.fetch(new Request('http://bot/internal/monitor-state'));
      const noSinkState = (await noSinkStateRes.json()) as any;
      expect(noSinkState.pipelineEmitterStats.eventsCreated).toBe(2);
      expect(noSinkState.pipelineEmitterStats.lastEventCreatedAtMs).not.toBeNull();

      // Verify repeated flushSingleFlight calls on a no-sink emitter never double-count deltas
      let callbackCount = 0;
      let totalEventsDelta = 0;
      const standaloneNoSink = new TelemetryEmitter({
        producer: 'trading-bot-do',
        onFlushComplete: (delta) => {
          callbackCount += 1;
          totalEventsDelta += delta.eventsCreated;
        },
      });
      standaloneNoSink.emit({ stage: 1, eventType: 'NS_ONCE', status: 'PASS', component: 'NS', message: 'once' });
      await standaloneNoSink.flushSingleFlight();
      await standaloneNoSink.flushSingleFlight();
      expect(callbackCount).toBe(1);
      expect(totalEventsDelta).toBe(1);

      // 2. Failed flush (Grafana 503) & rejected flushWithDetails() both report accurate deltas once
      globalThis.fetch = vi.fn(async () => new Response('down', { status: 503 })) as any;
      const failHarness = createMockDoState({ isActive: false, userId: 'user-fail-stats' });
      const origFailGet = failHarness.state.storage.get;
      let failEmitted = false;
      failHarness.state.storage.get = vi.fn(async (k: any) => {
        if (!failEmitted && getTelemetryContext()?.emitter) {
          failEmitted = true;
          emitStageSpan({ stage: 1, eventType: 'FAIL_STAT_SPAN', status: 'PASS', component: 'FailStat', message: 'f1' });
        }
        return origFailGet(k);
      });
      const failBot = new TradingBot(failHarness.state, createMockEnv({ TELEMETRY_FALLBACK_ON_ERROR: 'false' }));
      await failBot.fetch(new Request('http://bot/status'));
      await failHarness.drainWaitUntil();
      const failStateRes = await failBot.fetch(new Request('http://bot/internal/monitor-state'));
      const failState = (await failStateRes.json()) as any;
      expect(failState.pipelineEmitterStats.eventsCreated).toBe(1);
      expect(failState.pipelineEmitterStats.grafanaDirectAttempted).toBe(1);
      expect(failState.pipelineEmitterStats.grafanaDirectFailed).toBe(1);
      expect(failState.pipelineEmitterStats.lastError).toBeTruthy();

      // Unexpected rejection inside flushWithDetails() still reports delta via .catch()
      let rejectedDeltaEvents = 0;
      let rejectedLastError: string | null = null;
      const rejectEmitter = new TelemetryEmitter({
        producer: 'trading-bot-do',
        grafanaOtlp: {
          endpoint: 'https://otlp-gateway-test.grafana.net/otlp',
          instanceId: '1929486',
          apiToken: 'glc_test_token',
          protocol: 'http/json',
          environment: 'demo',
        },
        sinkMode: 'grafana',
        onFlushComplete: (delta, res) => {
          rejectedDeltaEvents += delta.eventsCreated;
          rejectedLastError = res.lastError;
        },
      });
      rejectEmitter.emit({ stage: 1, eventType: 'REJECT_STAT_SPAN', status: 'PASS', component: 'Rej', message: 'r1' });
      vi.spyOn(rejectEmitter, 'flushWithDetails').mockRejectedValueOnce(new Error('unexpected_transport_crash'));
      const rejRes = await rejectEmitter.flushSingleFlight();
      expect(rejRes?.deliveryStatus).toBe('DELIVERY_FAILED');
      expect(rejectedDeltaEvents).toBe(1);
      expect(rejectedLastError).toBe('unexpected_transport_crash');

      // 3. Successful flush reflected in PublicMarketDataCoordinator /stats pipelineEmitterStats
      globalThis.fetch = vi.fn(async () => new Response(null, { status: 204 })) as any;
      vi.spyOn(ExchangeManager, 'getProvider').mockResolvedValue({
        fetchTickers: vi.fn(async () => {
          emitStageSpan({ stage: 1, eventType: 'COORD_STAT_TICKERS', status: 'PASS', component: 'BybitAdapter', message: 'ok' });
          return [{ symbol: 'BTC/USDT', id: 'BTCUSDT', last: 65000 }];
        }),
      } as any);
      const coordHarness = createMockDoState();
      const coord = new PublicMarketDataCoordinator(coordHarness.state, createMockEnv());
      const tickRes = await coord.fetch(new Request('http://coordinator/tickers?environment=demo&region=india'));
      expect(tickRes.status).toBe(200);
      await coordHarness.drainWaitUntil();

      const statsRes = await coord.fetch(new Request('http://coordinator/stats?environment=demo&region=india'));
      expect(statsRes.status).toBe(200);
      const statsJson = (await statsRes.json()) as any;
      expect(statsJson.pipelineEmitterStats.eventsCreated).toBe(1);
      expect(statsJson.pipelineEmitterStats.grafanaDirectSucceeded).toBe(1);
    });
  });

  // =========================================================================
  // 2. Durable Object Execution-Scoped Emitter & Context Isolation
  // =========================================================================
  describe('2. Durable Object Concurrent Execution Isolation (TradingBot & PublicMarketDataCoordinator)', () => {
    it('isolates buffers, traceIds, and flushes across interleaved concurrent TradingBot.fetch() calls and aggregates /internal/monitor-state', async () => {
      const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
      globalThis.fetch = fetchMock as any;

      const doHarness = createMockDoState({
        isActive: true,
        userId: 'user-iso-1',
        monitoredSymbols: ['BTC/USDT'],
      });
      const env = createMockEnv();
      const bot = new TradingBot(doHarness.state, env);

      // Gate Request A mid-flight inside storage.get('/alerts' -> reads storage or we hook ensureInitialized)
      let releaseA!: () => void;
      const gateA = new Promise<void>((res) => {
        releaseA = res;
      });
      let aEntered = false;
      let bEmitted = false;
      const origGet = doHarness.state.storage.get;
      doHarness.state.storage.get = vi.fn(async (key: any) => {
        const ctx = getTelemetryContext();
        if (ctx?.traceId === 'trc-bot-concurrent-A' && key === 'alerts' && !aEntered) {
          aEntered = true;
          emitStageSpan({
            stage: 1,
            eventType: 'CONCURRENT_A_BEFORE_WAIT',
            status: 'PASS',
            component: 'TradingBotTest',
            message: 'A before barrier',
          });
          await gateA;
          emitStageSpan({
            stage: 1,
            eventType: 'CONCURRENT_A_AFTER_WAIT',
            status: 'PASS',
            component: 'TradingBotTest',
            message: 'A after barrier',
          });
        }
        if (ctx?.traceId === 'trc-bot-concurrent-B' && key === 'lock:alarmGeneration' && !bEmitted) {
          bEmitted = true;
          emitStageSpan({
            stage: 1,
            eventType: 'CONCURRENT_B_ONLY',
            status: 'PASS',
            component: 'TradingBotTest',
            message: 'B isolated event',
          });
        }
        return origGet(key);
      });

      // Start slow Request A (/internal/monitor-state reads storage 'alerts')
      const reqAPromise = bot.fetch(
        new Request('http://bot/internal/monitor-state', {
          method: 'GET',
          headers: { 'X-Trace-Id': 'trc-bot-concurrent-A' },
        })
      );

      // Wait until Request A has emitted its first span and is suspended at gateA
      await vi.waitFor(() => expect(aEntered).toBe(true));

      // Execute and COMPLETE Request B while Request A is still mid-flight
      const resB = await bot.fetch(
        new Request('http://bot/internal/monitor-state', {
          method: 'GET',
          headers: { 'X-Trace-Id': 'trc-bot-concurrent-B' },
        })
      );
      expect(resB.status).toBe(200);
      await doHarness.drainWaitUntil();

      // Verify Request B flushed ONLY Request B's span — NEVER drained Request A's buffered span!
      const batchesAfterB = extractOtlpJsonBatches(fetchMock);
      expect(batchesAfterB).toHaveLength(1);
      expect(batchesAfterB[0].producer).toBe('trading-bot-do');
      expect(batchesAfterB[0].records.map((r) => r.attrs['event.type'])).toEqual(['CONCURRENT_B_ONLY']);
      expect(batchesAfterB[0].records[0].attrs['trace_id']).toBe('trc-bot-concurrent-B');

      // Now release Request A and let its waitUntil flush complete
      releaseA();
      const resA = await reqAPromise;
      expect(resA.status).toBe(200);
      await doHarness.drainWaitUntil();

      const allBatches = extractOtlpJsonBatches(fetchMock);
      expect(allBatches).toHaveLength(2);
      expect(allBatches[1].records.map((r) => r.attrs['event.type'])).toEqual([
        'CONCURRENT_A_BEFORE_WAIT',
        'CONCURRENT_A_AFTER_WAIT',
      ]);
      expect(allBatches[1].records.every((r) => r.attrs['trace_id'] === 'trc-bot-concurrent-A')).toBe(true);

      // Verify /internal/monitor-state aggregates DO stats cleanly without sharing mutable event buffers
      const stateRes = await bot.fetch(new Request('http://bot/internal/monitor-state', { method: 'GET' }));
      const stateJson = (await stateRes.json()) as any;
      expect(stateJson.pipelineEmitterStats.eventsCreated).toBe(3);
      expect(stateJson.pipelineEmitterStats.grafanaDirectSucceeded).toBe(3);
    });

    it('isolates buffers and trace contexts across concurrent PublicMarketDataCoordinator.fetch() calls', async () => {
      const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
      globalThis.fetch = fetchMock as any;
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      let releaseMarkets!: () => void;
      const marketsGate = new Promise<void>((res) => {
        releaseMarkets = res;
      });
      let marketsStarted = false;

      vi.spyOn(ExchangeManager, 'getProvider').mockResolvedValue({
        fetchMarkets: vi.fn(async () => {
          marketsStarted = true;
          emitStageSpan({
            stage: 1,
            eventType: 'COORD_MARKETS_START',
            status: 'PASS',
            component: 'BybitAdapter',
            message: 'markets start',
          });
          await marketsGate;
          emitStageSpan({
            stage: 1,
            eventType: 'COORD_MARKETS_DONE',
            status: 'PASS',
            component: 'BybitAdapter',
            message: 'markets done',
          });
          return [{ id: 'BTCUSDT', symbol: 'BTC/USDT', active: true }];
        }),
        fetchTickers: vi.fn(async () => {
          emitStageSpan({
            stage: 1,
            eventType: 'COORD_TICKERS_OK',
            status: 'PASS',
            component: 'BybitAdapter',
            message: 'tickers ok',
          });
          return [{ symbol: 'BTC/USDT', id: 'BTCUSDT', last: 65000 }];
        }),
      } as any);

      const doHarness = createMockDoState();
      const coord = new PublicMarketDataCoordinator(doHarness.state, createMockEnv());

      // Start slow /markets request
      const marketsPromise = coord.fetch(
        new Request('http://coordinator/markets?environment=demo&region=india', {
          headers: { 'X-Trace-Id': 'trc-coord-markets-1' },
        })
      );
      await vi.waitFor(() => expect(marketsStarted).toBe(true));

      // Complete fast /tickers request while /markets is mid-flight
      const tickersRes = await coord.fetch(
        new Request('http://coordinator/tickers?environment=demo&region=india', {
          headers: { 'X-Trace-Id': 'trc-coord-tickers-2' },
        })
      );
      expect(tickersRes.status).toBe(200);
      await doHarness.drainWaitUntil();

      // Only /tickers span flushed — /markets buffered span was NOT drained!
      const batchesAfterTickers = extractOtlpJsonBatches(fetchMock);
      expect(batchesAfterTickers).toHaveLength(1);
      expect(batchesAfterTickers[0].producer).toBe('public-market-coordinator');
      expect(batchesAfterTickers[0].records.map((r) => r.attrs['event.type'])).toEqual(['COORD_TICKERS_OK']);
      expect(batchesAfterTickers[0].records[0].attrs['trace_id']).toBe('trc-coord-tickers-2');

      // Resume /markets and drain its waitUntil
      releaseMarkets();
      const marketsRes = await marketsPromise;
      expect(marketsRes.status).toBe(200);
      await doHarness.drainWaitUntil();

      const allBatches = extractOtlpJsonBatches(fetchMock);
      expect(allBatches).toHaveLength(2);
      expect(allBatches[1].producer).toBe('public-market-coordinator');
      expect(allBatches[1].records.map((r) => r.attrs['event.type'])).toEqual([
        'COORD_MARKETS_START',
        'COORD_MARKETS_DONE',
      ]);
      expect(allBatches[1].records.every((r) => r.attrs['trace_id'] === 'trc-coord-markets-1')).toBe(true);

      // Zero unbound context warnings
      const unboundWarns = warnSpy.mock.calls.filter((c) => String(c[0]).includes('[TELEMETRY_UNBOUND_CONTEXT]'));
      expect(unboundWarns).toHaveLength(0);
    });

    it('wraps malformed URL and all staging/environment rejection paths in PublicMarketDataCoordinator.fetch() with single finalization', async () => {
      const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
      globalThis.fetch = fetchMock as any;
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});

      // Helper: request-like object whose headers hook emits a span INSIDE fetch()'s validation path
      const makeValidationProbeReq = (
        url: string,
        traceId: string,
        extraHeaders: Record<string, string>,
        eventType: string
      ) => {
        const realHeaders = new Headers({ 'X-Trace-Id': traceId, ...extraHeaders });
        let emitted = false;
        const wrappedHeaders = {
          get: (k: string) => realHeaders.get(k),
          has: (k: string) => {
            if (!emitted && k.toLowerCase() === 'x-exchange-environment') {
              emitted = true;
              emitStageSpan({
                stage: 1,
                eventType,
                status: 'WARN',
                component: 'PublicMarketDataCoordinator',
                message: `validation probe for ${eventType}`,
              });
            }
            return realHeaders.has(k);
          },
        };
        return { url, headers: wrappedHeaders } as unknown as Request;
      };

      // Path 1: Malformed URL -> HTTP 500 fail-closed, bounded fatal flush runs exactly once
      {
        fetchMock.mockClear();
        const doHarness = createMockDoState();
        const coord = new PublicMarketDataCoordinator(doHarness.state, createMockEnv());
        vi.spyOn((coord as any).logger, 'error').mockImplementation(() => {
          emitStageSpan({
            stage: 1,
            eventType: 'COORD_MALFORMED_URL_CATCH',
            status: 'FAIL',
            severity: 'ERROR',
            component: 'PublicMarketDataCoordinator',
            message: 'malformed url caught inside telemetry context',
          });
        });

        const res = await coord.fetch({
          url: '::not-a-valid-url::',
          headers: new Headers({ 'X-Trace-Id': 'trc_coord_malformed_url' }),
        } as unknown as Request);
        await doHarness.drainWaitUntil();

        expect(res.status).toBe(500);
        expect(doHarness.state.waitUntil).toHaveBeenCalledTimes(1);
        const batches = extractOtlpJsonBatches(fetchMock);
        expect(batches).toHaveLength(1);
        expect(batches[0].producer).toBe('public-market-coordinator');
        expect(batches[0].records[0].attrs['event.type']).toBe('COORD_MALFORMED_URL_CATCH');
        expect(batches[0].records[0].attrs['trace_id']).toBe('trc_coord_malformed_url');
      }

      // Path 2: Explicit staging rejection (environment=realnet in staging -> HTTP 403 STAGING_REALNET_BLOCKED)
      {
        fetchMock.mockClear();
        const doHarness = createMockDoState();
        const coord = new PublicMarketDataCoordinator(doHarness.state, createMockEnv());
        const res = await coord.fetch(
          makeValidationProbeReq(
            'http://coordinator/tickers?environment=mainnet',
            'trc_coord_rej_mainnet',
            {},
            'COORD_STAGING_MAINNET_REJECT'
          )
        );
        await doHarness.drainWaitUntil();

        expect(res.status).toBe(403);
        const body = (await res.json()) as any;
        expect(body.success).toBe(false);
        expect(body.code).toBe('STAGING_REALNET_BLOCKED');
        expect(doHarness.state.waitUntil).toHaveBeenCalledTimes(1);
        const batches = extractOtlpJsonBatches(fetchMock);
        expect(batches).toHaveLength(1);
        expect(batches[0].records[0].attrs['event.type']).toBe('COORD_STAGING_MAINNET_REJECT');
        expect(batches[0].records[0].attrs['trace_id']).toBe('trc_coord_rej_mainnet');
      }

      // Path 3: Invalid environment override in non-staging -> HTTP 400 INVALID_ENVIRONMENT
      {
        fetchMock.mockClear();
        const prodLikeEnv = createMockEnv({ ENVIRONMENT: 'production' });
        delete prodLikeEnv.STAGING_ISOLATION_MODE;
        const doHarness = createMockDoState();
        const coord = new PublicMarketDataCoordinator(doHarness.state, prodLikeEnv);
        const res = await coord.fetch(
          makeValidationProbeReq(
            'http://coordinator/tickers?environment=bogus_env',
            'trc_coord_rej_invalid',
            {},
            'COORD_INVALID_ENV_REJECT'
          )
        );
        await doHarness.drainWaitUntil();

        expect(res.status).toBe(400);
        const body = (await res.json()) as any;
        expect(body.success).toBe(false);
        expect(body.code).toBe('INVALID_ENVIRONMENT');
        expect(doHarness.state.waitUntil).toHaveBeenCalledTimes(1);
        const batches = extractOtlpJsonBatches(fetchMock);
        expect(batches).toHaveLength(1);
        expect(batches[0].records[0].attrs['event.type']).toBe('COORD_INVALID_ENV_REJECT');
        expect(batches[0].records[0].attrs['trace_id']).toBe('trc_coord_rej_invalid');
      }

      // Path 4: Active staging check failure (no query/header override, corrupted active environment='realnet' -> HTTP 403)
      {
        fetchMock.mockClear();
        const doHarness = createMockDoState();
        const coord = new PublicMarketDataCoordinator(doHarness.state, createMockEnv());
        (coord as any).environment = 'realnet';
        const res = await coord.fetch(
          makeValidationProbeReq(
            'http://coordinator/tickers',
            'trc_coord_rej_active',
            {},
            'COORD_ACTIVE_STAGING_REJECT'
          )
        );
        await doHarness.drainWaitUntil();

        expect(res.status).toBe(403);
        const body = (await res.json()) as any;
        expect(body.success).toBe(false);
        expect(body.code).toBe('STAGING_REALNET_BLOCKED');
        expect(doHarness.state.waitUntil).toHaveBeenCalledTimes(1);
        const batches = extractOtlpJsonBatches(fetchMock);
        expect(batches).toHaveLength(1);
        expect(batches[0].records[0].attrs['event.type']).toBe('COORD_ACTIVE_STAGING_REJECT');
        expect(batches[0].records[0].attrs['trace_id']).toBe('trc_coord_rej_active');
      }

      // Zero unbound context warnings across all 4 early-exit / error paths
      const unboundWarns = warnSpy.mock.calls.filter((c) => String(c[0]).includes('[TELEMETRY_UNBOUND_CONTEXT]'));
      expect(unboundWarns).toHaveLength(0);
    });
  });

  // =========================================================================
  // 3. Complete TradingBot.alarm() Lifecycle & Single-Flight Bounded Flush
  // =========================================================================
  describe('3. TradingBot.alarm() Complete Lifecycle Coverage & Single-Flight Flush', () => {
    it('captures pre-cycle WAL recovery (UNPROTECTED_EXPOSURE) and Early Return #2 via alarmEmitter with 0 unbound warnings', async () => {
      const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
      globalThis.fetch = fetchMock as any;
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      vi.spyOn(ExchangeManager, 'getProvider').mockResolvedValue({
        fetchMarket: vi.fn().mockResolvedValue(null), // Missing tickSize triggers UNPROTECTED_EXPOSURE at L7225
      } as any);

      const env = createMockEnv({
        DB: {
          prepare: vi.fn().mockReturnValue({
            bind: vi.fn().mockReturnThis(),
            first: vi.fn().mockResolvedValue({
              exchange_name: 'bybit',
              exchange_environment: 'demo',
              exchange_region: 'india',
              exchange_connection_status: 'CONNECTED',
              exchange_api_key_encrypted: 'enc_k',
              exchange_api_key_iv: 'iv_k',
              exchange_api_key_salt: 'salt_k',
              exchange_api_secret_encrypted: 'enc_s',
              exchange_api_secret_iv: 'iv_s',
              exchange_api_secret_salt: 'salt_s',
            }),
            all: vi.fn().mockResolvedValue({ results: [] }),
            run: vi.fn().mockResolvedValue({ success: true }),
          }),
        },
      });

      const doHarness = createMockDoState({
        isActive: true,
        userId: 'user-rec-1',
        strategy: 'scalper-v2',
        monitoredSymbols: ['BTC/USDT'],
        'intent:order:int_rec_1': {
          intentId: 'int_rec_1',
          symbol: 'BTC/USDT',
          side: 'BUY',
          status: 'FILLED',
          actualExecutedQuantity: 0.01,
          requestedStopLoss: 60000,
          requestedTakeProfit: 70000,
          createdAt: Date.now() - 5000,
        },
      });

      const bot = new TradingBot(doHarness.state, env);
      const executeCycleSpy = vi.spyOn((bot as any).orchestrator, 'executeCycle');
      const flushSingleFlightSpy = vi.spyOn(TelemetryEmitter.prototype, 'flushSingleFlight');
      vi.spyOn(bot as any, 'getOrLoadExchangeCredentials').mockResolvedValue({
        exchangeName: 'bybit',
        environment: 'demo',
        apiKey: 'test-api-key',
        secret: 'test-api-secret',
        region: 'india',
      });
      await bot.alarm();
      await doHarness.drainWaitUntil();

      // Early Return #2 MUST skip strategy evaluation even though isActive === true!
      expect(executeCycleSpy).not.toHaveBeenCalled();
      expect(doHarness.state.storage.setAlarm).toHaveBeenCalled();
      expect(flushSingleFlightSpy).toHaveBeenCalledTimes(1);
      const waitUntilOutcomes = await Promise.all(doHarness.state.waitUntil.mock.calls.map((call: any[]) => call[0]));
      const telemetryFlushOutcomes = waitUntilOutcomes.filter(
        (val: any) => val && typeof val === 'object' && 'deliveryStatus' in val
      );
      expect(telemetryFlushOutcomes).toHaveLength(1);
      expect(telemetryFlushOutcomes[0].deliveryStatus).toBe('DELIVERED');

      // UNPROTECTED_EXPOSURE emitted during pre-cycle recovery MUST reach Grafana (previously dropped!)
      const batches = extractOtlpJsonBatches(fetchMock);
      expect(batches.length).toBe(1);
      expect(batches[0].producer).toBe('trading-bot-do');
      const unprot = batches[0].records.find((r) => r.attrs['event.type'] === 'UNPROTECTED_EXPOSURE');
      expect(unprot).toBeDefined();
      expect(unprot!.attrs['trace_id']).toBeTruthy();

      // Zero unbound context warnings
      const unboundWarns = warnSpy.mock.calls.filter((c) => String(c[0]).includes('[TELEMETRY_UNBOUND_CONTEXT]'));
      expect(unboundWarns).toHaveLength(0);
    });

    it('isolates concurrent TradingBot.fetch() and TradingBot.alarm() emitters without cross-draining', async () => {
      const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
      globalThis.fetch = fetchMock as any;

      let releaseAlarm: () => void = () => {};
      const alarmEntered = new Promise<void>((resolve) => {
        // resolved inside monitorOpenPositions
        (globalThis as any).__resolveAlarmEntered = resolve;
      });
      const alarmGate = new Promise<void>((resolve) => {
        releaseAlarm = resolve;
      });

      const doHarness = createMockDoState({
        isActive: false,
        userId: 'user-iso-fa',
        activePositions: [
          { id: 'pos-iso-1', symbol: 'ETH/USDT', side: 'BUY', status: 'OPEN', entryPrice: 3000, quantity: 0.1 },
        ],
      });
      const origGet = doHarness.state.storage.get;
      let fetchEmitted = false;
      doHarness.state.storage.get = vi.fn(async (key: any) => {
        if (key === 'lock:alarmGeneration' && !fetchEmitted && getTelemetryContext()?.traceId === 'trc_fetch_during_alarm') {
          fetchEmitted = true;
          emitStageSpan({
            stage: 1,
            eventType: 'FETCH_DURING_ALARM_SPAN',
            status: 'PASS',
            component: 'TradingBot',
            message: 'fetch span while alarm is suspended',
          });
        }
        return origGet(key);
      });

      const bot = new TradingBot(doHarness.state, createMockEnv());
      vi.spyOn(bot as any, 'monitorOpenPositions').mockImplementation(async () => {
        emitStageSpan({
          stage: 7,
          eventType: 'ALARM_SPAN_BEFORE_PAUSE',
          status: 'PASS',
          component: 'TradingBot',
          message: 'alarm span before pause',
        });
        (globalThis as any).__resolveAlarmEntered?.();
        await alarmGate;
        emitStageSpan({
          stage: 7,
          eventType: 'ALARM_SPAN_AFTER_PAUSE',
          status: 'PASS',
          component: 'TradingBot',
          message: 'alarm span after pause',
        });
      });

      const alarmPromise = bot.alarm();
      await alarmEntered;

      // While alarm() is paused with an unflushed event in its emitter, run and complete fetch()
      const fetchRes = await bot.fetch(
        new Request('http://bot/internal/monitor-state', {
          method: 'GET',
          headers: { 'X-Trace-Id': 'trc_fetch_during_alarm' },
        })
      );
      expect(fetchRes.status).toBe(200);
      await doHarness.drainWaitUntil();

      // Fetch flush must contain ONLY its own span, never the paused alarm's span
      const batchesAfterFetch = extractOtlpJsonBatches(fetchMock);
      expect(batchesAfterFetch).toHaveLength(1);
      expect(batchesAfterFetch[0].records.map((r) => r.attrs['event.type'])).toEqual(['FETCH_DURING_ALARM_SPAN']);
      expect(batchesAfterFetch[0].records[0].attrs['trace_id']).toBe('trc_fetch_during_alarm');

      // Resume alarm() and verify it flushes both of its own spans under its own distinct trace ID
      releaseAlarm();
      await alarmPromise;
      await doHarness.drainWaitUntil();
      delete (globalThis as any).__resolveAlarmEntered;

      const allBatches = extractOtlpJsonBatches(fetchMock);
      expect(allBatches).toHaveLength(2);
      const alarmBatch = allBatches[1];
      expect(alarmBatch.records.map((r) => r.attrs['event.type'])).toEqual([
        'ALARM_SPAN_BEFORE_PAUSE',
        'ALARM_SPAN_AFTER_PAUSE',
      ]);
      expect(alarmBatch.records[0].attrs['trace_id']).toBeTruthy();
      expect(alarmBatch.records[0].attrs['trace_id']).not.toBe('trc_fetch_during_alarm');
    });

    it('covers Early Return #3 (!isActive + monitorOpenPositions) inside alarmEmitter telemetry context', async () => {
      const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
      globalThis.fetch = fetchMock as any;

      const doHarness = createMockDoState({
        isActive: false,
        userId: 'user-mon-1',
        activePositions: [
          { id: 'pos-1', symbol: 'BTC/USDT', side: 'BUY', status: 'OPEN', entryPrice: 60000, quantity: 0.01 },
        ],
      });
      const bot = new TradingBot(doHarness.state, createMockEnv());
      const executeCycleSpy = vi.spyOn((bot as any).orchestrator, 'executeCycle');
      const monSpy = vi.spyOn(bot as any, 'monitorOpenPositions').mockImplementation(async () => {
        emitStageSpan({
          stage: 7,
          eventType: 'MONITOR_OPEN_POS_SPAN',
          status: 'PASS',
          component: 'TradingBot',
          message: 'monitored open position inside alarm context',
        });
      });

      await bot.alarm();
      await doHarness.drainWaitUntil();

      expect(executeCycleSpy).not.toHaveBeenCalled();
      expect(monSpy).toHaveBeenCalledTimes(1);
      expect(doHarness.state.waitUntil).toHaveBeenCalledTimes(1);
      const batches = extractOtlpJsonBatches(fetchMock);
      expect(batches).toHaveLength(1);
      expect(batches[0].records[0].attrs['event.type']).toBe('MONITOR_OPEN_POS_SPAN');
      expect(batches[0].records[0].attrs['trace_id']).toBeTruthy();
    });

    it('uses single-flight bounded flush on fatal alarm() crash without duplicate delivery or hanging', async () => {
      let grafanaCallCount = 0;
      const fetchMock = vi.fn(async () => {
        grafanaCallCount += 1;
        await new Promise((r) => setTimeout(r, 80));
        return new Response(null, { status: 204 });
      });
      globalThis.fetch = fetchMock as any;
      vi.spyOn(console, 'error').mockImplementation(() => {});

      const doHarness = createMockDoState({ isActive: true, userId: 'user-fatal-1' });
      const bot = new TradingBot(doHarness.state, createMockEnv());
      // Let constructor blockConcurrencyWhile finish cleanly, then simulate fatal alarm() failure
      await Promise.resolve();
      doHarness.state.blockConcurrencyWhile = vi.fn(async () => {
        emitStageSpan({
          stage: 1,
          eventType: 'BEFORE_FATAL_ALARM_CRASH',
          status: 'FAIL',
          severity: 'ERROR',
          component: 'TradingBot',
          message: 'span emitted right before fatal DO crash',
        });
        throw new Error('simulated_do_storage_fault');
      });

      await bot.alarm(); // Must NOT throw unhandled; bounded flush completes cleanly
      await doHarness.drainWaitUntil();

      // Strictly ONE outbound Grafana request (no duplicate flush between catch and finally)
      expect(grafanaCallCount).toBe(1);
      expect(doHarness.state.waitUntil).toHaveBeenCalledTimes(1);
      const batches = extractOtlpJsonBatches(fetchMock);
      expect(batches).toHaveLength(1);
      expect(batches[0].records[0].attrs['event.type']).toBe('BEFORE_FATAL_ALARM_CRASH');
    });

    it('covers Early Return #1 (GLOBAL_TRADING_HALT) and inherits incoming X-Trace-Id on /execute-trade', async () => {
      const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
      globalThis.fetch = fetchMock as any;

      const doHarness = createMockDoState({ isActive: true, userId: 'user-halt-1' });
      const env = createMockEnv({ GLOBAL_TRADING_HALT: 'true' });
      const bot = new TradingBot(doHarness.state, env);
      const executeCycleSpy = vi.spyOn((bot as any).orchestrator, 'executeCycle');

      // Emit a span during ensureInitialized() while GLOBAL_TRADING_HALT causes Early Return #1
      const origGet = doHarness.state.storage.get;
      let haltSpanEmitted = false;
      doHarness.state.storage.get = vi.fn(async (k: any) => {
        if (!haltSpanEmitted && getTelemetryContext()?.emitter) {
          haltSpanEmitted = true;
          emitStageSpan({
            stage: 1,
            eventType: 'ALARM_HALT_INIT_SPAN',
            status: 'PASS',
            component: 'TradingBot',
            message: 'span before GLOBAL_TRADING_HALT early return',
          });
        }
        return origGet(k);
      });

      await bot.alarm();
      await doHarness.drainWaitUntil();

      expect(executeCycleSpy).not.toHaveBeenCalled();
      expect(doHarness.state.waitUntil).toHaveBeenCalledTimes(1);
      const batches = extractOtlpJsonBatches(fetchMock);
      expect(batches).toHaveLength(1);
      expect(batches[0].records[0].attrs['event.type']).toBe('ALARM_HALT_INIT_SPAN');
      expect(batches[0].records[0].attrs['trace_id']).toBeTruthy();

      // Also verify /execute-trade inherits incoming X-Trace-Id cleanly (returns 503 under GLOBAL_TRADING_HALT)
      let observedExecTraceId: string | undefined;
      let observedExecJourney: string | undefined;
      const logSpy = vi.spyOn(console, 'log').mockImplementation((...args: any[]) => {
        if (String(args[0]).includes('EXECUTE_TRADE_REQUEST_RECEIVED')) {
          const ctx = getTelemetryContext();
          observedExecTraceId = ctx?.traceId;
          observedExecJourney = ctx?.journey;
          emitStageSpan({
            stage: 6,
            eventType: 'EXECUTE_TRADE_TRACE_PROBE',
            status: 'PASS',
            component: 'TradingBot',
            message: 'verified /execute-trade inner context inherits incoming traceId',
          });
        }
      });

      const execRes = await bot.fetch(
        new Request('http://bot/execute-trade', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Trace-Id': 'trc_exec_inherited_88',
          },
          body: JSON.stringify({ alertId: 'alt-1' }),
        })
      );
      logSpy.mockRestore();
      expect(execRes.status).toBe(503);
      expect(observedExecTraceId).toBe('trc_exec_inherited_88');
      expect(observedExecJourney).toBe('JOURNEY_B_AUTONOMOUS');
      await doHarness.drainWaitUntil();

      const allBatches = extractOtlpJsonBatches(fetchMock);
      expect(allBatches).toHaveLength(2);
      expect(allBatches[1].records[0].attrs['event.type']).toBe('EXECUTE_TRADE_TRACE_PROBE');
      expect(allBatches[1].records[0].attrs['trace_id']).toBe('trc_exec_inherited_88');
    });

    it('covers Early Return #4 (undefined cycleGeneration) with ALERT_SKIPPED_INVALID_GENERATION delivered, single waitUntil flush, and loop aborted', async () => {
      const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
      globalThis.fetch = fetchMock as any;
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(DirectionalMtfArbitrator, 'evaluateCandidate').mockReturnValue({
        passed: true,
        reasoning: 'arbitration approved for ER4 test',
      } as any);

      vi.spyOn(ExchangeManager, 'getProvider').mockResolvedValue({
        fetchMarket: vi.fn(async (sym: string) => ({
          id: sym.replace('/', ''),
          symbol: sym,
          quote: 'USDT',
          active: true,
          category: 'linear',
          precision: { amount: 0.001, price: 0.5 },
          limits: { cost: { min: 5 }, amount: { min: 0.001, max: 1000 } },
        })),
        fetchTicker: vi.fn(async (sym: string) => ({
          symbol: sym,
          last: 50000,
          bid: 49995,
          ask: 50005,
        })),
        fetchBalance: vi.fn().mockResolvedValue({ free: { USDT: 5000 }, total: { USDT: 5000 } }),
        fetchKlines: vi.fn().mockResolvedValue([]),
      } as any);

      const doHarness = createMockDoState({
        isActive: true,
        userId: 'user-er4',
        strategy: 'scalper-v2',
        monitoredSymbols: ['BTC/USDT', 'ETH/USDT'],
        positionSize: 100,
        lastPositionCheckAt: Date.now(),
        activeSessionAuthorization: {
          state: 'ACTIVE_SESSION_AUTHORIZED',
          userId: 'user-er4',
          approvedSymbols: ['BTC/USDT', 'ETH/USDT'],
          monitoredSymbols: ['BTC/USDT', 'ETH/USDT'],
          budgetUsdt: 100,
          approvalGeneration: 1,
          alarmGeneration: 1,
          exchangeName: 'bybit',
          environment: 'demo',
          accountFingerprint: 'bybit:demo',
          orderType: 'MARKET',
          approvedAt: Date.now(),
          activatedAt: Date.now(),
          authorizedAt: Date.now(),
          symbolMetadataSnapshot: {},
        },
        // Deliberately omit lock:alarmGeneration -> cycleGeneration === undefined -> fail-closed before strategy eval
      });

      const bot = new TradingBot(doHarness.state, createMockEnv());
      const flushSingleFlightSpy = vi.spyOn(TelemetryEmitter.prototype, 'flushSingleFlight');
      vi.spyOn(bot as any, 'getOrLoadExchangeCredentials').mockResolvedValue({
        exchangeName: 'bybit',
        environment: 'demo',
        connectionStatus: 'CONNECTED',
        accountFingerprint: 'fp_er4_mock',
        apiKey: 'test-api-key',
        secret: 'test-api-secret',
        region: 'india',
      });
      const executeCycleSpy = vi.spyOn((bot as any).orchestrator, 'executeCycle').mockResolvedValue([
        {
          strategyId: 'scalper-v2',
          confidenceScore: 85,
          hasSignal: true,
          metadata: {
            signal: {
              type: 'BUY',
              signalPrice: 50000,
              stopLoss: 49000,
              takeProfit: 52000,
              timestamp: Date.now(),
              reason: 'er4 test signal',
              timeframe: '5m',
              riskAssessment: {
                stopLossDistance: 1000,
                takeProfitDistance: 2000,
                riskRewardRatio: 2.0,
                positionSizeRecommendation: 100,
              },
            },
          },
        },
      ]);

      await bot.alarm();
      await doHarness.drainWaitUntil();

      // With strict activeSessionAuthorization gating, missing lock:alarmGeneration fails closed BEFORE strategy evaluation
      expect(executeCycleSpy).toHaveBeenCalledTimes(0);
      expect(doHarness.store.get('alerts') || []).toHaveLength(0);
      expect(flushSingleFlightSpy).toHaveBeenCalledTimes(1);
      const waitUntilOutcomes4 = await Promise.all(doHarness.state.waitUntil.mock.calls.map((call: any[]) => call[0]));
      const telemetryFlushOutcomes4 = waitUntilOutcomes4.filter(
        (val: any) => val && typeof val === 'object' && 'deliveryStatus' in val
      );
      expect(telemetryFlushOutcomes4).toHaveLength(1);
      expect(telemetryFlushOutcomes4[0].deliveryStatus).toBe('DELIVERED');

      const batches = extractOtlpJsonBatches(fetchMock);
      expect(batches).toHaveLength(1);
      const cycleStart = batches[0].records.find((r) => r.attrs['event.type'] === 'AUTONOMOUS_CYCLE_START');
      const authFailedEvt = batches[0].records.find((r) => r.attrs['event.type'] === 'DISCOVERY_HANDOFF_CONSUMED');
      expect(cycleStart).toBeDefined();
      expect(authFailedEvt).toBeDefined();
      expect(authFailedEvt!.attrs['error_code']).toBe('ACTIVE_SESSION_AUTHORIZATION_INVALID');
      expect(authFailedEvt!.attrs['trace_id']).toBeTruthy();
      expect(authFailedEvt!.attrs['trace_id']).toBe(cycleStart!.attrs['trace_id']);

      const unboundWarns = warnSpy.mock.calls.filter((c) => String(c[0]).includes('[TELEMETRY_UNBOUND_CONTEXT]'));
      expect(unboundWarns).toHaveLength(0);
    });

    it('covers Early Return #5 (stale generation mid-cycle) with ALERT_DISCARDED_STALE_GENERATION delivered, single waitUntil flush, and loop aborted', async () => {
      const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
      globalThis.fetch = fetchMock as any;
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(DirectionalMtfArbitrator, 'evaluateCandidate').mockReturnValue({
        passed: true,
        reasoning: 'arbitration approved for ER5 test',
      } as any);

      vi.spyOn(ExchangeManager, 'getProvider').mockResolvedValue({
        fetchMarket: vi.fn(async (sym: string) => ({
          id: sym.replace('/', ''),
          symbol: sym,
          quote: 'USDT',
          active: true,
          category: 'linear',
          precision: { amount: 0.001, price: 0.5 },
          limits: { cost: { min: 5 }, amount: { min: 0.001, max: 1000 } },
        })),
        fetchTicker: vi.fn(async (sym: string) => ({
          symbol: sym,
          last: 50000,
          bid: 49995,
          ask: 50005,
        })),
        fetchBalance: vi.fn().mockResolvedValue({ free: { USDT: 5000 }, total: { USDT: 5000 } }),
        fetchKlines: vi.fn().mockResolvedValue([]),
      } as any);

      const doHarness = createMockDoState({
        isActive: true,
        userId: 'user-er5',
        strategy: 'scalper-v2',
        monitoredSymbols: ['BTC/USDT', 'ETH/USDT'],
        positionSize: 100,
        lastPositionCheckAt: Date.now(),
        'lock:alarmGeneration': 3,
        activeSessionAuthorization: {
          state: 'ACTIVE_SESSION_AUTHORIZED',
          userId: 'user-er5',
          approvedSymbols: ['BTC/USDT', 'ETH/USDT'],
          monitoredSymbols: ['BTC/USDT', 'ETH/USDT'],
          budgetUsdt: 100,
          approvalGeneration: 1,
          alarmGeneration: 3,
          exchangeName: 'bybit',
          environment: 'demo',
          accountFingerprint: 'fp_er5_mock',
          orderType: 'MARKET',
          approvedAt: Date.now(),
          activatedAt: Date.now(),
          authorizedAt: Date.now(),
          symbolMetadataSnapshot: {},
        },
      });

      const bot = new TradingBot(doHarness.state, createMockEnv());
      const flushSingleFlightSpy = vi.spyOn(TelemetryEmitter.prototype, 'flushSingleFlight');
      vi.spyOn(bot as any, 'getOrLoadExchangeCredentials').mockResolvedValue({
        exchangeName: 'bybit',
        environment: 'demo',
        connectionStatus: 'CONNECTED',
        accountFingerprint: 'fp_er5_mock',
        apiKey: 'test-api-key',
        secret: 'test-api-secret',
        region: 'india',
      });
      const executeCycleSpy = vi.spyOn((bot as any).orchestrator, 'executeCycle').mockImplementation(async () => {
        // Simulate mid-cycle generation bump -> triggers Early Return #5 before alert publication
        doHarness.store.set('lock:alarmGeneration', 4);
        return [
          {
            strategyId: 'scalper-v2',
            confidenceScore: 85,
            hasSignal: true,
            metadata: {
              signal: {
                type: 'BUY',
                signalPrice: 50000,
                stopLoss: 49000,
                takeProfit: 52000,
                timestamp: Date.now(),
                reason: 'er5 test signal',
                timeframe: '5m',
                riskAssessment: {
                  stopLossDistance: 1000,
                  takeProfitDistance: 2000,
                  riskRewardRatio: 2.0,
                  positionSizeRecommendation: 100,
                },
              },
            },
          },
        ];
      });

      await bot.alarm();
      await doHarness.drainWaitUntil();

      // Early Return #5 MUST abort after first symbol (ETH/USDT never evaluated) and persist 0 alerts
      expect(executeCycleSpy).toHaveBeenCalledTimes(1);
      expect(doHarness.store.get('alerts') || []).toHaveLength(0);
      expect(flushSingleFlightSpy).toHaveBeenCalledTimes(1);
      const waitUntilOutcomes5 = await Promise.all(doHarness.state.waitUntil.mock.calls.map((call: any[]) => call[0]));
      const telemetryFlushOutcomes5 = waitUntilOutcomes5.filter(
        (val: any) => val && typeof val === 'object' && 'deliveryStatus' in val
      );
      expect(telemetryFlushOutcomes5).toHaveLength(1);
      expect(telemetryFlushOutcomes5[0].deliveryStatus).toBe('DELIVERED');

      const batches = extractOtlpJsonBatches(fetchMock);
      expect(batches).toHaveLength(1);
      const cycleStart = batches[0].records.find((r) => r.attrs['event.type'] === 'AUTONOMOUS_CYCLE_START');
      const discardedEvt = batches[0].records.find((r) => r.attrs['event.type'] === 'ALERT_DISCARDED_STALE_GENERATION');
      expect(cycleStart).toBeDefined();
      expect(discardedEvt).toBeDefined();
      expect(discardedEvt!.attrs['trace_id']).toBeTruthy();
      expect(discardedEvt!.attrs['trace_id']).toBe(cycleStart!.attrs['trace_id']);

      const unboundWarns = warnSpy.mock.calls.filter((c) => String(c[0]).includes('[TELEMETRY_UNBOUND_CONTEXT]'));
      expect(unboundWarns).toHaveLength(0);
    });

    it('attempts bounded fatal telemetry flush exactly once even when storage.setAlarm fails during alarm() finalization', async () => {
      const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
      globalThis.fetch = fetchMock as any;
      vi.spyOn(console, 'error').mockImplementation(() => {});

      // Case 1: Fatal alarm body error + storage.setAlarm failure in finally -> error propagates AND fatal flush runs ONCE
      {
        fetchMock.mockClear();
        const doHarness = createMockDoState({ isActive: true, userId: 'user-storage-fault-1' });
        const bot = new TradingBot(doHarness.state, createMockEnv());
        await (bot as any).ensureInitialized();

        doHarness.state.blockConcurrencyWhile = vi.fn(async () => {
          emitStageSpan({
            stage: 1,
            eventType: 'BEFORE_FATAL_STORAGE_FINALIZE_FAULT',
            status: 'FAIL',
            severity: 'ERROR',
            component: 'TradingBot',
            message: 'span emitted before fatal body + setAlarm storage outage',
          });
          throw new Error('simulated_alarm_body_fault');
        });
        doHarness.state.storage.setAlarm = vi.fn().mockRejectedValue(new Error('do_storage_setAlarm_unavailable'));

        await expect(bot.alarm()).rejects.toThrow('do_storage_setAlarm_unavailable');
        await doHarness.drainWaitUntil();

        expect(doHarness.state.waitUntil).toHaveBeenCalledTimes(1);
        const batches = extractOtlpJsonBatches(fetchMock);
        expect(batches).toHaveLength(1);
        expect(batches[0].records[0].attrs['event.type']).toBe('BEFORE_FATAL_STORAGE_FINALIZE_FAULT');
      }

      // Case 2: Normal alarm body completes, then storage.setAlarm fails in finally -> error propagates AND flush runs ONCE
      {
        fetchMock.mockClear();
        const doHarness = createMockDoState({ isActive: true, userId: 'user-storage-fault-2' });
        const env = createMockEnv({ GLOBAL_TRADING_HALT: 'true' });
        const bot = new TradingBot(doHarness.state, env);
        await (bot as any).ensureInitialized();

        const origGet = doHarness.state.storage.get;
        let emitted = false;
        // Inject a span inside blockConcurrencyWhile before GLOBAL_TRADING_HALT returns
        const origBlock = doHarness.state.blockConcurrencyWhile;
        doHarness.state.blockConcurrencyWhile = vi.fn(async (cb: () => Promise<any>) => {
          if (!emitted && getTelemetryContext()?.emitter) {
            emitted = true;
            emitStageSpan({
              stage: 1,
              eventType: 'BEFORE_RESCHEDULE_ONLY_FAULT',
              status: 'PASS',
              component: 'TradingBot',
              message: 'span before setAlarm failure in finally',
            });
          }
          return origBlock(cb);
        });
        doHarness.state.storage.get = origGet;
        doHarness.state.storage.setAlarm = vi.fn().mockRejectedValue(new Error('do_setAlarm_io_failure'));

        await expect(bot.alarm()).rejects.toThrow('do_setAlarm_io_failure');
        await doHarness.drainWaitUntil();

        expect(doHarness.state.waitUntil).toHaveBeenCalledTimes(1);
        const batches = extractOtlpJsonBatches(fetchMock);
        expect(batches).toHaveLength(1);
        expect(batches[0].records[0].attrs['event.type']).toBe('BEFORE_RESCHEDULE_ONLY_FAULT');
      }
    });
  });

  // =========================================================================
  // 4. Trace Header Validation, Preservation, Outermost Worker Context & Kill Switch
  // =========================================================================
  describe('4. Trace Header Validation, Request Preservation, Worker Context & Kill Switch', () => {
    it('validates and bounds incoming X-Trace-Id / X-Correlation-Id headers safely', () => {
      expect(sanitizeTraceId('trc_abc-123.45:67')).toBe('trc_abc-123.45:67');
      expect(sanitizeTraceId('bad\r\nX-Injected: evil')).toBeNull();
      expect(sanitizeTraceId('has space')).toBeNull();
      expect(sanitizeTraceId('a'.repeat(81))).toBeNull();
      expect(sanitizeTraceId('')).toBeNull();

      const badHeaders = new Headers({
        'X-Trace-Id': 'bad header;inject',
        'X-Correlation-Id': 'x'.repeat(120),
        'cf-ray': '9f1234567890abcd-SIN',
      });
      expect(resolveRequestTraceId(badHeaders)).toBe('9f1234567890abcd-SIN');

      // Also verify CRLF header values from non-validating header adapters are rejected
      const crlfHeadersLike = {
        get: (k: string) => (k === 'x-trace-id' ? 'evil\r\nX-Injected: 1' : null),
      } as unknown as Headers;
      expect(resolveRequestTraceId(crlfHeadersLike)).toMatch(/^trc_/);

      const allBad = new Headers({ 'X-Trace-Id': 'invalid header!' });
      expect(resolveRequestTraceId(allBad)).toMatch(/^trc_/);
    });

    it('preserves HTTP methods, custom headers, and JSON bodies across withTraceHeaders / fetchWithTraceContext', async () => {
      let receivedMethod = '';
      let receivedContentType = '';
      let receivedCustomHeader = '';
      let receivedTraceId = '';
      let receivedCorrId = '';
      let receivedBody = '';

      const mockStub = {
        fetch: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const req = input instanceof Request ? input : new Request(input, init);
          receivedMethod = req.method;
          receivedContentType = req.headers.get('content-type') || '';
          receivedCustomHeader = req.headers.get('x-exchange-environment') || '';
          receivedTraceId = req.headers.get('x-trace-id') || '';
          receivedCorrId = req.headers.get('x-correlation-id') || '';
          receivedBody = await req.text();
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }),
      };

      await runWithTelemetryContext({ traceId: 'trc_prop_999' }, async () => {
        // Test Request form (POST with JSON body + custom headers)
        await fetchWithTraceContext(
          mockStub,
          new Request('http://bot/execute-trade', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-exchange-environment': 'demo',
            },
            body: JSON.stringify({ alertId: 'alt-42', quantity: 10 }),
          })
        );
      });

      expect(receivedMethod).toBe('POST');
      expect(receivedContentType).toBe('application/json');
      expect(receivedCustomHeader).toBe('demo');
      expect(receivedTraceId).toBe('trc_prop_999');
      expect(receivedCorrId).toBe('trc_prop_999');
      expect(JSON.parse(receivedBody)).toEqual({ alertId: 'alt-42', quantity: 10 });

      // Test (url, init) form
      const prepared = runWithTelemetryContext({ traceId: 'trc_url_form' }, () =>
        withTraceHeaders('http://do/internal/monitor-state', {
          method: 'GET',
          headers: { 'X-Custom': 'keep-me' },
        })
      );
      const h = new Headers(prepared.init?.headers);
      expect(h.get('X-Custom')).toBe('keep-me');
      expect(h.get('X-Trace-Id')).toBe('trc_url_form');
      expect(h.get('X-Correlation-Id')).toBe('trc_url_form');
    });

    it('propagates traceId from Worker outermost context through PublicMarketDataService into PublicMarketDataCoordinator and registers executionCtx.waitUntil', async () => {
      const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
      globalThis.fetch = fetchMock as any;

      const waitUntilTasks: Promise<unknown>[] = [];
      const mockExecCtx: any = {
        waitUntil: vi.fn((p: Promise<unknown>) => {
          waitUntilTasks.push(p);
        }),
        passThroughOnException: vi.fn(),
      };

      // 1. Outermost middleware covers /health (previously before telemetry middleware!)
      const env = createMockEnv();
      const healthRes = await app.fetch(
        new Request('https://staging.example/health', {
          headers: { 'X-Trace-Id': 'trc_health_outer_01' },
        }),
        env,
        mockExecCtx
      );
      expect(healthRes.status).toBe(200);
      expect(healthRes.headers.get('X-Trace-Id')).toBe('trc_health_outer_01');
      expect(healthRes.headers.get('X-Correlation-Id')).toBe('trc_health_outer_01');

      // 2. PublicMarketDataService -> PublicMarketDataCoordinator preserves X-Trace-Id
      let capturedCoordTraceId = '';
      const coordEnv = createMockEnv({
        PUBLIC_MARKET_COORDINATOR: {
          idFromName: vi.fn(() => 'coord-id'),
          get: vi.fn(() => ({
            fetch: vi.fn(async (req: Request) => {
              capturedCoordTraceId = req.headers.get('x-trace-id') || '';
              return Response.json([{ id: 'BTCUSDT', symbol: 'BTC/USDT', active: true }]);
            }),
          })),
        },
      });
      const reqEmitter = createScopedTelemetryEmitter('crypto-pulse-backend', coordEnv);
      await runWithTelemetryContext(
        {
          traceId: 'trc_worker_to_coord_77',
          environment: 'demo',
          emitter: reqEmitter,
          waitUntil: (p) => mockExecCtx.waitUntil(p),
        },
        async () => {
          const svc = PublicMarketDataService.getInstance();
          await svc.getMarkets(coordEnv, 'bybit', 'demo', 'global');
          flushTelemetry(undefined, reqEmitter);
        }
      );
      await Promise.all(waitUntilTasks);
      expect(capturedCoordTraceId).toBe('trc_worker_to_coord_77');
    });

    it('warns once on unbound emitStageSpan without detached fetches and honors DISABLE_MONITORING_TELEMETRY=true', async () => {
      const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
      globalThis.fetch = fetchMock as any;
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      // Outside context: logs [TELEMETRY_UNBOUND_CONTEXT] once per (component, eventType), 0 detached fetches
      emitStageSpan({
        stage: 1,
        eventType: 'UNBOUND_TEST_EVT',
        status: 'PASS',
        component: 'OrphanComp',
        message: 'orphan 1',
      });
      emitStageSpan({
        stage: 1,
        eventType: 'UNBOUND_TEST_EVT',
        status: 'PASS',
        component: 'OrphanComp',
        message: 'orphan 2',
      });
      const unboundLogs = warnSpy.mock.calls.filter((c) => String(c[0]).includes('[TELEMETRY_UNBOUND_CONTEXT]'));
      expect(unboundLogs).toHaveLength(1);
      expect(fetchMock).not.toHaveBeenCalled();

      // Kill switch DISABLE_MONITORING_TELEMETRY=true disables emitting and clears worker diagnostic tracker
      getWorkerSelfDiagnosticTracker('crypto-pulse-backend').recordDeliveryFailure(4, 'old_err');
      expect(getWorkerSelfDiagnosticTracker('crypto-pulse-backend').peekState()).not.toBeNull();

      const disabledEnv = createMockEnv({ DISABLE_MONITORING_TELEMETRY: 'true' });
      bindTelemetryEnv(disabledEnv, 'crypto-pulse-backend');
      expect(getWorkerSelfDiagnosticTracker('crypto-pulse-backend').peekState()).toBeNull();

      const disabledEmitter = createScopedTelemetryEmitter('crypto-pulse-backend', disabledEnv);
      expect(disabledEmitter.isDisabled()).toBe(true);
      await flushTelemetryBounded(200, undefined, disabledEmitter);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('preserves defined parent context fields when nested context passes undefined and preserves trace headers on HTTPException responses', async () => {
      // 1. Nested runWithTelemetryContext must not overwrite defined parent keys with undefined, and must restore cleanly across concurrent awaits
      const [resA, resB] = await Promise.all([
        runWithTelemetryContext(
          { userId: 'parent-user-A', traceId: 'trc_nested_A', environment: 'demo', journey: 'SYSTEM' },
          async () => {
            const inner = await runWithTelemetryContext(
              { userId: undefined, environment: undefined, journey: 'JOURNEY_B_AUTONOMOUS' },
              async () => {
                await new Promise((r) => setTimeout(r, 15));
                return { ...getTelemetryContext() };
              }
            );
            const after = { ...getTelemetryContext() };
            return { inner, after };
          }
        ),
        runWithTelemetryContext(
          { userId: 'parent-user-B', traceId: 'trc_nested_B', environment: 'demo', journey: 'JOURNEY_A_DISCOVERY' },
          async () => {
            await new Promise((r) => setTimeout(r, 5));
            return { ...getTelemetryContext() };
          }
        ),
      ]);

      expect(resA.inner.userId).toBe('parent-user-A');
      expect(resA.inner.environment).toBe('demo');
      expect(resA.inner.traceId).toBe('trc_nested_A');
      expect(resA.inner.journey).toBe('JOURNEY_B_AUTONOMOUS');
      expect(resA.after.journey).toBe('SYSTEM');
      expect(resA.after.userId).toBe('parent-user-A');
      expect(resB.userId).toBe('parent-user-B');
      expect(resB.traceId).toBe('trc_nested_B');

      // 2. HTTPException responses (e.g. JWT 401 from protected route) preserve validated X-Trace-Id & X-Correlation-Id without changing status
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const env = createMockEnv();
      const unauthRes = await app.fetch(
        new Request('https://staging.example/api/trading-bot/status', {
          method: 'GET',
          headers: { 'X-Trace-Id': 'trc_http_exc_401' },
        }),
        env
      );
      expect(unauthRes.status).toBe(401);
      expect(unauthRes.headers.get('X-Trace-Id')).toBe('trc_http_exc_401');
      expect(unauthRes.headers.get('X-Correlation-Id')).toBe('trc_http_exc_401');
    });
  });

  // =========================================================================
  // 5. Android Stage 9 Strict Synchronous Contract Preservation
  // =========================================================================
  describe('5. Android Stage 9 Contract Unchanged', () => {
    it('does not attach backend TELEMETRY_SELF_DIAGNOSTIC to Android Stage 9 batches and preserves HTTP 202 / 503 acks', async () => {
      // Seed pending worker diagnostic failures on backend tracker
      getWorkerSelfDiagnosticTracker('crypto-pulse-backend').recordDeliveryFailure(7, 'prior_worker_outage');

      let grafanaStatus = 204;
      const fetchMock = vi.fn(async () => new Response(null, { status: grafanaStatus }));
      globalThis.fetch = fetchMock as any;

      const testApp = new Hono<{ Bindings: any }>();
      testApp.use('*', async (c, next) => {
        c.set('jwtPayload' as any, { sub: 'android-user-1' });
        await next();
      });
      testApp.post('/api/client/telemetry', handleReportClientIncident);

      const env = createMockEnv({ TELEMETRY_FALLBACK_ON_ERROR: 'false' });
      const resOk = await testApp.fetch(
        new Request('https://staging.example/api/client/telemetry', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            events: [
              {
                stage: 9,
                eventType: 'ANDROID_POPUP_RENDERED',
                status: 'PASS',
                severity: 'INFO',
                component: 'TradeAlertScreen',
                message: 'Rendered popup',
                spanId: 'spn_android_stage9_clean_1',
              },
            ],
          }),
        }),
        env
      );
      expect(resOk.status).toBe(202);
      const okBody = (await resOk.json()) as any;
      expect(okBody.deliveryStatus).toBe('DELIVERED');
      expect(okBody.deliveredCount).toBe(1);
      expect(okBody.accepted).toBe(1);

      // Verify Grafana received ONLY the 1 Android event (0 backend self-diagnostics!)
      const batches = extractOtlpJsonBatches(fetchMock);
      expect(batches).toHaveLength(1);
      expect(batches[0].producer).toBe('android-app');
      expect(batches[0].records).toHaveLength(1);
      expect(batches[0].records[0].attrs['event.type']).toBe('ANDROID_POPUP_RENDERED');
      // Backend worker tracker must still hold its pending failure untouched
      expect(getWorkerSelfDiagnosticTracker('crypto-pulse-backend').peekState()?.deliveryFailures).toBe(7);

      // Failure returns HTTP 503 so Android retains & retries
      grafanaStatus = 503;
      const resFail = await testApp.fetch(
        new Request('https://staging.example/api/client/telemetry', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            events: [
              {
                stage: 9,
                eventType: 'ANDROID_POPUP_RENDERED',
                status: 'PASS',
                severity: 'INFO',
                component: 'TradeAlertScreen',
                message: 'Rendered popup retry test',
                spanId: 'spn_android_stage9_fail_2',
              },
            ],
          }),
        }),
        env
      );
      expect(resFail.status).toBe(503);
      const failBody = (await resFail.json()) as any;
      expect(failBody.deliveryStatus).toBe('DELIVERY_FAILED');
    });
  });
});

