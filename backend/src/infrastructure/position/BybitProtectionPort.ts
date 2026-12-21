import BigNumber from 'bignumber.js';
import { hasVerifiedOwnership } from './LinearRiskLedger';
import { remainingProtectionCosts, validateRiskProtection } from '../../engine/regime/AdaptiveRiskMath';
import type { RiskGeneration } from './AdaptiveProtectionRepository';
import type { FullProtectionRequest, ProtectionPort, ProtectionSnapshot,
  VerifiedProtectionSnapshot } from './AdaptiveProtectionCoordinator';

export interface BybitProtectionAdapter {
  fetchLinearProtectionSlots(symbol: string): Promise<Array<{ symbol: string; positionIdx: number; side: string;
    size: string; avgPrice: string; markPrice: string; stopLoss: string; takeProfit: string; updatedTime: string }>>;
  setFullProtection(request: FullProtectionRequest): Promise<void>;
}
type Trigger = VerifiedProtectionSnapshot['slTriggerBy'];
export type OwnershipEvidence =
  | { kind: 'OWNED'; account: string; generation: string; openingOrderId: string; openingExecutionId: string;
      exclusive: boolean; ownershipMode?: 'VERIFIED_GENERATION'; protectionOrderIds?: readonly string[];
      observedAt: number; slTriggerBy: Trigger; tpTriggerBy: Trigger;
      quantity: string; entry: string; realizedLoss: string; paidFees: string; stopLoss: string; takeProfit: string;
      reductions?: readonly { id: string; quantity: string }[] }
  | { kind: 'FLAT'; account: string; generation: string; closureEvidence: string; observedAt: number }
  | { kind: 'UNKNOWN'; reason?: 'INTERFERENCE' };
export interface RiskQuoteContext {
  readonly observedAt: number;
  readonly stopTriggerPrice: string;
  readonly targetTriggerPrice: string;
  readonly tickSize: string;
  readonly triggerHeadroom: string;
  readonly stopCosts: string;
  readonly targetCosts: string;
  readonly realizedLoss: string;
  readonly configuredMaxRisk: string | null;
  readonly costRates?: import('../../engine/regime/AdaptiveRiskMath').ProtectionCostRates;
  readonly paidFees?: string;
}
export interface BybitProtectionEvidence {
  /** Must reconcile complete executions and enforce the exclusive-slot operating constraint. */
  ownership(identity: RiskGeneration): Promise<OwnershipEvidence>;
  /** Must preserve the actual trigger sources and exchange observation timestamps. */
  quoteAndCosts(identity: RiskGeneration, slTrigger: Trigger, tpTrigger: Trigger,
    proof: Extract<OwnershipEvidence, { kind: 'OWNED' }>,
    levels: { stopLoss: string; takeProfit: string }): Promise<RiskQuoteContext | null>;
  /** Must check the global halt and the approved operational policy immediately before writes. */
  mayWrite(identity: RiskGeneration): Promise<boolean>;
}

/** No ownership or quote evidence is inferred from a position index or a REST receipt time. */
export class BybitProtectionPort implements ProtectionPort {
  constructor(private readonly adapter: BybitProtectionAdapter, private readonly evidence: BybitProtectionEvidence,
    private readonly maxAgeMs: number, private readonly clock: () => number) {
    if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) throw new Error('Invalid evidence age');
  }
  private fresh(time: number): boolean {
    const age = this.clock() - time;
    return Number.isFinite(age) && age >= 0 && age <= this.maxAgeMs;
  }
  private owned(id: RiskGeneration, p: OwnershipEvidence): p is Extract<OwnershipEvidence, { kind: 'OWNED' }> {
    return p.kind === 'OWNED' && p.account === id.account && p.generation === id.generation &&
      p.openingOrderId === id.openingOrderId && p.openingExecutionId === id.openingExecutionId &&
      hasVerifiedOwnership(p) && this.fresh(p.observedAt);
  }
  async read(id: RiskGeneration): Promise<ProtectionSnapshot> {
    const raw = id.symbol.toUpperCase().replace('/', '');
    if (!/^[A-Z0-9]+USDT$/.test(raw)) return { kind: 'UNKNOWN', reason: 'UNSUPPORTED_SYMBOL' };
    const [proof, slots] = await Promise.all([this.evidence.ownership(id), this.adapter.fetchLinearProtectionSlots(id.symbol)]);
    if (proof.kind === 'UNKNOWN' && proof.reason === 'INTERFERENCE') return { kind: 'UNKNOWN', reason: 'INTERFERENCE' };
    const matching = slots.filter(p => p.symbol === raw && p.positionIdx === id.positionIdx);
    if (matching.length > 1) return { kind: 'UNKNOWN', reason: 'DUPLICATE_SLOT' };
    const slot = matching[0], qty = new BigNumber(slot?.size ?? '0');
    if (proof.kind === 'FLAT' && proof.account === id.account && proof.generation === id.generation &&
        proof.closureEvidence && this.fresh(proof.observedAt) && qty.isFinite() && qty.isZero()) {
      return { kind: 'FLAT_CONFIRMED', generation: id.generation, closureEvidence: proof.closureEvidence };
    }
    if (!this.owned(id, proof) || !slot || !qty.isFinite() || !qty.gt(0) ||
        slot.side !== (id.side === 'BUY' ? 'Buy' : 'Sell') ||
        !new BigNumber(slot.size).eq(proof.quantity) || !new BigNumber(slot.avgPrice).eq(proof.entry) ||
        !new BigNumber(slot.stopLoss).eq(proof.stopLoss) || !new BigNumber(slot.takeProfit).eq(proof.takeProfit)) return { kind: 'UNKNOWN', reason: 'OWNERSHIP_UNVERIFIED' };
    const q = await this.evidence.quoteAndCosts(id, proof.slTriggerBy, proof.tpTriggerBy, proof,
      { stopLoss: slot.stopLoss, takeProfit: slot.takeProfit });
    if (!q || !this.fresh(q.observedAt) || !new BigNumber(q.realizedLoss).eq(proof.realizedLoss) ||
        ![slot.avgPrice, slot.stopLoss, slot.takeProfit]
      .every(v => new BigNumber(v).isFinite() && new BigNumber(v).gt(0))) {
      return { kind: 'UNKNOWN', reason: 'PROTECTION_OR_QUOTE_UNVERIFIED' };
    }
    return { kind: 'OPEN', generation: id.generation, exclusive: proof.exclusive,
      ownershipMode: proof.ownershipMode, protectionOrderIds: proof.protectionOrderIds, identityVerified: true,
      observedAt: Math.min(proof.observedAt, q.observedAt), quantity: slot.size, entry: slot.avgPrice,
      stopLoss: slot.stopLoss, takeProfit: slot.takeProfit, tickSize: q.tickSize,
      stopTriggerPrice: q.stopTriggerPrice, targetTriggerPrice: q.targetTriggerPrice,
      triggerHeadroom: q.triggerHeadroom, stopCosts: q.stopCosts, targetCosts: q.targetCosts,
      realizedLoss: q.realizedLoss, configuredMaxRisk: q.configuredMaxRisk, costRates: q.costRates, paidFees: q.paidFees,
      reductions: proof.reductions,
      slTriggerBy: proof.slTriggerBy, tpTriggerBy: proof.tpTriggerBy };
  }
  async writesPermitted(id: RiskGeneration): Promise<boolean> {
    try {
      if (!await this.evidence.mayWrite(id)) return false;
      const proof = await this.evidence.ownership(id);
      return this.owned(id, proof) && (proof.ownershipMode !== 'VERIFIED_GENERATION' ||
        JSON.stringify(proof.protectionOrderIds) === JSON.stringify(id.protectionOrderIds));
    } catch { return false; }
  }
  async setFull(request: FullProtectionRequest): Promise<void> {
    if (!await this.writesPermitted(request.identity)) throw new Error('Protection writes not permitted');
    if (request.before) {
      const s = await this.read(request.identity);
      const b = request.before;
      const same = (a: string, v: string) => new BigNumber(a).isFinite() && new BigNumber(a).eq(v);
      if (s.kind !== 'OPEN' || !s.identityVerified || !hasVerifiedOwnership(s) ||
          !same(s.stopLoss, b.stopLoss) || !same(s.takeProfit, b.takeProfit) ||
          !same(s.quantity, b.quantity) || !same(s.entry, b.entry) || !same(s.realizedLoss, b.realizedLoss) ||
          s.slTriggerBy !== request.slTriggerBy || s.tpTriggerBy !== request.tpTriggerBy ||
          (s.ownershipMode === 'VERIFIED_GENERATION' &&
            JSON.stringify(s.protectionOrderIds) !== JSON.stringify(request.identity.protectionOrderIds))) {
        throw new Error('Protection changed before submission');
      }
      const costs = (price: string, fallback: string) => s.costRates && s.paidFees !== undefined
        ? remainingProtectionCosts(Number(s.entry), Number(s.quantity), Number(price), s.costRates, Number(s.paidFees))
        : Number(fallback);
      const checked = validateRiskProtection({ mode: 'ADAPTIVE', side: request.identity.side,
        entry: s.entry, quantity: s.quantity, tickSize: s.tickSize, stopLoss: request.stopLoss,
        takeProfit: request.takeProfit, stopTriggerPrice: s.stopTriggerPrice, targetTriggerPrice: s.targetTriggerPrice,
        triggerHeadroom: s.triggerHeadroom, estimatedStopCostsUsdt: costs(request.stopLoss, s.stopCosts),
        estimatedTargetCostsUsdt: costs(request.takeProfit, s.targetCosts), realizedLossUsdt: s.realizedLoss,
        configuredMaxRiskUsdt: s.configuredMaxRisk, costRates: s.costRates, paidFees: s.paidFees,
        confirmedStopLoss: s.stopLoss, approvedRiskUsdt: request.identity.approvedRiskUsdt });
      if (!checked.ok || !same(checked.stopLoss, request.stopLoss) || !same(checked.takeProfit, request.takeProfit)) {
        throw new Error('Protection risk changed before submission');
      }
    } else if (request.identity.protectionOrderIds) {
      throw new Error('Missing pre-submission protection snapshot');
    }
    await this.adapter.setFullProtection(request);
  }
}
