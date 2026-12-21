import { RISK_LIMITS } from '../../engine/risk/RiskConfigValidator';
import { protectionCosts, type ProtectionCostRates, type RiskSide } from '../../engine/regime/AdaptiveRiskMath';
import type { NormalizedCandle } from '../../engine/market-data/MarketSnapshot';
import type { Timeframe } from '../../engine/market-data/Timeframe';
import { BybitRiskMarketSource, type RiskCostSource, type RiskInstrument } from './BybitRiskMarketSource';

export interface BybitLinearRiskReader {
  fetchLinearRiskInstrument(symbol: string): Promise<RiskInstrument | null>;
  fetchLinearRiskCandles(symbol: string, interval: string, limit?: number): Promise<NormalizedCandle[]>;
  fetchRiskLastQuote(symbol: string): Promise<{
    bid: number; ask: number; last: number; quoteTime: number; receivedAt: number;
  } | null>;
  fetchFeeRate(symbol: string, category?: string): Promise<{ takerFeeRate: number } | null>;
}

export interface LinearRiskDataPolicy {
  /** An explicit product selection is required from the future integration. */
  readonly product: 'linear';
  readonly fallbackRoundTripFeeRate: number;
  readonly slippageRate: number;
  readonly configuredMaxRisk: number | null;
  readonly cacheMs: number;
  readonly maxMarkets: number;
}

/** Uses the existing fee/slippage policy and prices actual stop/target levels in the decision. */
export class BybitLinearRiskCosts implements RiskCostSource {
  private readonly instruments = new Map<string, { expires: number; value: RiskInstrument }>();
  private readonly fees = new Map<string, { expires: number; rate: number }>();
  constructor(private readonly reader: BybitLinearRiskReader, private readonly policy: LinearRiskDataPolicy,
    private readonly clock: () => number) {
    const validRate = (n: number) => Number.isFinite(n) && n >= 0 && n <= RISK_LIMITS.ESTIMATED_RATE_MAX;
    if (policy.product !== 'linear' || !validRate(policy.fallbackRoundTripFeeRate) ||
        !validRate(policy.slippageRate) || (policy.configuredMaxRisk !== null &&
          (!Number.isFinite(policy.configuredMaxRisk) || policy.configuredMaxRisk <= 0)) ||
        !Number.isSafeInteger(policy.maxMarkets) || policy.maxMarkets < 1 ||
        !Number.isFinite(policy.cacheMs) || policy.cacheMs < 0) throw new Error('Invalid linear risk policy');
  }
  async instrument(symbol: string): Promise<RiskInstrument | null> {
    const cached = this.instruments.get(symbol);
    if (cached && cached.expires > this.clock()) return cached.value;
    const item = await this.reader.fetchLinearRiskInstrument(symbol);
    if (!item || item.symbol !== symbol || item.category !== 'linear' || item.settleCoin !== 'USDT' ||
        !Number.isFinite(item.tickSize) || item.tickSize <= 0) return null;
    if (this.instruments.size >= this.policy.maxMarkets) this.instruments.delete(this.instruments.keys().next().value!);
    this.instruments.set(symbol, { value: item, expires: this.clock() + this.policy.cacheMs });
    return item;
  }
  async estimate(input: { symbol: string; side: RiskSide; entry: number; quantity: number;
    bid: number; ask: number; last: number }) {
    const instrument = await this.instrument(input.symbol);
    if (!instrument || ![input.entry, input.quantity, input.bid, input.ask, input.last]
      .every(n => Number.isFinite(n) && n > 0) || input.ask < input.bid) return null;
    let rate = this.fees.get(input.symbol);
    if (!rate || rate.expires <= this.clock()) {
      const fee = await this.reader.fetchFeeRate(input.symbol, 'linear').catch(() => null);
      const live = fee && Number.isFinite(fee.takerFeeRate) && fee.takerFeeRate >= 0 &&
        fee.takerFeeRate * 2 <= RISK_LIMITS.ESTIMATED_RATE_MAX ? fee.takerFeeRate * 2 : null;
      rate = { rate: live ?? this.policy.fallbackRoundTripFeeRate, expires: this.clock() + 15 * 60_000 };
      if (this.fees.size >= this.policy.maxMarkets) this.fees.delete(this.fees.keys().next().value!);
      this.fees.set(input.symbol, rate);
    }
    const costRates: ProtectionCostRates = { roundTripFeeRate: rate.rate, slippageRate: this.policy.slippageRate };
    const costs = protectionCosts(input.entry, input.quantity, Math.max(input.entry, input.ask, input.last), costRates);
    if (!Number.isFinite(costs)) return null;
    return { stopCosts: costs, targetCosts: costs, costRates, configuredMaxRisk: this.policy.configuredMaxRisk,
      triggerHeadroom: Math.max(instrument.tickSize, input.ask - input.bid) };
  }
}

/**
 * Construct only after the caller has explicitly selected linear USDT. This
 * factory does not change the trading bot's existing product or order routing.
 */
export function createLinearRiskMarketSource(reader: BybitLinearRiskReader, environment: string,
  policy: LinearRiskDataPolicy, clock: () => number): BybitRiskMarketSource {
  const costs = new BybitLinearRiskCosts(reader, policy, clock);
  const candles = { fetchCandles: (symbol: string, timeframe: Timeframe, limit = 205) =>
    reader.fetchLinearRiskCandles(symbol, timeframe, limit) };
  return new BybitRiskMarketSource(environment, reader, candles, costs, policy.cacheMs, policy.maxMarkets, clock);
}
