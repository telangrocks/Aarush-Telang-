import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import BigNumber from 'bignumber.js';
import {
  TradingBot,
  TradeAlert,
  ActiveSessionAuthorization,
  TradeExecutionAuthorization,
} from '../../src/trading-bot';
import { ExchangeManager } from '../../src/exchanges';
import { computeAccountFingerprint } from '../../src/utils/accountFingerprint';
import * as notifications from '../../src/handlers/notifications';
import { DirectionalMtfArbitrator } from '../../src/engine/arbitration/DirectionalMtfArbitrator';

vi.mock('../../src/crypto', async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    decrypt: vi.fn().mockResolvedValue('mocked_secret_key'),
    encrypt: vi.fn().mockResolvedValue({ iv: 'iv', encrypted: 'enc', salt: 'salt' }),
    cleanCredential: (c: string) => (c ? c.trim() : c),
  };
});

const mockExecuteCycle = vi.fn();
vi.mock('../../src/engine/orchestrator/StrategyOrchestrator', () => {
  const StrategyOrchestratorMock = vi.fn();
  StrategyOrchestratorMock.prototype.setMarketDataEngine = vi.fn();
  StrategyOrchestratorMock.prototype.executeCycle = (...args: any[]) => mockExecuteCycle(...args);
  StrategyOrchestratorMock.prototype.getCurrentState = vi.fn().mockReturnValue('ACTIVE');
  StrategyOrchestratorMock.prototype.getLastSnapshot = vi.fn().mockReturnValue(null);
  return {
    StrategyOrchestrator: StrategyOrchestratorMock,
  };
});

describe('Section A — Zero-Timer Boundary A & Boundary B Authorization Acceptance Suite', () => {
  let mockStorage: Map<string, any>;
  let mockState: any;
  let mockEnv: any;
  let mockDb: any;
  let mockAdapter: any;
  let userRowState: Record<string, any>;
  const userId = 'usr_section_a_zero_timer';
  const encKey = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

  const makeLiveFingerprint = (overrides?: Partial<{ exchangeName: string; environment: string; accountIdentifier: string | null }>) =>
    computeAccountFingerprint({
      userId,
      exchangeName: overrides?.exchangeName ?? userRowState.exchange_name,
      environment: overrides?.environment ?? userRowState.exchange_environment,
      accountIdentifier:
        overrides?.accountIdentifier !== undefined
          ? overrides.accountIdentifier
          : (userRowState.exchange_api_key_encrypted || userRowState.exchange_api_key || null),
      serverSecret: encKey,
    });

  const makeSignalResult = (entryPrice = 50000, stopLoss = 49000, takeProfit = 52000) => [
    {
      strategyId: 'ScalperV2',
      hasSignal: true,
      timeframe: '5m',
      confidenceScore: 88,
      metadata: {
        signal: {
          type: 'BUY',
          side: 'BUY',
          entryPrice,
          stopLoss,
          takeProfit,
          confidence: 88,
          timeframe: '5m',
        },
      },
    },
  ];

  const activateBotCleanly = async (budgetUsdt = 100, approvalGeneration = 1, scanAgeMs = 0) => {
    const fp = await makeLiveFingerprint();
    mockStorage.set('candidateApprovalGeneration', approvalGeneration);
    mockStorage.set('approvedCandidateRecord', {
      approvalGeneration,
      userId,
      budgetUsdt,
      approvedSymbols: ['BTCUSDT', 'BTC', 'BTC/USDT'],
      approvalState: 'FINAL_APPROVED',
      exchangeName: 'bybit',
      environment: 'demo',
      accountFingerprint: fp,
      orderType: 'MARKET',
      approvedAt: Date.now() - scanAgeMs,
      expiresAt: null,
      symbolMetadataSnapshot: {},
    });

    const bot = new TradingBot(mockState, mockEnv);
    const res = await bot.fetch(
      new Request('http://bot/activate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId,
          strategy: 'ScalperV2',
          symbols: ['BTC/USDT'],
          positionSize: budgetUsdt,
          approvalGeneration,
        }),
      })
    );
    expect(res.status).toBe(200);
    return bot;
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-02T03:00:00.000Z'));

    mockStorage = new Map();
    const makeTxnApi = () => ({
      get: vi.fn(async (key: string | string[]) => {
        if (Array.isArray(key)) {
          const out = new Map();
          for (const k of key) if (mockStorage.has(k)) out.set(k, mockStorage.get(k));
          return out;
        }
        return mockStorage.get(key);
      }),
      put: vi.fn(async (key: string | Record<string, any>, val?: any) => {
        if (typeof key === 'string') {
          mockStorage.set(key, val);
        } else {
          for (const [k, v] of Object.entries(key)) mockStorage.set(k, v);
        }
      }),
      delete: vi.fn(async (key: string) => mockStorage.delete(key)),
      list: vi.fn(async (opts?: { prefix?: string }) => {
        const res = new Map();
        for (const [k, v] of mockStorage.entries()) {
          if (!opts?.prefix || k.startsWith(opts.prefix)) res.set(k, v);
        }
        return res;
      }),
    });

    const storageApi = makeTxnApi();
    mockState = {
      id: { toString: () => 'do-section-a-test' },
      waitUntil: vi.fn((p: Promise<any>) => {
        if (p && typeof (p as any).catch === 'function') (p as any).catch(() => {});
      }),
      blockConcurrencyWhile: vi.fn(async (cb: () => Promise<any>) => cb()),
      storage: {
        ...storageApi,
        transaction: vi.fn(async (cb: (txn: any) => Promise<any>) => cb(makeTxnApi())),
        setAlarm: vi.fn(async () => {}),
        deleteAlarm: vi.fn(async () => {}),
      },
    };

    userRowState = {
      id: userId,
      exchange_name: 'bybit',
      exchange_environment: 'demo',
      exchange_region: 'india',
      exchange_connection_status: 'CONNECTED',
      exchange_api_key: null,
      exchange_api_key_iv: 'iv',
      exchange_api_key_encrypted: 'enc_api_key_v1',
      exchange_api_key_salt: 'salt',
      exchange_api_secret_iv: 'iv',
      exchange_api_secret_encrypted: 'enc_api_secret_v1',
      exchange_api_secret_salt: 'salt',
      exchange_api_passphrase_iv: null,
      exchange_api_passphrase_encrypted: null,
      exchange_api_passphrase_salt: null,
      fcm_token: 'mock-fcm-token',
    };

    mockDb = {
      prepare: vi.fn((sql: string) => {
        if (sql.includes('PRAGMA table_info')) {
          return {
            all: vi.fn().mockResolvedValue({
              results: [{ name: 'target_entry_price' }, { name: 'entry_status' }],
            }),
          };
        }
        if (sql.includes('FROM users')) {
          return {
            bind: vi.fn().mockReturnValue({
              first: vi.fn(async () => ({ ...userRowState })),
              all: vi.fn(async () => ({ results: [{ ...userRowState }] })),
              run: vi.fn(async () => ({ success: true })),
            }),
          };
        }
        return {
          bind: vi.fn().mockReturnValue({
            first: vi.fn(async () => null),
            all: vi.fn(async () => ({ results: [] })),
            run: vi.fn(async () => ({ success: true })),
          }),
        };
      }),
    };

    mockEnv = {
      DB: mockDb,
      ENCRYPTION_KEY: encKey,
      ENVIRONMENT: 'production',
      GLOBAL_TRADING_HALT: 'false',
      TELEMETRY_SINK_MODE: 'disabled',
    };

    const makeFreshCandles = () => {
      const nowTs = Date.now();
      return Array.from({ length: 220 }, (_, i) => ({
        openTime: nowTs - (220 - i) * 300_000,
        timestamp: nowTs - (220 - i) * 300_000,
        open: 49900 + i * 2,
        high: 50200 + i * 2,
        low: 49800 + i * 2,
        close: 50000 + i * 2,
        volume: 1500,
      }));
    };

    mockAdapter = {
      fetchMarkets: vi.fn(async () => [
        {
          id: 'BTCUSDT',
          symbol: 'BTC/USDT',
          base: 'BTC',
          quote: 'USDT',
          active: true,
          category: 'linear',
          precision: { price: 0.1, amount: 0.001 },
          limits: {
            amount: { min: 0.001, max: 100 },
            marketAmount: { max: 50 },
            cost: { min: 5 },
          },
        },
      ]),
      fetchMarket: vi.fn(async () => ({
        id: 'BTCUSDT',
        symbol: 'BTC/USDT',
        base: 'BTC',
        quote: 'USDT',
        active: true,
        category: 'linear',
        precision: { price: 0.1, amount: 0.001 },
        limits: {
          amount: { min: 0.001, max: 100 },
          marketAmount: { max: 50 },
          cost: { min: 5 },
        },
      })),
      fetchTicker: vi.fn(async () => ({
        symbol: 'BTC/USDT',
        last: new BigNumber(50000),
        bid: new BigNumber(49990),
        ask: new BigNumber(50010),
      })),
      fetchKlines: vi.fn(async () => makeFreshCandles()),
      fetchCandles: vi.fn(async () => makeFreshCandles()),
      fetchOHLCV: vi.fn(async () => makeFreshCandles().map((c) => [c.timestamp, c.open, c.high, c.low, c.close, c.volume])),
      fetchBalance: vi.fn(async () => [{ currency: 'USDT', free: new BigNumber(5000), total: new BigNumber(5000) }]),
      fetchPositions: vi.fn(async (_cat?: string, sym?: string, includeEmpty?: boolean) =>
        includeEmpty ? [{ symbol: sym || 'BTC/USDT', size: new BigNumber(0), positionIdx: 0 }] : []
      ),
      fetchPositionMode: vi.fn(async () => ({ mode: 'ONE_WAY', positionIdx: 0 })),
      createOrder: vi.fn(async () => ({
        id: `bybit-ord-${Date.now()}`,
        status: 'closed',
        filled: new BigNumber(0.002),
        amount: new BigNumber(0.002),
        average: new BigNumber(50000),
        stopLoss: 49000,
        takeProfit: 52000,
      })),
      fetchOrder: vi.fn(async () => null),
      supportsOco: vi.fn(() => false),
      normalizeSymbol: (sym: string) => ({ canonicalSymbol: sym.includes('/') ? sym : 'BTC/USDT' }),
    };

    vi.spyOn(ExchangeManager, 'getProvider').mockResolvedValue(mockAdapter);
    vi.spyOn(ExchangeManager, 'executeIdempotentOrder').mockImplementation(async (provider: any, req: any) =>
      provider.createOrder(req)
    );
    vi.spyOn(DirectionalMtfArbitrator, 'evaluateCandidate').mockReturnValue({
      passed: true,
      gate: 'PASS',
      reasoning: 'Mock passed',
    } as any);
    vi.spyOn(notifications, 'sendTradeNotification').mockResolvedValue({
      success: true,
      outcome: 'SUCCESS',
      httpStatus: 200,
      messageId: 'mock-fcm-id',
    });
    vi.spyOn(notifications, 'sendTradeFillNotification').mockResolvedValue(undefined);
    mockExecuteCycle.mockReset();
    mockExecuteCycle.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('1. Starts analysis immediately after activation and continues at 15s cadence across 10m, 30m, 60m, and 25h with zero time-based expiry', async () => {
    // Even if candidate scan happened 45 minutes prior to activation, activation succeeds (no 10m wall-clock cutoff)
    const bot = await activateBotCleanly(100, 1, 45 * 60_000);

    // Immediate alarm scheduled at +1s upon activation
    const firstSetAlarmTarget = mockState.storage.setAlarm.mock.calls[0][0];
    expect(firstSetAlarmTarget).toBe(Date.now() + 1000);

    const activeAuth = mockStorage.get('activeSessionAuthorization') as ActiveSessionAuthorization;
    expect(activeAuth.state).toBe('ACTIVE_SESSION_AUTHORIZED');
    expect(activeAuth.authorizationScope).toBe('ANALYSIS_SESSION');

    // Run cycles at +1s, +11m, +35m, +65m, and +25h — verify 15s interval preserved every single time
    const offsetsMs = [1_000, 11 * 60_000, 35 * 60_000, 65 * 60_000, 25 * 3600_000];
    for (let i = 0; i < offsetsMs.length; i++) {
      vi.advanceTimersByTime(offsetsMs[i]);
      mockState.storage.setAlarm.mockClear();
      await bot.alarm();
      expect(mockExecuteCycle).toHaveBeenCalledTimes(i + 1);
      expect(mockState.storage.setAlarm).toHaveBeenCalledWith(Date.now() + 15_000);
    }
  });

  it('2. Executes valid Boundary B trade authorization 45 minutes after alert creation (zero 5-minute signal or execution TTL) and blocks replay', async () => {
    const bot = await activateBotCleanly(100, 1);

    // Advance 2 hours past activation, then generate a qualifying signal
    vi.advanceTimersByTime(2 * 3600_000);
    mockExecuteCycle.mockResolvedValueOnce(makeSignalResult(50000, 49000, 52000));
    await bot.alarm();

    const alerts = (mockStorage.get('alerts') || []) as TradeAlert[];
    expect(alerts.length).toBe(1);
    const alert = alerts[0];

    const grant = mockStorage.get(`executionAuth:${alert.id}`) as TradeExecutionAuthorization;
    expect(grant).toBeDefined();
    expect(grant.status).toBe('ACTIVE');
    expect(grant.expiresAt).toBeNull();
    expect(grant.alertId).toBe(alert.id);
    expect(grant.alarmGeneration).toBe(1);
    expect(grant.approvalGeneration).toBe(1);

    // Advance 45 minutes after alert creation (far past old 5-minute TTL) with price still inside (SL, TP)
    vi.advanceTimersByTime(45 * 60_000);

    const execRes = await bot.fetch(
      new Request('http://bot/execute-trade', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ alertId: alert.id, approvalGeneration: 1 }),
      })
    );
    expect(execRes.status).toBe(200);
    expect(mockAdapter.createOrder).toHaveBeenCalledTimes(1);

    // Verify grant is atomically marked CONSUMED and cannot be replayed
    const consumedGrant = mockStorage.get(`executionAuth:${alert.id}`) as TradeExecutionAuthorization;
    expect(consumedGrant.status).toBe('CONSUMED');
    expect(typeof consumedGrant.consumedAt).toBe('number');

    // 1. Standard replay hits idempotent completed-alert guard with 0 extra exchange orders
    const idempotentReplayRes = await bot.fetch(
      new Request('http://bot/execute-trade', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ alertId: alert.id, approvalGeneration: 1 }),
      })
    );
    expect(idempotentReplayRes.status).toBe(200);
    const idempotentBody = (await idempotentReplayRes.json()) as any;
    expect(idempotentBody.success).toBe(true);
    expect(mockAdapter.createOrder).toHaveBeenCalledTimes(1);

    // 2. Even if alert status were reset to pending and WAL cleared, Boundary B CONSUMED grant blocks replay (409)
    const tamperedAlerts = (mockStorage.get('alerts') as TradeAlert[]).map((a) =>
      a.id === alert.id ? { ...a, status: 'pending' as const } : a
    );
    mockStorage.set('alerts', tamperedAlerts);
    (bot as any).runtimeState.alerts = tamperedAlerts;
    mockStorage.delete(`intent:order:${alert.id}`);
    (bot as any).runtimeState.activeIntents.delete(alert.id);

    const replayBlockedRes = await bot.fetch(
      new Request('http://bot/execute-trade', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ alertId: alert.id, approvalGeneration: 1 }),
      })
    );
    expect(replayBlockedRes.status).toBe(409);
    expect(((await replayBlockedRes.json()) as any).code).toBe('EXECUTION_AUTHORIZATION_ALREADY_USED');
    expect(mockAdapter.createOrder).toHaveBeenCalledTimes(1);
  });

  it('3. Explicit deactivation stops future 15s analysis cycles and purges Boundary A & B authorizations', async () => {
    const bot = await activateBotCleanly(100, 1);
    mockExecuteCycle.mockResolvedValueOnce(makeSignalResult());
    await bot.alarm();

    const alerts = mockStorage.get('alerts') as TradeAlert[];
    expect(mockStorage.get(`executionAuth:${alerts[0].id}`)).toBeDefined();

    mockState.storage.deleteAlarm.mockClear();
    const deactRes = await bot.fetch(new Request('http://bot/deactivate', { method: 'POST' }));
    expect(deactRes.status).toBe(200);

    expect(mockStorage.get('isActive')).toBe(false);
    expect(mockStorage.get('activeSessionAuthorization')).toBeUndefined();
    expect(mockStorage.get(`executionAuth:${alerts[0].id}`)).toBeUndefined();
    expect(mockState.storage.deleteAlarm).toHaveBeenCalled();

    // Future alarm runs 0 analysis cycles and does not reschedule 15s alarm
    mockExecuteCycle.mockClear();
    mockState.storage.setAlarm.mockClear();
    await bot.alarm();
    expect(mockExecuteCycle).not.toHaveBeenCalled();
    expect(mockState.storage.setAlarm).not.toHaveBeenCalled();

    // Execution of prior alert fails closed
    const execRes = await bot.fetch(
      new Request('http://bot/execute-trade', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ alertId: alerts[0].id, approvalGeneration: 1 }),
      })
    );
    expect(execRes.status).toBe(409);
    expect(mockAdapter.createOrder).not.toHaveBeenCalled();
  });

  it('4. Out-of-band D1 disconnect or credential rotation fails closed, revokes Boundary A & B, stops 15s cycles, and preserves open-position monitoring', async () => {
    const bot = await activateBotCleanly(100, 1);
    mockExecuteCycle.mockResolvedValueOnce(makeSignalResult());
    await bot.alarm();
    const alerts = mockStorage.get('alerts') as TradeAlert[];
    expect(mockStorage.get(`executionAuth:${alerts[0].id}`)).toBeDefined();

    // Seed an open position to verify Domain 2 position protection is preserved
    mockStorage.set('activePositions', [{ id: 'pos-open-1', symbol: 'ETH/USDT', side: 'BUY', status: 'OPEN', quantity: 1 }]);
    (bot as any).runtimeState.activePositions = [{ id: 'pos-open-1', symbol: 'ETH/USDT', side: 'BUY', status: 'OPEN', quantity: 1 }];

    // Simulate out-of-band D1 credential rotation
    userRowState.exchange_api_key_encrypted = 'enc_api_key_rotated_v2';
    mockExecuteCycle.mockClear();
    mockState.storage.setAlarm.mockClear();

    await bot.alarm();

    // Analysis halted, bot deactivated, Boundary A & B purged, 15s alarm stopped, 60s position monitor scheduled
    expect(mockExecuteCycle).not.toHaveBeenCalled();
    expect(mockStorage.get('isActive')).toBe(false);
    expect(mockStorage.get('activeSessionAuthorization')).toBeUndefined();
    expect(mockStorage.get(`executionAuth:${alerts[0].id}`)).toBeUndefined();
    expect(mockState.storage.setAlarm).toHaveBeenCalledWith(Date.now() + 60_000);
  });

  it('5. Live market-state SL/TP breach retires stale alerts in alarm() and rejects /execute-trade without any wall-clock timer', async () => {
    const bot = await activateBotCleanly(100, 1);
    mockExecuteCycle.mockResolvedValueOnce(makeSignalResult(50000, 49000, 52000));
    await bot.alarm();
    const alert = (mockStorage.get('alerts') as TradeAlert[])[0];

    // Live price breaches Stop Loss (48900 <= 49000) just 5 seconds later
    vi.advanceTimersByTime(5_000);
    mockAdapter.fetchTicker.mockResolvedValueOnce({
      symbol: 'BTC/USDT',
      last: new BigNumber(48900),
      bid: new BigNumber(48890),
      ask: new BigNumber(48910),
    });

    const execRes = await bot.fetch(
      new Request('http://bot/execute-trade', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ alertId: alert.id, approvalGeneration: 1 }),
      })
    );
    expect(execRes.status).toBe(409);
    expect(((await execRes.json()) as any).code).toBe('PRICE_BREACHED_STOP_LOSS');
    expect(mockAdapter.createOrder).not.toHaveBeenCalled();

    const revokedGrant = mockStorage.get(`executionAuth:${alert.id}`) as TradeExecutionAuthorization;
    expect(revokedGrant.status).toBe('REVOKED');
    expect(revokedGrant.revocationReason).toBe('PRICE_BREACHED_STOP_LOSS');
  });

  it('6. Dismissing an alert immediately revokes its Boundary B execution grant', async () => {
    const bot = await activateBotCleanly(100, 1);
    mockExecuteCycle.mockResolvedValueOnce(makeSignalResult());
    await bot.alarm();
    const alert = (mockStorage.get('alerts') as TradeAlert[])[0];

    const dismissRes = await bot.fetch(
      new Request('http://bot/dismiss-alert', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ alertId: alert.id, userId }),
      })
    );
    expect(dismissRes.status).toBe(200);

    const grant = mockStorage.get(`executionAuth:${alert.id}`) as TradeExecutionAuthorization;
    expect(grant.status).toBe('REVOKED');
    expect(grant.revocationReason).toBe('ALERT_DISMISSED');

    const execRes = await bot.fetch(
      new Request('http://bot/execute-trade', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ alertId: alert.id, approvalGeneration: 1 }),
      })
    );
    expect(execRes.status).toBe(409);
    expect(mockAdapter.createOrder).not.toHaveBeenCalled();
  });

  it('7. Prevents overlapping alarm cycles and duplicate concurrent /execute-trade dispatches', async () => {
    const bot = await activateBotCleanly(100, 1);

    let resolveCycle: ((val: any) => void) | undefined;
    mockExecuteCycle.mockImplementationOnce(
      () => new Promise((resolve) => { resolveCycle = resolve; })
    );

    // Fire two concurrent alarm() calls — second must be suppressed by isAlarmRunning
    const firstAlarm = bot.alarm();
    const secondAlarm = bot.alarm();
    await secondAlarm;

    await vi.waitFor(() => {
      expect(resolveCycle).toBeDefined();
    });
    resolveCycle!(makeSignalResult());
    await firstAlarm;
    expect(mockExecuteCycle).toHaveBeenCalledTimes(1);

    const alert = (mockStorage.get('alerts') as TradeAlert[])[0];

    // Fire two concurrent /execute-trade requests for the exact same alert — at most 1 order dispatched
    const [r1, r2] = await Promise.all([
      bot.fetch(
        new Request('http://bot/execute-trade', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ alertId: alert.id, approvalGeneration: 1 }),
        })
      ),
      bot.fetch(
        new Request('http://bot/execute-trade', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ alertId: alert.id, approvalGeneration: 1 }),
        })
      ),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 409]);
    expect(mockAdapter.createOrder).toHaveBeenCalledTimes(1);
  });

  it('8. Rejects execution when Boundary B grant is missing, tampered, or revoked right before Fence B', async () => {
    const bot = await activateBotCleanly(100, 1);
    mockExecuteCycle.mockResolvedValueOnce(makeSignalResult());
    await bot.alarm();
    const alert = (mockStorage.get('alerts') as TradeAlert[])[0];

    // Revoke grant right before Fence B dispatch lease (during fetchPositions check)
    mockAdapter.fetchPositions.mockImplementationOnce(async () => {
      const g = mockStorage.get(`executionAuth:${alert.id}`);
      mockStorage.set(`executionAuth:${alert.id}`, { ...g, status: 'REVOKED', revocationReason: 'CONCURRENT_REVOKE' });
      return [{ symbol: 'BTC/USDT', size: new BigNumber(0), positionIdx: 0 }];
    });

    const fenceBRes = await bot.fetch(
      new Request('http://bot/execute-trade', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ alertId: alert.id, approvalGeneration: 1 }),
      })
    );
    expect(fenceBRes.status).toBe(409);
    expect(((await fenceBRes.json()) as any).code).toBe('EXECUTION_AUTHORIZATION_REVOKED');
    expect(mockAdapter.createOrder).not.toHaveBeenCalled();

    // Missing grant entirely also fails closed
    mockStorage.delete(`executionAuth:${alert.id}`);
    const missingRes = await bot.fetch(
      new Request('http://bot/execute-trade', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ alertId: alert.id, approvalGeneration: 1 }),
      })
    );
    expect(missingRes.status).toBe(409);
    expect(((await missingRes.json()) as any).code).toBe('EXECUTION_AUTHORIZATION_REQUIRED');
    expect(mockAdapter.createOrder).not.toHaveBeenCalled();
  });
});
