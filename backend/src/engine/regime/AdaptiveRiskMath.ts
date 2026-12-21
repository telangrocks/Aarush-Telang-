import BigNumber from 'bignumber.js';

export type DecimalInput = string | number;
export type RiskSide = 'BUY' | 'SELL';

export interface ProtectionCostRates {
  readonly roundTripFeeRate: number;
  readonly slippageRate: number;
}

/** Estimates entry and exit fees plus the configured stop execution buffer. */
export function protectionCosts(entry: number, quantity: number, exit: number, rates: ProtectionCostRates): number {
  if (![entry, quantity, exit].every(n => Number.isFinite(n) && n > 0) ||
      ![rates.roundTripFeeRate, rates.slippageRate].every(n => Number.isFinite(n) && n >= 0)) return NaN;
  const e = new BigNumber(entry), x = new BigNumber(exit), q = new BigNumber(quantity);
  return e.plus(x).multipliedBy(new BigNumber(rates.roundTripFeeRate).div(2)).multipliedBy(q)
    .plus(BigNumber.maximum(e, x).multipliedBy(rates.slippageRate).multipliedBy(q)).toNumber();
}

/** Remaining costs after opening, including fees already paid for this generation. */
export function remainingProtectionCosts(entry: number, quantity: number, exit: number,
  rates: ProtectionCostRates, paidFees: number): number {
  if (!Number.isFinite(paidFees) || paidFees < 0 || ![entry, quantity, exit].every(n => Number.isFinite(n) && n > 0) ||
      ![rates.roundTripFeeRate, rates.slippageRate].every(n => Number.isFinite(n) && n >= 0)) return NaN;
  const q = new BigNumber(quantity), x = new BigNumber(exit);
  return new BigNumber(paidFees).plus(x.multipliedBy(rates.roundTripFeeRate).div(2).multipliedBy(q))
    .plus(BigNumber.maximum(entry, x).multipliedBy(rates.slippageRate).multipliedBy(q)).toNumber();
}

export interface ProtectionLevels {
  readonly stopLoss: DecimalInput;
  readonly takeProfit: DecimalInput;
}

interface ProtectionInputs extends ProtectionLevels {
  readonly side: RiskSide;
  readonly entry: DecimalInput;
  readonly quantity: DecimalInput;
  readonly tickSize: DecimalInput;
  readonly stopTriggerPrice: DecimalInput;
  readonly targetTriggerPrice: DecimalInput;
  /** Derived by the caller from a validated price/latency policy. */
  readonly triggerHeadroom: DecimalInput;
  /** Total remaining entry/exit costs, with already-paid costs excluded. */
  readonly estimatedStopCostsUsdt: DecimalInput;
  readonly estimatedTargetCostsUsdt: DecimalInput;
  /** Realized losses and paid costs allocated to this generation, counted once. */
  readonly realizedLossUsdt: DecimalInput;
  /** Existing opt-in cap, if enabled. */
  readonly configuredMaxRiskUsdt: DecimalInput | null;
  readonly costRates?: ProtectionCostRates;
  readonly paidFees?: DecimalInput;
}

export type ProtectionValidationInput = ProtectionInputs & (
  | { readonly mode: 'INITIAL'; readonly approvedRiskUsdt?: never; readonly confirmedStopLoss?: never }
  | { readonly mode: 'ADAPTIVE'; readonly approvedRiskUsdt: DecimalInput; readonly confirmedStopLoss: DecimalInput }
);

export type ProtectionValidation =
  | { readonly ok: true; readonly stopLoss: string; readonly takeProfit: string;
      readonly estimatedRiskUsdt: string; readonly estimatedNetRewardUsdt: string }
  | { readonly ok: false; readonly reason: string };

function decimal(value: unknown): BigNumber | null {
  if ((typeof value !== 'string' && typeof value !== 'number') ||
      (typeof value === 'string' && value.trim() === '')) return null;
  const n = new BigNumber(value);
  return n.isFinite() ? n : null;
}

function roundToTick(value: BigNumber, tick: BigNumber, up: boolean): BigNumber {
  const units = value.dividedToIntegerBy(tick);
  const roundedUnits = up && !value.modulo(tick).isZero() ? units.plus(1) : units;
  return roundedUnits.multipliedBy(tick);
}

/** Linear USDT contracts only. This checks supplied levels and costs, and never selects a trade. */
export function validateRiskProtection(input: ProtectionValidationInput): ProtectionValidation {
  const fail = (reason: string): ProtectionValidation => ({ ok: false, reason });
  if (input.side !== 'BUY' && input.side !== 'SELL') return fail('INVALID_SIDE');
  if (input.mode !== 'INITIAL' && input.mode !== 'ADAPTIVE') return fail('INVALID_MODE');
  const entry = decimal(input.entry), quantity = decimal(input.quantity), tick = decimal(input.tickSize);
  const rawSl = decimal(input.stopLoss), rawTp = decimal(input.takeProfit);
  const slTrigger = decimal(input.stopTriggerPrice), tpTrigger = decimal(input.targetTriggerPrice);
  const headroom = decimal(input.triggerHeadroom);
  const stopCosts = decimal(input.estimatedStopCostsUsdt), targetCosts = decimal(input.estimatedTargetCostsUsdt);
  const realizedLoss = decimal(input.realizedLossUsdt);
  const cap = input.configuredMaxRiskUsdt === null ? null : decimal(input.configuredMaxRiskUsdt);
  if (![entry, quantity, tick, rawSl, rawTp, slTrigger, tpTrigger].every(n => n !== null && n.gt(0)) ||
      ![headroom, stopCosts, targetCosts, realizedLoss].every(n => n !== null && n.gte(0)) ||
      (input.configuredMaxRiskUsdt !== null && (!cap || !cap.gt(0)))) return fail('INVALID_NUMERIC_INPUT');
  // The checks above establish these values before any arithmetic.
  const isBuy = input.side === 'BUY';
  const sl = roundToTick(rawSl!, tick!, !isBuy);
  const tp = roundToTick(rawTp!, tick!, isBuy);
  if (!sl.gt(0) || !tp.gt(0)) return fail('INVALID_ROUNDED_LEVELS');
  const signed = (a: BigNumber, b: BigNumber): BigNumber => isBuy ? a.minus(b) : b.minus(a);
  if (!signed(slTrigger!, sl).gt(headroom!) || !signed(tp, tpTrigger!).gt(headroom!)) {
    return fail('INVALID_TRIGGER_GEOMETRY');
  }
  const stopDistance = signed(entry!, sl);
  const targetDistance = signed(tp, entry!);
  if ((input.mode === 'INITIAL' && !stopDistance.gt(0)) || !targetDistance.gt(0)) {
    return fail('INVALID_ENTRY_GEOMETRY');
  }
  let actualStopCosts = stopCosts!, actualTargetCosts = targetCosts!;
  if (input.costRates) {
    const rates = input.costRates, paid = input.paidFees === undefined ? null : decimal(input.paidFees);
    if (![rates.roundTripFeeRate, rates.slippageRate].every(n => Number.isFinite(n) && n >= 0) ||
        (input.paidFees !== undefined && (!paid || paid.lt(0)))) return fail('INVALID_NUMERIC_INPUT');
    const fee = new BigNumber(rates.roundTripFeeRate).div(2), slip = new BigNumber(rates.slippageRate);
    const cost = (exit: BigNumber) => (paid ? paid.plus(exit.multipliedBy(fee).multipliedBy(quantity!))
      : entry!.plus(exit).multipliedBy(fee).multipliedBy(quantity!))
      .plus(BigNumber.maximum(entry!, exit).multipliedBy(slip).multipliedBy(quantity!));
    actualStopCosts = cost(sl);
    actualTargetCosts = cost(tp);
  }
  const risk = BigNumber.maximum(0, stopDistance).multipliedBy(quantity!).plus(actualStopCosts).plus(realizedLoss!);
  const reward = targetDistance.multipliedBy(quantity!).minus(actualTargetCosts);
  if (cap && risk.gt(cap)) return fail('CONFIGURED_RISK_EXCEEDED');
  if (input.mode === 'ADAPTIVE') {
    const confirmed = decimal(input.confirmedStopLoss), approved = decimal(input.approvedRiskUsdt);
    if (!confirmed?.gt(0) || !approved?.gt(0)) return fail('MISSING_APPROVED_STATE');
    if (signed(sl, confirmed).lt(0)) return fail('STOP_WEAKENED');
    if (risk.gt(approved)) return fail('APPROVED_RISK_EXCEEDED');
  }
  return { ok: true, stopLoss: sl.toFixed(), takeProfit: tp.toFixed(),
    estimatedRiskUsdt: risk.toFixed(), estimatedNetRewardUsdt: reward.toFixed() };
}
