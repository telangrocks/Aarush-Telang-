import { Env } from '../../index';
import { ExchangeManager, ExchangeName, ExchangeEnvironment, ExchangeRegion } from '../../exchanges';
import { normalizeEnvironment } from '../../utils/environment';
import { resolveCanonicalRoutingRegion } from '../../utils/region';
import { MultiTimeframeCandleStore, ScannerTimeframe } from '../../engine/scanner/MultiTimeframeCandleStore';
import { MarketOpportunityScanner, ScannerScanResult } from '../../engine/scanner/MarketOpportunityScanner';
import { DEFAULT_SCANNER_CONFIG } from '../../engine/scanner/ScannerTypes';
import { selectBoundedDiscoveryMarkets } from '../../handlers/exchange';
import { ExchangeRequestScheduler, InMemorySchedulerStorage, RequestPriority } from '../exchange/pacing';
import { SingleFlightCoalescer } from '../cache/SingleFlightCoalescer';
import { LruTtlCache } from '../cache/LruTtlCache';
import { CandleValidator } from '../exchange/CandleValidator';
import { StructuredLogger } from '../telemetry/Telemetry';
import { RetryPolicy } from '../orchestrator/RetryPolicy';
import { isManagedBybitRealnetScope } from '../position/BybitRealnetSessionAuthorization';
import { SymbolResolver } from '../../utils/SymbolResolver';
import {
  TelemetrySelfDiagnosticTracker,
  checkStagingExchangeEnvironment,
  createEmptyProducerDeliveryStats,
  createScopedTelemetryEmitter,
  emitBackendErrorSpan,
  flushTelemetry,
  flushTelemetryBounded,
  mergeProducerDeliveryStats,
  resolveRequestTraceId,
  runWithTelemetryContext,
  validateStagingIsolationEnv,
} from '../monitoring/PipelineTelemetry';
import type { ProducerDeliveryStats, TelemetryEmitter } from '../../../../shared/monitoring';

function tryNormalizeTickerCacheKey(symbol: string): string | null {
  try {
    const trimmed = symbol.trim();
    return trimmed ? SymbolResolver.toCacheKey(trimmed) : null;
  } catch {
    return null;
  }
}

export function buildTickerLookupMap(tickers: any[]): Map<string, any> {
  const tickerMap = new Map<string, any>();
  for (const t of tickers) {
    if (!t) continue;
    for (const candidate of [t.symbol, t.id, t.pairName]) {
      if (typeof candidate === 'string' && candidate.trim()) {
        tickerMap.set(candidate, t);
        const cacheKey = tryNormalizeTickerCacheKey(candidate);
        if (cacheKey && !tickerMap.has(cacheKey)) {
          tickerMap.set(cacheKey, t);
        }
      }
    }
  }
  return tickerMap;
}

export function findTickerBySymbol(
  tickerMap: Map<string, any> | undefined,
  tickers: any[] | undefined,
  symbol: string
): any | null {
  if (tickerMap) {
    const direct = tickerMap.get(symbol);
    if (direct) return direct;
    const cacheKey = tryNormalizeTickerCacheKey(symbol);
    if (cacheKey) {
      const normalized = tickerMap.get(cacheKey);
      if (normalized) return normalized;
    }
  }
  if (Array.isArray(tickers)) {
    const targetKey = tryNormalizeTickerCacheKey(symbol);
    return (
      tickers.find((t: any) => {
        if (!t) return false;
        if (t.symbol === symbol || t.id === symbol || t.pairName === symbol) return true;
        if (!targetKey) return false;
        return [t.symbol, t.id, t.pairName].some(
          (c) => typeof c === 'string' && tryNormalizeTickerCacheKey(c) === targetKey
        );
      }) || null
    );
  }
  return null;
}

/**
 * PublicMarketDataCoordinator:
 * Durable Object coordinating public market data fetching (markets, tickers, klines, opportunities)
 * per exchange environment and region (e.g., 'bybit:mainnet:aws-eu-central-1').
 *
 * Invariant: Operates 100% anonymously with public endpoints. Stores 0 user credentials,
 * performs 0 private account queries, and uses InMemorySchedulerStorage (0 SQLite row writes).
 */
export class PublicMarketDataCoordinator {
  private readonly logger = new StructuredLogger();
  private readonly schedulerStorage = new InMemorySchedulerStorage();
  private readonly scheduler = new ExchangeRequestScheduler(this.schedulerStorage);
  // Dedicated public batch pacing for POST /klines-batch (25ms spacing <= 40 req/s, well under Bybit's
  // 600 req / 5s public REST limit), sharing the exact same 105 req / 60s sliding-window storage as /klines.
  private readonly batchScheduler = new ExchangeRequestScheduler(this.schedulerStorage, {
    p3MinPacingMs: 25,
  });
  private readonly coalescer = new SingleFlightCoalescer<any>();
  private readonly retryPolicy = new RetryPolicy();
  private readonly candleStore: MultiTimeframeCandleStore;

  private cachedMarkets: { data: any[]; timestamp: number } | null = null;
  private readonly MARKETS_TTL_MS = 5 * 60 * 1000; // 5 minutes

  private cachedTickers: { data: any[]; tickerMap: Map<string, any>; timestamp: number } | null = null;
  private readonly TICKERS_TTL_MS = 3 * 1000; // 3 seconds

  private readonly klineCache = new LruTtlCache<string, any[]>(500, 15 * 1000); // 15 seconds
  private cachedOpportunities: { data: ScannerScanResult; timestamp: number } | null = null;
  private readonly OPPORTUNITY_TTL_MS = 30 * 1000; // 30 seconds

  private exchangeName: ExchangeName = 'bybit';
  private environment: ExchangeEnvironment = 'realnet';
  private region: ExchangeRegion = 'india';
  private adapterPromise: Promise<any> | null = null;
  private doTelemetryStats: ProducerDeliveryStats = createEmptyProducerDeliveryStats();
  private selfDiagnosticTracker = new TelemetrySelfDiagnosticTracker('public-market-coordinator');

  private getSafeDoWaitUntil(): ((p: Promise<unknown>) => void) | undefined {
    try {
      if (this.state && typeof this.state.waitUntil === 'function') {
        return (p: Promise<unknown>) => this.state.waitUntil(p);
      }
    } catch {}
    return undefined;
  }

  private createExecutionEmitter(): TelemetryEmitter {
    return createScopedTelemetryEmitter('public-market-coordinator', this.env, {
      selfDiagnosticTracker: this.selfDiagnosticTracker,
      includeSelfDiagnostic: true,
      onFlushComplete: (delta) => {
        mergeProducerDeliveryStats(this.doTelemetryStats, delta);
      },
    });
  }

  constructor(private readonly state: DurableObjectState, private readonly env: Env) {
    const stagingCfg = validateStagingIsolationEnv(env);
    if (stagingCfg.isStaging && stagingCfg.allowedExchangeEnv) {
      this.environment = stagingCfg.allowedExchangeEnv;
    }
    // 205 bars buffer covers EMA-200 + safe margin for TradingBot, TA preview, and scanner
    const dummyProvider = {
      fetchCandles: async (sym: string, tf: string, limit: number) => this.fetchUpstreamKlines(sym, tf, limit),
      fetchKlines: async (sym: string, tf: string, limit: number) => this.fetchUpstreamKlines(sym, tf, limit),
    };
    this.candleStore = new MultiTimeframeCandleStore(dummyProvider as any, 205, this.scheduler);
  }

  private checkPublicEnvironment(environment: unknown) {
    const check = checkStagingExchangeEnvironment(this.env, environment);
    return !check.allowed && isManagedBybitRealnetScope(this.env, this.exchangeName, environment)
      ? { allowed: true, status: 200, code: "OK", error: null } : check;
  }

  private async getAdapter(): Promise<any> {
    const stagingCheck = this.checkPublicEnvironment(this.environment);
    if (!stagingCheck.allowed) {
      throw new Error(stagingCheck.error || 'Staging exchange environment rejected.');
    }
    if (!this.adapterPromise) {
      this.adapterPromise = ExchangeManager.getProvider(this.exchangeName, {
        environment: this.environment,
        region: this.region,
        ...(isManagedBybitRealnetScope(this.env, this.exchangeName, this.environment) ? { product: "linear" as const } : {}),
      });
    }
    return this.adapterPromise;
  }

  private async fetchUpstreamKlines(symbol: string, timeframe: string, limit: number = 205): Promise<any[]> {
    const adapter = await this.getAdapter();
    const fetchLimit = Math.max(limit, 205);
    const klines = await adapter.fetchKlines(symbol, timeframe, fetchLimit);
    return CandleValidator.sanitizeAndSortCandles(klines);
  }

  public async fetch(request: Request): Promise<Response> {
    const fetchEmitter = this.createExecutionEmitter();
    const waitUntil = this.getSafeDoWaitUntil();
    const traceId = resolveRequestTraceId(request.headers);
    const botId = this.state?.id?.toString?.();
    let fatalFetchError = false;
    let path = 'unknown';

    return runWithTelemetryContext(
      {
        journey: 'SYSTEM',
        environment: this.environment,
        botId,
        traceId,
        emitter: fetchEmitter,
        waitUntil,
      },
      async () => {
        try {
          const url = new URL(request.url);
          path = url.pathname;

          // Optional environment overrides via headers or query params (fail-closed if explicitly provided and invalid)
          const hasEnvQuery = url.searchParams.has('environment');
          const hasEnvHeader = request.headers.has('x-exchange-environment');
          if (hasEnvQuery || hasEnvHeader) {
            const envParam = hasEnvQuery ? url.searchParams.get('environment') : request.headers.get('x-exchange-environment');
            const stagingEnvCheck = this.checkPublicEnvironment(envParam);
            if (!stagingEnvCheck.allowed) {
              return Response.json(
                {
                  success: false,
                  code: stagingEnvCheck.code,
                  error: stagingEnvCheck.error,
                },
                { status: stagingEnvCheck.status }
              );
            }
            const normEnv = normalizeEnvironment(envParam);
            if (!normEnv) {
              return Response.json(
                {
                  success: false,
                  code: 'INVALID_ENVIRONMENT',
                  error: `Invalid or unsupported exchange environment: '${String(envParam ?? '')}'.`,
                },
                { status: 400 }
              );
            }
            if (this.environment !== normEnv) {
              this.environment = normEnv;
              this.adapterPromise = null;
            }
          } else {
            const activeStagingCheck = this.checkPublicEnvironment(this.environment);
            if (!activeStagingCheck.allowed) {
              return Response.json(
                {
                  success: false,
                  code: activeStagingCheck.code,
                  error: activeStagingCheck.error,
                },
                { status: activeStagingCheck.status }
              );
            }
          }
          const regionParam = url.searchParams.get('region') || request.headers.get('x-exchange-region');
          if (regionParam) {
            this.region = resolveCanonicalRoutingRegion(regionParam);
          }

          return await runWithTelemetryContext(
            {
              environment: this.environment,
            },
            async () => {
              switch (path) {
                case '/markets': {
                  const markets = await this.getMarkets();
                  return Response.json(markets);
                }

                case '/tickers': {
                  const tickers = await this.getTickers();
                  return Response.json(tickers);
                }

                case '/ticker': {
                  const symbol = url.searchParams.get('symbol');
                  if (!symbol) {
                    return Response.json({ error: 'symbol query parameter required' }, { status: 400 });
                  }
                  const ticker = await this.getSingleTicker(symbol);
                  if (!ticker) {
                    return Response.json({ error: `Ticker for ${symbol} not found` }, { status: 404 });
                  }
                  return Response.json(ticker);
                }

                case '/klines': {
                  const symbol = url.searchParams.get('symbol');
                  const interval = url.searchParams.get('interval') || url.searchParams.get('timeframe') || '5m';
                  const limitStr = url.searchParams.get('limit') || '100';
                  const limit = Math.min(parseInt(limitStr, 10) || 100, 205);

                  if (!symbol) {
                    return Response.json({ error: 'symbol query parameter required' }, { status: 400 });
                  }
                  const klines = await this.getKlines(symbol, interval, limit);
                  return Response.json(klines);
                }

                case '/klines-batch': {
                  if (request.method !== 'POST') {
                    return Response.json({ error: 'POST method required for /klines-batch' }, { status: 405 });
                  }
                  const body = (await request.json().catch(() => null)) as {
                    items?: Array<{ symbol?: string; interval?: string; limit?: number; minRequired?: number }>;
                  } | null;
                  if (!body || !Array.isArray(body.items)) {
                    return Response.json({ error: 'items array required in request body' }, { status: 400 });
                  }
                  if (body.items.length > 32) {
                    return Response.json({ error: 'Batch size exceeds maximum allowed items (32)' }, { status: 400 });
                  }

                  const ALLOWED_BATCH_INTERVALS = new Set(['1m', '3m', '5m', '15m', '30m', '1h', '4h']);
                  const results: Record<string, { ok: boolean; data?: any[]; error?: string }> = {};
                  const dedupedItems = new Map<string, { sym: string; tf: string; lim: number; minReq: number }>();

                  for (const rawItem of body.items) {
                    const sym = typeof rawItem?.symbol === 'string' ? rawItem.symbol.trim() : '';
                    const tf = typeof rawItem?.interval === 'string' && rawItem.interval.trim() ? rawItem.interval.trim() : '5m';
                    const lim = Math.min(Math.max(Number(rawItem?.limit) || 100, 1), 205);
                    const minReq = Math.max(Number(rawItem?.minRequired) || 1, 1);
                    const itemKey = `${sym}:${tf}`;
                    if (!sym) {
                      results[itemKey] = { ok: false, error: 'Missing symbol' };
                      continue;
                    }
                    if (!ALLOWED_BATCH_INTERVALS.has(tf)) {
                      results[itemKey] = {
                        ok: false,
                        error: `Unsupported timeframe '${tf}'. Allowed: 1m, 3m, 5m, 15m, 30m, 1h, 4h.`,
                      };
                      continue;
                    }
                    const existing = dedupedItems.get(itemKey);
                    if (existing) {
                      existing.lim = Math.max(existing.lim, lim);
                      existing.minReq = Math.max(existing.minReq, minReq);
                    } else {
                      dedupedItems.set(itemKey, { sym, tf, lim, minReq });
                    }
                  }

                  await Promise.allSettled(
                    Array.from(dedupedItems.entries()).map(async ([itemKey, { sym, tf, lim, minReq }]) => {
                      try {
                        const klines = await this.getKlines(sym, tf, lim, true);
                        if (!Array.isArray(klines) || klines.length < minReq) {
                          results[itemKey] = {
                            ok: false,
                            error: `Incomplete kline data for ${sym} (${tf}): received ${Array.isArray(klines) ? klines.length : 0} bars (minRequired=${minReq})`,
                          };
                          return;
                        }
                        results[itemKey] = { ok: true, data: klines };
                      } catch (itemErr: any) {
                        results[itemKey] = {
                          ok: false,
                          error: itemErr?.message || String(itemErr),
                        };
                      }
                    })
                  );

                  return Response.json({ results });
                }

                case '/opportunities': {
                  const opportunities = await this.getOpportunities();
                  return Response.json(opportunities);
                }

                case '/stats': {
                  const nowMs = Date.now();
                  return Response.json({
                    exchangeName: this.exchangeName,
                    environment: this.environment,
                    region: this.region,
                    marketsCached: this.cachedMarkets !== null,
                    tickersCached: this.cachedTickers !== null,
                    klineCacheSize: this.klineCache.size(),
                    candleStoreSize: this.candleStore.size(),
                    opportunitiesCached: this.cachedOpportunities !== null,
                    coalescerStats: this.coalescer.getStats(),
                    pipelineEmitterStats: { ...this.doTelemetryStats },
                    monitoringMetrics: {
                      lastMarketsFetchedAtMs: this.cachedMarkets?.timestamp ?? null,
                      lastTickersFetchedAtMs: this.cachedTickers?.timestamp ?? null,
                      marketsAgeMs: this.cachedMarkets ? nowMs - this.cachedMarkets.timestamp : null,
                      tickersAgeMs: this.cachedTickers ? nowMs - this.cachedTickers.timestamp : null,
                      marketsCount: this.cachedMarkets?.data?.length ?? 0,
                      tickersCount: this.cachedTickers?.data?.length ?? 0,
                    },
                  });
                }

                default:
                  return new Response('Not Found', { status: 404 });
              }
            }
          );
        } catch (err: any) {
          fatalFetchError = true;
          this.logger.error(`[PublicMarketDataCoordinator] Error handling ${path}:`, err);
          emitBackendErrorSpan(
            err,
            {
              component: 'PublicMarketDataCoordinator',
              sourceFile: 'backend/src/infrastructure/market-data/PublicMarketDataCoordinator.ts',
              eventType: 'COORDINATOR_FETCH_ERROR',
              stage: 1,
              tier: 'TIER_1',
              errorCategory: 'MARKET_DATA_COORDINATOR',
              inputSummary: { path },
            },
            this.env
          );
          return Response.json({ error: err?.message || String(err) }, { status: 500 });
        } finally {
          if (fatalFetchError) {
            await flushTelemetryBounded(1000, waitUntil, fetchEmitter);
          } else {
            flushTelemetry(waitUntil, fetchEmitter);
          }
        }
      }
    );
  }

  public async getMarkets(): Promise<any[]> {
    if (this.cachedMarkets && Date.now() - this.cachedMarkets.timestamp < this.MARKETS_TTL_MS) {
      return this.cachedMarkets.data;
    }

    return this.coalescer.do('markets', async () => {
      if (this.cachedMarkets && Date.now() - this.cachedMarkets.timestamp < this.MARKETS_TTL_MS) {
        return this.cachedMarkets.data;
      }
      const adapter = await this.getAdapter();
      const markets = await adapter.fetchMarkets();
      this.cachedMarkets = { data: markets, timestamp: Date.now() };
      return markets;
    });
  }

  public async getTickers(): Promise<any[]> {
    if (this.cachedTickers && Date.now() - this.cachedTickers.timestamp < this.TICKERS_TTL_MS) {
      return this.cachedTickers.data;
    }

    return this.coalescer.do('tickers', async () => {
      if (this.cachedTickers && Date.now() - this.cachedTickers.timestamp < this.TICKERS_TTL_MS) {
        return this.cachedTickers.data;
      }
      const adapter = await this.getAdapter();
      const rawTickers = await this.retryPolicy.execute<any[]>(() => adapter.fetchTickers());
      const tickerMap = buildTickerLookupMap(rawTickers);
      this.cachedTickers = { data: rawTickers, tickerMap, timestamp: Date.now() };
      return rawTickers;
    });
  }

  public async getSingleTicker(symbol: string): Promise<any | null> {
    if (this.cachedTickers && Date.now() - this.cachedTickers.timestamp < this.TICKERS_TTL_MS) {
      const match = findTickerBySymbol(this.cachedTickers.tickerMap, this.cachedTickers.data, symbol);
      if (match) return match;
    }
    const tickers = await this.getTickers();
    return findTickerBySymbol(this.cachedTickers?.tickerMap, tickers, symbol);
  }

  public async getKlines(
    symbol: string,
    timeframe: string,
    limit: number = 100,
    useBatchPacing: boolean = false
  ): Promise<any[]> {
    const cacheKey = `${symbol}:${timeframe}`;
    const cachedSeries = this.klineCache.get(cacheKey);

    if (cachedSeries && cachedSeries.length >= limit) {
      return cachedSeries.slice(-limit);
    }

    return this.coalescer.do(`klines:${cacheKey}`, async () => {
      const freshCheck = this.klineCache.get(cacheKey);
      if (freshCheck && freshCheck.length >= limit) {
        return freshCheck.slice(-limit);
      }

      const activeScheduler = useBatchPacing ? this.batchScheduler : this.scheduler;
      const fullSeries = await activeScheduler.schedule(
        RequestPriority.P3_MARKET_DATA,
        () => this.fetchUpstreamKlines(symbol, timeframe, 205)
      );
      this.klineCache.set(cacheKey, fullSeries);
      return fullSeries.slice(-limit);
    });
  }

  public async getOpportunities(): Promise<ScannerScanResult> {
    if (this.cachedOpportunities && Date.now() - this.cachedOpportunities.timestamp < this.OPPORTUNITY_TTL_MS) {
      return this.cachedOpportunities.data;
    }

    return this.coalescer.do('opportunities', async () => {
      if (this.cachedOpportunities && Date.now() - this.cachedOpportunities.timestamp < this.OPPORTUNITY_TTL_MS) {
        return this.cachedOpportunities.data;
      }

      const [markets, tickers] = await Promise.all([this.getMarkets(), this.getTickers()]);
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

      // Strict Budget-First Invariant: Coordinator public /opportunities has no user budget
      // context, so it performs lightweight market/ticker discovery ONLY (0 historical candles).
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
        this.cachedOpportunities = { data: result, timestamp: Date.now() };
      }

      return result;
    });
  }
}
