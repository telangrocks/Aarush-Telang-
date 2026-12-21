import BigNumber from 'bignumber.js';
import { hasVerifiedOwnership } from './LinearRiskLedger';
import { remainingProtectionCosts } from '../../engine/regime/AdaptiveRiskMath';
import { checkRiskFill, type ApprovedRiskEnvelope } from '../../engine/regime/RiskFillReconciliation';
import type { RiskDecision } from '../../engine/regime/RiskProtectionDecisions';
import { AdaptiveProtectionRepository, type RiskGeneration, type RiskStorage } from './AdaptiveProtectionRepository';
import { AdaptiveProtectionCoordinator, type FullProtectionRequest } from './AdaptiveProtectionCoordinator';
import { AdaptiveRiskMonitor, nextRiskOpportunity, RISK_MONITOR_OPPORTUNITY_MS, type MonitorLimits } from './AdaptiveRiskMonitor';
import { AdaptiveRiskService, type InitialRiskRequest, type RiskCalculationConfiguration } from './AdaptiveRiskService';
import { BybitProtectionPort } from './BybitProtectionPort';
import { BybitLinearProtectionEvidence, type BybitLinearEvidenceReader, type ExclusiveSlotAuthority } from './BybitLinearProtectionEvidence';
import { BybitLinearRiskCosts, createLinearRiskMarketSource, type LinearRiskDataPolicy } from './BybitLinearRiskData';

export interface LinearRiskRuntimeReader extends BybitLinearEvidenceReader {
  setFullProtection(request: FullProtectionRequest): Promise<void>;
}
export interface LinearRiskRuntimeConfig {
  readonly environment: string;
  readonly data: LinearRiskDataPolicy;
  readonly calculation: RiskCalculationConfiguration;
  readonly monitor: MonitorLimits;
  readonly maxSnapshotAgeMs: number;
}
export interface StoredApproval {
  readonly intentId: string;
  readonly strategyId: string;
  readonly request: InitialRiskRequest;
  readonly envelope: ApprovedRiskEnvelope;
  readonly policyVersion: string;
  readonly configKey: string;
  readonly decision: RiskDecision;
  readonly status: 'APPROVED' | 'ENROLLED' | 'QUARANTINED';
  readonly reason?: string;
}

/**
 * Composable linear-risk lifecycle. The caller supplies explicit product
 * configuration, existing order approvals, an enforced exclusive-slot authority
 * and an alarm scheduler. This class never submits entries or closes positions.
 */
export class LinearAdaptiveRiskRuntime {
  private readonly repository: AdaptiveProtectionRepository;
  private readonly port: BybitProtectionPort;
  private readonly service: AdaptiveRiskService;
  private readonly monitor: AdaptiveRiskMonitor;
  constructor(private readonly storage: RiskStorage, reader: LinearRiskRuntimeReader, authority: ExclusiveSlotAuthority,
    private readonly config: LinearRiskRuntimeConfig, private readonly clock: () => number, newId: () => string) {
    if (config.data.product !== 'linear') throw new Error('Explicit linear configuration required');
    const costs = new BybitLinearRiskCosts(reader, config.data, clock);
    const source = createLinearRiskMarketSource(reader, config.environment, config.data, clock);
    const evidence = new BybitLinearProtectionEvidence(reader, authority, costs, config.maxSnapshotAgeMs, clock,
      config.calculation.maxQuoteAgeMs);
    this.port = new BybitProtectionPort(reader, evidence, config.maxSnapshotAgeMs, clock);
    this.repository = new AdaptiveProtectionRepository(storage);
    this.service = new AdaptiveRiskService(config.calculation, source, this.port, clock);
    const coordinator = new AdaptiveProtectionCoordinator(this.repository, this.port, {
      maxSnapshotAgeMs: config.maxSnapshotAgeMs, retryReadAfterMs: RISK_MONITOR_OPPORTUNITY_MS,
    }, clock, newId);
    this.monitor = new AdaptiveRiskMonitor(this.repository, coordinator, this.service, config.monitor, clock);
  }
  private key(intentId: string): string { return 'linear-risk-approval:v1:' + encodeURIComponent(intentId); }

  async initialLevels(request: InitialRiskRequest): Promise<RiskDecision | null> {
    if (request.stopAnchors !== undefined || request.targetCandidates !== undefined) return null;
    return this.service.initialLevels(request);
  }

  async approval(intentId: string): Promise<StoredApproval | undefined> {
    return this.storage.transaction(tx => tx.get<StoredApproval>(this.key(intentId)));
  }

  /** Levels are calculated after a strategy signal. Existing sizing and gates remain authoritative. */
  async initial(request: InitialRiskRequest): Promise<RiskDecision | null> {
    if (request.stopAnchors !== undefined || request.targetCandidates !== undefined) return null;
    return this.service.initial(request);
  }

  /**
   * Record the exact levels and quantity already accepted by the existing gates.
   * Only an existing, enforceable LIMIT price is supported. No order is placed.
   */
  async recordApprovedLimit(input: { intentId: string; strategyId: string; orderType: 'LIMIT' | 'MARKET';
    request: InitialRiskRequest; decision: RiskDecision }): Promise<ApprovedRiskEnvelope | null> {
    const { intentId, strategyId } = input;
    const request = { ...input.request };
    const decision = { ...input.decision, costRates: input.decision.costRates ? { ...input.decision.costRates } : undefined };
    if (!intentId || !strategyId || request.stopAnchors !== undefined || request.targetCandidates !== undefined ||
        input.orderType !== 'LIMIT' || !decision.costRates ||
        decision.policyVersion !== this.config.calculation.decision.version || decision.side !== request.side ||
        !new BigNumber(decision.entry).eq(request.entry) || !new BigNumber(decision.quantity).eq(request.quantity) ||
        decision.marketKey !== ['bybit', this.config.environment, 'linear', request.symbol, request.timeframe].join(':') ||
        ![request.entry, request.quantity, Number(decision.stopLoss), Number(decision.takeProfit),
          Number(decision.estimatedRiskUsdt)].every(n => Number.isFinite(n) && n > 0) ||
        (request.side === 'BUY'
          ? !(Number(decision.stopLoss) < request.entry && request.entry < Number(decision.takeProfit))
          : !(Number(decision.takeProfit) < request.entry && request.entry < Number(decision.stopLoss)))) return null;
    // Recompute before persisting so a caller cannot enlarge the approved envelope.
    const verified = await this.service.initial(request);
    if (!verified || verified.stopLoss !== decision.stopLoss || verified.takeProfit !== decision.takeProfit ||
        verified.estimatedRiskUsdt !== decision.estimatedRiskUsdt ||
        verified.configuredMaxRiskUsdt !== decision.configuredMaxRiskUsdt ||
        JSON.stringify(verified.costRates) !== JSON.stringify(decision.costRates)) return null;
    const envelope: ApprovedRiskEnvelope = { side: request.side, entryBound: String(request.entry),
      quantity: String(request.quantity), stopLoss: verified.stopLoss, takeProfit: verified.takeProfit,
      approvedRiskUsdt: verified.estimatedRiskUsdt,
      configuredMaxRisk: verified.configuredMaxRiskUsdt === null ? null : String(verified.configuredMaxRiskUsdt) };
    const cap = envelope.configuredMaxRisk === null ? null : new BigNumber(envelope.configuredMaxRisk);
    if (cap && (!cap.isFinite() || !cap.gt(0) || new BigNumber(envelope.approvedRiskUsdt).gt(cap))) return null;
    const record: StoredApproval = { intentId, strategyId, request, envelope, decision: verified,
      policyVersion: verified.policyVersion, configKey: JSON.stringify(this.config), status: 'APPROVED' };
    const saved = await this.storage.transaction(async tx => {
      const key = this.key(intentId);
      if (await tx.get(key)) return false;
      await tx.put(key, record);
      return true;
    });
    return saved ? envelope : null;
  }

  /** Check the exact existing order and levels immediately before dispatch. */
  async validateDispatch(input: { intentId: string; strategyId: string; symbol: string; timeframe: string;
    side: 'BUY' | 'SELL'; orderType: 'LIMIT' | 'MARKET'; price: string;
    quantity: string; stopLoss: string; takeProfit: string }): Promise<boolean> {
    if (input.orderType !== 'LIMIT') return false;
    const stored = await this.storage.transaction(tx => tx.get<StoredApproval>(this.key(input.intentId)));
    if (!stored || stored.status !== 'APPROVED' || stored.configKey !== JSON.stringify(this.config) || input.strategyId !== stored.strategyId ||
        input.symbol !== stored.request.symbol || input.timeframe !== stored.request.timeframe ||
        input.side !== stored.request.side || !new BigNumber(input.price).eq(stored.envelope.entryBound) ||
        !new BigNumber(input.quantity).eq(stored.envelope.quantity) ||
        !new BigNumber(input.stopLoss).eq(stored.envelope.stopLoss) ||
        !new BigNumber(input.takeProfit).eq(stored.envelope.takeProfit)) return false;
    return this.service.validateApproved(stored.request, stored.envelope);
  }

  /** Enroll only a terminal, exchange-verified fill with the original stored envelope. */
  async enroll(input: { intentId: string; identity: RiskGeneration; filledQuantity: string;
    averageFillPrice: string; pendingQuantity: string; retryUnverified?: boolean }): Promise<'ENROLLED' | 'PENDING' | 'QUARANTINED'> {
    const approval = await this.storage.transaction(tx => tx.get<StoredApproval>(this.key(input.intentId)));
    const retryable = (a: StoredApproval | undefined) => !!a && input.retryUnverified === true &&
      a.status === 'QUARANTINED' && a.reason === 'FILL_OR_OWNERSHIP_UNVERIFIED';
    if (!approval || (approval.status !== 'APPROVED' && !retryable(approval))) return 'QUARANTINED';
    const { identity } = input, env = approval.envelope;
    const quarantine = async (reason: string): Promise<'QUARANTINED'> => {
      await this.storage.transaction(async tx => {
        const old = await tx.get<StoredApproval>(this.key(input.intentId));
        if (old?.status === 'APPROVED') await tx.put(this.key(input.intentId), { ...old, status: 'QUARANTINED', reason });
      });
      return 'QUARANTINED';
    };
    if (identity.openingClientOrderId !== input.intentId || identity.strategyId !== approval.strategyId || identity.side !== env.side ||
        identity.symbol !== approval.request.symbol || identity.timeframe !== approval.request.timeframe ||
        identity.policyVersion !== approval.policyVersion ||
        !new BigNumber(identity.approvedQuantity).eq(env.quantity) ||
        !new BigNumber(identity.approvedRiskUsdt).eq(env.approvedRiskUsdt)) return quarantine('APPROVAL_IDENTITY_MISMATCH');
    const pending = new BigNumber(input.pendingQuantity);
    if (!pending.isFinite() || pending.lt(0)) return quarantine('INVALID_PENDING_QUANTITY');
    if (pending.gt(0)) return 'PENDING';
    const snapshot = await this.port.read(identity).catch(() => null);
    if (!snapshot || snapshot.kind !== 'OPEN' || !hasVerifiedOwnership(snapshot) || !snapshot.identityVerified ||
        snapshot.generation !== identity.generation || !snapshot.costRates || snapshot.paidFees === undefined ||
        !new BigNumber(snapshot.quantity).eq(input.filledQuantity) ||
        !new BigNumber(snapshot.entry).eq(input.averageFillPrice)) return quarantine('FILL_OR_OWNERSHIP_UNVERIFIED');
    const totalCosts = remainingProtectionCosts(Number(snapshot.entry), Number(snapshot.quantity),
      Number(snapshot.stopLoss), snapshot.costRates, Number(snapshot.paidFees));
    const checked = checkRiskFill(env, { filledQuantity: input.filledQuantity, pendingQuantity: '0',
      averageFillPrice: input.averageFillPrice, confirmedStopLoss: snapshot.stopLoss,
      confirmedTakeProfit: snapshot.takeProfit, totalCosts: String(totalCosts), realizedLoss: snapshot.realizedLoss,
      protectionVerified: true });
    if (checked.kind !== 'WITHIN_ENVELOPE') return quarantine(checked.reason);
    const registeredIdentity = snapshot.ownershipMode === 'VERIFIED_GENERATION'
      ? { ...identity, protectionOrderIds: snapshot.protectionOrderIds } : identity;
    const state = { identity: registeredIdentity, version: 1, confirmedStop: snapshot.stopLoss, confirmedTarget: snapshot.takeProfit,
      remainingQuantity: snapshot.quantity, entryPrice: snapshot.entry, realizedLossUsdt: snapshot.realizedLoss,
      reductionEvidence: snapshot.reductions?.map(row => row.id).sort().join(',') || undefined,
      dueAt: nextRiskOpportunity(this.clock()), status: 'MONITORING' as const };
    if (!await this.repository.create(state)) return quarantine('SLOT_ALREADY_RESERVED');
    await this.storage.transaction(async tx => {
      const old = await tx.get<StoredApproval>(this.key(input.intentId));
      if (old && (old.status === 'APPROVED' || retryable(old))) await tx.put(this.key(input.intentId), { ...old, status: 'ENROLLED' });
    });
    return 'ENROLLED';
  }

  /** Invoke from the existing alarm only after product and ownership approval. */
  async opportunity(halted: boolean) {
    const result = await this.monitor.run(halted);
    return { ...result, nextOpportunityAt: nextRiskOpportunity(this.clock()),
      continuationDelayMs: RISK_MONITOR_OPPORTUNITY_MS, timing: this.monitor.timing() };
  }
}
