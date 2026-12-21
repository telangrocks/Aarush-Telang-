import { calculateATR } from '../indicator/indicators/ATR';
import type { NormalizedCandle } from '../market-data/MarketSnapshot';
import type { RiskMarketEvidence } from './RiskMarketEvidence';
import { protectionCosts, remainingProtectionCosts, validateRiskProtection, type ProtectionCostRates, type ProtectionValidationInput, type RiskSide } from './AdaptiveRiskMath';

/** Calculation settings and provenance for protective levels. */
export interface RiskDecisionPolicy {
  readonly version: string;
  readonly pivotRadius: number;
  readonly noiseHorizonBars: number;
  readonly noiseQuantile: number;
}

export interface DecisionMarket {
  readonly evidence: RiskMarketEvidence;
  /** Exactly the chronological closed bars used to produce evidence. */
  readonly candles: readonly NormalizedCandle[];
  readonly tickSize: number;
  readonly spread: number;
  readonly triggerHeadroom: number;
  readonly stopTriggerPrice: number;
  readonly targetTriggerPrice: number;
  /** Optional market-derived levels supplied by the caller, including non-pivot levels. */
  readonly stopAnchors?: readonly number[];
  readonly targetCandidates?: readonly number[];
}

export interface DecisionPosition {
  readonly side: RiskSide;
  readonly entry: number;
  readonly quantity: number;
  readonly stopCosts: number;
  readonly targetCosts: number;
  readonly realizedLoss: number;
  readonly configuredMaxRisk: number | null;
  readonly costRates?: ProtectionCostRates;
  readonly paidFees?: number;
}

export interface RiskDecision {
  readonly policyVersion: string;
  readonly marketKey: string;
  readonly side: RiskSide;
  readonly entry: number;
  readonly quantity: number;
  readonly costRates?: ProtectionCostRates;
  readonly evidenceCloseTime: number;
  readonly stopLoss: string;
  readonly takeProfit: string;
  readonly estimatedRiskUsdt: string;
  readonly configuredMaxRiskUsdt: number | null;
  readonly estimatedNetRewardUsdt: string;
  readonly anchor: number;
  readonly target: number;
  readonly noiseBuffer: number;
  readonly noiseSamples: number;
}

export type DecisionResult =
  | { readonly kind: 'PROPOSE'; readonly decision: RiskDecision }
  | { readonly kind: 'RETAIN'; readonly reason: string }
  | { readonly kind: 'UNAVAILABLE'; readonly reason: string };

const positive = (x: number): boolean => Number.isFinite(x) && x > 0;
const nonnegative = (x: number): boolean => Number.isFinite(x) && x >= 0;
const count = (x: number): boolean => Number.isSafeInteger(x) && x > 0;

function marketValid(m: DecisionMarket, p: RiskDecisionPolicy): boolean {
  return count(p.pivotRadius) && m.evidence.pivotRadius === p.pivotRadius &&
    m.candles.length === m.evidence.closedCount &&
    m.candles.at(-1)?.close === m.evidence.lastClose && positive(m.evidence.atr) &&
    [m.tickSize, m.stopTriggerPrice, m.targetTriggerPrice].every(positive) &&
    [m.spread, m.triggerHeadroom].every(nonnegative);
}

function noise(m: DecisionMarket, p: RiskDecisionPolicy, side: RiskSide):
  { buffer: number; samples: number } {
  const atr = calculateATR([...m.candles], 14);
  const pivots = count(p.noiseHorizonBars) && positive(p.noiseQuantile) && p.noiseQuantile <= 1
    ? (side === 'BUY' ? m.evidence.lows : m.evidence.highs) : [];
  const observations: number[] = [];
  for (const pivot of pivots) {
    const start = pivot.index + p.pivotRadius;
    const end = start + p.noiseHorizonBars;
    if (end >= m.candles.length || !positive(atr[start])) continue;
    let excursion = 0;
    for (let j = start + 1; j <= end; j++) {
      excursion = Math.max(excursion, side === 'BUY'
        ? pivot.price - m.candles[j].low : m.candles[j].high - pivot.price);
    }
    observations.push(excursion / atr[start]);
  }
  observations.sort((a, b) => a - b);
  const quantile = observations.length ? observations[Math.ceil(p.noiseQuantile * observations.length) - 1] : 0;
  return { buffer: Math.max(m.tickSize, m.spread, m.triggerHeadroom, quantile * m.evidence.atr),
    samples: observations.length };
}

function signed(side: RiskSide, a: number, b: number): number {
  return side === 'BUY' ? a - b : b - a;
}

function choose(m: DecisionMarket, p: RiskDecisionPolicy, pos: DecisionPosition,
  existing?: { stopLoss: number; takeProfit: number; approvedRisk: number }): RiskDecision | null {
  if (!marketValid(m, p) || !['BUY', 'SELL'].includes(pos.side) ||
      ![pos.entry, pos.quantity].every(positive) ||
      ![pos.stopCosts, pos.targetCosts, pos.realizedLoss].every(nonnegative)) return null;
  const n = noise(m, p, pos.side);
  const anchors = [...(m.stopAnchors ?? []),
    ...[...(pos.side === 'BUY' ? m.evidence.lows : m.evidence.highs)].reverse().map(pivot => pivot.price)]
    .filter(positive).sort((a, b) => signed(pos.side, b, a));
  const objectives = [...(m.targetCandidates ?? [])]
    .filter(price => positive(price) && signed(pos.side, price, pos.entry) > 0)
    .sort((a, b) => signed(pos.side, a, b));
  const direction = pos.side === 'BUY' ? 1 : -1;
  const favourable = signed(pos.side, m.targetTriggerPrice, pos.entry) > 0;
  const continuation = favourable && m.evidence.structure === (pos.side === 'BUY' ? 'UP' : 'DOWN') &&
    m.evidence.signedEmaSlopePercent * direction > 0;
  const deterioration = m.evidence.structure === (pos.side === 'BUY' ? 'DOWN' : 'UP') &&
    m.evidence.signedEmaSlopePercent * direction < 0;
  const targets = existing
    ? [...objectives.filter(target => {
        const move = signed(pos.side, target, existing.takeProfit);
        return (continuation && move >= n.buffer) || (deterioration && move <= -n.buffer);
      }), existing.takeProfit]
    : objectives;
  const stops = anchors.map(anchor => ({ anchor, stop: anchor - direction * n.buffer }))
    .filter(({ stop }) => !existing || signed(pos.side, stop, existing.stopLoss) >= m.tickSize);
  if (existing) stops.push({ anchor: existing.stopLoss, stop: existing.stopLoss });
  for (const { anchor, stop } of stops) {
    if (!existing && signed(pos.side, pos.entry, stop) <= 0) continue;
    for (const target of targets) {
      const cost = (price: number, fallback: number) => pos.costRates
        ? (pos.paidFees === undefined ? protectionCosts(pos.entry, pos.quantity, price, pos.costRates)
          : remainingProtectionCosts(pos.entry, pos.quantity, price, pos.costRates, pos.paidFees)) : fallback;
      const base = {
        side: pos.side, entry: pos.entry, quantity: pos.quantity, tickSize: m.tickSize,
        stopLoss: stop, takeProfit: target, stopTriggerPrice: m.stopTriggerPrice,
        targetTriggerPrice: m.targetTriggerPrice, triggerHeadroom: m.triggerHeadroom,
        estimatedStopCostsUsdt: cost(stop, pos.stopCosts),
        estimatedTargetCostsUsdt: cost(target, pos.targetCosts),
        realizedLossUsdt: pos.realizedLoss, configuredMaxRiskUsdt: null, costRates: pos.costRates, paidFees: pos.paidFees,
      };
      const input: ProtectionValidationInput = existing
        ? { ...base, mode: 'ADAPTIVE', confirmedStopLoss: existing.stopLoss, approvedRiskUsdt: existing.approvedRisk }
        : { ...base, mode: 'INITIAL' };
      const checked = validateRiskProtection(input);
      if (!checked.ok) {
        if (checked.reason === 'APPROVED_RISK_EXCEEDED') return null;
        continue;
      }
      if (existing && Number(checked.stopLoss) === existing.stopLoss &&
          Number(checked.takeProfit) === existing.takeProfit) continue;
      // Choose levels on market evidence before applying the configured cap.
      // A cap must never cause selection of an artificially closer stop.
      const capped = validateRiskProtection({ ...input, configuredMaxRiskUsdt: pos.configuredMaxRisk });
      if (!capped.ok) return null;
      return { policyVersion: p.version, marketKey: m.evidence.marketKey, side: pos.side, entry: pos.entry,
        quantity: pos.quantity, costRates: pos.costRates, evidenceCloseTime: m.evidence.lastCloseTime,
        stopLoss: checked.stopLoss, takeProfit: checked.takeProfit,
        estimatedRiskUsdt: checked.estimatedRiskUsdt, configuredMaxRiskUsdt: pos.configuredMaxRisk,
        estimatedNetRewardUsdt: checked.estimatedNetRewardUsdt,
        anchor, target, noiseBuffer: n.buffer, noiseSamples: n.samples };
    }
  }
  return null;
}

export function evaluateInitialProtection(m: DecisionMarket, p: RiskDecisionPolicy, pos: DecisionPosition): DecisionResult {
  const decision = choose(m, p, pos);
  return decision ? { kind: 'PROPOSE', decision } : { kind: 'UNAVAILABLE', reason: 'PROTECTION_UNAVAILABLE' };
}

export function evaluateAdaptiveProtection(m: DecisionMarket, p: RiskDecisionPolicy, pos: DecisionPosition,
  existing: { stopLoss: number; takeProfit: number; approvedRisk: number }): DecisionResult {
  if (![existing.stopLoss, existing.takeProfit, existing.approvedRisk].every(positive)) {
    return { kind: 'RETAIN', reason: 'MISSING_APPROVED_STATE' };
  }
  const decision = choose(m, p, pos, existing);
  if (!decision || (Number(decision.stopLoss) === existing.stopLoss && Number(decision.takeProfit) === existing.takeProfit)) {
    return { kind: 'RETAIN', reason: 'NO_JUSTIFIED_CHANGE' };
  }
  return { kind: 'PROPOSE', decision };
}
