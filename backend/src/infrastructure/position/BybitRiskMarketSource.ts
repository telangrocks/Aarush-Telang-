import type { ICandleProvider } from '../../engine/market-data/CandleProvider';
import { parseTimeframe } from '../../engine/market-data/Timeframe';
import type { ProtectionCostRates, RiskSide } from '../../engine/regime/AdaptiveRiskMath';
import type { RiskMarketRead, RiskMarketSource, TriggerSource } from './AdaptiveRiskService';

export interface BybitRiskQuotes {
  fetchRiskLastQuote(symbol: string): Promise<{
    bid: number; ask: number; last: number; quoteTime: number; receivedAt: number;
  } | null>;
}
export interface RiskInstrument {
  readonly symbol: string;
  readonly category: 'linear';
  readonly settleCoin: 'USDT';
  readonly tickSize: number;
}
export interface RiskCostEstimate {
  readonly stopCosts: number;
  readonly targetCosts: number;
  readonly configuredMaxRisk: number | null;
  readonly triggerHeadroom: number;
  readonly costRates?: ProtectionCostRates;
}
export interface RiskCostSource {
  instrument(symbol: string): Promise<RiskInstrument | null>;
  estimate(input: { symbol: string; side: RiskSide; entry: number; quantity: number;
    bid: number; ask: number; last: number }): Promise<RiskCostEstimate | null>;
}

/**
 * Public market reads are shared by symbol/timeframe. Costs remain account and
 * quantity specific. Trigger types without verified source timestamps decline.
 */
export class BybitRiskMarketSource implements RiskMarketSource {
  private readonly cache = new Map<string, { expires: number; value: RiskMarketReadBase }>();
  private readonly inflight = new Map<string, Promise<RiskMarketReadBase | null>>();
  private readonly quoteInflight = new Map<string, ReturnType<BybitRiskQuotes['fetchRiskLastQuote']>>();
  constructor(private readonly environment: string, private readonly quotes: BybitRiskQuotes,
    private readonly candles: Pick<ICandleProvider, 'fetchCandles'>, private readonly costs: RiskCostSource,
    private readonly cacheMs: number, private readonly maxMarkets: number, private readonly clock: () => number) {
    if (!environment || !Number.isFinite(cacheMs) || cacheMs < 0 ||
        !Number.isSafeInteger(maxMarkets) || maxMarkets < 1) throw new Error('Invalid market cache policy');
  }
  private async market(symbol: string, timeframe: string): Promise<RiskMarketReadBase | null> {
    const tf = parseTimeframe(timeframe), key = symbol + ':' + tf;
    const cached = this.cache.get(key);
    if (cached && cached.expires > this.clock()) return cached.value;
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const pending = (async () => {
      const [candles, instrument] = await Promise.all([
        this.candles.fetchCandles(symbol, tf, 205), this.costs.instrument(symbol),
      ]);
      if (!instrument || instrument.symbol !== symbol || instrument.category !== 'linear' ||
          instrument.settleCoin !== 'USDT' || !Number.isFinite(instrument.tickSize) || instrument.tickSize <= 0) return null;
      const intervalMs = ({ '1m': 1, '3m': 3, '5m': 5, '15m': 15, '30m': 30, '1h': 60, '4h': 240 }[tf]) * 60000;
      const value: RiskMarketReadBase = { marketKey: ['bybit', this.environment, 'linear', symbol, tf].join(':'),
        symbol, timeframe: tf, intervalMs, candles, tickSize: instrument.tickSize };
      const now = this.clock();
      if (this.cache.size >= this.maxMarkets) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(key, { expires: Math.min(now + this.cacheMs, (Math.floor(now / intervalMs) + 1) * intervalMs), value });
      return value;
    })();
    this.inflight.set(key, pending);
    try { return await pending; } finally { this.inflight.delete(key); }
  }
  private async quote(symbol: string): Promise<Awaited<ReturnType<BybitRiskQuotes['fetchRiskLastQuote']>>> {
    const existing = this.quoteInflight.get(symbol);
    if (existing) return existing;
    const pending = this.quotes.fetchRiskLastQuote(symbol);
    this.quoteInflight.set(symbol, pending);
    try { return await pending; } finally { this.quoteInflight.delete(symbol); }
  }
  async read(input: { symbol: string; timeframe: string; side: RiskSide; entry: number; quantity: number;
    slTriggerBy: TriggerSource; tpTriggerBy: TriggerSource }): Promise<RiskMarketRead | null> {
    if (input.slTriggerBy !== 'LastPrice' || input.tpTriggerBy !== 'LastPrice') return null;
    const [m, quote] = await Promise.all([this.market(input.symbol, input.timeframe), this.quote(input.symbol)]);
    if (!m || !quote || ![quote.bid, quote.ask, quote.last].every(n => Number.isFinite(n) && n > 0) ||
        quote.ask < quote.bid) return null;
    const cost = await this.costs.estimate({ symbol: input.symbol, side: input.side, entry: input.entry,
      quantity: input.quantity, bid: quote.bid, ask: quote.ask, last: quote.last });
    if (!cost) return null;
    return { marketKey: m.marketKey, symbol: m.symbol, timeframe: m.timeframe, intervalMs: m.intervalMs,
      candles: m.candles, quoteTime: quote.quoteTime, receivedAt: quote.receivedAt,
      tickSize: m.tickSize, spread: quote.ask - quote.bid, triggerHeadroom: cost.triggerHeadroom,
      slTriggerBy: input.slTriggerBy, tpTriggerBy: input.tpTriggerBy,
      stopTriggerPrice: quote.last, targetTriggerPrice: quote.last,
      stopCosts: cost.stopCosts, targetCosts: cost.targetCosts, configuredMaxRisk: cost.configuredMaxRisk, costRates: cost.costRates };
  }
}
interface RiskMarketReadBase {
  marketKey: string; symbol: string; timeframe: string; intervalMs: number;
  candles: RiskMarketRead['candles']; tickSize: number;
}
