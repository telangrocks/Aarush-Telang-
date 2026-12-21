import BigNumber from 'bignumber.js';
import { ICandleProvider } from './CandleProvider';
import { Timeframe } from './Timeframe';
import { NormalizedCandle } from './MarketSnapshot';
import { IExchangeAdapter } from '../../infrastructure/exchange/types';
import { IExchangeProvider } from '../../exchanges/IExchangeProvider';
import { Ticker } from '../../exchanges/models/NormalizedDomain';
import { CandleValidator } from '../../infrastructure/exchange/CandleValidator';
import { StructuredLogger } from '../../infrastructure/telemetry/Telemetry';
import { UnifiedError } from '../../exchanges/models/UnifiedError';

export class AdapterCandleProvider implements ICandleProvider {
  private logger = new StructuredLogger();

  constructor(private adapter: IExchangeProvider | IExchangeAdapter) {}

  private cache: Map<string, { data: any; expiresAt: number }> = new Map();

  async fetchCandles(symbol: string, timeframe: Timeframe, limit: number = 200): Promise<NormalizedCandle[]> {
    const key = `candles_${symbol}_${timeframe}_${limit}`;
    const cached = this.cache.get(key);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.data;
    }

    const klines = await this.withRetry(
      () => this.adapter.fetchKlines(symbol, timeframe, limit),
      'fetchKlines',
      symbol,
    );

    const mapped = klines.map((k: any) => ({
      openTime: typeof k.openTime === 'number' ? k.openTime : typeof k.timestamp === 'number' ? k.timestamp : 0,
      timestamp: typeof k.openTime === 'number' ? k.openTime : typeof k.timestamp === 'number' ? k.timestamp : 0,
      open: typeof k.open === 'number' ? k.open : parseFloat(k.open || 0),
      high: typeof k.high === 'number' ? k.high : parseFloat(k.high || 0),
      low: typeof k.low === 'number' ? k.low : parseFloat(k.low || 0),
      close: typeof k.close === 'number' ? k.close : parseFloat(k.close || 0),
      volume: typeof k.volume === 'number' ? k.volume : parseFloat(k.volume || 0),
    }));

    const result = CandleValidator.sanitizeAndSortCandles(mapped);
    this.cache.set(key, { data: result, expiresAt: Date.now() + 10000 });
    return result;
  }

  async fetchTicker(symbol: string): Promise<Ticker | null> {
    const key = `ticker_${symbol}`;
    const cached = this.cache.get(key);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.data;
    }

    const ticker = await this.withRetry(
      () => this.adapter.fetchTicker(symbol),
      'fetchTicker',
      symbol,
    );
    if (ticker) {
      this.cache.set(key, { data: ticker, expiresAt: Date.now() + 10000 });
    }
    return ticker;
  }

  private async withRetry<T>(
    operation: () => Promise<T>,
    operationName: string,
    symbol: string,
  ): Promise<T> {
    const maxRetries = 2;
    const baseDelayMs = 500;
    let lastError: any;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await operation();
      } catch (err: any) {
        lastError = err;
        const isRetryable = this.isRetryableError(err);
        if (!isRetryable || attempt === maxRetries) {
          throw err;
        }
        const delay = baseDelayMs * Math.pow(2, attempt);
        this.logger.warn(`[AdapterCandleProvider] Retrying ${operationName}`, {
          symbol,
          attempt: attempt + 1,
          maxRetries,
          delayMs: delay,
          error: err instanceof Error ? err.message : String(err),
        });
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
    throw lastError;
  }

  private isRetryableError(err: any): boolean {
    if (err instanceof UnifiedError) {
      return (
        err.code === 'EXCHANGE_TIMEOUT' ||
        err.code === 'RATE_LIMIT_EXCEEDED' ||
        err.code === 'EXCHANGE_NOT_REACHABLE' ||
        err.code === 'UNKNOWN_EXCHANGE_ERROR'
      );
    }
    return err instanceof TypeError;
  }
}

export interface CoordinatorMarketDataSource {
  getSingleTicker(symbol: string): Promise<any | null>;
  getKlines(symbol: string, timeframe: Timeframe, limit: number): Promise<any[]>;
}

/**
 * ICandleProvider backed by PublicMarketDataService / PublicMarketDataCoordinator DO.
 * Ensures Worker-isolate handlers (such as /api/market/technical-analysis) never make
 * direct uncached public Bybit HTTP calls from WAF-sensitive Cloudflare edge POPs.
 */
export class CoordinatorCandleProvider implements ICandleProvider {
  private cache: Map<string, { data: any; expiresAt: number }> = new Map();

  constructor(private source: CoordinatorMarketDataSource) {}

  private toBigNumber(val: any, fallback: number = 0): BigNumber {
    if (val instanceof BigNumber) return val;
    if (val && typeof val.toNumber === 'function') {
      const n = val.toNumber();
      return Number.isFinite(n) ? new BigNumber(n) : new BigNumber(fallback);
    }
    if (val !== undefined && val !== null && String(val).trim() !== '') {
      const parsed = new BigNumber(val);
      if (parsed.isFinite()) return parsed;
    }
    return new BigNumber(fallback);
  }

  async fetchCandles(symbol: string, timeframe: Timeframe, limit: number = 200): Promise<NormalizedCandle[]> {
    const key = `candles_${symbol}_${timeframe}_${limit}`;
    const cached = this.cache.get(key);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.data;
    }

    const klines = await this.source.getKlines(symbol, timeframe, limit);
    const mapped = (klines || []).map((k: any) => ({
      openTime: typeof k.openTime === 'number' ? k.openTime : typeof k.timestamp === 'number' ? k.timestamp : 0,
      timestamp: typeof k.openTime === 'number' ? k.openTime : typeof k.timestamp === 'number' ? k.timestamp : 0,
      open: typeof k.open === 'number' ? k.open : parseFloat(k.open || 0),
      high: typeof k.high === 'number' ? k.high : parseFloat(k.high || 0),
      low: typeof k.low === 'number' ? k.low : parseFloat(k.low || 0),
      close: typeof k.close === 'number' ? k.close : parseFloat(k.close || 0),
      volume: typeof k.volume === 'number' ? k.volume : parseFloat(k.volume || 0),
    }));

    const result = CandleValidator.sanitizeAndSortCandles(mapped);
    this.cache.set(key, { data: result, expiresAt: Date.now() + 10000 });
    return result;
  }

  async fetchTicker(symbol: string): Promise<Ticker | null> {
    const key = `ticker_${symbol}`;
    const cached = this.cache.get(key);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.data;
    }

    const raw = await this.source.getSingleTicker(symbol);
    if (!raw) return null;

    const last = this.toBigNumber(raw.last ?? raw.price ?? raw.lastPrice, 0);
    const bid = this.toBigNumber(raw.bid ?? raw.bid1Price ?? last, last.toNumber());
    const ask = this.toBigNumber(raw.ask ?? raw.ask1Price ?? last, last.toNumber());
    const high = this.toBigNumber(raw.high ?? raw.highPrice24h ?? last, last.toNumber());
    const low = this.toBigNumber(raw.low ?? raw.lowPrice24h ?? last, last.toNumber());
    const volume = this.toBigNumber(raw.volume ?? raw.volume24h, 0);
    const quoteVolume = this.toBigNumber(raw.quoteVolume ?? raw.quoteVolume24h ?? raw.turnover24h, 0);

    const normalized: Ticker = {
      symbol: String(raw.symbol || symbol),
      timestamp: typeof raw.timestamp === 'number' ? raw.timestamp : Date.now(),
      last,
      bid,
      ask,
      high,
      low,
      volume,
      quoteVolume,
      percentage: typeof raw.percentage === 'number' ? raw.percentage : undefined,
      info: raw.info ?? raw,
    };

    this.cache.set(key, { data: normalized, expiresAt: Date.now() + 10000 });
    return normalized;
  }
}
