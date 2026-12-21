import BigNumber from 'bignumber.js';
import { MarketRegimeEngine } from '../../engine/regime/MarketRegimeEngine';
import type { DecisionMarket, DecisionPosition, RiskDecision, RiskDecisionPolicy } from '../../engine/regime/RiskProtectionDecisions';
import type { NormalizedCandle } from '../../engine/market-data/MarketSnapshot';
import { validateRiskProtection, type ProtectionCostRates, type RiskSide } from '../../engine/regime/AdaptiveRiskMath';
import type { ProtectionPort } from './AdaptiveProtectionCoordinator';
import type { RiskGenerationState } from './AdaptiveProtectionRepository';
import type { AdaptiveEvaluationPort } from './AdaptiveRiskMonitor';
import { hasVerifiedOwnership } from './LinearRiskLedger';

export type TriggerSource = 'LastPrice' | 'MarkPrice' | 'IndexPrice';
export interface RiskCalculationConfiguration {
  readonly decision: RiskDecisionPolicy;
  readonly maxQuoteAgeMs: number;
}
export interface RiskMarketRead {
  readonly marketKey: string;
  readonly symbol: string;
  readonly timeframe: string;
  readonly intervalMs: number;
  readonly candles: readonly NormalizedCandle[];
  /** Exchange observation times, never local receipt time substituted for source time. */
  readonly quoteTime: number;
  readonly receivedAt: number;
  readonly tickSize: number;
  readonly spread: number;
  readonly triggerHeadroom: number;
  readonly slTriggerBy: TriggerSource;
  readonly tpTriggerBy: TriggerSource;
  readonly stopTriggerPrice: number;
  readonly targetTriggerPrice: number;
  readonly stopCosts: number;
  readonly targetCosts: number;
  readonly configuredMaxRisk: number | null;
  readonly costRates?: ProtectionCostRates;
  /** Available market-derived targets, when supplied by the data source. */
  readonly targetCandidates?: readonly number[];
}
export interface RiskMarketSource {
  /** Must provide complete, source-timestamped data and costs for this quantity. */
  read(input: { symbol: string; timeframe: string; side: RiskSide; entry: number; quantity: number;
    slTriggerBy: TriggerSource; tpTriggerBy: TriggerSource }): Promise<RiskMarketRead | null>;
}
export interface InitialRiskRequest {
  readonly symbol: string;
  readonly timeframe: string;
  readonly side: RiskSide;
  readonly entry: number;
  readonly quantity: number;
  readonly slTriggerBy: TriggerSource;
  readonly tpTriggerBy: TriggerSource;
  readonly stopAnchors?: readonly number[];
  readonly targetCandidates?: readonly number[];
}

/** Supplies market and protection inputs without qualifying strategy signals. */
export class AdaptiveRiskService implements AdaptiveEvaluationPort {
  constructor(private readonly config: RiskCalculationConfiguration,
    private readonly marketSource: RiskMarketSource, private readonly protection: ProtectionPort,
    private readonly clock: () => number) {}

  private async inputs(request: InitialRiskRequest, realizedLoss: number, adaptive = false):
    Promise<{ market: DecisionMarket; position: DecisionPosition } | null> {
    if (!Number.isFinite(this.config.maxQuoteAgeMs) || this.config.maxQuoteAgeMs <= 0 ||
        !Number.isFinite(request.entry) || request.entry <= 0 ||
        !Number.isFinite(request.quantity) || request.quantity <= 0) return null;
    let read: RiskMarketRead | null;
    try {
      read = await this.marketSource.read({ symbol: request.symbol, timeframe: request.timeframe, side: request.side,
        entry: request.entry, quantity: request.quantity, slTriggerBy: request.slTriggerBy, tpTriggerBy: request.tpTriggerBy });
    } catch { return null; }
    const now = this.clock();
    if (!read || read.symbol !== request.symbol || read.timeframe !== request.timeframe ||
        read.slTriggerBy !== request.slTriggerBy || read.tpTriggerBy !== request.tpTriggerBy ||
        ![read.quoteTime, read.receivedAt].every(t => Number.isFinite(t) && t <= now && now - t <= this.config!.maxQuoteAgeMs) ||
        read.quoteTime > read.receivedAt) return null;
    const result = MarketRegimeEngine.evaluateRiskMarket({ marketKey: read.marketKey, intervalMs: read.intervalMs,
      asOfMs: now, pivotRadius: this.config.decision.pivotRadius, candles: read.candles });
    if (!result.ok) return null;
    const closed = read.candles.filter(c => (c.openTime ?? c.timestamp ?? Infinity) + read!.intervalMs <= now);
    const levels = MarketRegimeEngine.deriveRiskLevelCandidates(closed, result.evidence, request.side, request.entry, read.targetTriggerPrice, adaptive);
    return {
      market: { evidence: result.evidence, candles: closed, tickSize: read.tickSize, spread: read.spread,
        triggerHeadroom: read.triggerHeadroom, stopTriggerPrice: read.stopTriggerPrice,
        targetTriggerPrice: read.targetTriggerPrice, stopAnchors: request.stopAnchors ?? levels.stopAnchors,
        targetCandidates: request.targetCandidates ?? read.targetCandidates ?? levels.targetCandidates },
      position: { side: request.side, entry: request.entry, quantity: request.quantity, stopCosts: read.stopCosts,
        targetCosts: read.targetCosts, realizedLoss, configuredMaxRisk: read.configuredMaxRisk, costRates: read.costRates },
    };
  }
  async initial(request: InitialRiskRequest): Promise<RiskDecision | null> {
    const input = await this.inputs(request, 0);
    if (!input) return null;
    const decision = MarketRegimeEngine.evaluateInitialProtection(input.market, this.config.decision, input.position);
    return decision.kind === 'PROPOSE' ? decision.decision : null;
  }
  /** Derive levels before the existing quantity and monetary-cap checks. */
  async initialLevels(request: InitialRiskRequest): Promise<RiskDecision | null> {
    const input = await this.inputs(request, 0);
    if (!input) return null;
    const result = MarketRegimeEngine.evaluateInitialProtection(input.market, this.config.decision,
      { ...input.position, configuredMaxRisk: null });
    return result.kind === 'PROPOSE' ? result.decision : null;
  }
  /** Revalidate the stored levels without selecting different levels or increasing risk. */
  async validateApproved(request: InitialRiskRequest, envelope: {
    stopLoss: string; takeProfit: string; approvedRiskUsdt: string; configuredMaxRisk: string | null;
  }): Promise<boolean> {
    const input = await this.inputs(request, 0);
    if (!input || !input.position.costRates ||
        (request.side === 'BUY' ? Number(envelope.stopLoss) >= request.entry : Number(envelope.stopLoss) <= request.entry)) return false;
    const { market: m, position: p } = input;
    const checked = validateRiskProtection({
      mode: 'ADAPTIVE', side: request.side, entry: request.entry, quantity: request.quantity,
      tickSize: m.tickSize, stopLoss: envelope.stopLoss, takeProfit: envelope.takeProfit,
      stopTriggerPrice: m.stopTriggerPrice, targetTriggerPrice: m.targetTriggerPrice, triggerHeadroom: m.triggerHeadroom,
      estimatedStopCostsUsdt: p.stopCosts, estimatedTargetCostsUsdt: p.targetCosts,
      realizedLossUsdt: 0, configuredMaxRiskUsdt: p.configuredMaxRisk, confirmedStopLoss: envelope.stopLoss,
      approvedRiskUsdt: envelope.approvedRiskUsdt, costRates: p.costRates,
    });
    return checked.ok && checked.stopLoss === envelope.stopLoss && checked.takeProfit === envelope.takeProfit &&
      (envelope.configuredMaxRisk === null ||
        new BigNumber(checked.estimatedRiskUsdt).lte(envelope.configuredMaxRisk));
  }

  async evaluate(state: RiskGenerationState): Promise<RiskDecision | null> {
    if (state.status !== 'MONITORING' || state.pending ||
        state.identity.policyVersion !== this.config.decision.version) return null;
    const timeframe = state.identity.timeframe;
    if (!timeframe) return null;
    let snapshot;
    try { snapshot = await this.protection.read(state.identity); } catch { return null; }
    if (snapshot.kind !== 'OPEN' || !snapshot.identityVerified || !hasVerifiedOwnership(snapshot) ||
        snapshot.generation !== state.identity.generation ||
        Number(snapshot.quantity) !== Number(state.remainingQuantity) || Number(snapshot.entry) !== Number(state.entryPrice) ||
        Number(snapshot.stopLoss) !== Number(state.confirmedStop) ||
        Number(snapshot.takeProfit) !== Number(state.confirmedTarget) ||
        Number(snapshot.realizedLoss) !== Number(state.realizedLossUsdt)) return null;
    const age = this.clock() - snapshot.observedAt;
    if (age < 0 || age > this.config.maxQuoteAgeMs) return null;
    const input = await this.inputs({ symbol: state.identity.symbol, timeframe, side: state.identity.side,
      entry: Number(state.entryPrice), quantity: Number(state.remainingQuantity),
      slTriggerBy: snapshot.slTriggerBy, tpTriggerBy: snapshot.tpTriggerBy }, Number(state.realizedLossUsdt), true);
    if (!input) return null;
    const decision = MarketRegimeEngine.evaluateAdaptiveProtection(input.market, this.config.decision, { ...input.position,
      paidFees: snapshot.paidFees === undefined ? undefined : Number(snapshot.paidFees) }, {
      stopLoss: Number(state.confirmedStop), takeProfit: Number(state.confirmedTarget),
      approvedRisk: Number(state.identity.approvedRiskUsdt),
    });
    return decision.kind === 'PROPOSE' ? decision.decision : null;
  }
}
