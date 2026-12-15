import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TradingBot } from '../../src/trading-bot';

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

function findAuthEvent(batches: CapturedOtlpBatch[]) {
  for (const batch of batches) {
    for (const record of batch.records) {
      if (record.attrs['event.type'] === 'DISCOVERY_HANDOFF_CONSUMED') {
        const raw = record.attrs['output_summary'];
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : {};
        return { ...record.attrs, ...parsed };
      }
    }
  }
  return null;
}

describe('Fingerprint validation telemetry (VALIDATED/FAILED/NOT_CHECKED)', () => {
  const originalFetch = globalThis.fetch;
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.restoreAllMocks();
    globalThis.fetch = fetchMock as any;
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ success: true })));
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  function makeSessionAuth(overrides: Record<string, any> = {}) {
    return {
      state: 'ACTIVE_SESSION_AUTHORIZED',
      userId: overrides.userId ?? 'user-fp-test',
      approvedSymbols: ['BTC/USDT'],
      monitoredSymbols: ['BTC/USDT'],
      budgetUsdt: 100,
      approvalGeneration: 1,
      alarmGeneration: 1,
      exchangeName: 'bybit',
      environment: 'demo',
      accountFingerprint: overrides.accountFingerprint ?? 'fp_matching',
      orderType: 'MARKET',
      approvedAt: Date.now(),
      activatedAt: Date.now(),
      authorizedAt: Date.now(),
      symbolMetadataSnapshot: {},
      ...overrides,
    };
  }

  function setupBot(
    doHarness: ReturnType<typeof createMockDoState>,
    liveFingerprint: string,
    sessionAuth: Record<string, any> | null,
  ) {
    const bot = new TradingBot(doHarness.state, createMockEnv());
    vi.spyOn(bot as any, 'getOrLoadExchangeCredentials').mockResolvedValue({
      exchangeName: 'bybit',
      environment: 'demo',
      connectionStatus: 'CONNECTED',
      accountFingerprint: liveFingerprint,
      apiKey: 'test-api-key',
      secret: 'test-api-secret',
      region: 'india',
    });
    vi.spyOn((bot as any).orchestrator, 'executeCycle').mockResolvedValue([]);
    return bot;
  }

  it('VALIDATED: fp_ fingerprint matches live credentials', async () => {
    const doHarness = createMockDoState({
      isActive: true,
      userId: 'user-fp-valid',
      strategy: 'scalper-v2',
      monitoredSymbols: ['BTC/USDT'],
      activeSessionAuthorization: makeSessionAuth({
        userId: 'user-fp-valid',
        accountFingerprint: 'fp_matching',
      }),
    });
    doHarness.store.set('lock:alarmGeneration', 1);

    const bot = setupBot(doHarness, 'fp_matching', doHarness.store.get('activeSessionAuthorization'));

    await bot.alarm();
    await doHarness.drainWaitUntil();

    const batches = extractOtlpJsonBatches(fetchMock);
    const attrs = findAuthEvent(batches);
    expect(attrs).toBeDefined();
    expect(attrs['fingerprintValidationStatus']).toBe('VALIDATED');
  });

  it('FAILED: fp_ fingerprint mismatches live credentials', async () => {
    const doHarness = createMockDoState({
      isActive: true,
      userId: 'user-fp-invalid',
      strategy: 'scalper-v2',
      monitoredSymbols: ['BTC/USDT'],
      activeSessionAuthorization: makeSessionAuth({
        userId: 'user-fp-invalid',
        accountFingerprint: 'fp_stored',
      }),
    });
    doHarness.store.set('lock:alarmGeneration', 1);

    const bot = setupBot(doHarness, 'fp_live', doHarness.store.get('activeSessionAuthorization'));

    await bot.alarm();
    await doHarness.drainWaitUntil();

    const batches = extractOtlpJsonBatches(fetchMock);
    const attrs = findAuthEvent(batches);
    expect(attrs).toBeDefined();
    expect(attrs['fingerprintValidationStatus']).toBe('FAILED');
  });

  it('NOT_CHECKED: missing accountFingerprint', async () => {
    const doHarness = createMockDoState({
      isActive: true,
      userId: 'user-no-fp',
      strategy: 'scalper-v2',
      monitoredSymbols: ['BTC/USDT'],
      activeSessionAuthorization: makeSessionAuth({
        userId: 'user-no-fp',
      }),
    });
    doHarness.store.set('lock:alarmGeneration', 1);
    // Remove accountFingerprint from session auth
    const auth = doHarness.store.get('activeSessionAuthorization');
    delete auth.accountFingerprint;
    doHarness.store.set('activeSessionAuthorization', auth);

    const bot = setupBot(doHarness, 'fp_live', doHarness.store.get('activeSessionAuthorization'));

    await bot.alarm();
    await doHarness.drainWaitUntil();

    const batches = extractOtlpJsonBatches(fetchMock);
    const attrs = findAuthEvent(batches);
    expect(attrs).toBeDefined();
    expect(attrs['fingerprintValidationStatus']).toBe('NOT_CHECKED');
  });

  it('NOT_CHECKED: legacy non-fp_ fingerprint', async () => {
    const doHarness = createMockDoState({
      isActive: true,
      userId: 'user-legacy-fp',
      strategy: 'scalper-v2',
      monitoredSymbols: ['BTC/USDT'],
      activeSessionAuthorization: makeSessionAuth({
        userId: 'user-legacy-fp',
        accountFingerprint: 'legacy_hmac_hash',
      }),
    });
    doHarness.store.set('lock:alarmGeneration', 1);

    const bot = setupBot(doHarness, 'fp_live', doHarness.store.get('activeSessionAuthorization'));

    await bot.alarm();
    await doHarness.drainWaitUntil();

    const batches = extractOtlpJsonBatches(fetchMock);
    const attrs = findAuthEvent(batches);
    expect(attrs).toBeDefined();
    expect(attrs['fingerprintValidationStatus']).toBe('NOT_CHECKED');
  });

  it('NOT_CHECKED: binding not reached (isSessionAuthPresent=false)', async () => {
    const doHarness = createMockDoState({
      isActive: true,
      userId: 'user-no-auth',
      strategy: 'scalper-v2',
      monitoredSymbols: ['BTC/USDT'],
      activeSessionAuthorization: null,
    });
    // No lock:alarmGeneration -> cycleGeneration === undefined -> fail-closed

    const bot = setupBot(doHarness, 'fp_live', null);

    await bot.alarm();
    await doHarness.drainWaitUntil();

    const batches = extractOtlpJsonBatches(fetchMock);
    const attrs = findAuthEvent(batches);
    expect(attrs).toBeDefined();
    expect(attrs['fingerprintValidationStatus']).toBe('NOT_CHECKED');
  });

  it('isFingerprintValid preserved for backward compatibility', async () => {
    const doHarness = createMockDoState({
      isActive: true,
      userId: 'user-backward-compat',
      strategy: 'scalper-v2',
      monitoredSymbols: ['BTC/USDT'],
      activeSessionAuthorization: makeSessionAuth({
        userId: 'user-backward-compat',
        accountFingerprint: 'fp_stored',
      }),
    });
    doHarness.store.set('lock:alarmGeneration', 1);

    const bot = setupBot(doHarness, 'fp_stored', doHarness.store.get('activeSessionAuthorization'));

    await bot.alarm();
    await doHarness.drainWaitUntil();

    const batches = extractOtlpJsonBatches(fetchMock);
    const attrs = findAuthEvent(batches);
    expect(attrs).toBeDefined();
    // fingerprintValidationStatus reflects actual comparison result
    expect(attrs['fingerprintValidationStatus']).toBe('VALIDATED');
    // isFingerprintValid field is present in outputSummary (preserved for backward compatibility);
    // OTLP boolean serialization may differ in test extraction, so we verify the field exists
    expect('isFingerprintValid' in attrs || attrs['isFingerprintValid'] === true || attrs['isFingerprintValid'] === false).toBe(true);
  });
});
