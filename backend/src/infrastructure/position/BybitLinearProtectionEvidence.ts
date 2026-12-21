import BigNumber from 'bignumber.js';
import { remainingProtectionCosts } from '../../engine/regime/AdaptiveRiskMath';
import type { RiskGeneration } from './AdaptiveProtectionRepository';
import type { BybitProtectionEvidence, OwnershipEvidence, RiskQuoteContext } from './BybitProtectionPort';
import type { BybitLinearRiskReader } from './BybitLinearRiskData';
import { BybitLinearRiskCosts } from './BybitLinearRiskData';
import { hasVerifiedOwnership, verifyLinearRiskLedger, type ExclusiveSlotLease, type LinearRiskLedger } from './LinearRiskLedger';

type Trigger = 'LastPrice' | 'MarkPrice' | 'IndexPrice';
export interface BybitLinearEvidenceReader extends BybitLinearRiskReader {
  fetchLinearRiskLedger(symbol: string, fromMs: number, throughMs: number): Promise<LinearRiskLedger | null>;
  fetchLinearProtectionSlots(symbol: string): Promise<Array<{
    symbol: string; positionIdx: number; side: string; size: string; avgPrice: string;
    markPrice: string; stopLoss: string; takeProfit: string; updatedTime: string;
  }>>;
  fetchLinearRiskProtectionTriggers(symbol: string, positionIdx: number, side: 'BUY' | 'SELL',
    stopLoss: string, takeProfit: string): Promise<{ slTriggerBy: 'LastPrice'; tpTriggerBy: 'LastPrice';
      protectionOrderIds?: readonly string[] } | null>;
  inspectLinearRiskOpenOrders?(symbol: string, positionIdx: number, allowedIds: readonly string[]):
    Promise<'CLEAR' | 'FOREIGN' | 'UNKNOWN'>;
}
/**
 * Must hold the slot exclusively through the exchange write and its readback.
 * A local position index or a matching size cannot establish this authority.
 */
export interface ExclusiveSlotAuthority {
  inspect(identity: RiskGeneration): Promise<ExclusiveSlotLease | null>;
  tradingHalted(): Promise<boolean>;
}

/** Evidence adapter for a separately configured, exclusively owned linear slot. */
export class BybitLinearProtectionEvidence implements BybitProtectionEvidence {
  constructor(private readonly reader: BybitLinearEvidenceReader, private readonly authority: ExclusiveSlotAuthority,
    private readonly costs: BybitLinearRiskCosts, private readonly maxAgeMs: number, private readonly clock: () => number,
    private readonly maxQuoteAgeMs: number = maxAgeMs) {
    if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) throw new Error('Invalid evidence age');
  }
  private fresh(time: number): boolean {
    const age = this.clock() - time;
    return Number.isFinite(age) && age >= 0 && age <= this.maxAgeMs;
  }
  async ownership(id: RiskGeneration): Promise<OwnershipEvidence> {
    try {
      const lease = await this.authority.inspect(id);
      if (!lease || !hasVerifiedOwnership(lease) || !this.fresh(lease.observedAt) || lease.account !== id.account ||
          lease.key !== id.key || lease.symbol !== id.symbol || lease.positionIdx !== id.positionIdx ||
          lease.generation !== id.generation || lease.openingOrderId !== id.openingOrderId) return { kind: 'UNKNOWN' };
      const through = this.clock();
      const [ledger, slots] = await Promise.all([
        this.reader.fetchLinearRiskLedger(id.symbol, lease.fromMs, through), this.reader.fetchLinearProtectionSlots(id.symbol),
      ]);
      const proof = verifyLinearRiskLedger(id, lease, ledger, this.clock(), this.maxAgeMs);
      if (proof.kind === 'UNKNOWN' && ['FOREIGN_OR_UNFINISHED_OPEN', 'FOREIGN_REDUCTION', 'INVALID_REDUCTION_SIDE',
        'GENERATION_AMBIGUOUS', 'INVALID_EXECUTION'].includes(proof.reason)) return { kind: 'UNKNOWN', reason: 'INTERFERENCE' };
      const raw = id.symbol.toUpperCase().replace('/', '');
      const matching = slots.filter(s => s.symbol === raw && s.positionIdx === id.positionIdx);
      if (proof.kind === 'FLAT' && matching.length <= 1 &&
          matching.every(slot => new BigNumber(slot.size).isFinite() && new BigNumber(slot.size).isZero())) {
        return { kind: 'FLAT', account: id.account, generation: id.generation,
          closureEvidence: proof.closureEvidence, observedAt: through };
      }
      if (proof.kind !== 'OWNED' || matching.length !== 1) return { kind: 'UNKNOWN' };
      const slot = matching[0];
      if (slot.side !== (id.side === 'BUY' ? 'Buy' : 'Sell') ||
          !new BigNumber(slot.size).eq(proof.quantity) || !new BigNumber(slot.avgPrice).eq(proof.entry)) return { kind: 'UNKNOWN' };
      const triggers = await this.reader.fetchLinearRiskProtectionTriggers(id.symbol, id.positionIdx, id.side,
        slot.stopLoss, slot.takeProfit);
      if (!triggers || (lease.ownershipMode === 'VERIFIED_GENERATION' &&
          (!triggers.protectionOrderIds || triggers.protectionOrderIds.length !== 2 ||
           new Set(triggers.protectionOrderIds).size !== 2 || triggers.protectionOrderIds.some(id => !id))) ||
          !this.fresh(through) || !this.fresh(lease.observedAt)) return { kind: 'UNKNOWN' };
      if (lease.ownershipMode === 'VERIFIED_GENERATION') {
        if (!this.reader.inspectLinearRiskOpenOrders || !triggers.protectionOrderIds) return { kind: 'UNKNOWN' };
        const orders = await this.reader.inspectLinearRiskOpenOrders(id.symbol, id.positionIdx, triggers.protectionOrderIds);
        if (orders !== 'CLEAR') return orders === 'FOREIGN' ? { kind: 'UNKNOWN', reason: 'INTERFERENCE' } : { kind: 'UNKNOWN' };
      }
      return { kind: 'OWNED', account: id.account, generation: id.generation, openingOrderId: id.openingOrderId,
        openingExecutionId: id.openingExecutionId, exclusive: lease.exclusive, ownershipMode: lease.ownershipMode,
        observedAt: Math.min(through, lease.observedAt),
        ...triggers, quantity: proof.quantity, entry: proof.entry, realizedLoss: proof.realizedLoss,
        paidFees: proof.paidFees, stopLoss: slot.stopLoss, takeProfit: slot.takeProfit, reductions: proof.reductions };
    } catch { return { kind: 'UNKNOWN' }; }
  }
  async quoteAndCosts(id: RiskGeneration, sl: Trigger, tp: Trigger,
    proof: Extract<OwnershipEvidence, { kind: 'OWNED' }>,
    levels: { stopLoss: string; takeProfit: string }): Promise<RiskQuoteContext | null> {
    if (sl !== 'LastPrice' || tp !== 'LastPrice' || !this.fresh(proof.observedAt) ||
        proof.account !== id.account || proof.generation !== id.generation) return null;
    try {
      const [quote, instrument] = await Promise.all([
        this.reader.fetchRiskLastQuote(id.symbol), this.costs.instrument(id.symbol),
      ]);
      const quoteFresh = (time: number) => this.fresh(time) && this.clock() - time <= this.maxQuoteAgeMs;
      if (!quote || !instrument || !quoteFresh(quote.quoteTime) || !quoteFresh(quote.receivedAt) ||
          quote.quoteTime > quote.receivedAt) return null;
      const cost = await this.costs.estimate({ symbol: id.symbol, side: id.side, entry: Number(proof.entry),
        quantity: Number(proof.quantity), bid: quote.bid, ask: quote.ask, last: quote.last });
      if (!cost?.costRates) return null;
      const calc = (level: string) => remainingProtectionCosts(Number(proof.entry), Number(proof.quantity),
        Number(level), cost.costRates, Number(proof.paidFees));
      const stopCosts = calc(levels.stopLoss), targetCosts = calc(levels.takeProfit);
      if (![stopCosts, targetCosts].every(n => Number.isFinite(n) && n >= 0)) return null;
      return { observedAt: Math.min(quote.quoteTime, quote.receivedAt, proof.observedAt),
        stopTriggerPrice: String(quote.last), targetTriggerPrice: String(quote.last), tickSize: String(instrument.tickSize),
        triggerHeadroom: String(cost.triggerHeadroom), stopCosts: String(stopCosts), targetCosts: String(targetCosts),
        realizedLoss: proof.realizedLoss, paidFees: proof.paidFees, costRates: cost.costRates,
        configuredMaxRisk: cost.configuredMaxRisk === null ? null : String(cost.configuredMaxRisk) };
    } catch { return null; }
  }
  async mayWrite(id: RiskGeneration): Promise<boolean> {
    try {
      if (await this.authority.tradingHalted()) return false;
      const lease = await this.authority.inspect(id);
      if (lease?.ownershipMode === 'VERIFIED_GENERATION' &&
          (!id.protectionOrderIds || id.protectionOrderIds.length !== 2)) return false;
      return Boolean(lease && hasVerifiedOwnership(lease) && lease.writesPermitted && this.fresh(lease.observedAt) &&
        lease.account === id.account && lease.key === id.key && lease.symbol === id.symbol &&
        lease.positionIdx === id.positionIdx && lease.generation === id.generation &&
        lease.openingOrderId === id.openingOrderId);
    } catch { return false; }
  }
}
