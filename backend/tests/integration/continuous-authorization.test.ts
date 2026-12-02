import { describe, it, expect, vi, beforeEach } from 'vitest';
import BigNumber from 'bignumber.js';
import {
  TradingBot,
  TradeAlert,
  ApprovedCandidateRecord,
  ActiveSessionAuthorization,
  isAllowedExchangeConnectionStatus,
} from '../../src/trading-bot';
import {
  handleGetPersonalizedMarketCandidates,
  handleGetKlines,
  handleGetTechnicalAnalysis,
  __resetPublicOpportunityStateForTests,
} from '../../src/handlers/exchange';
import * as notifications from '../../src/handlers/notifications';
import { DirectionalMtfArbitrator } from '../../src/engine/arbitration/DirectionalMtfArbitrator';
import { ExchangeManager } from '../../src/exchanges';
import { computeAccountFingerprint } from '../../src/utils/accountFingerprint';
import { ReconciliationEngine } from '../../src/engine/reconciliation/ReconciliationEngine';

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

describe('Continuous Authorization (Option B) Integration & Security Tests', () => {
  let mockStorage: Map<string, any>;
  let mockState: any;
  let mockEnv: any;
  let mockDb: any;
  let mockAdapter: any;
  let userRowState: Record<string, any>;
  const userId = 'usr_continuous_auth_test';
  const encKey = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

  const mockMarkets = [
    {
      id: 'BTCUSDT',
      symbol: 'BTC/USDT',
      base: 'BTC',
      quote: 'USDT',
      active: true,
      category: 'linear',
      contractType: 'LinearPerpetual',
      precision: { price: 0.1, amount: 0.001 },
      limits: {
        amount: { min: 0.001, max: 100 },
        marketAmount: { max: 50 },
        cost: { min: 5 },
      },
    },
    {
      id: 'SOLUSDT',
      symbol: 'SOL/USDT',
      base: 'SOL',
      quote: 'USDT',
      active: true,
      category: 'linear',
      contractType: 'LinearPerpetual',
      precision: { price: 0.01, amount: 0.1 },
      limits: {
        amount: { min: 0.1, max: 5000 },
        marketAmount: { max: 2000 },
        cost: { min: 5 },
      },
    },
  ];

  const mockTickers = [
    {
      symbol: 'BTC/USDT',
      last: 50000,
      bid: 49990,
      ask: 50010,
      quoteVolume: 100_000_000,
      high: 51000,
      low: 49000,
      percentage: 2.5,
    },
    {
      symbol: 'SOL/USDT',
      last: 150,
      bid: 149.9,
      ask: 150.1,
      quoteVolume: 40_000_000,
      high: 155,
      low: 145,
      percentage: 4.1,
    },
  ];

  const makeLiveFingerprint = (overrides?: Partial<{ exchangeName: string; environment: string; accountIdentifier: string | null }>) =>
    computeAccountFingerprint({
      userId,
      exchangeName: overrides?.exchangeName ?? userRowState.exchange_name,
      environment: overrides?.environment ?? userRowState.exchange_environment,
      accountIdentifier: overrides?.accountIdentifier !== undefined
        ? overrides.accountIdentifier
        : (userRowState.exchange_api_key_encrypted || userRowState.exchange_api_key || null),
      serverSecret: encKey,
    });

  const seedActivatedBot = async (opts?: {
    budgetUsdt?: number;
    symbols?: string[];
    approvalGeneration?: number;
    approvedAtOffsetMs?: number;
    expiresAtOffsetMs?: number;
  }) => {
    const budget = opts?.budgetUsdt ?? 100;
    const symbols = opts?.symbols ?? ['BTC/USDT'];
    const gen = opts?.approvalGeneration ?? 1;
    const now = Date.now();
    const fp = await makeLiveFingerprint();
    const canonicalSyms = Array.from(
      new Set(symbols.flatMap((s) => [s.replace(/[\/_-]/g, '').toUpperCase(), s.split('/')[0].toUpperCase(), s]))
    );

    mockStorage.set('candidateApprovalGeneration', gen);
    const finalRecord: ApprovedCandidateRecord = {
      approvalGeneration: gen,
      userId,
      budgetUsdt: budget,
      approvedSymbols: canonicalSyms,
      approvalState: 'FINAL_APPROVED',
      exchangeName: userRowState.exchange_name,
      environment: userRowState.exchange_environment,
      accountFingerprint: fp,
      orderType: 'MARKET',
      approvedAt: now + (opts?.approvedAtOffsetMs ?? 0),
      expiresAt: now + (opts?.expiresAtOffsetMs ?? 600_000),
      symbolMetadataSnapshot: {
        BTCUSDT: { priceAtApproval: 50000, qtyStep: 0.001, minOrderQty: 0.001, minNotional: 5, maxOrderQty: 100 },
        SOLUSDT: { priceAtApproval: 150, qtyStep: 0.1, minOrderQty: 0.1, minNotional: 5, maxOrderQty: 5000 },
      },
    };
    mockStorage.set('approvedCandidateRecord', finalRecord);

    const bot = new TradingBot(mockState, mockEnv);
    const activateRes = await bot.fetch(
      new Request('http://bot/activate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId,
          strategy: 'ScalperV2',
          symbols,
          coinId: symbols[0],
          positionSize: budget,
          approvalGeneration: gen,
        }),
      })
    );
    expect(activateRes.status).toBe(200);
    return bot;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockExecuteCycle.mockReset();
    __resetPublicOpportunityStateForTests();
    mockStorage = new Map();

    userRowState = {
      exchange_name: 'bybit',
      exchange_environment: 'realnet',
      exchange_region: 'global',
      exchange_connection_status: 'CONNECTED',
      exchange_api_key_iv: 'iv',
      exchange_api_key_encrypted: 'enc_key_v1',
      exchange_api_key_salt: 'salt',
      exchange_api_secret_iv: 'iv',
      exchange_api_secret_encrypted: 'enc_sec_v1',
      exchange_api_secret_salt: 'salt',
      fcm_token: 'mock-fcm-token',
    };

    mockState = {
      id: { toString: () => 'mock-do-continuous' },
      storage: {
        get: vi.fn(async (keyOrKeys: string | string[]) => {
          if (Array.isArray(keyOrKeys)) {
            const res = new Map();
            for (const k of keyOrKeys) {
              if (mockStorage.has(k)) res.set(k, mockStorage.get(k));
            }
            return res;
          }
          return mockStorage.get(keyOrKeys);
        }),
        put: vi.fn(async (keyOrEntries: string | Record<string, any>, val?: any) => {
          if (typeof keyOrEntries === 'string') {
            mockStorage.set(keyOrEntries, val);
          } else if (keyOrEntries && typeof keyOrEntries === 'object') {
            for (const [k, v] of Object.entries(keyOrEntries)) {
              mockStorage.set(k, v);
            }
          }
        }),
        delete: vi.fn(async (key: string) => mockStorage.delete(key)),
        list: vi.fn(async (opts?: any) => {
          const map = new Map();
          const prefix = opts?.prefix;
          for (const [k, v] of mockStorage.entries()) {
            if (!prefix || k.startsWith(prefix)) {
              map.set(k, v);
            }
          }
          return map;
        }),
        transaction: vi.fn(async (cb: any) => cb(mockState.storage)),
        setAlarm: vi.fn().mockResolvedValue(undefined),
        deleteAlarm: vi.fn().mockResolvedValue(undefined),
        getAlarm: vi.fn().mockResolvedValue(null),
      },
      blockConcurrencyWhile: vi.fn(async (fn: () => Promise<any>) => fn()),
    };

    mockDb = {
      prepare: vi.fn().mockImplementation((sql: string) => ({
        bind: vi.fn().mockReturnValue({
          first: vi.fn().mockImplementation(async () => {
            if (sql.includes('FROM users')) {
              return { ...userRowState };
            }
            return null;
          }),
          all: vi.fn().mockImplementation(async () => {
            if (sql.includes('PRAGMA table_info')) {
              return { results: [{ name: 'target_entry_price' }, { name: 'entry_status' }] };
            }
            return { results: [] };
          }),
          run: vi.fn().mockResolvedValue({ success: true }),
        }),
        all: vi.fn().mockResolvedValue({ results: [{ name: 'target_entry_price' }, { name: 'entry_status' }] }),
      })),
    };

    mockAdapter = {
      fetchMarkets: vi.fn().mockResolvedValue(mockMarkets),
      fetchMarket: vi.fn().mockImplementation(async (sym: string) =>
        mockMarkets.find((m) => m.symbol === sym || m.id === sym.replace('/', '')) || null
      ),
      fetchTickers: vi.fn().mockResolvedValue(mockTickers),
      fetchTicker: vi.fn().mockImplementation(async (sym: string) => {
        const found = mockTickers.find((t) => t.symbol === sym || t.symbol === `${sym}/USDT`);
        return found ? { ...found, last: new BigNumber(found.last) } : { last: new BigNumber(50000) };
      }),
      fetchKlines: vi.fn().mockResolvedValue(
        Array.from({ length: 70 }, (_, i) => ({
          openTime: Date.now() - (70 - i) * 60000,
          timestamp: Date.now() - (70 - i) * 60000,
          open: 50000 + i * 10,
          high: 50020 + i * 10,
          low: 49980 + i * 10,
          close: 50010 + i * 10,
          volume: 100,
        }))
      ),
      fetchCandles: vi.fn().mockResolvedValue(
        Array.from({ length: 70 }, (_, i) => ({
          openTime: Date.now() - (70 - i) * 60000,
          timestamp: Date.now() - (70 - i) * 60000,
          open: 50000 + i * 10,
          high: 50020 + i * 10,
          low: 49980 + i * 10,
          close: 50010 + i * 10,
          volume: 100,
        }))
      ),
      fetchPositions: vi.fn().mockImplementation(async (_cat?: string, sym?: string, includeEmpty?: boolean) => {
        if (includeEmpty) {
          return [{ symbol: sym || 'BTC/USDT', size: new BigNumber(0), positionIdx: 0 }];
        }
        return [];
      }),
      fetchBalance: vi.fn().mockResolvedValue([
        { currency: 'USDT', free: new BigNumber(10000), total: new BigNumber(10000) },
      ]),
      fetchPositionMode: vi.fn().mockResolvedValue({ mode: 'ONE_WAY', positionIdx: 0 }),
      createOrder: vi.fn().mockResolvedValue({
        id: 'bybit-ord-001',
        status: 'closed',
        filled: new BigNumber(0.002),
        amount: new BigNumber(0.002),
        average: new BigNumber(50000),
        stopLoss: 49000,
        takeProfit: 52000,
      }),
    };

    vi.spyOn(ExchangeManager, 'getProvider').mockResolvedValue(mockAdapter as any);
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
      outcome: 'DELIVERED',
      httpStatus: 200,
    } as any);
    vi.spyOn(notifications, 'sendTradeFillNotification').mockResolvedValue({
      success: true,
    } as any);

    mockEnv = {
      DB: mockDb,
      ENCRYPTION_KEY: encKey,
      COOKIE_ENCRYPTION_KEY: 'test-key',
      GLOBAL_TRADING_HALT: 'false',
    };
  });

  describe('1. Active Session Continuity Past 10-Minute Pre-Activation Expiry', () => {
    it('continues autonomous alarm evaluation and trade execution 2 hours after original discovery expiresAt', async () => {
      const bot = await seedActivatedBot({ budgetUsdt: 100, symbols: ['BTC/USDT'], approvalGeneration: 1 });

      // Simulate original discovery record expiring 2 hours ago
      const oldDiscovery = mockStorage.get('approvedCandidateRecord') as ApprovedCandidateRecord;
      mockStorage.set('approvedCandidateRecord', {
        ...oldDiscovery,
        approvedAt: Date.now() - 2 * 3600_000,
        expiresAt: Date.now() - 110 * 60_000,
      });

      const activeAuth = mockStorage.get('activeSessionAuthorization') as ActiveSessionAuthorization;
      expect(activeAuth).toBeDefined();
      expect(activeAuth.state).toBe('ACTIVE_SESSION_AUTHORIZED');
      expect(activeAuth.approvalGeneration).toBe(1);
      expect(activeAuth.alarmGeneration).toBe(1);

      // Alarm runs 2 hours later: strategies evaluate and generate an autonomous alert
      mockExecuteCycle.mockResolvedValueOnce([
        {
          strategyId: 'ScalperV2',
          hasSignal: true,
          timeframe: '5m',
          confidenceScore: 88,
          metadata: {
            signal: {
              type: 'BUY',
              side: 'BUY',
              entryPrice: 50000,
              stopLoss: 49000,
              takeProfit: 52000,
              confidence: 88,
              timeframe: '5m',
            },
          },
        },
      ]);

      await bot.alarm();
      expect(mockExecuteCycle).toHaveBeenCalledTimes(1);

      const alerts = (mockStorage.get('alerts') || []) as TradeAlert[];
      expect(alerts.length).toBe(1);
      expect(alerts[0].source).toBe('AUTONOMOUS');
      expect(alerts[0].approvalGeneration).toBe(1);
      expect(alerts[0].generation).toBe(1);

      // Execute that alert past 10m expiry
      const execRes = await bot.fetch(
        new Request('http://bot/execute-trade', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ alertId: alerts[0].id, approvalGeneration: 1 }),
        })
      );
      expect(execRes.status).toBe(200);
      const execBody = (await execRes.json()) as any;
      expect(execBody.success).toBe(true);
    });

    it('allows pre-activation /activate handoff without arbitrary 10-minute wall-clock expiry when FINAL_APPROVED and live D1 binding match, while rejecting non-FINAL records', async () => {
      const fp = await makeLiveFingerprint();
      mockStorage.set('candidateApprovalGeneration', 1);
      mockStorage.set('approvedCandidateRecord', {
        approvalGeneration: 1,
        userId,
        budgetUsdt: 100,
        approvedSymbols: ['BTCUSDT', 'BTC'],
        approvalState: 'DISCOVERY_APPROVED',
        exchangeName: 'bybit',
        environment: 'realnet',
        accountFingerprint: fp,
        orderType: 'MARKET',
        approvedAt: Date.now() - 12 * 60_000,
        expiresAt: null,
        symbolMetadataSnapshot: {},
      });

      const bot = new TradingBot(mockState, mockEnv);
      const actResNotFinal = await bot.fetch(
        new Request('http://bot/activate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            userId,
            strategy: 'ScalperV2',
            symbols: ['BTC/USDT'],
            positionSize: 100,
            approvalGeneration: 1,
          }),
        })
      );
      expect(actResNotFinal.status).toBe(400);
      expect(((await actResNotFinal.json()) as any).code).toBe('APPROVAL_RECORD_INVALID_OR_EXPIRED');

      // Upgrade to FINAL_APPROVED (approved 2 hours ago, zero wall-clock expiry) -> activates cleanly
      mockStorage.set('approvedCandidateRecord', {
        ...mockStorage.get('approvedCandidateRecord'),
        approvalState: 'FINAL_APPROVED',
        approvedAt: Date.now() - 2 * 3600_000,
        expiresAt: null,
      });
      const actResValid = await bot.fetch(
        new Request('http://bot/activate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            userId,
            strategy: 'ScalperV2',
            symbols: ['BTC/USDT'],
            positionSize: 100,
            approvalGeneration: 1,
          }),
        })
      );
      expect(actResValid.status).toBe(200);
    });
  });

  describe('2. Active Authorization Survives New Discovery Generations (Reserve, Fail, Empty, Browse)', () => {
    it('keeps active Gen 1 running when Gen 2 is reserved/aborted, Gen 2 commits empty, or Gen 3 is browsed with a different budget', async () => {
      const bot = await seedActivatedBot({ budgetUsdt: 100, symbols: ['BTC/USDT'], approvalGeneration: 1 });
      const originalActiveAuth = mockStorage.get('activeSessionAuthorization');

      // 1. Reserve Gen 2 (simulate mid-flight failure: never committed)
      const reserveRes = await bot.fetch(
        new Request('http://bot/reserve-candidate-generation', { method: 'POST', body: JSON.stringify({ userId }) })
      );
      expect(reserveRes.status).toBe(200);
      expect(((await reserveRes.json()) as any).generation).toBe(2);
      // Both approvedCandidateRecord (Gen 1) and activeSessionAuthorization (Gen 1) remain intact!
      expect(mockStorage.get('activeSessionAuthorization')).toEqual(originalActiveAuth);
      expect(mockStorage.get('approvedCandidateRecord')?.approvalGeneration).toBe(1);

      // 2. Empty candidates commit for Gen 2 clears pre-activation record ONLY, never activeSessionAuthorization
      const emptyRes = await bot.fetch(
        new Request('http://bot/commit-empty-candidates', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ generation: 2 }),
        })
      );
      expect(emptyRes.status).toBe(200);
      expect(mockStorage.get('approvedCandidateRecord')).toBeUndefined();
      expect(mockStorage.get('activeSessionAuthorization')).toEqual(originalActiveAuth);

      // Alarm STILL evaluates Gen 1 BTC/USDT
      mockExecuteCycle.mockResolvedValueOnce([]);
      await bot.alarm();
      expect(mockExecuteCycle).toHaveBeenCalledTimes(1);

      // 3. New valid discovery Gen 3 ($200, SOL/USDT) commits to pre-activation only
      const reserve3 = await bot.fetch(
        new Request('http://bot/reserve-candidate-generation', { method: 'POST', body: JSON.stringify({ userId }) })
      );
      expect(((await reserve3.json()) as any).generation).toBe(3);

      const fp = await makeLiveFingerprint();
      const gen3Record: ApprovedCandidateRecord = {
        approvalGeneration: 3,
        userId,
        budgetUsdt: 200,
        approvedSymbols: ['SOLUSDT', 'SOL'],
        approvalState: 'FINAL_APPROVED',
        exchangeName: 'bybit',
        environment: 'realnet',
        accountFingerprint: fp,
        orderType: 'MARKET',
        approvedAt: Date.now(),
        expiresAt: Date.now() + 600_000,
        symbolMetadataSnapshot: {},
      };
      const commit3 = await bot.fetch(
        new Request('http://bot/commit-final-approved-candidates', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ record: gen3Record }),
        })
      );
      expect(commit3.status).toBe(200);

      // Active session is STILL Gen 1 ($100, BTC/USDT), while pre_activation is Gen 3 ($200, SOL/USDT)
      expect(mockStorage.get('activeSessionAuthorization').approvalGeneration).toBe(1);
      expect(mockStorage.get('approvedCandidateRecord').approvalGeneration).toBe(3);

      const preVerify3 = await (await bot.fetch(
        new Request('http://bot/verify-approval?scope=pre_activation&symbol=SOL/USDT&budget=200&generation=3')
      )).json() as any;
      expect(preVerify3.valid).toBe(true);

      const actVerify1 = await (await bot.fetch(
        new Request('http://bot/verify-approval?scope=active_session&symbol=BTC/USDT&budget=100&generation=1')
      )).json() as any;
      expect(actVerify1.valid).toBe(true);

      // 4. Explicit /activate with Gen 3 atomically replaces activeSessionAuthorization & bumps alarmGeneration
      const reactivateRes = await bot.fetch(
        new Request('http://bot/activate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            userId,
            strategy: 'ScalperV2',
            symbols: ['SOL/USDT'],
            positionSize: 200,
            approvalGeneration: 3,
          }),
        })
      );
      expect(reactivateRes.status).toBe(200);
      const updatedActive = mockStorage.get('activeSessionAuthorization') as ActiveSessionAuthorization;
      expect(updatedActive.approvalGeneration).toBe(3);
      expect(updatedActive.alarmGeneration).toBe(2);
      expect(updatedActive.budgetUsdt).toBe(200);
    });
  });

  describe('3. Mandatory Condition #1: Zero Unauthorized Legacy Fallback', () => {
    it('rejects /execute-trade when provenance/generation fields are missing even with an unexpired approvedCandidateRecord', async () => {
      const fp = await makeLiveFingerprint();
      mockStorage.set('userId', userId);
      mockStorage.set('approvedCandidateRecord', {
        approvalGeneration: 1,
        userId,
        budgetUsdt: 100,
        approvedSymbols: ['BTCUSDT', 'BTC'],
        approvalState: 'FINAL_APPROVED',
        exchangeName: 'bybit',
        environment: 'realnet',
        accountFingerprint: fp,
        orderType: 'MARKET',
        approvedAt: Date.now(),
        expiresAt: Date.now() + 600_000,
        symbolMetadataSnapshot: {},
      });
      mockStorage.set('alerts', [
        {
          id: 'alert-legacy-no-prov',
          symbol: 'BTC/USDT',
          signalPrice: 50000,
          entryPrice: 50000,
          stopLoss: 49000,
          takeProfit: 52000,
          positionSize: 100,
          quantity: 0.002,
          isExecutable: true,
          strategy: 'ScalperV2',
          side: 'BUY',
          approvalGeneration: 1,
          status: 'pending',
          timestamp: new Date().toISOString(),
        },
      ]);

      const bot = new TradingBot(mockState, mockEnv);
      const res = await bot.fetch(
        new Request('http://bot/execute-trade', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ alertId: 'alert-legacy-no-prov', approvalGeneration: 1 }),
        })
      );
      expect(res.status).toBe(409);
      expect(((await res.json()) as any).code).toBe('INVALID_ALERT_PROVENANCE');
    });

    it('rejects autonomous /execute-trade and skips alarm() when activeSessionAuthorization is missing even if approvedCandidateRecord is valid & unexpired', async () => {
      const fp = await makeLiveFingerprint();
      mockStorage.set('userId', userId);
      mockStorage.set('isActive', true);
      mockStorage.set('strategy', 'ScalperV2');
      mockStorage.set('monitoredSymbols', ['BTC/USDT']);
      mockStorage.set('lock:alarmGeneration', 1);
      // Unexpired discovery record exists, but NO activeSessionAuthorization!
      mockStorage.set('approvedCandidateRecord', {
        approvalGeneration: 1,
        userId,
        budgetUsdt: 100,
        approvedSymbols: ['BTCUSDT', 'BTC'],
        approvalState: 'FINAL_APPROVED',
        exchangeName: 'bybit',
        environment: 'realnet',
        accountFingerprint: fp,
        orderType: 'MARKET',
        approvedAt: Date.now(),
        expiresAt: Date.now() + 600_000,
        symbolMetadataSnapshot: {},
      });
      mockStorage.set('alerts', [
        {
          id: 'alert-auto-no-session-auth',
          source: 'AUTONOMOUS',
          generation: 1,
          approvalGeneration: 1,
          symbol: 'BTC/USDT',
          signalPrice: 50000,
          entryPrice: 50000,
          stopLoss: 49000,
          takeProfit: 52000,
          positionSize: 100,
          quantity: 0.002,
          isExecutable: true,
          strategy: 'ScalperV2',
          side: 'BUY',
          status: 'pending',
          timestamp: new Date().toISOString(),
        },
      ]);

      const bot = new TradingBot(mockState, mockEnv);
      const execRes = await bot.fetch(
        new Request('http://bot/execute-trade', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ alertId: 'alert-auto-no-session-auth', approvalGeneration: 1 }),
        })
      );
      expect(execRes.status).toBe(409);
      expect(((await execRes.json()) as any).code).toBe('ACTIVE_SESSION_AUTHORIZATION_REQUIRED');

      const monitorSpy = vi.spyOn(bot as any, 'monitorOpenPositions').mockResolvedValue(undefined);
      await bot.alarm();
      expect(mockExecuteCycle).not.toHaveBeenCalled();
      expect(monitorSpy).toHaveBeenCalled();
    });
  });

  describe('4. Mandatory Condition #2: In-Flight Dispatch & Uncertain Exchange Outcomes', () => {
    const seedExecGrant = (alert: TradeAlert) => {
      const activeAuth = mockStorage.get('activeSessionAuthorization') as ActiveSessionAuthorization;
      mockStorage.set(`executionAuth:${alert.id}`, {
        grantId: `grant-${alert.id}`,
        alertId: alert.id,
        userId: activeAuth.userId,
        alarmGeneration: activeAuth.alarmGeneration,
        approvalGeneration: activeAuth.approvalGeneration,
        symbol: alert.symbol.replace(/[\/_-]/g, '').toUpperCase(),
        side: alert.side,
        budgetUsdt: activeAuth.budgetUsdt,
        approvedQuantity: alert.quantity ?? 0.002,
        signalPrice: alert.signalPrice,
        stopLoss: alert.stopLoss,
        takeProfit: alert.takeProfit,
        exchangeName: activeAuth.exchangeName,
        environment: activeAuth.environment,
        accountFingerprint: activeAuth.accountFingerprint,
        issuedAt: Date.now(),
        expiresAt: null,
        status: 'ACTIVE',
        consumedAt: null,
        revokedAt: null,
        revocationReason: null,
      });
    };

    it('aborts atomically at Fence B when activeSessionAuthorization is invalidated right before dispatch lease', async () => {
      const bot = await seedActivatedBot({ budgetUsdt: 100, symbols: ['BTC/USDT'], approvalGeneration: 1 });
      const alert: TradeAlert = {
        id: 'alert-fence-b-auth',
        source: 'AUTONOMOUS',
        generation: 1,
        approvalGeneration: 1,
        symbol: 'BTC/USDT',
        signalPrice: 50000,
        entryPrice: 50000,
        stopLoss: 49000,
        takeProfit: 52000,
        positionSize: 100,
        quantity: 0.002,
        isExecutable: true,
        strategy: 'ScalperV2',
        side: 'BUY',
        status: 'pending',
        timestamp: new Date().toISOString(),
      };
      mockStorage.set('alerts', [alert]);
      seedExecGrant(alert);

      // Invalidate activeSessionAuthorization right before Fence B dispatch lease (during position mode fetchPositions)
      mockAdapter.fetchPositions.mockImplementationOnce(async (_cat?: string, sym?: string) => {
        mockStorage.delete('activeSessionAuthorization');
        return [{ symbol: sym || 'BTC/USDT', size: new BigNumber(0), positionIdx: 0 }];
      });

      const res = await bot.fetch(
        new Request('http://bot/execute-trade', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ alertId: alert.id, approvalGeneration: 1 }),
        })
      );
      expect(res.status).toBe(409);
      expect(((await res.json()) as any).code).toBe('ACTIVE_SESSION_AUTHORIZATION_REQUIRED');
      expect(mockAdapter.createOrder).not.toHaveBeenCalled();
    });

    it('transitions uncertain unclassified post-dispatch errors to UNKNOWN + WAL reconciliation + 502 (never claiming rejected)', async () => {
      const bot = await seedActivatedBot({ budgetUsdt: 100, symbols: ['BTC/USDT'], approvalGeneration: 1 });
      const alert: TradeAlert = {
        id: 'alert-uncertain-outcome',
        source: 'AUTONOMOUS',
        generation: 1,
        approvalGeneration: 1,
        symbol: 'BTC/USDT',
        signalPrice: 50000,
        entryPrice: 50000,
        stopLoss: 49000,
        takeProfit: 52000,
        positionSize: 100,
        quantity: 0.002,
        isExecutable: true,
        strategy: 'ScalperV2',
        side: 'BUY',
        status: 'pending',
        timestamp: new Date().toISOString(),
      };
      mockStorage.set('alerts', [alert]);
      seedExecGrant(alert);

      // Throw an unclassified error AFTER dispatch lease (e.g. response parse / unexpected socket drop)
      mockAdapter.createOrder.mockRejectedValueOnce(new Error('Unexpected end of JSON input'));
      vi.spyOn(ReconciliationEngine, 'reconcile').mockResolvedValueOnce({
        intentId: alert.id,
        status: 'UNKNOWN',
        reconciliationAttemptCount: 1,
      } as any);

      const res = await bot.fetch(
        new Request('http://bot/execute-trade', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ alertId: alert.id, approvalGeneration: 1 }),
        })
      );
      expect(res.status).toBe(502);
      const data = (await res.json()) as any;
      expect(data.code).toBe('EXECUTION_OUTCOME_AMBIGUOUS');
      expect(mockStorage.get('lock:unprotectedExposure')).toBeDefined();
      expect(mockState.storage.setAlarm).toHaveBeenCalled();
      const storedIntent = mockStorage.get(`intent:order:${alert.id}`);
      expect(storedIntent.status).toBe('UNKNOWN');
    });

    it('preserves filled position and schedules monitoring alarm when deactivated mid-flight after dispatch lease', async () => {
      const bot = await seedActivatedBot({ budgetUsdt: 100, symbols: ['BTC/USDT'], approvalGeneration: 1 });
      const alert: TradeAlert = {
        id: 'alert-midflight-deact',
        source: 'AUTONOMOUS',
        generation: 1,
        approvalGeneration: 1,
        symbol: 'BTC/USDT',
        signalPrice: 50000,
        entryPrice: 50000,
        stopLoss: 49000,
        takeProfit: 52000,
        positionSize: 100,
        quantity: 0.002,
        isExecutable: true,
        strategy: 'ScalperV2',
        side: 'BUY',
        status: 'pending',
        timestamp: new Date().toISOString(),
      };
      mockStorage.set('alerts', [alert]);
      seedExecGrant(alert);

      // Simulate deactivation occurring while Bybit order request is in flight (after Fence B lease)
      mockAdapter.createOrder.mockImplementationOnce(async () => {
        mockStorage.set('isActive', false);
        mockStorage.delete('activeSessionAuthorization');
        (bot as any).runtimeState.isActive = false;
        (bot as any).runtimeState.activeSessionAuthorization = null;
        return {
          id: 'bybit-midflight-fill',
          status: 'closed',
          filled: new BigNumber(0.002),
          amount: new BigNumber(0.002),
          average: new BigNumber(50000),
          stopLoss: 49000,
          takeProfit: 52000,
        };
      });
      mockState.storage.setAlarm.mockClear();

      const res = await bot.fetch(
        new Request('http://bot/execute-trade', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ alertId: alert.id, approvalGeneration: 1 }),
        })
      );
      expect(res.status).toBe(200);
      expect(mockStorage.get('tradeActive')).toBe(true);
      const activePositions = mockStorage.get('activePositions') || [];
      expect(activePositions.some((p: any) => p.id === alert.id)).toBe(true);
      expect(mockState.storage.setAlarm).toHaveBeenCalled();
    });
  });

  describe('5. Mandatory Condition #3 & Fresh D1 Validation: Explicit Connection Status Allowlist & Single-Query Reuse', () => {
    it('enforces explicit CONNECTED allowlist helper across all disallowed statuses', () => {
      expect(isAllowedExchangeConnectionStatus('CONNECTED')).toBe(true);
      expect(isAllowedExchangeConnectionStatus(' connected ')).toBe(true);
      for (const bad of [null, undefined, '', 'DISCONNECTED', 'PENDING', 'UNKNOWN', 'INVALID', 'FAILED', 'ACTIVE', 123]) {
        expect(isAllowedExchangeConnectionStatus(bad)).toBe(false);
      }
    });

    it.each([null, undefined, '', 'DISCONNECTED', 'PENDING', 'UNKNOWN', 'INVALID', 'FAILED'])(
      'fails closed for exchange_connection_status=%s across /activate, alarm(), /execute-trade, and active_session /verify-approval',
      async (badStatus) => {
        const bot = await seedActivatedBot({ budgetUsdt: 100, symbols: ['BTC/USDT'], approvalGeneration: 1 });
        mockStorage.set('alerts', [
          {
            id: 'alert-bad-conn',
            source: 'AUTONOMOUS',
            generation: 1,
            approvalGeneration: 1,
            symbol: 'BTC/USDT',
            signalPrice: 50000,
            entryPrice: 50000,
            stopLoss: 49000,
            takeProfit: 52000,
            positionSize: 100,
            quantity: 0.002,
            isExecutable: true,
            strategy: 'ScalperV2',
            side: 'BUY',
            status: 'pending',
            timestamp: new Date().toISOString(),
          },
        ]);

        // Mutate D1 live row out-of-band without notifying DO
        userRowState.exchange_connection_status = badStatus;

        // 1. /execute-trade rejects with 403 AUTHENTICATION_FAILED before WAL
        const execRes = await bot.fetch(
          new Request('http://bot/execute-trade', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ alertId: 'alert-bad-conn', approvalGeneration: 1 }),
          })
        );
        expect(execRes.status).toBe(403);
        expect(((await execRes.json()) as any).code).toBe('AUTHENTICATION_FAILED');
        expect(mockStorage.get('intent:order:alert-bad-conn')).toBeUndefined();

        // 2. /verify-approval?scope=active_session fails closed
        const verifyRes = await (await bot.fetch(
          new Request('http://bot/verify-approval?scope=active_session&symbol=BTC/USDT')
        )).json() as any;
        expect(verifyRes.valid).toBe(false);
        expect(verifyRes.reason).toBe('AUTHENTICATION_FAILED');

        // 3. alarm() fails closed (0 strategy evaluations)
        mockExecuteCycle.mockClear();
        await bot.alarm();
        expect(mockExecuteCycle).not.toHaveBeenCalled();

        // 4. /activate fails closed with 400 AUTHENTICATION_FAILED
        const actRes = await bot.fetch(
          new Request('http://bot/activate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              userId,
              strategy: 'ScalperV2',
              symbols: ['BTC/USDT'],
              positionSize: 100,
              approvalGeneration: 1,
            }),
          })
        );
        expect(actRes.status).toBe(400);
        expect(((await actRes.json()) as any).code).toBe('AUTHENTICATION_FAILED');
      }
    );

    it('detects out-of-band D1 credential rotation, exchange change, and environment change on the very next alarm and uses exactly 1 D1 users query per alarm/execution', async () => {
      const bot = await seedActivatedBot({ budgetUsdt: 100, symbols: ['BTC/USDT'], approvalGeneration: 1 });
      mockExecuteCycle.mockResolvedValue([]);

      // Count D1 users queries during a single normal active alarm()
      mockDb.prepare.mockClear();
      await bot.alarm();
      const alarmUserQueries = mockDb.prepare.mock.calls.filter(([sql]: [string]) => sql.includes('FROM users'));
      expect(alarmUserQueries.length).toBe(1);
      expect(mockExecuteCycle).toHaveBeenCalledTimes(1);

      // Count D1 users queries during a single /execute-trade
      mockStorage.set('alerts', [
        {
          id: 'alert-d1-count',
          source: 'AUTONOMOUS',
          generation: 1,
          approvalGeneration: 1,
          symbol: 'BTC/USDT',
          signalPrice: 50000,
          entryPrice: 50000,
          stopLoss: 49000,
          takeProfit: 52000,
          positionSize: 100,
          quantity: 0.002,
          isExecutable: true,
          strategy: 'ScalperV2',
          side: 'BUY',
          status: 'pending',
          timestamp: new Date().toISOString(),
        },
      ]);
      const activeAuthForD1 = mockStorage.get('activeSessionAuthorization') as ActiveSessionAuthorization;
      mockStorage.set('executionAuth:alert-d1-count', {
        grantId: 'grant-d1-count',
        alertId: 'alert-d1-count',
        userId: activeAuthForD1.userId,
        alarmGeneration: activeAuthForD1.alarmGeneration,
        approvalGeneration: activeAuthForD1.approvalGeneration,
        symbol: 'BTCUSDT',
        side: 'BUY',
        budgetUsdt: activeAuthForD1.budgetUsdt,
        approvedQuantity: 0.002,
        signalPrice: 50000,
        stopLoss: 49000,
        takeProfit: 52000,
        exchangeName: activeAuthForD1.exchangeName,
        environment: activeAuthForD1.environment,
        accountFingerprint: activeAuthForD1.accountFingerprint,
        issuedAt: Date.now(),
        expiresAt: null,
        status: 'ACTIVE',
        consumedAt: null,
        revokedAt: null,
        revocationReason: null,
      });
      mockDb.prepare.mockClear();
      const execRes = await bot.fetch(
        new Request('http://bot/execute-trade', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ alertId: 'alert-d1-count', approvalGeneration: 1 }),
        })
      );
      expect(execRes.status).toBe(200);
      const execUserQueries = mockDb.prepare.mock.calls.filter(([sql]: [string]) => sql.includes('FROM users'));
      expect(execUserQueries.length).toBe(1);

      // Now rotate encrypted API key directly in D1 (without calling /reload-credentials)
      userRowState.exchange_api_key_encrypted = 'enc_key_rotated_v2';
      mockExecuteCycle.mockClear();
      await bot.alarm();
      expect(mockExecuteCycle).not.toHaveBeenCalled();
      expect(mockStorage.get('activeSessionAuthorization')).toBeUndefined();
    });
  });

  describe('6. Mandatory Condition #4: Strict Approval Scope & Generation Enforcement', () => {
    it('rejects missing/invalid scope, isolates discovery records from active_session, and enforces generation matching', async () => {
      const fp = await makeLiveFingerprint();
      mockStorage.set('userId', userId);
      mockStorage.set('candidateApprovalGeneration', 4);
      mockStorage.set('approvedCandidateRecord', {
        approvalGeneration: 4,
        userId,
        budgetUsdt: 100,
        approvedSymbols: ['BTCUSDT', 'BTC'],
        approvalState: 'FINAL_APPROVED',
        exchangeName: 'bybit',
        environment: 'realnet',
        accountFingerprint: fp,
        orderType: 'MARKET',
        approvedAt: Date.now(),
        expiresAt: Date.now() + 600_000,
        symbolMetadataSnapshot: {},
      });

      const bot = new TradingBot(mockState, mockEnv);

      // Missing scope fails closed
      const noScope = (await (await bot.fetch(new Request('http://bot/verify-approval?symbol=BTC/USDT'))).json()) as any;
      expect(noScope.valid).toBe(false);
      expect(noScope.reason).toBe('INVALID_VERIFICATION_SCOPE');

      // Discovery record NEVER authorizes active_session!
      const discAsActive = (await (await bot.fetch(
        new Request('http://bot/verify-approval?scope=active_session&symbol=BTC/USDT')
      )).json()) as any;
      expect(discAsActive.valid).toBe(false);
      expect(discAsActive.reason).toBe('BOT_INACTIVE');

      // pre_activation succeeds with matching generation, rejects stale generation
      const preGood = (await (await bot.fetch(
        new Request('http://bot/verify-approval?scope=pre_activation&symbol=BTC/USDT&generation=4')
      )).json()) as any;
      expect(preGood.valid).toBe(true);
      expect(preGood.scope).toBe('pre_activation');

      const preBadGen = (await (await bot.fetch(
        new Request('http://bot/verify-approval?scope=pre_activation&symbol=BTC/USDT&generation=3')
      )).json()) as any;
      expect(preBadGen.valid).toBe(false);
      expect(preBadGen.reason).toBe('STALE_APPROVAL_GENERATION');

      // Activate bot, then delete/clear discovery record: pre_activation fails with NO_APPROVAL_RECORD, active_session succeeds!
      const actBot = await seedActivatedBot({ budgetUsdt: 100, symbols: ['BTC/USDT'], approvalGeneration: 5 });
      mockStorage.delete('approvedCandidateRecord');

      const preCleared = (await (await actBot.fetch(
        new Request('http://bot/verify-approval?scope=pre_activation&symbol=BTC/USDT')
      )).json()) as any;
      expect(preCleared.valid).toBe(false);
      expect(preCleared.reason).toBe('NO_APPROVAL_RECORD');

      const activeOk = (await (await actBot.fetch(
        new Request('http://bot/verify-approval?scope=active_session&symbol=BTC/USDT&generation=5')
      )).json()) as any;
      expect(activeOk.valid).toBe(true);
      expect(activeOk.scope).toBe('active_session');
      expect(activeOk.sessionBound).toBe(true);

      const activeWrongGen = (await (await actBot.fetch(
        new Request('http://bot/verify-approval?scope=active_session&symbol=BTC/USDT&generation=4')
      )).json()) as any;
      expect(activeWrongGen.valid).toBe(false);
      expect(activeWrongGen.reason).toBe('STALE_APPROVAL_GENERATION');

      // Verify handleGetKlines & handleGetTechnicalAnalysis allow active_session past 10m and reject explicit pre_activation
      const tradingBotsBinding = {
        idFromName: vi.fn().mockReturnValue('mock-id'),
        get: vi.fn().mockReturnValue({ fetch: vi.fn((r: Request) => actBot.fetch(r)) }),
      };

      const klineActiveCtx: any = {
        get: vi.fn().mockReturnValue({ sub: userId }),
        env: { ...mockEnv, TRADING_BOTS: tradingBotsBinding },
        status: vi.fn(),
        json: vi.fn((d: any) => d),
        req: {
          query: vi.fn((k: string) => (k === 'symbol' ? 'BTC/USDT' : k === 'scope' ? 'active_session' : undefined)),
          header: vi.fn(),
        },
      };
      await handleGetKlines(klineActiveCtx);
      expect(klineActiveCtx.status).not.toHaveBeenCalledWith(403);

      const klineExpiredPreCtx: any = {
        get: vi.fn().mockReturnValue({ sub: userId }),
        env: { ...mockEnv, TRADING_BOTS: tradingBotsBinding },
        status: vi.fn(),
        json: vi.fn((d: any) => d),
        req: {
          query: vi.fn((k: string) => (k === 'symbol' ? 'BTC/USDT' : k === 'scope' ? 'pre_activation' : undefined)),
          header: vi.fn(),
        },
      };
      await handleGetKlines(klineExpiredPreCtx);
      expect(klineExpiredPreCtx.status).toHaveBeenCalledWith(403);

      const taExpiredPreCtx: any = {
        get: vi.fn().mockReturnValue({ sub: userId }),
        env: { ...mockEnv, TRADING_BOTS: tradingBotsBinding },
        status: vi.fn(),
        json: vi.fn((d: any) => d),
        req: {
          json: vi.fn().mockResolvedValue({ symbol: 'BTC/USDT', strategy: 'ScalperV2' }),
          param: vi.fn((k: string) => (k === 'symbol' ? 'BTC/USDT' : undefined)),
          query: vi.fn((k: string) => (k === 'symbol' ? 'BTC/USDT' : k === 'scope' ? 'pre_activation' : undefined)),
          header: vi.fn(),
        },
      };
      await handleGetTechnicalAnalysis(taExpiredPreCtx);
      expect(taExpiredPreCtx.status).toHaveBeenCalledWith(403);
    });
  });

  describe('7. Durable Object Cold-Restart Recovery Past 10-Minute Expiry', () => {
    it('hydrates activeSessionAuthorization after cold restart and continues alarm() and /execute-trade', async () => {
      await seedActivatedBot({ budgetUsdt: 100, symbols: ['BTC/USDT'], approvalGeneration: 1 });
      const oldDiscovery = mockStorage.get('approvedCandidateRecord');
      mockStorage.set('approvedCandidateRecord', { ...oldDiscovery, expiresAt: Date.now() - 3600_000 });

      // Simulate DO eviction / fresh cold isolate on same storage
      const restartedBot = new TradingBot(mockState, mockEnv);
      mockExecuteCycle.mockResolvedValueOnce([]);
      await restartedBot.alarm();
      expect(mockExecuteCycle).toHaveBeenCalledTimes(1);

      const alert: TradeAlert = {
        id: 'alert-after-cold-restart',
        source: 'AUTONOMOUS',
        generation: 1,
        approvalGeneration: 1,
        symbol: 'BTC/USDT',
        signalPrice: 50000,
        entryPrice: 50000,
        stopLoss: 49000,
        takeProfit: 52000,
        positionSize: 100,
        quantity: 0.002,
        isExecutable: true,
        strategy: 'ScalperV2',
        side: 'BUY',
        status: 'pending',
        timestamp: new Date().toISOString(),
      };
      mockStorage.set('alerts', [alert]);
      const restartedActiveAuth = mockStorage.get('activeSessionAuthorization') as ActiveSessionAuthorization;
      mockStorage.set(`executionAuth:${alert.id}`, {
        grantId: `grant-${alert.id}`,
        alertId: alert.id,
        userId: restartedActiveAuth.userId,
        alarmGeneration: restartedActiveAuth.alarmGeneration,
        approvalGeneration: restartedActiveAuth.approvalGeneration,
        symbol: 'BTCUSDT',
        side: 'BUY',
        budgetUsdt: restartedActiveAuth.budgetUsdt,
        approvedQuantity: 0.002,
        signalPrice: 50000,
        stopLoss: 49000,
        takeProfit: 52000,
        exchangeName: restartedActiveAuth.exchangeName,
        environment: restartedActiveAuth.environment,
        accountFingerprint: restartedActiveAuth.accountFingerprint,
        issuedAt: Date.now(),
        expiresAt: null,
        status: 'ACTIVE',
        consumedAt: null,
        revokedAt: null,
        revocationReason: null,
      });
      const execRes = await restartedBot.fetch(
        new Request('http://bot/execute-trade', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ alertId: alert.id, approvalGeneration: 1 }),
        })
      );
      expect(execRes.status).toBe(200);
    });
  });

  describe('8. Open-Position & Safety-Work Protection During Deactivation & Credential Invalidation', () => {
    it('preserves open positions, setupSnapshot, WAL intents, close intents, and schedules ~5s safety alarm on /deactivate', async () => {
      const bot = await seedActivatedBot({ budgetUsdt: 100, symbols: ['BTC/USDT'], approvalGeneration: 1 });
      const originalSetup = mockStorage.get('setupSnapshot');

      // Seed active open position + unresolved WAL intent missing SL/TP + pending closeIntent + non-WAL alert
      const openPos = { id: 'pos-open-1', symbol: 'BTC/USDT', side: 'BUY', status: 'OPEN', quantity: 0.002 };
      mockStorage.set('activePositions', [openPos]);
      (bot as any).runtimeState.activePositions = [openPos];
      mockStorage.set('tradeActive', true);
      (bot as any).runtimeState.activeIntents.set('pos-open-1', {
        intentId: 'pos-open-1',
        status: 'DISPATCHED',
        actualExecutedQuantity: 0.002,
        requestedStopLoss: 49000,
        requestedTakeProfit: 52000,
      });
      (bot as any).closeIntents.set('close_pos-open-1', {
        closeIntentId: 'close_pos-open-1',
        status: 'INTENT_PERSISTED',
        nextRetryAt: Date.now() + 2000,
      });
      mockStorage.set('alerts', [
        {
          id: 'alert-new-unexecuted',
          source: 'AUTONOMOUS',
          generation: 1,
          approvalGeneration: 1,
          symbol: 'BTC/USDT',
          status: 'pending',
          timestamp: new Date().toISOString(),
        },
        {
          id: 'pos-open-1',
          source: 'AUTONOMOUS',
          generation: 1,
          approvalGeneration: 1,
          symbol: 'BTC/USDT',
          status: 'pending',
          timestamp: new Date().toISOString(),
        },
      ]);

      mockState.storage.setAlarm.mockClear();
      mockState.storage.deleteAlarm.mockClear();

      const deactRes = await bot.fetch(new Request('http://bot/deactivate', { method: 'POST' }));
      expect(deactRes.status).toBe(200);

      // Domain 1 purged: new-trade authorization stopped
      expect(mockStorage.get('isActive')).toBe(false);
      expect(mockStorage.get('activeSessionAuthorization')).toBeUndefined();
      expect(mockStorage.get('lock:alarmGeneration')).toBe(2);
      const alertsAfter = mockStorage.get('alerts') as TradeAlert[];
      expect(alertsAfter.find((a) => a.id === 'alert-new-unexecuted')?.status).toBe('expired');
      // WAL-backed alert preserved
      expect(alertsAfter.find((a) => a.id === 'pos-open-1')?.status).toBe('pending');

      // Domain 2 preserved: open position, setupSnapshot, tradeActive, recovery alarm (~5s, NOT deleted, NOT 60s)
      expect(mockStorage.get('setupSnapshot')).toEqual(originalSetup);
      expect(mockStorage.get('activePositions')).toEqual([openPos]);
      expect(mockStorage.get('tradeActive')).toBe(true);
      expect(mockState.storage.deleteAlarm).not.toHaveBeenCalled();
      expect(mockState.storage.setAlarm).toHaveBeenCalledTimes(1);
      const scheduledAt = mockState.storage.setAlarm.mock.calls[0][0];
      expect(scheduledAt - Date.now()).toBeLessThanOrEqual(10_000);
    });

    it('purges all approval & session auth on /reload-credentials and /exchange-invalidated while preserving open positions & pending WAL sync', async () => {
      const bot = await seedActivatedBot({ budgetUsdt: 100, symbols: ['BTC/USDT'], approvalGeneration: 1 });
      const originalSetup = mockStorage.get('setupSnapshot');
      const openPos = { id: 'pos-open-2', symbol: 'BTC/USDT', side: 'BUY', status: 'OPEN', quantity: 0.002 };
      const pendingSync = {
        id: 'pos-wal-2',
        userId,
        orderSymbol: 'BTCUSDT',
        side: 'BUY',
        entryPrice: 50000,
        quantity: 0.002,
        stopLoss: 49000,
        takeProfit: 52000,
        exchangeName: 'bybit',
        environment: 'realnet',
        strategy: 'ScalperV2',
        orderId: 'ord-wal-2',
        now: new Date().toISOString(),
      };
      mockStorage.set('activePositions', [openPos]);
      (bot as any).runtimeState.activePositions = [openPos];
      mockStorage.set('pendingPositionSync', pendingSync);
      (bot as any).runtimeState.pendingPositionSync = pendingSync;
      mockStorage.set('tradeActive', true);

      mockState.storage.setAlarm.mockClear();
      mockState.storage.deleteAlarm.mockClear();

      const invRes = await bot.fetch(new Request('http://bot/exchange-invalidated', { method: 'POST' }));
      expect(invRes.status).toBe(200);
      expect(mockStorage.get('isActive')).toBe(false);
      expect(mockStorage.get('lock:alarmGeneration')).toBe(2);
      expect(mockStorage.get('activeSessionAuthorization')).toBeUndefined();
      expect(mockStorage.get('approvedCandidateRecord')).toBeUndefined();
      expect(mockStorage.get('discoveryApprovalRecord')).toBeUndefined();
      // Domain 2 preserved
      expect(mockStorage.get('setupSnapshot')).toEqual(originalSetup);
      expect(mockStorage.get('activePositions')).toEqual([openPos]);
      expect(mockStorage.get('pendingPositionSync')).toEqual(pendingSync);
      expect(mockStorage.get('tradeActive')).toBe(true);
      expect(mockState.storage.deleteAlarm).not.toHaveBeenCalled();
      expect(mockState.storage.setAlarm).toHaveBeenCalled();

      // Re-seed an active session and verify /reload-credentials also purges auth while preserving open positions
      await seedActivatedBot({ budgetUsdt: 100, symbols: ['BTC/USDT'], approvalGeneration: 2 });
      const reloadBot = new TradingBot(mockState, mockEnv);
      mockState.storage.setAlarm.mockClear();
      const reloadRes = await reloadBot.fetch(new Request('http://bot/reload-credentials', { method: 'POST' }));
      expect(reloadRes.status).toBe(200);
      expect(mockStorage.get('isActive')).toBe(false);
      expect(mockStorage.get('activeSessionAuthorization')).toBeUndefined();
      expect(mockStorage.get('approvedCandidateRecord')).toBeUndefined();
      expect(mockStorage.get('activePositions')).toEqual([openPos]);
      expect(mockStorage.get('setupSnapshot')).toBeDefined();
      expect(mockState.storage.setAlarm).toHaveBeenCalled();
    });
  });

  describe('9. Cached-Discovery Commit & X-Approval-Generation Header Fix', () => {
    it('commits FINAL_APPROVED and emits X-Approval-Generation on a warm DISCOVERY_CACHE hit', async () => {
      const bot = new TradingBot(mockState, mockEnv);
      const tradingBotsBinding = {
        idFromName: vi.fn().mockReturnValue('mock-id'),
        get: vi.fn().mockReturnValue({ fetch: vi.fn((r: Request) => bot.fetch(r)) }),
      };

      const runDiscovery = async () => {
        const headers: Record<string, string> = {};
        const ctx: any = {
          get: vi.fn().mockReturnValue({ sub: userId }),
          env: { ...mockEnv, TRADING_BOTS: tradingBotsBinding },
          status: vi.fn(),
          header: vi.fn((k: string, v: string) => {
            headers[k] = v;
          }),
          json: vi.fn((d: any) => d),
          req: { query: vi.fn((k: string) => (k === 'budget' ? '100' : undefined)) },
        };
        const result = await handleGetPersonalizedMarketCandidates(ctx);
        return { result, headers };
      };

      // First call (cache miss) -> Gen 1
      const first = await runDiscovery();
      expect(Array.isArray(first.result)).toBe(true);
      expect(first.result.length).toBeGreaterThan(0);
      expect(first.headers['X-Approval-Generation']).toBe('1');
      expect(mockStorage.get('approvedCandidateRecord')?.approvalGeneration).toBe(1);
      expect(mockStorage.get('approvedCandidateRecord')?.approvalState).toBe('FINAL_APPROVED');

      // Second call (warm DISCOVERY_CACHE hit) -> Gen 2 MUST still commit FINAL_APPROVED and emit X-Approval-Generation!
      const second = await runDiscovery();
      expect(Array.isArray(second.result)).toBe(true);
      expect(second.result.length).toBeGreaterThan(0);
      expect(second.headers['X-Approval-Generation']).toBe('2');
      expect(mockStorage.get('approvedCandidateRecord')?.approvalGeneration).toBe(2);
      expect(mockStorage.get('approvedCandidateRecord')?.approvalState).toBe('FINAL_APPROVED');
      expect(mockStorage.get('discoveryApprovalRecord')).toBeUndefined();

      // Activation using cached Gen 2 succeeds cleanly
      const actRes = await bot.fetch(
        new Request('http://bot/activate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            userId,
            strategy: 'ScalperV2',
            symbols: [second.result[0].pairName || `${second.result[0].symbol}/USDT`],
            positionSize: 100,
            approvalGeneration: 2,
          }),
        })
      );
      expect(actRes.status).toBe(200);
      expect(mockStorage.get('activeSessionAuthorization')?.approvalGeneration).toBe(2);
    });
  });
});

