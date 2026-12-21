import { Env } from '../../index';
import { ExchangeManager, ExchangeName, ExchangeEnvironment, ExchangeRegion } from '../../exchanges';
import { MultiTimeframeCandleStore, ScannerTimeframe } from '../../engine/scanner/MultiTimeframeCandleStore';
import { MarketOpportunityScanner, ScannerScanResult } from '../../engine/scanner/MarketOpportunityScanner';
import { DEFAULT_SCANNER_CONFIG } from '../../engine/scanner/ScannerTypes';
import { selectBoundedDiscoveryMarkets } from '../../handlers/exchange';
import { SingleFlightCoalescer } from '../cache/SingleFlightCoalescer';
import { LruTtlCache } from '../cache/LruTtlCache';
import { CandleValidator } from '../exchange/CandleValidator';
import { StructuredLogger } from '../telemetry/Telemetry';
import { RetryPolicy } from '../orchestrator/RetryPolicy';
import { isManagedBybitRealnetScope } from '../position/BybitRealnetSessionAuthorization';
import { buildTickerLookupMap, findTickerBySymbol } from './PublicMarketDataCoordinator';
import {
  checkStagingExchangeEnvironment,
  emitBackendErrorSpan,
  emitStageSpan,
  fetchWithTraceContext,
} from '../monitoring/PipelineTelemetry';

/**
 * PublicMarketDataService:
 * Unified public market data service (0 Cache API subrequests).
 *
 * Tier 1: Local isolate memory cache (LruTtlCache) + SingleFlightCoalescer.
 * Tier 3: Environment-scoped PublicMarketDataCoordinator Durable Object (when env.PUBLIC_MARKET_COORDINATOR is bound).
 * Fallback: Anonymous direct provider with isolated MultiTimeframeCandleStore (only when PUBLIC_MARKET_COORDINATOR is unbound).
 */
export class PublicMarketDataService {
  private static instance: PublicMarketDataService;
  private readonly logger = new StructuredLogger();
  private readonly coalescer = new SingleFlightCoalescer<any>();
  private readonly retryPolicy = new RetryPolicy();

  // L1 In-Isolate Memory Caches
  private readonly marketsCache = new LruTtlCache<string, any[]>(50, 5 * 60 * 1000); // 5m
  private readonly tickersCache = new LruTtlCache<string, any[]>(50, 3 * 1000); // 3s
  private readonly tickerMapCache = new LruTtlCache<string, Map<string, any>>(50, 3 * 1000);
  private readonly klinesCache = new LruTtlCache<string, any[]>(500, 15 * 1000); // 15s
  private readonly opportunitiesCache = new LruTtlCache<string, ScannerScanResult>(50, 30 * 1000); // 30s
  private readonly candleStorePool = new Map<string, MultiTimeframeCandleStore>();

  private constructor() {}

  public static getInstance(): PublicMarketDataService {
    if (!PublicMarketDataService.instance) {
      PublicMarketDataService.instance = new PublicMarketDataService();
    }
    return PublicMarketDataService.instance;
  }

  public clearCaches(): void {
    this.marketsCache.clear();
    this.tickersCache.clear();
    this.tickerMapCache.clear();
    this.klinesCache.clear();
    this.opportunitiesCache.clear();
    this.candleStorePool.clear();
    this.coalescer.clear();
  }

  public getOrCreateCandleStore(key: string, provider: any, depth: number = 70): MultiTimeframeCandleStore {
    let store = this.candleStorePool.get(key);
    if (!store) {
      store = new MultiTimeframeCandleStore(provider, depth);
      this.candleStorePool.set(key, store);
    }
    return store;
  }

  private buildCoordinatorUrl(
    path: string,
    environment: ExchangeEnvironment,
    region: ExchangeRegion,
    query?: Record<string, string | number>
  ): string {
    const url = new URL(`http://coordinator${path}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        url.searchParams.set(key, String(value));
      }
    }
    url.searchParams.set('environment', environment);
    url.searchParams.set('region', region);
    return url.toString();
  }

  private assertStagingEnvironment(env: Env, environment: unknown, exchange: ExchangeName): void {
    const check = checkStagingExchangeEnvironment(env, environment);
    if (!check.allowed && !isManagedBybitRealnetScope(env, exchange, environment)) {
      throw new Error(check.error || 'Staging exchange environment rejected.');
    }
  }

  private isCoordinatorConfigured(env: Env): boolean {
    return Boolean(env?.PUBLIC_MARKET_COORDINATOR);
  }

  private async fetchFromCoordinator<T>(
    env: Env,
    path: string,
    exchange: ExchangeName,
    environment: ExchangeEnvironment,
    region: ExchangeRegion,
    query?: Record<string, string | number>,
    init?: RequestInit
  ): Promise<T> {
    const namespace = env.PUBLIC_MARKET_COORDINATOR;
    if (!namespace || typeof namespace.idFromName !== 'function' || typeof namespace.get !== 'function') {
      throw new Error(`Invalid PUBLIC_MARKET_COORDINATOR binding for Coordinator ${path}`);
    }
    const doId = namespace.idFromName(`${exchange}:${environment}:${region}`);
    const coordinator = namespace.get(doId);
    let resp: Response;
    try {
      resp = await fetchWithTraceContext(
        coordinator,
        new Request(this.buildCoordinatorUrl(path, environment, region, query), init)
      );
    } catch (err: any) {
      this.logger.warn(`[PublicMarketDataService] Coordinator ${path} RPC failed`, {
        error: err?.message || String(err),
      });
      emitBackendErrorSpan(
        err,
        {
          component: 'PublicMarketDataService',
          sourceFile: 'backend/src/infrastructure/market-data/PublicMarketDataService.ts',
          eventType: 'COORDINATOR_RPC_ERROR',
          stage: 1,
          tier: 'TIER_1',
          errorCategory: 'MARKET_DATA_SERVICE',
          inputSummary: { path, exchange, environment, region },
        },
        env
      );
      throw err;
    }
    if (!resp.ok) {
      let detail = `Coordinator ${path} failed with HTTP ${resp.status}`;
      try {
        const errBody = await resp.json() as { error?: string; message?: string };
        if (errBody?.error || errBody?.message) {
          detail = String(errBody.error || errBody.message);
        }
      } catch (_) {}
      this.logger.warn(`[PublicMarketDataService] Coordinator ${path} returned non-OK`, {
        status: resp.status,
        detail,
      });
      const httpErr: any = new Error(detail);
      httpErr.httpStatus = resp.status;
      emitBackendErrorSpan(
        httpErr,
        {
          component: 'PublicMarketDataService',
          sourceFile: 'backend/src/infrastructure/market-data/PublicMarketDataService.ts',
          eventType: 'COORDINATOR_HTTP_ERROR',
          stage: 1,
          tier: 'TIER_1',
          errorCategory: 'MARKET_DATA_SERVICE',
          errorCode: `COORDINATOR_HTTP_${resp.status}`,
          inputSummary: { path, exchange, environment, region },
          outputSummary: { httpStatus: resp.status },
        },
        env
      );
      throw httpErr;
    }
    return await resp.json() as T;
  }

  public async getMarkets(
    env: Env,
    exchange: ExchangeName = 'bybit',
    environment: ExchangeEnvironment = 'realnet',
    region: ExchangeRegion = 'india'
  ): Promise<any[]> {
    this.assertStagingEnvironment(env, environment, exchange);
    const l1Key = `${exchange}:${environment}:${region}:markets`;

    // Tier 1: L1 Memory
    const l1Cached = this.marketsCache.get(l1Key);
    if (l1Cached) return l1Cached;

    return this.coalescer.do(l1Key, async () => {
      const freshL1 = this.marketsCache.get(l1Key);
      if (freshL1) return freshL1;

      // Tier 3: L3 Coordinator DO (exclusive upstream owner when configured; 0 Cache API subrequests)
      if (this.isCoordinatorConfigured(env)) {
        const data = await this.fetchFromCoordinator<any[]>(env, '/markets', exchange, environment, region);
        this.marketsCache.set(l1Key, data);
        return data;
      }

      // Fallback: Direct anonymous adapter ONLY when PUBLIC_MARKET_COORDINATOR is absent
      const adapter = await ExchangeManager.getProvider(exchange, { environment, region,
        ...(isManagedBybitRealnetScope(env, exchange, environment) ? { product: "linear" as const } : {}) });
      const markets = await adapter.fetchMarkets();
      this.marketsCache.set(l1Key, markets);
      return markets;
    });
  }

  public async getTickers(
    env: Env,
    exchange: ExchangeName = 'bybit',
    environment: ExchangeEnvironment = 'realnet',
    region: ExchangeRegion = 'india'
  ): Promise<any[]> {
    this.assertStagingEnvironment(env, environment, exchange);
    const t0 = Date.now();
    const l1Key = `${exchange}:${environment}:${region}:tickers`;

    // Tier 1: L1 Memory
    const l1Cached = this.tickersCache.get(l1Key);
    if (l1Cached) {
      emitStageSpan({
        stage: 1,
        tier: 'TIER_3',
        environment,
        eventType: 'PUBLIC_MARKET_DATA_CACHE',
        status: 'PASS',
        component: 'PublicMarketDataService',
        sourceFile: 'backend/src/infrastructure/market-data/PublicMarketDataService.ts',
        durationMs: Date.now() - t0,
        message: `Tickers L1 cache hit (${l1Cached.length})`,
        outputSummary: { channel: 'PUBLIC_MARKET_DATA', cacheTier: 'L1_MEMORY', instrumentsReceived: l1Cached.length },
      }, env);
      return l1Cached;
    }

    return this.coalescer.do(l1Key, async () => {
      const freshL1 = this.tickersCache.get(l1Key);
      if (freshL1) return freshL1;

      // Tier 3: L3 Coordinator DO (exclusive upstream-fetch & retry owner when configured; 0 Cache API subrequests)
      if (this.isCoordinatorConfigured(env)) {
        const data = await this.fetchFromCoordinator<any[]>(env, '/tickers', exchange, environment, region);
        this.cacheTickersInL1(l1Key, data);
        emitStageSpan({
          stage: 1,
          tier: 'TIER_2',
          environment,
          eventType: 'PUBLIC_MARKET_DATA_CACHE',
          status: 'PASS',
          component: 'PublicMarketDataService',
          sourceFile: 'backend/src/infrastructure/market-data/PublicMarketDataService.ts',
          durationMs: Date.now() - t0,
          message: `Tickers fetched via Coordinator L3 (${data.length})`,
          outputSummary: { channel: 'COORDINATOR_STATS', cacheTier: 'L3_COORDINATOR', instrumentsReceived: data.length },
        }, env);
        return data;
      }

      // Direct upstream fallback ONLY when PUBLIC_MARKET_COORDINATOR is genuinely unconfigured
      const adapter = await ExchangeManager.getProvider(exchange, { environment, region,
        ...(isManagedBybitRealnetScope(env, exchange, environment) ? { product: "linear" as const } : {}) });
      const tickers = await this.retryPolicy.execute(() => adapter.fetchTickers());
      this.cacheTickersInL1(l1Key, tickers);
      emitStageSpan({
        stage: 1,
        tier: 'TIER_2',
        environment,
        eventType: 'PUBLIC_MARKET_DATA_CACHE',
        status: 'PASS',
        component: 'PublicMarketDataService',
        sourceFile: 'backend/src/infrastructure/market-data/PublicMarketDataService.ts',
        durationMs: Date.now() - t0,
        message: `Tickers fetched via direct adapter fallback (${tickers.length})`,
        outputSummary: { channel: 'PUBLIC_MARKET_DATA', cacheTier: 'DIRECT_FALLBACK', instrumentsReceived: tickers.length },
      }, env);
      return tickers;
    });
  }

  private cacheTickersInL1(l1Key: string, tickers: any[]): void {
    this.tickersCache.set(l1Key, tickers);
    this.tickerMapCache.set(l1Key, buildTickerLookupMap(tickers));
  }

  public async getSingleTicker(
    env: Env,
    symbol: string,
    exchange: ExchangeName = 'bybit',
    environment: ExchangeEnvironment = 'realnet',
    region: ExchangeRegion = 'india'
  ): Promise<any | null> {
    this.assertStagingEnvironment(env, environment, exchange);
    const l1Key = `${exchange}:${environment}:${region}:tickers`;
    const cachedList = this.tickersCache.get(l1Key);
    const map = this.tickerMapCache.get(l1Key);
    if (map) {
      const match = findTickerBySymbol(map, cachedList ?? undefined, symbol);
      if (match) return match;
    }

    // Tier 1 / Tier 3 Coalesced Ticker Fetch
    const tickers = await this.getTickers(env, exchange, environment, region);
    const freshMap = this.tickerMapCache.get(l1Key);
    return findTickerBySymbol(freshMap ?? undefined, tickers, symbol);
  }

  public async getKlines(
    env: Env,
    symbol: string,
    interval: string = '5m',
    limit: number = 100,
    exchange: ExchangeName = 'bybit',
    environment: ExchangeEnvironment = 'realnet',
    region: ExchangeRegion = 'india'
  ): Promise<any[]> {
    this.assertStagingEnvironment(env, environment, exchange);
    const l1Key = `${exchange}:${environment}:${region}:klines:${symbol}:${interval}`;

    // Tier 1: L1 Memory
    const l1Cached = this.klinesCache.get(l1Key);
    if (l1Cached && l1Cached.length >= limit) {
      return l1Cached.slice(-limit);
    }

    return this.coalescer.do(l1Key, async () => {
      const freshL1 = this.klinesCache.get(l1Key);
      if (freshL1 && freshL1.length >= limit) {
        return freshL1.slice(-limit);
      }

      // Tier 3: L3 Coordinator DO (exclusive upstream owner when configured; 0 Cache API subrequests)
      if (this.isCoordinatorConfigured(env)) {
        const data = await this.fetchFromCoordinator<any[]>(
          env,
          '/klines',
          exchange,
          environment,
          region,
          { symbol, interval, limit: 205 }
        );
        if (Array.isArray(data) && data.length > 0) {
          this.klinesCache.set(l1Key, data);
          return data.slice(-limit);
        }
        return Array.isArray(data) ? data : [];
      }

      // Fallback: Direct anonymous adapter ONLY when PUBLIC_MARKET_COORDINATOR is absent
      const adapter = await ExchangeManager.getProvider(exchange, { environment, region,
        ...(isManagedBybitRealnetScope(env, exchange, environment) ? { product: "linear" as const } : {}) });
      const fetchLimit = Math.max(limit, 205);
      const rawKlines = await adapter.fetchKlines(symbol, interval, fetchLimit);
      const clean = CandleValidator.sanitizeAndSortCandles(rawKlines);
      if (clean.length > 0) {
        this.klinesCache.set(l1Key, clean);
      }
      return clean.slice(-limit);
    });
  }

  /**
   * Batched Kline retrieval through PublicMarketDataCoordinator (`POST /klines-batch`).
   * Consolidates up to 24 (8 symbols * 3 timeframes) Worker-to-DO round trips into a single
   * Coordinator DO invocation while preserving L1 cache reuse, symbol/timeframe isolation,
   * and explicit partial-failure handling.
   */
  public async getKlinesBatch(
    env: Env,
    items: ReadonlyArray<{ symbol: string; interval: string; limit?: number; minRequired?: number }>,
    exchange: ExchangeName = 'bybit',
    environment: ExchangeEnvironment = 'realnet',
    region: ExchangeRegion = 'india'
  ): Promise<Record<string, { ok: boolean; data?: any[]; error?: string }>> {
    this.assertStagingEnvironment(env, environment, exchange);
    const results: Record<string, { ok: boolean; data?: any[]; error?: string }> = {};
    if (!items || items.length === 0) {
      return results;
    }

    const missingByKey = new Map<string, { symbol: string; interval: string; limit: number; minRequired: number }>();
    for (const item of items) {
      const symbol = String(item.symbol || '').trim();
      const interval = String(item.interval || '5m').trim();
      const limit = Math.max(Number(item.limit) || 70, 1);
      const minRequired = Math.max(Number(item.minRequired) || 1, 1);
      if (!symbol) continue;
      const itemKey = `${symbol}:${interval}`;
      const l1Key = `${exchange}:${environment}:${region}:klines:${symbol}:${interval}`;
      const l1Cached = this.klinesCache.get(l1Key);
      if (l1Cached && l1Cached.length >= Math.max(limit, minRequired)) {
        results[itemKey] = { ok: true, data: l1Cached.slice(-limit) };
      } else {
        const prev = missingByKey.get(itemKey);
        if (prev) {
          prev.limit = Math.max(prev.limit, limit);
          prev.minRequired = Math.max(prev.minRequired, minRequired);
        } else {
          missingByKey.set(itemKey, { symbol, interval, limit, minRequired });
        }
      }
    }
    const missingItems = Array.from(missingByKey.values());

    if (missingItems.length === 0) {
      return results;
    }

    if (this.isCoordinatorConfigured(env)) {
      const batchResp = await this.fetchFromCoordinator<{
        results?: Record<string, { ok: boolean; data?: any[]; error?: string }>;
      }>(
        env,
        '/klines-batch',
        exchange,
        environment,
        region,
        undefined,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            items: missingItems.map((m) => ({
              symbol: m.symbol,
              interval: m.interval,
              limit: 205,
              minRequired: m.minRequired,
            })),
          }),
        }
      );

      const batchResults = batchResp?.results || {};
      for (const reqItem of missingItems) {
        const itemKey = `${reqItem.symbol}:${reqItem.interval}`;
        const l1Key = `${exchange}:${environment}:${region}:klines:${reqItem.symbol}:${reqItem.interval}`;
        const entry = batchResults[itemKey];
        if (entry?.ok && Array.isArray(entry.data) && entry.data.length >= reqItem.minRequired) {
          this.klinesCache.set(l1Key, entry.data);
          results[itemKey] = { ok: true, data: entry.data.slice(-reqItem.limit) };
        } else {
          results[itemKey] = {
            ok: false,
            error: entry?.error || `Incomplete or missing kline data for ${itemKey}`,
          };
        }
      }
      return results;
    }

    // Fallback when PUBLIC_MARKET_COORDINATOR is absent: resolve via getKlines with Promise.allSettled
    await Promise.allSettled(
      missingItems.map(async (reqItem) => {
        const itemKey = `${reqItem.symbol}:${reqItem.interval}`;
        try {
          const data = await this.getKlines(
            env,
            reqItem.symbol,
            reqItem.interval,
            reqItem.limit,
            exchange,
            environment,
            region
          );
          if (!Array.isArray(data) || data.length < reqItem.minRequired) {
            results[itemKey] = {
              ok: false,
              error: `Incomplete kline data for ${itemKey}: ${Array.isArray(data) ? data.length : 0} bars`,
            };
          } else {
            results[itemKey] = { ok: true, data };
          }
        } catch (err: any) {
          results[itemKey] = { ok: false, error: err?.message || String(err) };
        }
      })
    );
    return results;
  }

  public async getOpportunities(
    env: Env,
    exchange: ExchangeName = 'bybit',
    environment: ExchangeEnvironment = 'realnet',
    region: ExchangeRegion = 'india'
  ): Promise<ScannerScanResult> {
    this.assertStagingEnvironment(env, environment, exchange);
    const l1Key = `${exchange}:${environment}:${region}:opportunities`;

    // Tier 1: L1 Memory
    const l1Cached = this.opportunitiesCache.get(l1Key);
    if (l1Cached) return l1Cached;

    return this.coalescer.do(l1Key, async () => {
      const freshL1 = this.opportunitiesCache.get(l1Key);
      if (freshL1) return freshL1;

      // Tier 3: L3 Coordinator DO (exclusive upstream owner when configured; 0 Cache API subrequests)
      if (this.isCoordinatorConfigured(env)) {
        const data = await this.fetchFromCoordinator<ScannerScanResult>(
          env,
          '/opportunities',
          exchange,
          environment,
          region
        );
        if (data && data.screenedCount > 0) {
          this.opportunitiesCache.set(l1Key, data);
        }
        return data;
      }

      // Fallback: Direct anonymous lightweight discovery ONLY when PUBLIC_MARKET_COORDINATOR is absent
      const [markets, tickers] = await Promise.all([
        this.getMarkets(env, exchange, environment, region),
        this.getTickers(env, exchange, environment, region),
      ]);
      const boundedMarkets = selectBoundedDiscoveryMarkets(markets, tickers, null, 8);

      if (boundedMarkets.length === 0) {
        const emptyResult: ScannerScanResult = {
          timestamp: Date.now(),
          executionDurationMs: 0,
          universeSize: markets.length,
          eligibleCount: 0,
          qualityCount: 0,
          screenedCount: 0,
          allQualifiedOpportunities: [],
          topOpportunities: [],
          telemetry: {} as any,
        };
        return emptyResult;
      }

      // Strict Budget-First Invariant: Public getOpportunities() has no user budget context,
      // so it performs lightweight market/ticker discovery ONLY (0 historical candles).
      const blockCandleFetch = () => {
        throw new Error('Historical candle retrieval is forbidden in no-budget public overview mode.');
      };
      const lightweightProvider = {
        fetchMarkets: () => Promise.resolve(boundedMarkets),
        fetchTickers: () => Promise.resolve(tickers),
        fetchCandles: blockCandleFetch,
        fetchKlines: blockCandleFetch,
        fetchKlinesBatch: blockCandleFetch,
        getKlines: blockCandleFetch,
        getKlinesBatch: blockCandleFetch,
        getSnapshot: blockCandleFetch,
        canBatch: () => false,
      };
      const scanner = new MarketOpportunityScanner(lightweightProvider as any, DEFAULT_SCANNER_CONFIG);
      const result = await scanner.scan({ markets: boundedMarkets, tickers, lightweightOnly: true });

      if (
        result &&
        result.screenedCount > 0 &&
        (!result.allQualifiedOpportunities || !result.allQualifiedOpportunities.every((o: any) => o.state === 'DATA_DEGRADED'))
      ) {
        this.opportunitiesCache.set(l1Key, result);
      }

      return result;
    });
  }
}
