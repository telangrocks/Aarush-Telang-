import BigNumber from 'bignumber.js';
import type { RiskSide } from './AdaptiveRiskMath';

export interface ApprovedRiskEnvelope {
  readonly side: RiskSide;
  readonly entryBound: string;
  readonly quantity: string;
  readonly stopLoss: string;
  readonly takeProfit: string;
  readonly approvedRiskUsdt: string;
  readonly configuredMaxRisk: string | null;
}
const number = (s: string): BigNumber => new BigNumber(s);

export interface FillRiskEvidence {
  readonly filledQuantity: string;
  readonly averageFillPrice: string;
  readonly pendingQuantity: string;
  readonly confirmedStopLoss: string;
  readonly confirmedTakeProfit: string;
  /** Actual paid costs plus conservative remaining costs, counted once. */
  readonly totalCosts: string;
  readonly realizedLoss: string;
  readonly protectionVerified: boolean;
}
export type FillCheck = { kind: 'WITHIN_ENVELOPE'; estimatedRiskUsdt: string }
  | { kind: 'QUARANTINE'; reason: string };

/** This never places an order or changes protection. Pending quantity retains its original reserve. */
export function checkRiskFill(envelope: ApprovedRiskEnvelope, fill: FillRiskEvidence): FillCheck {
  const fail = (reason: string): FillCheck => ({ kind: 'QUARANTINE', reason });
  if (!fill.protectionVerified) return fail('PROTECTION_UNVERIFIED');
  const filled = number(fill.filledQuantity), pending = number(fill.pendingQuantity), price = number(fill.averageFillPrice);
  const total = number(envelope.quantity), bound = number(envelope.entryBound), stop = number(fill.confirmedStopLoss);
  const target = number(fill.confirmedTakeProfit), costs = number(fill.totalCosts), loss = number(fill.realizedLoss);
  const approved = number(envelope.approvedRiskUsdt);
  if (![filled, pending, costs, loss].every(n => n.isFinite() && n.gte(0)) ||
      ![price, total, bound, stop, target, approved].every(n => n.isFinite() && n.gt(0)) ||
      filled.plus(pending).gt(total)) return fail('INVALID_FILL_EVIDENCE');
  if (!filled.gt(0)) return fail('NO_CONFIRMED_FILL');
  if (!stop.eq(envelope.stopLoss) || !target.eq(envelope.takeProfit)) return fail('PROTECTION_CHANGED');
  const buy = envelope.side === 'BUY';
  if ((!buy && envelope.side !== 'SELL') || (buy ? price.gt(bound) : price.lt(bound))) return fail('ENTRY_BOUND_BREACHED');
  if (buy ? price.lte(stop) || price.gte(target) : price.gte(stop) || price.lte(target)) {
    return fail('FILL_OUTSIDE_PROTECTION');
  }
  const adverse = (entry: BigNumber) => BigNumber.maximum(0, buy ? entry.minus(stop) : stop.minus(entry));
  const risk = adverse(price).multipliedBy(filled).plus(adverse(bound).multipliedBy(pending)).plus(costs).plus(loss);
  const cap = envelope.configuredMaxRisk === null ? null : number(envelope.configuredMaxRisk);
  if (cap && (!cap.isFinite() || !cap.gt(0))) return fail('INVALID_APPROVED_CAP');
  if (risk.gt(approved) || (cap && risk.gt(cap))) return fail('APPROVED_RISK_EXCEEDED');
  return { kind: 'WITHIN_ENVELOPE', estimatedRiskUsdt: risk.toFixed() };
}
