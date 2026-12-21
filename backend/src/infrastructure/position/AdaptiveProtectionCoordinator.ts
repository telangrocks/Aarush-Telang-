import BigNumber from 'bignumber.js';
import { remainingProtectionCosts, validateRiskProtection, type ProtectionCostRates } from '../../engine/regime/AdaptiveRiskMath';
import { AdaptiveProtectionRepository, type RiskGeneration, type RiskGenerationState } from './AdaptiveProtectionRepository';
import { hasVerifiedOwnership } from './LinearRiskLedger';

export interface VerifiedProtectionSnapshot {
  readonly kind: 'OPEN';
  readonly generation: string;
  /** The port must prove ownership from opening executions and an exclusive slot. */
  readonly exclusive: boolean;
  readonly ownershipMode?: 'VERIFIED_GENERATION';
  readonly protectionOrderIds?: readonly string[];
  readonly identityVerified: boolean;
  readonly observedAt: number;
  readonly quantity: string;
  readonly entry: string;
  readonly stopLoss: string;
  readonly takeProfit: string;
  readonly tickSize: string;
  readonly stopTriggerPrice: string;
  readonly targetTriggerPrice: string;
  readonly triggerHeadroom: string;
  readonly stopCosts: string;
  readonly targetCosts: string;
  readonly realizedLoss: string;
  readonly configuredMaxRisk: string | null;
  readonly costRates?: ProtectionCostRates;
  readonly paidFees?: string;
  readonly reductions?: readonly { id: string; quantity: string }[];
  readonly slTriggerBy: 'LastPrice' | 'MarkPrice' | 'IndexPrice';
  readonly tpTriggerBy: 'LastPrice' | 'MarkPrice' | 'IndexPrice';
}
export type ProtectionSnapshot = VerifiedProtectionSnapshot
  | { readonly kind: 'FLAT_CONFIRMED'; readonly generation: string; readonly closureEvidence: string }
  | { readonly kind: 'UNKNOWN'; readonly reason: string };
export interface FullProtectionRequest {
  readonly identity: RiskGeneration;
  readonly stopLoss: string;
  readonly takeProfit: string;
  readonly slTriggerBy: VerifiedProtectionSnapshot['slTriggerBy'];
  readonly tpTriggerBy: VerifiedProtectionSnapshot['tpTriggerBy'];
  readonly before?: { readonly stopLoss: string; readonly takeProfit: string; readonly quantity: string;
    readonly entry: string; readonly realizedLoss: string };
}
export interface ProtectionPort {
  read(identity: RiskGeneration): Promise<ProtectionSnapshot>;
  /** Must enforce exclusive slot ownership, including preventing slot reuse while pending. */
  writesPermitted(identity: RiskGeneration): Promise<boolean>;
  /** One paired Full request. An acknowledgement is not confirmation. */
  setFull(request: FullProtectionRequest): Promise<void>;
}
export interface CoordinatorPolicy {
  readonly maxSnapshotAgeMs: number;
  readonly retryReadAfterMs: number;
}
const equal = (a: string, b: string): boolean => new BigNumber(a).isFinite() && new BigNumber(a).eq(b);

function costsFor(s: VerifiedProtectionSnapshot, stop: string, target: string) {
  if (!s.costRates || s.paidFees === undefined) return { stop: s.stopCosts, target: s.targetCosts };
  const cost = (price: string) => remainingProtectionCosts(Number(s.entry), Number(s.quantity),
    Number(price), s.costRates!, Number(s.paidFees));
  return { stop: cost(stop), target: cost(target) };
}

/**
 * No implicit exchange writes. A caller must supply a verified ownership port,
 * an explicitly approved policy, and an approved proposal for this generation.
 */
export class AdaptiveProtectionCoordinator {
  constructor(private readonly repository: AdaptiveProtectionRepository, private readonly port: ProtectionPort,
    private readonly policy: CoordinatorPolicy, private readonly clock: () => number,
    private readonly newId: () => string) {
    if (!Number.isFinite(policy.maxSnapshotAgeMs) || policy.maxSnapshotAgeMs <= 0 ||
        !Number.isFinite(policy.retryReadAfterMs) || policy.retryReadAfterMs <= 0) throw new Error('Invalid coordinator policy');
  }

  private fresh(s: VerifiedProtectionSnapshot): boolean {
    const age = this.clock() - s.observedAt;
    return Number.isFinite(age) && age >= 0 && age <= this.policy.maxSnapshotAgeMs;
  }
  private matches(state: RiskGenerationState, s: VerifiedProtectionSnapshot): boolean {
    return s.identityVerified && hasVerifiedOwnership(s) && this.fresh(s) &&
      s.generation === state.identity.generation && equal(s.quantity, state.remainingQuantity) &&
      equal(s.entry, state.entryPrice) && equal(s.realizedLoss, state.realizedLossUsdt);
  }
  private nextOpportunity(): number {
    const now = this.clock();
    return (Math.floor(now / this.policy.retryReadAfterMs) + 1) * this.policy.retryReadAfterMs;
  }
  private sameProtectionIds(state: RiskGenerationState, s: VerifiedProtectionSnapshot): boolean {
    return s.ownershipMode !== 'VERIFIED_GENERATION' ||
      (s.protectionOrderIds?.length === 2 &&
       JSON.stringify(s.protectionOrderIds) === JSON.stringify(state.identity.protectionOrderIds));
  }

  private async quarantine(state: RiskGenerationState, reason: string): Promise<void> {
    await this.repository.update(state.identity.key, state.identity.generation, state.version, old => ({
      ...old, status: 'QUARANTINED', lastReason: reason, dueAt: this.clock() + this.policy.retryReadAfterMs,
    }));
  }

  /** Read-only exchange reconciliation also runs while trading is halted. */
  async reconcile(key: string): Promise<void> {
    const state = await this.repository.get(key);
    if (!state || state.status === 'CLOSED') return;
    // Confirmed interference is a durable latch. A later matching snapshot
    // cannot prove that an external writer did not reuse the slot.
    if (state.status === 'QUARANTINED' &&
        ['EXTERNAL_INTERFERENCE', 'EXTERNAL_PROTECTION_CHANGE'].includes(state.lastReason ?? '')) return;
    let snapshot: ProtectionSnapshot;
    try { snapshot = await this.port.read(state.identity); }
    catch { await this.quarantine(state, 'POSITION_READ_FAILED'); return; }
    if (snapshot.kind === 'FLAT_CONFIRMED') {
      if (snapshot.generation !== state.identity.generation || !snapshot.closureEvidence || state.pending) {
        await this.quarantine(state, 'CLOSURE_OR_PENDING_AMBIGUOUS'); return;
      }
      await this.repository.update(key, state.identity.generation, state.version, old => ({
        ...old, status: 'CLOSED', lastReason: 'CONFIRMED_FLAT', dueAt: 0,
      }));
      return;
    }
    if (snapshot.kind === 'OPEN' && snapshot.identityVerified && hasVerifiedOwnership(snapshot) && this.fresh(snapshot) &&
        snapshot.generation === state.identity.generation && equal(snapshot.entry, state.entryPrice) &&
        !state.pending && snapshot.reductions && new BigNumber(snapshot.quantity).lt(state.remainingQuantity)) {
      const previous = new Set((state.reductionEvidence ?? '').split(',').filter(Boolean));
      const all = snapshot.reductions;
      const newRows = all.filter(row => !previous.has(row.id));
      const ids = new Set(all.map(row => row.id));
      const closed = newRows.reduce((sum, row) => sum.plus(row.quantity), new BigNumber(0));
      if (ids.size === all.length && [...previous].every(id => ids.has(id)) &&
          newRows.length && closed.isFinite() && closed.gt(0) &&
          await this.reconcileReduction(key, { generation: state.identity.generation,
            executionIds: newRows.map(row => row.id), closedQuantity: closed.toFixed(), realizedLoss: snapshot.realizedLoss })) return;
    }
    if (snapshot.kind !== 'OPEN' || !this.matches(state, snapshot)) {
      await this.quarantine(state, snapshot.kind === 'UNKNOWN' && snapshot.reason === 'INTERFERENCE'
        ? 'EXTERNAL_INTERFERENCE' : 'IDENTITY_QUANTITY_OR_FRESHNESS_UNCERTAIN'); return;
    }
    if (state.pending) {
      if (equal(snapshot.stopLoss, state.pending.stopLoss) && equal(snapshot.takeProfit, state.pending.takeProfit)) {
        await this.repository.update(key, state.identity.generation, state.version, old => ({
          ...old, identity: snapshot.ownershipMode === 'VERIFIED_GENERATION'
            ? { ...old.identity, protectionOrderIds: snapshot.protectionOrderIds } : old.identity,
          confirmedStop: snapshot.stopLoss, confirmedTarget: snapshot.takeProfit,
          pending: undefined, status: 'MONITORING', lastReason: 'READBACK_CONFIRMED',
          dueAt: this.nextOpportunity(),
        }));
      } else {
        // A matching old value does not prove an outstanding request was never accepted.
        await this.quarantine(state, 'PENDING_OUTCOME_UNCERTAIN');
      }
      return;
    }
    if (!equal(snapshot.stopLoss, state.confirmedStop) || !equal(snapshot.takeProfit, state.confirmedTarget)) {
      await this.quarantine(state, 'EXTERNAL_PROTECTION_CHANGE'); return;
    }
    if (!this.sameProtectionIds(state, snapshot)) {
      await this.quarantine(state, 'EXTERNAL_PROTECTION_CHANGE'); return;
    }
    await this.repository.update(key, state.identity.generation, state.version, old => ({
      ...old, status: old.status === 'QUARANTINED' &&
        ['POSITION_READ_FAILED', 'IDENTITY_QUANTITY_OR_FRESHNESS_UNCERTAIN'].includes(old.lastReason ?? '')
        ? 'MONITORING' : old.status,
      lastReason: 'PROTECTION_RECONCILED', dueAt: this.nextOpportunity(),
    }));
  }

  /** Accept only execution-reconciled reductions for the same generation. */
  async reconcileReduction(key: string, proof: {
    generation: string; executionIds: readonly string[]; closedQuantity: string; realizedLoss: string;
  }): Promise<boolean> {
    const state = await this.repository.get(key);
    if (!state || state.status === 'CLOSED' || state.pending ||
        (state.status === 'QUARANTINED' && state.lastReason !== 'IDENTITY_QUANTITY_OR_FRESHNESS_UNCERTAIN') ||
        proof.generation !== state.identity.generation || !proof.executionIds.length ||
        proof.executionIds.some(id => !id) || new Set(proof.executionIds).size !== proof.executionIds.length) return false;
    let s: ProtectionSnapshot;
    try { s = await this.port.read(state.identity); } catch { return false; }
    if (s.kind !== 'OPEN' || !s.identityVerified || !hasVerifiedOwnership(s) || !this.fresh(s) ||
        !this.sameProtectionIds(state, s) ||
        s.generation !== state.identity.generation || !equal(s.entry, state.entryPrice) ||
        !equal(s.stopLoss, state.confirmedStop) || !equal(s.takeProfit, state.confirmedTarget) ||
        !equal(s.realizedLoss, proof.realizedLoss)) return false;
    if (!s.reductions) return false;
    const previous = new Set((state.reductionEvidence ?? '').split(',').filter(Boolean));
    const allIds = new Set(s.reductions.map(row => row.id));
    const newRows = s.reductions.filter(row => !previous.has(row.id));
    if (allIds.size !== s.reductions.length || [...previous].some(id => !allIds.has(id)) ||
        newRows.length !== proof.executionIds.length ||
        newRows.some(row => !row.id || row.id.includes(',') || !proof.executionIds.includes(row.id) ||
          !new BigNumber(row.quantity).isFinite() || !new BigNumber(row.quantity).gt(0)) ||
        !newRows.reduce((sum, row) => sum.plus(row.quantity), new BigNumber(0)).eq(proof.closedQuantity)) return false;
    const before = new BigNumber(state.remainingQuantity), after = new BigNumber(s.quantity);
    const closed = new BigNumber(proof.closedQuantity), loss = new BigNumber(s.realizedLoss);
    if (![before, after, closed, loss].every(n => n.isFinite()) || !after.gt(0) ||
        !closed.gt(0) || !before.minus(after).eq(closed) ||
        loss.lt(state.realizedLossUsdt) || loss.lt(0)) return false;
    const costs = costsFor(s, s.stopLoss, s.takeProfit);
    const checked = validateRiskProtection({
      mode: 'ADAPTIVE', side: state.identity.side, entry: s.entry, quantity: s.quantity,
      tickSize: s.tickSize, stopLoss: s.stopLoss, takeProfit: s.takeProfit,
      stopTriggerPrice: s.stopTriggerPrice, targetTriggerPrice: s.targetTriggerPrice,
      triggerHeadroom: s.triggerHeadroom, estimatedStopCostsUsdt: costs.stop,
      estimatedTargetCostsUsdt: costs.target, realizedLossUsdt: s.realizedLoss,
      configuredMaxRiskUsdt: s.configuredMaxRisk, costRates: s.costRates, paidFees: s.paidFees, confirmedStopLoss: s.stopLoss,
      approvedRiskUsdt: state.identity.approvedRiskUsdt,
    });
    const saved = await this.repository.update(key, state.identity.generation, state.version, old => ({
      ...old, remainingQuantity: s.quantity, realizedLossUsdt: s.realizedLoss,
      reductionEvidence: [...allIds].sort().join(','), status: checked.ok ? 'MONITORING' : 'QUARANTINED',
      lastReason: checked.ok ? 'REDUCTION_RECONCILED' : 'REDUCTION_RISK_UNCERTAIN',
      dueAt: this.clock() + this.policy.retryReadAfterMs,
    }));
    return saved !== null && checked.ok;
  }

  async propose(key: string, proposal: { generation: string; expectedVersion: number; policyVersion: string;
    stopLoss: string; takeProfit: string }): Promise<'RETAINED' | 'SUBMITTED' | 'UNCERTAIN'> {
    const state = await this.repository.get(key);
    if (!state || state.status !== 'MONITORING' || state.pending ||
        state.version !== proposal.expectedVersion || state.identity.generation !== proposal.generation ||
        state.identity.policyVersion !== proposal.policyVersion) return 'RETAINED';
    if (!await this.port.writesPermitted(state.identity)) {
      const evidence = await this.port.read(state.identity).catch(() => null);
      if (evidence?.kind === 'UNKNOWN') await this.quarantine(state,
        evidence.reason === 'INTERFERENCE' ? 'EXTERNAL_INTERFERENCE' : 'IDENTITY_QUANTITY_OR_FRESHNESS_UNCERTAIN');
      return 'RETAINED';
    }
    let s: ProtectionSnapshot;
    try { s = await this.port.read(state.identity); } catch { return 'RETAINED'; }
    if (s.kind !== 'OPEN' || !this.matches(state, s) || !this.sameProtectionIds(state, s) ||
        !equal(s.stopLoss, state.confirmedStop) || !equal(s.takeProfit, state.confirmedTarget)) {
      await this.quarantine(state, 'PRE_SUBMIT_STATE_MISMATCH'); return 'RETAINED';
    }
    const proposalCosts = costsFor(s, proposal.stopLoss, proposal.takeProfit);
    const checked = validateRiskProtection({
      mode: 'ADAPTIVE', side: state.identity.side, entry: s.entry, quantity: s.quantity,
      tickSize: s.tickSize, stopLoss: proposal.stopLoss, takeProfit: proposal.takeProfit,
      stopTriggerPrice: s.stopTriggerPrice, targetTriggerPrice: s.targetTriggerPrice,
      triggerHeadroom: s.triggerHeadroom, estimatedStopCostsUsdt: proposalCosts.stop,
      estimatedTargetCostsUsdt: proposalCosts.target, realizedLossUsdt: s.realizedLoss,
      configuredMaxRiskUsdt: s.configuredMaxRisk, costRates: s.costRates, paidFees: s.paidFees, confirmedStopLoss: s.stopLoss,
      approvedRiskUsdt: state.identity.approvedRiskUsdt,
    });
    if (!checked.ok || (equal(checked.stopLoss, s.stopLoss) && equal(checked.takeProfit, s.takeProfit))) return 'RETAINED';
    const id = this.newId();
    const claimed = await this.repository.update(key, state.identity.generation, state.version, old => ({
      ...old, pending: { id, stopLoss: checked.stopLoss, takeProfit: checked.takeProfit,
        createdAt: this.clock(), phase: 'SUBMITTING' }, lastReason: 'AMENDMENT_CLAIMED',
      dueAt: this.clock() + this.policy.retryReadAfterMs,
    }));
    if (!claimed) return 'RETAINED';
    // Re-read after the durable claim. A crash from here leaves an uncertain claim.
    try {
      const latest = await this.port.read(state.identity);
      if (latest.kind !== 'OPEN' || !this.matches(claimed, latest) || !this.sameProtectionIds(claimed, latest) ||
          !equal(latest.stopLoss, s.stopLoss) || !equal(latest.takeProfit, s.takeProfit) ||
          !equal(latest.entry, s.entry) || latest.slTriggerBy !== s.slTriggerBy ||
          latest.tpTriggerBy !== s.tpTriggerBy || !await this.port.writesPermitted(state.identity)) {
        await this.quarantine(claimed, 'POST_CLAIM_STATE_UNCERTAIN'); return 'UNCERTAIN';
      }
      const latestCosts = costsFor(latest, checked.stopLoss, checked.takeProfit);
      const rechecked = validateRiskProtection({
        mode: 'ADAPTIVE', side: state.identity.side, entry: latest.entry, quantity: latest.quantity,
        tickSize: latest.tickSize, stopLoss: checked.stopLoss, takeProfit: checked.takeProfit,
        stopTriggerPrice: latest.stopTriggerPrice, targetTriggerPrice: latest.targetTriggerPrice,
        triggerHeadroom: latest.triggerHeadroom, estimatedStopCostsUsdt: latestCosts.stop,
        estimatedTargetCostsUsdt: latestCosts.target, realizedLossUsdt: latest.realizedLoss,
        configuredMaxRiskUsdt: latest.configuredMaxRisk, costRates: latest.costRates, paidFees: latest.paidFees, confirmedStopLoss: latest.stopLoss,
        approvedRiskUsdt: state.identity.approvedRiskUsdt,
      });
      if (!rechecked.ok || !equal(rechecked.stopLoss, checked.stopLoss) ||
          !equal(rechecked.takeProfit, checked.takeProfit)) {
        await this.quarantine(claimed, 'POST_CLAIM_RISK_UNCERTAIN'); return 'UNCERTAIN';
      }
      await this.port.setFull({ identity: state.identity, stopLoss: checked.stopLoss,
        takeProfit: checked.takeProfit, slTriggerBy: latest.slTriggerBy, tpTriggerBy: latest.tpTriggerBy,
        before: { stopLoss: latest.stopLoss, takeProfit: latest.takeProfit, quantity: latest.quantity,
          entry: latest.entry, realizedLoss: latest.realizedLoss } });
      await this.repository.update(key, state.identity.generation, claimed.version, old => ({
        ...old, pending: old.pending ? { ...old.pending, phase: 'AWAITING_READBACK' } : undefined,
        lastReason: 'AMENDMENT_ACKNOWLEDGED',
      }));
      await this.reconcile(key);
      return 'SUBMITTED';
    } catch {
      await this.repository.update(key, state.identity.generation, claimed.version, old => ({
        ...old, status: 'QUARANTINED', pending: old.pending ? { ...old.pending, phase: 'UNCERTAIN' } : undefined,
        lastReason: 'AMENDMENT_OUTCOME_UNKNOWN',
      }));
      return 'UNCERTAIN';
    }
  }
}
