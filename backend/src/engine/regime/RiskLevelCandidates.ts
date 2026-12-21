import type { NormalizedCandle } from '../market-data/MarketSnapshot';
import type { RiskSide } from './AdaptiveRiskMath';
import type { RiskMarketEvidence } from './RiskMarketEvidence';

export interface RiskLevelCandidates {
  readonly stopAnchors: readonly number[];
  readonly targetCandidates: readonly number[];
}

/**
 * Derive levels from observed prices, including the recent candle range when
 * confirmed pivots are sparse. A broken range projects its observed height.
 * All inputs are closed bars from the same evidence window.
 */
export function deriveRiskLevelCandidates(candles: readonly NormalizedCandle[],
  evidence: RiskMarketEvidence, side: RiskSide, entry: number, trigger: number,
  adaptive = false): RiskLevelCandidates {
  const empty = { stopAnchors: [], targetCandidates: [] };
  if (!['BUY', 'SELL'].includes(side) || !Number.isFinite(entry) || entry <= 0 ||
      !Number.isFinite(trigger) || trigger <= 0 || candles.length !== evidence.closedCount ||
      candles.length < 2 || candles.at(-1)?.close !== evidence.lastClose) return empty;
  const valid = (v: number) => Number.isFinite(v) && v > 0;
  const buy = side === 'BUY';
  const recent = candles.slice(-Math.min(candles.length, Math.max(2, evidence.pivotRadius * 2 + 1)));
  if (!recent.every(c => [c.high, c.low, c.close].every(valid) && c.high >= c.low)) return empty;
  const prior = candles.slice(0, -1);
  const high = Math.max(...prior.map(c => c.high));
  const low = Math.min(...prior.map(c => c.low));
  if (!valid(high) || !valid(low) || high <= low) return empty;
  const stopPivots = buy ? evidence.lows : evidence.highs;
  const opposing = buy ? evidence.highs : evidence.lows;
  const localAnchor = buy ? Math.min(...recent.map(c => c.low)) : Math.max(...recent.map(c => c.high));
  const anchors = [...[...stopPivots].reverse().map(p => p.price), localAnchor]
    .filter(v => valid(v) && (buy ? v < (adaptive ? trigger : entry) : v > (adaptive ? trigger : entry)));
  const ahead = (v: number) => valid(v) && (buy ? v > Math.max(entry, trigger) : v < Math.min(entry, trigger));
  const targets = opposing.map(p => p.price).filter(ahead);
  const boundary = buy ? high : low;
  if (ahead(boundary)) targets.push(boundary);
  // Project the observed local range only after a close crosses that range.
  // This also supplies a forward level when no confirmed opposing pivot exists.
  const localPrior = prior.slice(-Math.max(2, evidence.pivotRadius * 2 + 1));
  const localHigh = Math.max(...localPrior.map(c => c.high));
  const localLow = Math.min(...localPrior.map(c => c.low));
  if (localHigh > localLow && (buy ? evidence.lastClose >= localHigh : evidence.lastClose <= localLow)) {
    const projected = evidence.lastClose + (buy ? 1 : -1) * (localHigh - localLow);
    if (ahead(projected)) targets.push(projected);
  }
  const unique = (values: number[]) => [...new Set(values)];
  return { stopAnchors: unique(anchors), targetCandidates: unique(targets) };
}
