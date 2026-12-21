import BigNumber from 'bignumber.js';
import type { RiskGeneration } from './AdaptiveProtectionRepository';
import type { ExclusiveSlotAuthority } from './BybitLinearProtectionEvidence';
import { verifyLinearRiskLedger, type ExclusiveSlotLease } from './LinearRiskLedger';
import { protectionCosts, remainingProtectionCosts } from '../../engine/regime/AdaptiveRiskMath';
import { checkRiskFill } from '../../engine/regime/RiskFillReconciliation';
import type { LinearRiskRuntimeConfig, LinearRiskRuntimeReader } from './LinearAdaptiveRiskRuntime';
import { LinearAdaptiveRiskRuntime } from './LinearAdaptiveRiskRuntime';
import { durableRiskStorage, AdaptiveProtectionRepository, type RiskStorage } from './AdaptiveProtectionRepository';
import type { Timeframe } from '../../engine/market-data/Timeframe';
import { resolveLinearRiskSlot } from './MultiUserLinearRisk';
import type { RealnetSessionProof } from './BybitRealnetSessionAuthorization';

/**
 * Provisioned explicitly by the operator. The account must be a dedicated
 * bot-only account with no other API or manual writers. Bybit does not offer
 * a conditional position-generation token on trading-stop requests.
 */
export interface ManagedLinearPolicy extends LinearRiskRuntimeConfig {
  readonly userId: string;
  readonly accountFingerprint: string;
  readonly approvalReference: string;
  readonly exclusiveBotAccount?: true;
  readonly ownershipModel?: 'verified-generation-v1';
  readonly slots: readonly { readonly symbol: string; readonly positionIdx: 0 | 1 | 2 }[];
  /** New policies derive slots from exchange position metadata. */
  readonly slotSource?: 'exchange';
  /** Persisted only from an explicitly authorized, account-bound Realnet session. */
  readonly realnetSessionProof?: RealnetSessionProof;
}
export interface LinearOpeningOrder {
  readonly orderId: string;
  readonly clientOrderId: string;
  readonly positionIdx: 0 | 1 | 2;
  readonly side: 'BUY' | 'SELL';
  readonly filled: string;
  readonly averagePrice: string;
  readonly terminal: boolean;
}
export interface ManagedLinearReader extends LinearRiskRuntimeReader {
  fetchLinearRiskOpeningOrder(symbol: string, clientOrderId: string): Promise<LinearOpeningOrder | null>;
  linearRiskSlotVacant(symbol: string, positionIdx: number): Promise<boolean>;
}

export function parseManagedLinearPolicy(raw: string | undefined): ManagedLinearPolicy | null {
  if (!raw) return null;
  const p = JSON.parse(raw) as ManagedLinearPolicy;
  const positive = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n > 0;
  const nonnegative = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  const count = (n: unknown) => positive(n) && Number.isSafeInteger(n);
  const d = p?.calculation?.decision, data = p?.data, monitor = p?.monitor;
  if (!p || typeof p.userId !== 'string' || !p.userId.trim() ||
      typeof p.accountFingerprint !== 'string' || !p.accountFingerprint.trim() ||
      typeof p.approvalReference !== 'string' || !p.approvalReference.trim() ||
      p.exclusiveBotAccount !== true || !['demo', 'realnet'].includes(p.environment) ||
      data?.product !== 'linear' || !nonnegative(data.fallbackRoundTripFeeRate) || !nonnegative(data.slippageRate) ||
      (data.configuredMaxRisk !== null && !positive(data.configuredMaxRisk)) ||
      !nonnegative(data.cacheMs) || !count(data.maxMarkets) || !positive(p.calculation?.maxQuoteAgeMs) ||
      typeof d?.version !== 'string' || !d.version.trim() || !count(d.pivotRadius) ||
      !count(d.noiseHorizonBars) || !positive(d.noiseQuantile) || d.noiseQuantile > 1 ||
      !count(monitor?.pageSize) || !count(monitor?.maxPagesPerRun) ||
      (monitor?.concurrency !== undefined && !count(monitor.concurrency)) || !positive(p.maxSnapshotAgeMs) ||
      !Array.isArray(p.slots) || !p.slots.length ||
      p.slots.some(s => !s || typeof s.symbol !== 'string' || !new RegExp('^[A-Z0-9]+(/)?USDT$').test(s.symbol) ||
        ![0, 1, 2].includes(s.positionIdx)) ||
      new Set(p.slots.map(s => s.symbol.replace('/', '') + ':' + s.positionIdx)).size !== p.slots.length ||
      p.slots.some(s => s.positionIdx === 0 && p.slots.some(t =>
        t.symbol.replace('/', '') === s.symbol.replace('/', '') && t.positionIdx !== 0))) {
    throw new Error('Invalid explicitly provisioned adaptive linear policy');
  }
  return p;
}

export function managedSlot(policy: ManagedLinearPolicy, symbol: string, side: 'BUY' | 'SELL') {
  const raw = symbol.toUpperCase().replace('/', '');
  return policy.slots.find(s => s.symbol.replace('/', '') === raw &&
    (s.positionIdx === 0 || s.positionIdx === (side === 'BUY' ? 1 : 2)));
}

/** The IOC price is rounded towards the safe side of the approved bound. */
export function boundedLinearIoc(side: 'BUY' | 'SELL', approvedBound: number, tickSize: number):
  { price: string; timeInForce: 'IOC' } | null {
  const bound = new BigNumber(approvedBound), tick = new BigNumber(tickSize);
  if (!bound.isFinite() || !bound.gt(0) || !tick.isFinite() || !tick.gt(0)) return null;
  const price = bound.div(tick).integerValue(side === 'BUY' ? BigNumber.ROUND_FLOOR : BigNumber.ROUND_CEIL).times(tick);
  return price.gt(0) ? { price: price.toFixed(), timeInForce: 'IOC' } : null;
}

interface SlotReservation {
  readonly key: string;
  readonly generation: string;
  readonly account: string;
  readonly symbol: string;
  readonly positionIdx: 0 | 1 | 2;
  readonly side: 'BUY' | 'SELL';
  readonly timeframe: Timeframe;
  readonly strategyId: string;
  readonly approvedRiskUsdt: string;
  readonly approvedQuantity: string;
  readonly policyVersion: string;
  readonly fromMs: number;
  readonly policy: ManagedLinearPolicy;
  readonly status: 'RESERVED' | 'OPEN' | 'CLOSED';
  readonly openingOrderId?: string;
  readonly openingExecutionId?: string;
}
const prefix = 'managed-linear-slot:v1:';
const symbolLockKey = (symbol: string) => 'managed-linear-symbol-lock:v1:' + symbol.toUpperCase().replaceAll('/', '').replaceAll('_', '').replaceAll('-', '');

/** Used by the existing dispatch fence even if the policy was later removed. */
export async function managedDispatchAllowed(tx: Pick<DurableObjectTransaction, 'get'>, symbol: string, clientId: string): Promise<boolean> {
  const lock = await tx.get<{ generation: string; closed: boolean }>(symbolLockKey(symbol));
  return !lock || lock.closed || lock.generation === clientId;
}

/** Durable reservations survive restarts and policy removal. */
export async function activeManagedPolicies(storage: DurableObjectStorage): Promise<ManagedLinearPolicy[]> {
  if (typeof storage.list !== 'function') return [];
  let cursor: string | undefined;
  const policies = new Map<string, ManagedLinearPolicy>();
  do {
    const page = await storage.list<SlotReservation>({ prefix, limit: 100, startAfter: cursor });
    for (const [key, row] of page) {
      if (key.startsWith(prefix) && row?.policy && (row.status === 'RESERVED' || row.status === 'OPEN')) {
        policies.set(JSON.stringify(row.policy), row.policy);
      }
    }
    cursor = page.size === 100 ? [...page.keys()].at(-1) : undefined;
  } while (cursor);
  return [...policies.values()];
}
const slotKey = (account: string, symbol: string, idx: number) =>
  prefix + encodeURIComponent(account) + ':' + symbol.toUpperCase().replace('/', '') + ':' + idx;

/** Registered slots are reconciled by the managed lifecycle, including quarantine. */
export async function isActiveManagedLinearSlot(storage: DurableObjectStorage, account: string,
  symbol: string, positionIdx: number): Promise<boolean> {
  const row = await storage.get<SlotReservation>(slotKey(account, symbol, positionIdx));
  return !!row && (row.status === 'RESERVED' || row.status === 'OPEN');
}

/**
 * Durable per-bot slot ownership. The explicit dedicated-account provisioning
 * is essential because the exchange cannot fence an external writer.
 */
export class DurableLinearSlotAuthority implements ExclusiveSlotAuthority {
  constructor(private readonly storage: RiskStorage, private readonly policy: ManagedLinearPolicy,
    private readonly halted: () => boolean, private readonly clock: () => number,
    private readonly verifyAccount: () => Promise<boolean> = async () => policy.slotSource !== 'exchange') {}
  async inspect(id: RiskGeneration): Promise<ExclusiveSlotLease | null> {
    if (!await this.verifyAccount()) return null;
    const row = await this.storage.transaction(tx => tx.get<SlotReservation>(id.key));
    if (!row || row.status !== 'OPEN' || row.account !== this.policy.accountFingerprint ||
        row.generation !== id.generation || row.openingOrderId !== id.openingOrderId ||
        row.openingExecutionId !== id.openingExecutionId ||
        row.symbol !== id.symbol || row.positionIdx !== id.positionIdx) return null;
    if (this.policy.slotSource === 'exchange' && this.policy.ownershipModel !== 'verified-generation-v1') return null;
    return { account: row.account, key: row.key, symbol: row.symbol, positionIdx: row.positionIdx,
      generation: row.generation, openingOrderId: row.openingOrderId, fromMs: row.fromMs,
      observedAt: this.clock(), exclusive: this.policy.slotSource !== 'exchange',
      ...(this.policy.slotSource === 'exchange' ? { ownershipMode: 'VERIFIED_GENERATION' as const } : {}),
      writesPermitted: !this.halted() &&
        JSON.stringify(row.policy) === JSON.stringify(this.policy) };
  }
  async tradingHalted(): Promise<boolean> { return this.halted(); }
}

export class ManagedLinearRiskLifecycle {
  private readonly storage: RiskStorage;
  private readonly repository: AdaptiveProtectionRepository;
  readonly runtime: LinearAdaptiveRiskRuntime;
  constructor(storage: DurableObjectStorage, private readonly reader: ManagedLinearReader,
    readonly policy: ManagedLinearPolicy, halted: () => boolean, private readonly clock = Date.now,
    private readonly verifyAccount: () => Promise<boolean> = async () => policy.slotSource !== 'exchange') {
    this.storage = durableRiskStorage(storage);
    this.repository = new AdaptiveProtectionRepository(this.storage);
    const authority = new DurableLinearSlotAuthority(this.storage, policy, halted, clock, verifyAccount);
    this.runtime = new LinearAdaptiveRiskRuntime(this.storage, reader, authority, policy, clock, () => crypto.randomUUID());
  }

  /** Claim immediately before dispatch, after the existing gates have passed. */
  async reserve(input: { intentId: string; symbol: string; side: 'BUY' | 'SELL'; timeframe: Timeframe;
    strategyId: string; positionIdx: 0 | 1 | 2; approvedRiskUsdt: string; quantity: string }): Promise<boolean> {
    if (this.policy.slotSource === 'exchange' &&
        (this.policy.ownershipModel !== 'verified-generation-v1' || !await this.verifyAccount())) return false;
    const slot = this.policy.slotSource === 'exchange'
      ? resolveLinearRiskSlot(input.symbol, input.side,
          await this.reader.fetchLinearProtectionSlots(input.symbol).catch(() => []))
      : managedSlot(this.policy, input.symbol, input.side);
    if (!slot || slot.positionIdx !== input.positionIdx || !input.intentId ||
        !new BigNumber(input.approvedRiskUsdt).isFinite() || !new BigNumber(input.approvedRiskUsdt).gt(0) ||
        !new BigNumber(input.quantity).isFinite() || !new BigNumber(input.quantity).gt(0)) return false;
    if (!await this.reader.linearRiskSlotVacant(input.symbol, input.positionIdx).catch(() => false)) return false;
    const key = slotKey(this.policy.accountFingerprint, input.symbol, input.positionIdx);
    const row: SlotReservation = { key, generation: input.intentId, account: this.policy.accountFingerprint,
      symbol: input.symbol, positionIdx: input.positionIdx, side: input.side, timeframe: input.timeframe,
      strategyId: input.strategyId, approvedRiskUsdt: input.approvedRiskUsdt, approvedQuantity: input.quantity,
      policyVersion: this.policy.calculation.decision.version, fromMs: this.clock(), policy: this.policy, status: 'RESERVED' };
    return this.storage.transaction(async tx => {
      const old = await tx.get<SlotReservation>(key);
      const lockKey = symbolLockKey(input.symbol);
      const lock = await tx.get<{ generation: string; closed: boolean }>(lockKey);
      if ((lock && !lock.closed) || (old && (old.status !== 'CLOSED' || old.generation === input.intentId))) return false;
      await tx.put(lockKey, { generation: input.intentId, closed: false });
      await tx.put(key, row);
      return true;
    });
  }


  /** Inspect pre-existing positions without adopting them or changing exchange protection. */
  async inspectUnmanagedSlots(): Promise<number> {
    // Exchange-derived policies do not adopt unreserved positions.
    if (this.policy.slotSource === 'exchange') return 0;
    let observed = 0;
    const snapshots = new Map<string, Awaited<ReturnType<ManagedLinearReader['fetchLinearProtectionSlots']>> | null>();
    for (const slot of this.policy.slots) {
      const key = slotKey(this.policy.accountFingerprint, slot.symbol, slot.positionIdx);
      const reservation = await this.storage.transaction(tx => tx.get<SlotReservation>(key));
      if (reservation && reservation.status !== 'CLOSED') continue;
      const symbol = slot.symbol.replace('/', '');
      if (!snapshots.has(symbol)) {
        snapshots.set(symbol, await this.reader.fetchLinearProtectionSlots(slot.symbol).catch(() => null));
      }
      const matching = snapshots.get(symbol)?.filter(p => p.symbol === symbol && p.positionIdx === slot.positionIdx);
      const position = matching?.length === 1 ? matching[0] : null;
      let status: 'FLAT' | 'PROTECTION_PRESENT' | 'PROTECTION_UNVERIFIED' | 'UNKNOWN' = 'UNKNOWN';
      if (position) {
        const size = new BigNumber(position.size);
        if (size.isFinite() && size.isZero()) status = 'FLAT';
        else if (size.isFinite() && size.gt(0) && ['Buy', 'Sell'].includes(position.side)) {
          status = 'PROTECTION_UNVERIFIED';
          if ([position.stopLoss, position.takeProfit].every(v => new BigNumber(v).isFinite() && new BigNumber(v).gt(0))) {
            const triggers = await this.reader.fetchLinearRiskProtectionTriggers(slot.symbol, slot.positionIdx,
              position.side === 'Buy' ? 'BUY' : 'SELL', position.stopLoss, position.takeProfit).catch(() => null);
            if (triggers) status = 'PROTECTION_PRESENT';
          }
        }
      }
      await this.storage.transaction(tx => tx.put('managed-linear-observation:v1:' + key, {
        status, observedAt: this.clock(), account: this.policy.accountFingerprint,
        symbol: slot.symbol, positionIdx: slot.positionIdx,
        // An observation never establishes ownership or an approved risk envelope.
      }));
      observed++;
    }
    return observed;
  }

  /** Reconcile persisted reservations on alarms and after an order response.
   * Unknown outcomes retain the slot. They are never resubmitted.
   */
  async tick(halted: boolean): Promise<{ pending: number; enrolled: number; closed: number; errors: number; continuation: boolean;
    timing: ReturnType<LinearAdaptiveRiskRuntime['opportunity']> extends Promise<infer T>
      ? T extends { timing: infer U } ? U : never : never }> {
    let cursor: string | undefined, pending = 0, enrolled = 0, closed = 0, errors = 0;
    do {
      const page = await this.storage.list<SlotReservation>({ prefix, limit: 100, startAfter: cursor });
      for (const row of page.values()) {
        if (row.account !== this.policy.accountFingerprint || JSON.stringify(row.policy) !== JSON.stringify(this.policy) || row.status === 'CLOSED') continue;
        try {
          if (row.status === 'RESERVED') {
            const order = await this.reader.fetchLinearRiskOpeningOrder(row.symbol, row.generation);
            if (!order || order.clientOrderId !== row.generation ||
                order.positionIdx !== row.positionIdx || order.side !== row.side) { pending++; continue; }
            const filled = new BigNumber(order.filled);
            if (!filled.isFinite() || filled.lt(0) || filled.gt(row.approvedQuantity)) { errors++; continue; }
            if (!order.terminal) {
              pending++;
              // A working entry can still change quantity. Verify its filled portion and
              // reserved remainder read-only; defer paired amendments until terminal.
              if (filled.gt(0) && !await this.verifyWorkingFill(row, order)) errors++;
              continue;
            }
            if (filled.isZero()) {
              if (!await this.reader.linearRiskSlotVacant(row.symbol, row.positionIdx)) { pending++; continue; }
              await this.change(row, { ...row, status: 'CLOSED' }); closed++; continue;
            }
            const ledger = await this.reader.fetchLinearRiskLedger(row.symbol, row.fromMs, this.clock());
            const opening = ledger?.executions.find(e => !e.reduceOnly && e.clientOrderId === row.generation && e.orderId === order.orderId);
            if (!opening) { pending++; continue; }
            const opened: SlotReservation = { ...row, status: 'OPEN', openingOrderId: order.orderId, openingExecutionId: opening.id };
            if (!await this.change(row, opened)) continue;
            const identity = this.identity(opened);
            const proof = verifyLinearRiskLedger(identity, this.lease(opened), ledger, this.clock(), this.policy.maxSnapshotAgeMs);
            if (proof.kind === 'FLAT') {
              const slots = await this.reader.fetchLinearProtectionSlots(row.symbol);
              const matching = slots.filter(s => s.positionIdx === row.positionIdx);
              if (matching.length === 1 && new BigNumber(matching[0].size).isZero() &&
                  await this.reader.linearRiskSlotVacant(row.symbol, row.positionIdx)) {
                await this.change(opened, { ...opened, status: 'CLOSED' }); closed++; continue;
              }
            }
            const existing = await this.repository.get(row.key);
            const result = existing?.identity.generation === row.generation ? 'ENROLLED' :
              await this.runtime.enroll({ intentId: row.generation, identity, filledQuantity: order.filled,
                averageFillPrice: order.averagePrice, pendingQuantity: '0', retryUnverified: true });
            if (result === 'ENROLLED') enrolled++;
            else errors++;
          } else {
            const state = await this.repository.get(row.key);
            if (state?.identity.generation === row.generation && state.status === 'CLOSED') {
              await this.change(row, { ...row, status: 'CLOSED' }); closed++;
            } else if (!state || state.identity.generation !== row.generation) {
              if (await this.confirmedFlat(row)) {
                if (await this.change(row, { ...row, status: 'CLOSED' })) closed++;
                continue;
              }
              // An interrupted enrollment may be retried with the original approval.
              const order = await this.reader.fetchLinearRiskOpeningOrder(row.symbol, row.generation);
              if (order?.terminal && order.orderId === row.openingOrderId) {
                const result = await this.runtime.enroll({ intentId: row.generation, identity: this.identity(row),
                  filledQuantity: order.filled, averageFillPrice: order.averagePrice, pendingQuantity: '0', retryUnverified: true });
                if (result === 'ENROLLED') enrolled++; else errors++;
              } else pending++;
            }
          }
        } catch { errors++; }
      }
      cursor = page.size === 100 ? [...page.keys()].at(-1) : undefined;
    } while (cursor);
    const result = await this.runtime.opportunity(halted);
    return { pending, enrolled, closed, errors: errors + result.errors, continuation: result.continuation, timing: result.timing };
  }

  private async confirmedFlat(row: SlotReservation): Promise<boolean> {
    const ledger = await this.reader.fetchLinearRiskLedger(row.symbol, row.fromMs, this.clock());
    const proof = verifyLinearRiskLedger(this.identity(row), this.lease(row), ledger, this.clock(), this.policy.maxSnapshotAgeMs);
    if (proof.kind !== 'FLAT') return false;
    const slots = await this.reader.fetchLinearProtectionSlots(row.symbol);
    const matching = slots.filter(s => s.positionIdx === row.positionIdx);
    return matching.length === 1 && new BigNumber(matching[0].size).isZero() &&
      await this.reader.linearRiskSlotVacant(row.symbol, row.positionIdx);
  }

  private lease(row: SlotReservation): ExclusiveSlotLease | null {
    if (!row.openingOrderId) return null;
    return { account: row.account, key: row.key, symbol: row.symbol, positionIdx: row.positionIdx,
      generation: row.generation, openingOrderId: row.openingOrderId, fromMs: row.fromMs,
      observedAt: this.clock(), exclusive: this.policy.slotSource !== 'exchange',
      ...(this.policy.slotSource === 'exchange' && this.policy.ownershipModel === 'verified-generation-v1'
        ? { ownershipMode: 'VERIFIED_GENERATION' as const } : {}), writesPermitted: false };
  }

  /** Verify an active partial fill without treating the working order as terminal. */
  private async verifyWorkingFill(row: SlotReservation, order: LinearOpeningOrder): Promise<boolean> {
    const approval = await this.runtime.approval(row.generation);
    if (!approval?.decision.costRates || order.terminal) return false;
    const ledger = await this.reader.fetchLinearRiskLedger(row.symbol, row.fromMs, this.clock());
    const opening = ledger?.executions.find(e => !e.reduceOnly && e.orderId === order.orderId && e.clientOrderId === row.generation);
    if (!opening) return false;
    const opened: SlotReservation = { ...row, openingOrderId: order.orderId, openingExecutionId: opening.id };
    const identity = this.identity(opened);
    const proof = verifyLinearRiskLedger(identity, this.lease(opened), ledger, this.clock(), this.policy.maxSnapshotAgeMs,
      { orderId: order.orderId, clientOrderId: row.generation });
    if (proof.kind !== 'OWNED' || proof.reductions.length || !new BigNumber(proof.quantity).eq(order.filled) ||
        !new BigNumber(proof.entry).eq(order.averagePrice)) return false;
    const slots = await this.reader.fetchLinearProtectionSlots(row.symbol);
    const matching = slots.filter(s => s.positionIdx === row.positionIdx);
    if (matching.length !== 1) return false;
    const slot = matching[0];
    if (slot.side !== (row.side === 'BUY' ? 'Buy' : 'Sell') || !new BigNumber(slot.size).eq(proof.quantity) ||
        !new BigNumber(slot.avgPrice).eq(proof.entry) || !new BigNumber(slot.stopLoss).eq(approval.envelope.stopLoss) ||
        !new BigNumber(slot.takeProfit).eq(approval.envelope.takeProfit)) return false;
    const triggers = await this.reader.fetchLinearRiskProtectionTriggers(row.symbol, row.positionIdx, row.side,
      slot.stopLoss, slot.takeProfit);
    if (!triggers) return false;
    const pending = new BigNumber(row.approvedQuantity).minus(order.filled);
    const rates = approval.decision.costRates;
    const costs = remainingProtectionCosts(Number(proof.entry), Number(proof.quantity), Number(slot.stopLoss),
      rates, Number(proof.paidFees)) + protectionCosts(Number(approval.envelope.entryBound),
      pending.toNumber(), Number(slot.stopLoss), rates);
    return checkRiskFill(approval.envelope, { filledQuantity: order.filled, averageFillPrice: order.averagePrice,
      pendingQuantity: pending.toFixed(), confirmedStopLoss: slot.stopLoss, confirmedTakeProfit: slot.takeProfit,
      totalCosts: String(costs), realizedLoss: proof.realizedLoss, protectionVerified: true }).kind === 'WITHIN_ENVELOPE';
  }

  private identity(row: SlotReservation): RiskGeneration {
    if (!row.openingOrderId || !row.openingExecutionId) throw new Error('Missing opening evidence');
    return { key: row.key, generation: row.generation, account: row.account, symbol: row.symbol,
      positionIdx: row.positionIdx, side: row.side, timeframe: row.timeframe, strategyId: row.strategyId,
      openingOrderId: row.openingOrderId, openingClientOrderId: row.generation, openingExecutionId: row.openingExecutionId,
      approvedRiskUsdt: row.approvedRiskUsdt, approvedQuantity: row.approvedQuantity, policyVersion: row.policyVersion };
  }
  private async change(old: SlotReservation, next: SlotReservation): Promise<boolean> {
    return this.storage.transaction(async tx => {
      const current = await tx.get<SlotReservation>(old.key);
      if (!current || current.generation !== old.generation || current.status !== old.status) return false;
      await tx.put(old.key, next);
      if (next.status === 'CLOSED') {
        const lockKey = symbolLockKey(old.symbol);
        const lock = await tx.get<{ generation: string; closed: boolean }>(lockKey);
        if (lock?.generation === old.generation) await tx.put(lockKey, { ...lock, closed: true });
      }
      return true;
    });
  }
  async hasWork(): Promise<boolean> {
    let cursor: string | undefined;
    do {
      const page = await this.storage.list<SlotReservation>({ prefix, limit: 100, startAfter: cursor });
      if ([...page.values()].some(r => r.account === this.policy.accountFingerprint && r.status !== 'CLOSED')) return true;
      cursor = page.size === 100 ? [...page.keys()].at(-1) : undefined;
    } while (cursor);
    return false;
  }
}

