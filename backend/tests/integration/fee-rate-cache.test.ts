import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { TradingBot } from '../../src/trading-bot';
import { BybitAdapter } from '../../src/infrastructure/exchange/adapters/BybitAdapter';

function createMockDurableObjectState() {
  const storageMap = new Map<string, any>();
  const storage: any = {
    get: vi.fn(async (key: string) => storageMap.get(key)),
    put: vi.fn(async (key: string, val: any) => {
      storageMap.set(key, val);
    }),
    delete: vi.fn(async (key: string) => storageMap.delete(key)),
    list: vi.fn(async () => new Map(storageMap)),
    setAlarm: vi.fn(async () => {}),
    deleteAlarm: vi.fn(async () => {}),
    transaction: vi.fn(async (fn: (txn: any) => Promise<void>) => {
      await fn(storage);
    }),
  };
  return {
    storageMap,
    state: {
      id: { toString: () => 'do-fee-rate-test' },
      storage,
      blockConcurrencyWhile: vi.fn(async (fn: () => Promise<void>) => fn()),
      waitUntil: vi.fn(),
    } as any,
  };
}

function createMinimalEnv(): any {
  return {
    DB: {
      prepare: vi.fn(() => ({
        bind: vi.fn(() => ({
          first: vi.fn(async () => null),
          all: vi.fn(async () => ({ results: [] })),
          run: vi.fn(async () => ({ success: true })),
        })),
      })),
    },
    ENCRYPTION_KEY: 'test-encryption-key-32-bytes-long!!',
  };
}

function createBot(sharedState?: any): any {
  const { state } = sharedState ? { state: sharedState } : createMockDurableObjectState();
  return new TradingBot(state, createMinimalEnv());
}

const H24 = 24 * 60 * 60 * 1000;

describe('Fee-rate resolution — 24h per-account cache, silent fallback (prod 10001 fix)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('fetches once per account per 24h: subsequent symbols/calls hit the account cache', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-16T05:00:00Z'));
    const bot = createBot();
    const fetchFeeRate = vi.fn().mockResolvedValue({ symbol: 'BTC/USDT', takerFeeRate: 0.00055, makerFeeRate: 0.0002 });
    const adapter = { fetchFeeRate };

    const first = await bot.resolveEstimatedRoundTripFeeRate(adapter, 'BTC/USDT', 'linear', 0.0011);
    const second = await bot.resolveEstimatedRoundTripFeeRate(adapter, 'ETH/USDT', 'linear', 0.0011);
    const third = await bot.resolveEstimatedRoundTripFeeRate(adapter, 'SOL/USDT', 'linear', 0.0011);

    expect(fetchFeeRate).toHaveBeenCalledTimes(1);
    expect(fetchFeeRate).toHaveBeenCalledWith('BTC/USDT', 'linear');
    expect(first).toBeCloseTo(0.0011, 10);
    expect(second).toBeCloseTo(0.0011, 10);
    expect(third).toBeCloseTo(0.0011, 10);

    // After 24h the account cache expires and exactly one refetch happens.
    vi.setSystemTime(new Date('2026-12-16T05:00:00Z').getTime() + H24 + 1000);
    const fourth = await bot.resolveEstimatedRoundTripFeeRate(adapter, 'XRP/USDT', 'linear', 0.0011);
    expect(fetchFeeRate).toHaveBeenCalledTimes(2);
    expect(fourth).toBeCloseTo(0.0011, 10);
  });

  it('negative-caches failures for 24h: fallback returned, endpoint not re-called, exactly one WARN', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-16T05:00:00Z'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bot = createBot();
    const fetchFeeRate = vi.fn().mockResolvedValue(null); // adapter returns null on demo 10001
    const adapter = { fetchFeeRate };

    for (const sym of ['BTC/USDT', 'ETH/USDT', 'SOL/USDT']) {
      const rate = await bot.resolveEstimatedRoundTripFeeRate(adapter, sym, 'linear', 0.0011);
      expect(rate).toBeCloseTo(0.0011, 10);
    }
    expect(fetchFeeRate).toHaveBeenCalledTimes(1);
    const feeWarns = warnSpy.mock.calls.filter((c) => String(c[0]).includes('Fee-rate lookup failed'));
    expect(feeWarns).toHaveLength(1);

    // After 24h: one retry, second single WARN, fallback still returned.
    vi.setSystemTime(new Date('2026-12-16T05:00:00Z').getTime() + H24 + 1000);
    const rate = await bot.resolveEstimatedRoundTripFeeRate(adapter, 'BTC/USDT', 'linear', 0.0011);
    expect(rate).toBeCloseTo(0.0011, 10);
    expect(fetchFeeRate).toHaveBeenCalledTimes(2);
    const feeWarns2 = warnSpy.mock.calls.filter((c) => String(c[0]).includes('Fee-rate lookup failed'));
    expect(feeWarns2).toHaveLength(2);
  });

  it('adapter throws are handled the same way (fallback + negative cache + one WARN)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-16T05:00:00Z'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bot = createBot();
    const fetchFeeRate = vi.fn().mockRejectedValue(new Error('Bybit [10001]: Request parameter error'));
    const adapter = { fetchFeeRate };

    expect(await bot.resolveEstimatedRoundTripFeeRate(adapter, 'BTC/USDT', 'linear', 0.0011)).toBeCloseTo(0.0011, 10);
    expect(await bot.resolveEstimatedRoundTripFeeRate(adapter, 'ETH/USDT', 'linear', 0.0011)).toBeCloseTo(0.0011, 10);
    expect(fetchFeeRate).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls.filter((c) => String(c[0]).includes('Fee-rate lookup failed'))).toHaveLength(1);
  });

  it('without a fetchFeeRate-capable adapter it returns the caller fallback / conservative default', async () => {
    const bot = createBot();
    expect(await bot.resolveEstimatedRoundTripFeeRate({}, 'BTC/USDT', 'linear', 0.0011)).toBeCloseTo(0.0011, 10);
    expect(await bot.resolveEstimatedRoundTripFeeRate({}, 'BTC/USDT', 'linear', undefined)).toBeCloseTo(0.0024, 10);
  });

  it('invalidateCredentialsCache clears the 24h account + failure caches (account switch refetches)', async () => {
    const bot = createBot();
    const fetchFeeRate = vi.fn().mockResolvedValue({ symbol: 'BTC/USDT', takerFeeRate: 0.00055, makerFeeRate: 0.0002 });
    const adapter = { fetchFeeRate };
    await bot.resolveEstimatedRoundTripFeeRate(adapter, 'BTC/USDT', 'linear', 0.0011);
    await bot.resolveEstimatedRoundTripFeeRate(adapter, 'BTC/USDT', 'linear', 0.0011);
    expect(fetchFeeRate).toHaveBeenCalledTimes(1);
    bot.invalidateCredentialsCache();
    await new Promise((r) => setTimeout(r, 0)); // flush fire-and-forget storage cleanup
    await bot.resolveEstimatedRoundTripFeeRate(adapter, 'ETH/USDT', 'linear', 0.0011);
    expect(fetchFeeRate).toHaveBeenCalledTimes(2);
  });

  it('cache persists in DO storage across instances (hibernation): no per-cycle reprobe, no second WARN within 24h', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-16T05:00:00Z'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { state } = createMockDurableObjectState();
    const fetchFeeRate = vi.fn().mockResolvedValue(null);
    const adapter = { fetchFeeRate };

    const bot1 = createBot(state);
    expect(await bot1.resolveEstimatedRoundTripFeeRate(adapter, 'BTC/USDT', 'linear', 0.0011)).toBeCloseTo(0.0011, 10);
    expect(fetchFeeRate).toHaveBeenCalledTimes(1);

    // Simulate DO hibernation/recycle: brand-new instance, same storage.
    const bot2 = createBot(state);
    expect(await bot2.resolveEstimatedRoundTripFeeRate(adapter, 'ETH/USDT', 'linear', 0.0011)).toBeCloseTo(0.0011, 10);
    expect(await bot2.resolveEstimatedRoundTripFeeRate(adapter, 'SOL/USDT', 'linear', 0.0011)).toBeCloseTo(0.0011, 10);
    expect(fetchFeeRate).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls.filter((c) => String(c[0]).includes('Fee-rate lookup failed'))).toHaveLength(1);
  });
});

describe('BybitAdapter.fetchFeeRate — correct v5 params and silent demo-10001 handling', () => {
  let adapter: BybitAdapter;

  beforeEach(() => {
    adapter = new BybitAdapter();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('sends category=linear and slash-free uppercase symbol (BTCUSDT) per Bybit v5 docs', async () => {
    await adapter.connect({ environment: 'demo', apiKey: 'testKey', secret: 'testSecret' } as any);
    let captured: any = null;
    (adapter as any).makeRequest = async (method: string, path: string, params: any, isPrivate: boolean) => {
      captured = { method, path, params, isPrivate };
      return { list: [{ symbol: 'BTCUSDT', takerFeeRate: '0.00055', makerFeeRate: '0.0002' }] };
    };

    const res = await adapter.fetchFeeRate('BTC/USDT', 'linear');
    expect(captured.method).toBe('GET');
    expect(captured.path).toBe('/v5/account/fee-rate');
    expect(captured.params).toEqual({ category: 'linear', symbol: 'BTCUSDT' });
    expect(captured.isPrivate).toBe(true);
    expect(res).toEqual({ symbol: 'BTC/USDT', takerFeeRate: 0.00055, makerFeeRate: 0.0002 });
  });

  it('defaults category to linear when not supplied', async () => {
    await adapter.connect({ environment: 'demo', apiKey: 'testKey', secret: 'testSecret' } as any);
    let capturedParams: any = null;
    (adapter as any).makeRequest = async (_m: string, _p: string, params: any) => {
      capturedParams = params;
      return { list: [{ symbol: 'ETHUSDT', takerFeeRate: '0.00055', makerFeeRate: '0.00055' }] };
    };
    await adapter.fetchFeeRate('ETHUSDT');
    expect(capturedParams).toEqual({ category: 'linear', symbol: 'ETHUSDT' });
  });

  it('demo retCode 10001 (HTTP 200) resolves to null WITHOUT error-level logging', async () => {
    await adapter.connect({ environment: 'demo', apiKey: 'testKey', secret: 'testSecret' } as any);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const fakeResponse = (body: any) => ({
      ok: true,
      status: 200,
      headers: { get: () => null, forEach: () => {} },
      text: async () => JSON.stringify(body),
      json: async () => body,
    });
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (String(url).includes('/v5/market/time')) {
        return fakeResponse({ retCode: 0, result: { timeSecond: String(Math.floor(Date.now() / 1000)) } });
      }
      return fakeResponse({ retCode: 10001, retMsg: '', result: {}, time: Date.now() });
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await adapter.fetchFeeRate('BTC/USDT', 'linear');
    expect(res).toBeNull();

    // The fee-rate request actually went out with doc-correct params.
    const feeCall = fetchMock.mock.calls.map((c) => String(c[0])).find((u) => u.includes('/v5/account/fee-rate'));
    expect(feeCall).toBeTruthy();
    expect(feeCall).toContain('category=linear');
    expect(feeCall).toContain('symbol=BTCUSDT');

    // No BYBIT_API_ERROR-style console.error spam for the expected demo rejection.
    const apiErrorLogs = errorSpy.mock.calls.filter((c) => String(c[0]).includes('[BybitAdapter] API Error'));
    expect(apiErrorLogs).toHaveLength(0);
  });
});
