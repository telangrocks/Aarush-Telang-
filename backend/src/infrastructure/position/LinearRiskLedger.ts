import BigNumber from 'bignumber.js';
import type { RiskGeneration } from './AdaptiveProtectionRepository';

export interface LinearRiskExecution {
  readonly id: string;
  readonly orderId: string;
  readonly clientOrderId: string;
  readonly positionIdx: number;
  readonly side: 'BUY' | 'SELL';
  readonly quantity: string;
  readonly price: string;
  readonly fee: string;
  readonly time: number;
  readonly reduceOnly: boolean;
  readonly orderTerminal: boolean;
}
export interface LinearRiskLedger {
  readonly symbol: string;
  readonly fromMs: number;
  readonly throughMs: number;
  readonly executions: readonly LinearRiskExecution[];
}
/** An external authority must enforce the slot lease against every writer. */
export interface ExclusiveSlotLease {
  readonly account: string;
  readonly key: string;
  readonly symbol: string;
  readonly positionIdx: number;
  readonly generation: string;
  readonly openingOrderId: string;
  readonly fromMs: number;
  readonly observedAt: number;
  readonly exclusive: boolean;
  /** Accepted residual race, applicable only to a durably registered bot generation. */
  readonly ownershipMode?: 'VERIFIED_GENERATION';
  readonly writesPermitted: boolean;
}

export function hasVerifiedOwnership(value: { exclusive: boolean; ownershipMode?: 'VERIFIED_GENERATION' }): boolean {
  return value.exclusive || value.ownershipMode === 'VERIFIED_GENERATION';
}
export type LedgerOwnership = { kind: 'OWNED'; quantity: string; entry: string; realizedLoss: string; paidFees: string;
  reductions: readonly { id: string; quantity: string }[] }
  | { kind: 'FLAT'; closureEvidence: string }
  | { kind: 'UNKNOWN'; reason: string };

export function verifyLinearRiskLedger(identity: RiskGeneration, lease: ExclusiveSlotLease | null,
  ledger: LinearRiskLedger | null, now: number, maxAgeMs: number,
  workingOpening?: { orderId: string; clientOrderId: string }): LedgerOwnership {
  const unknown = (reason: string): LedgerOwnership => ({ kind: 'UNKNOWN', reason });
  if (!lease || !ledger || !hasVerifiedOwnership(lease) || lease.account !== identity.account ||
      lease.key !== identity.key || lease.symbol !== identity.symbol || lease.positionIdx !== identity.positionIdx ||
      lease.generation !== identity.generation || lease.openingOrderId !== identity.openingOrderId ||
      !Number.isFinite(now) || !Number.isFinite(maxAgeMs) || maxAgeMs <= 0 ||
      !Number.isSafeInteger(lease.fromMs) || lease.fromMs <= 0 ||
      !Number.isSafeInteger(lease.observedAt) || lease.observedAt > now || now - lease.observedAt > maxAgeMs ||
      ledger.symbol !== identity.symbol || ledger.fromMs > lease.fromMs || ledger.throughMs > now ||
      ledger.throughMs < lease.fromMs || now - ledger.throughMs > maxAgeMs) return unknown('LEASE_OR_LEDGER_UNVERIFIED');
  const rows = ledger.executions.filter(e => e.positionIdx === identity.positionIdx);
  const ids = new Set<string>();
  let opened = new BigNumber(0), closed = new BigNumber(0);
  let value = new BigNumber(0), fees = new BigNumber(0), loss = new BigNumber(0), firstClose = Infinity, lastOpen = 0;
  let hasOpeningExecution = false;
  for (const row of rows) {
    const qty = new BigNumber(row.quantity), price = new BigNumber(row.price), fee = new BigNumber(row.fee);
    if (!row.id || row.id.includes(',') || ids.has(row.id) || !row.orderId || !Number.isSafeInteger(row.time) ||
        row.time < ledger.fromMs || row.time > ledger.throughMs ||
        !qty.isFinite() || !qty.gt(0) || !price.isFinite() || !price.gt(0) ||
        !fee.isFinite() || fee.lt(0) || typeof row.reduceOnly !== 'boolean' ||
        !['BUY', 'SELL'].includes(row.side)) return unknown('INVALID_EXECUTION');
    ids.add(row.id);
    fees = fees.plus(fee);
    if (!row.reduceOnly) {
      if (row.orderId !== identity.openingOrderId || !identity.openingClientOrderId ||
          row.clientOrderId !== identity.openingClientOrderId || row.side !== identity.side ||
          (!row.orderTerminal && (!workingOpening || workingOpening.orderId !== row.orderId ||
            workingOpening.clientOrderId !== row.clientOrderId))) {
        return unknown('FOREIGN_OR_UNFINISHED_OPEN');
      }
      if (row.id === identity.openingExecutionId) hasOpeningExecution = true;
      lastOpen = Math.max(lastOpen, row.time);
      // BigNumber operations return new values.
      opened = opened.plus(qty);
      value = value.plus(qty.multipliedBy(price));
    } else {
      if (lease.ownershipMode === 'VERIFIED_GENERATION' &&
          !identity.protectionOrderIds?.includes(row.orderId)) return unknown('FOREIGN_REDUCTION');
      if (row.side === identity.side) return unknown('INVALID_REDUCTION_SIDE');
      firstClose = Math.min(firstClose, row.time);
      closed = closed.plus(qty);
    }
  }
  const approved = new BigNumber(identity.approvedQuantity);
  if (!hasOpeningExecution || !opened.gt(0) || !approved.isFinite() || !approved.gt(0) ||
      opened.gt(approved) || closed.gt(opened) || lastOpen >= firstClose) return unknown('GENERATION_AMBIGUOUS');
  const entry = value.div(opened);
  for (const row of rows.filter(e => e.reduceOnly)) {
    const difference = identity.side === 'BUY' ? entry.minus(row.price) : new BigNumber(row.price).minus(entry);
    loss = loss.plus(BigNumber.maximum(0, difference).multipliedBy(row.quantity));
  }
  const remaining = opened.minus(closed);
  if (remaining.isZero()) return { kind: 'FLAT', closureEvidence: [...ids].sort().join(',') };
  return { kind: 'OWNED', quantity: remaining.toFixed(), entry: entry.toFixed(),
    realizedLoss: loss.toFixed(), paidFees: fees.toFixed(),
    reductions: rows.filter(e => e.reduceOnly).map(e => ({ id: e.id, quantity: e.quantity })) };
}
