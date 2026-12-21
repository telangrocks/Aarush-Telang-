import BigNumber from 'bignumber.js';
import { RISK_LIMITS } from '../risk/RiskConfigValidator';

export interface ExecutionPriceThresholds {
  /** Max allowed degradation in effective R:R (default 0.15 = 15%, i.e. liveRR >= intendedRR * 0.85). */
  readonly maxRrDegradationRatio: number;
  /** Max allowed expansion in SL distance (default 0.15 = 15%, i.e. liveSlDist <= intendedSlDist * 1.15). */
  readonly maxSlExpansionRatio: number;
  /** Minimum remaining SL breathing room (default 0.70 = 70%, i.e. liveSlDist >= intendedSlDist * 0.70). */
  readonly minSlBreathingRoomRatio: number;
}

export const DEFAULT_EXECUTION_PRICE_THRESHOLDS: ExecutionPriceThresholds = Object.freeze({
  maxRrDegradationRatio: 0.15,
  maxSlExpansionRatio: 0.15,
  minSlBreathingRoomRatio: 0.70,
});

export type ExecutionPriceRejectionCode =
  | 'INVALID_EXECUTION_PRICE_INPUTS'
  | 'PRICE_BREACHED_STOP_LOSS'
  | 'PRICE_BREACHED_TAKE_PROFIT'
  | 'EXECUTION_SL_EXPANSION_EXCEEDED'
  | 'EXECUTION_SL_BREATHING_ROOM_LOW'
  | 'EFFECTIVE_RR_DEGRADED'
  | 'EXECUTION_DOLLAR_RISK_EXCEEDED';

export interface ExecutionPriceValidationInput {
  readonly side: 'BUY' | 'SELL';
  /** Strictly MARKET for immediate market fills; LIMIT and TRIGGER bypass this drift gate. */
  readonly orderType: 'MARKET' | 'LIMIT' | 'TRIGGER';
  /** Authoritative intended alert entry price (target.entryPrice, falling back to signalPrice on legacy alerts). */
  readonly intendedEntryPrice: number;
  readonly stopLoss: number;
  readonly takeProfit: number;
  /** Executable live book price: ask for BUY, bid for SELL (fallback last). */
  readonly liveExecutablePrice: number;
  readonly livePriceSource?: 'ASK' | 'BID' | 'LAST';
  /** Backend-approved quantized order quantity (used when opt-in maxRiskPerTradeUsdt is active). */
  readonly approvedQuantity?: number;
  /** Opt-in Phase 1C max dollar risk per trade, if enabled on this alert. */
  readonly maxRiskPerTradeUsdt?: number;
  readonly estimatedRoundTripFeeRate?: number;
  readonly estimatedSlippageBufferRate?: number;
  readonly thresholds?: Partial<ExecutionPriceThresholds>;
}

export interface ExecutionPriceMetrics {
  readonly intendedEntryPrice: number;
  readonly liveExecutablePrice: number;
  readonly livePriceSource: 'ASK' | 'BID' | 'LAST';
  readonly intendedSlDist: number;
  readonly intendedTpDist: number;
  readonly intendedRR: number;
  readonly liveSlDist: number;
  readonly liveTpDist: number;
  readonly liveEffectiveRR: number;
  readonly slDistanceRatio: number;
  readonly rrRetentionRatio: number;
  /** Positive = adverse drift (worse fill price than intended), negative = favorable drift. */
  readonly adverseDriftBps: number;
  readonly liveEstimatedWorstCaseRiskUsdt?: number;
}

export interface ExecutionPriceValidationResult {
  readonly isValid: boolean;
  readonly skippedReason?: 'NON_MARKET_ORDER';
  readonly code?: ExecutionPriceRejectionCode;
  readonly message?: string;
  readonly metrics?: ExecutionPriceMetrics;
}

export interface PostFillSlippageAuditInput {
  readonly side: 'BUY' | 'SELL';
  readonly alertEntryPrice: number;
  readonly actualFillPrice: number;
  readonly stopLoss: number;
  readonly takeProfit: number;
  readonly quantity?: number;
  readonly maxRiskPerTradeUsdt?: number;
}

export interface PostFillSlippageAudit {
  readonly side: 'BUY' | 'SELL';
  readonly alertEntryPrice: number;
  readonly actualFillPrice: number;
  /** Positive = adverse execution slippage, negative = price improvement. */
  readonly slippageBps: number;
  readonly intendedSlDist: number;
  readonly actualSlDist: number;
  readonly slExpansionPct: number;
  readonly intendedRR: number;
  readonly effectiveFillRR: number | null;
  readonly rrDegradationPct: number | null;
  readonly actualPriceBreachedSl: boolean;
  readonly actualPriceBreachedTp: boolean;
  readonly estimatedActualSlLossUsdt?: number;
  readonly maxRiskPerTradeUsdt?: number;
}

function toPositiveFiniteNumber(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  const val =
    typeof (raw as any)?.toNumber === 'function'
      ? (raw as any).toNumber()
      : typeof raw === 'number'
        ? raw
        : Number(raw);
  return Number.isFinite(val) && val > 0 ? val : null;
}

/**
 * Phase 1D Option 2A: Pre-Dispatch Execution Price & Effective R:R Protection + Post-Fill Slippage Audit.
 *
 * Existing MARKET order execution semantics remain strictly unchanged.
 * Before dispatching a MARKET order, validates live book-side price (ask for BUY, bid for SELL)
 * against the alert's frozen entry/SL/TP boundaries and rejects with structured codes (HTTP 409)
 * if price drift has degraded R:R, expanded SL distance, eroded SL breathing room, or breached
 * opt-in Phase 1C max dollar risk.
 */
export class ExecutionPriceValidator {
  /**
   * Resolves the executable book-side price from a ticker object:
   *  - BUY  -> ask (fallback last)
   *  - SELL -> bid (fallback last)
   * Reuses already-fetched ticker data with zero additional exchange API calls.
   */
  public static resolveExecutableBookPrice(
    ticker: { bid?: unknown; ask?: unknown; last?: unknown } | null | undefined,
    side: 'BUY' | 'SELL'
  ): { price: number | null; source: 'ASK' | 'BID' | 'LAST' } {
    if (!ticker) {
      return { price: null, source: 'LAST' };
    }
    if (side === 'BUY') {
      const ask = toPositiveFiniteNumber(ticker.ask);
      if (ask !== null) {
        return { price: ask, source: 'ASK' };
      }
    } else {
      const bid = toPositiveFiniteNumber(ticker.bid);
      if (bid !== null) {
        return { price: bid, source: 'BID' };
      }
    }
    const last = toPositiveFiniteNumber(ticker.last);
    return { price: last, source: 'LAST' };
  }

  public static validate(
    input: ExecutionPriceValidationInput
  ): ExecutionPriceValidationResult {
    // Strictly gate MARKET orders only — LIMIT and TRIGGER orders execute at their specified prices
    if (input.orderType !== 'MARKET') {
      return { isValid: true, skippedReason: 'NON_MARKET_ORDER' };
    }

    const thresholds: ExecutionPriceThresholds = {
      maxRrDegradationRatio:
        input.thresholds?.maxRrDegradationRatio ??
        DEFAULT_EXECUTION_PRICE_THRESHOLDS.maxRrDegradationRatio,
      maxSlExpansionRatio:
        input.thresholds?.maxSlExpansionRatio ??
        DEFAULT_EXECUTION_PRICE_THRESHOLDS.maxSlExpansionRatio,
      minSlBreathingRoomRatio:
        input.thresholds?.minSlBreathingRoomRatio ??
        DEFAULT_EXECUTION_PRICE_THRESHOLDS.minSlBreathingRoomRatio,
    };

    const priceSource = input.livePriceSource ?? 'LAST';

    if (
      !Number.isFinite(input.intendedEntryPrice) || input.intendedEntryPrice <= 0 ||
      !Number.isFinite(input.stopLoss) || input.stopLoss <= 0 ||
      !Number.isFinite(input.takeProfit) || input.takeProfit <= 0 ||
      !Number.isFinite(input.liveExecutablePrice) || input.liveExecutablePrice <= 0
    ) {
      return {
        isValid: false,
        code: 'INVALID_EXECUTION_PRICE_INPUTS',
        message: 'Execution rejected: Missing or non-positive entry, stop loss, take profit, or live market price.',
      };
    }

    const isBuy = input.side === 'BUY';
    const intendedEntryBN = new BigNumber(input.intendedEntryPrice);
    const slBN = new BigNumber(input.stopLoss);
    const tpBN = new BigNumber(input.takeProfit);
    const liveBN = new BigNumber(input.liveExecutablePrice);

    const intendedSlDistBN = isBuy ? intendedEntryBN.minus(slBN) : slBN.minus(intendedEntryBN);
    const intendedTpDistBN = isBuy ? tpBN.minus(intendedEntryBN) : intendedEntryBN.minus(tpBN);

    if (intendedSlDistBN.lte(0) || intendedTpDistBN.lte(0)) {
      return {
        isValid: false,
        code: 'INVALID_EXECUTION_PRICE_INPUTS',
        message: 'Execution rejected: Alert Stop Loss or Take Profit boundaries are invalid relative to alert entry price.',
      };
    }

    const liveSlDistBN = isBuy ? liveBN.minus(slBN) : slBN.minus(liveBN);
    const liveTpDistBN = isBuy ? tpBN.minus(liveBN) : liveBN.minus(tpBN);

    const intendedRRBN = intendedTpDistBN.dividedBy(intendedSlDistBN);
    const adverseDiffBN = isBuy ? liveBN.minus(intendedEntryBN) : intendedEntryBN.minus(liveBN);
    const adverseDriftBps = Number(
      adverseDiffBN.dividedBy(intendedEntryBN).multipliedBy(10_000).toFixed(2)
    );

    if (liveSlDistBN.lte(0)) {
      return {
        isValid: false,
        code: 'PRICE_BREACHED_STOP_LOSS',
        message: `Execution rejected: Live executable price ($${input.liveExecutablePrice}) has breached approved Stop Loss ($${input.stopLoss}). A fresh TradeAlert is required.`,
      };
    }

    if (liveTpDistBN.lte(0)) {
      return {
        isValid: false,
        code: 'PRICE_BREACHED_TAKE_PROFIT',
        message: `Execution rejected: Live executable price ($${input.liveExecutablePrice}) has reached approved Take Profit ($${input.takeProfit}). A fresh TradeAlert is required.`,
      };
    }

    const liveEffectiveRRBN = liveTpDistBN.dividedBy(liveSlDistBN);
    const slDistanceRatioBN = liveSlDistBN.dividedBy(intendedSlDistBN);
    const rrRetentionRatioBN = liveEffectiveRRBN.dividedBy(intendedRRBN);

    let liveEstimatedWorstCaseRiskUsdt: number | undefined = undefined;
    const hasMaxRiskCap =
      typeof input.maxRiskPerTradeUsdt === 'number' &&
      Number.isFinite(input.maxRiskPerTradeUsdt) &&
      input.maxRiskPerTradeUsdt > 0 &&
      typeof input.approvedQuantity === 'number' &&
      Number.isFinite(input.approvedQuantity) &&
      input.approvedQuantity > 0;

    if (hasMaxRiskCap) {
      const feeRate =
        typeof input.estimatedRoundTripFeeRate === 'number' &&
        Number.isFinite(input.estimatedRoundTripFeeRate) &&
        input.estimatedRoundTripFeeRate >= 0
          ? input.estimatedRoundTripFeeRate
          : RISK_LIMITS.DEFAULT_ESTIMATED_FALLBACK_ROUND_TRIP_FEE_RATE;
      const slipRate =
        typeof input.estimatedSlippageBufferRate === 'number' &&
        Number.isFinite(input.estimatedSlippageBufferRate) &&
        input.estimatedSlippageBufferRate >= 0
          ? input.estimatedSlippageBufferRate
          : RISK_LIMITS.DEFAULT_ESTIMATED_SLIPPAGE_BUFFER_RATE;
      const qtyBN = new BigNumber(input.approvedQuantity!);
      const liveCostPerUnitBN = liveSlDistBN.plus(
        liveBN.multipliedBy(new BigNumber(feeRate).plus(slipRate))
      );
      liveEstimatedWorstCaseRiskUsdt = Number(qtyBN.multipliedBy(liveCostPerUnitBN).toFixed(6));
    }

    const metrics: ExecutionPriceMetrics = {
      intendedEntryPrice: input.intendedEntryPrice,
      liveExecutablePrice: input.liveExecutablePrice,
      livePriceSource: priceSource,
      intendedSlDist: Number(intendedSlDistBN.toFixed(8)),
      intendedTpDist: Number(intendedTpDistBN.toFixed(8)),
      intendedRR: Number(intendedRRBN.toFixed(4)),
      liveSlDist: Number(liveSlDistBN.toFixed(8)),
      liveTpDist: Number(liveTpDistBN.toFixed(8)),
      liveEffectiveRR: Number(liveEffectiveRRBN.toFixed(4)),
      slDistanceRatio: Number(slDistanceRatioBN.toFixed(4)),
      rrRetentionRatio: Number(rrRetentionRatioBN.toFixed(4)),
      adverseDriftBps,
      ...(liveEstimatedWorstCaseRiskUsdt !== undefined
        ? { liveEstimatedWorstCaseRiskUsdt }
        : {}),
    };

    const maxSlRatioBN = new BigNumber(1).plus(thresholds.maxSlExpansionRatio);
    const minSlRatioBN = new BigNumber(thresholds.minSlBreathingRoomRatio);
    const minRrRetentionBN = new BigNumber(1).minus(thresholds.maxRrDegradationRatio);
    const epsilon = new BigNumber('1e-9');

    // 1. Check max SL distance expansion (default +15%)
    if (slDistanceRatioBN.minus(maxSlRatioBN).gt(epsilon)) {
      const expansionPct = slDistanceRatioBN.minus(1).multipliedBy(100).toFixed(1);
      return {
        isValid: false,
        code: 'EXECUTION_SL_EXPANSION_EXCEEDED',
        message: `Execution rejected: Market price moved adversely before dispatch, expanding Stop Loss distance by ${expansionPct}% (limit: ${(thresholds.maxSlExpansionRatio * 100).toFixed(0)}%). A fresh TradeAlert is required.`,
        metrics,
      };
    }

    // 2. Check minimum remaining SL breathing room (default 70%)
    if (minSlRatioBN.minus(slDistanceRatioBN).gt(epsilon)) {
      const remainingPct = slDistanceRatioBN.multipliedBy(100).toFixed(1);
      return {
        isValid: false,
        code: 'EXECUTION_SL_BREATHING_ROOM_LOW',
        message: `Execution rejected: Market price moved too close to Stop Loss (${remainingPct}% remaining breathing room; minimum required: ${(thresholds.minSlBreathingRoomRatio * 100).toFixed(0)}%). A fresh TradeAlert is required.`,
        metrics,
      };
    }

    // 3. Check effective R:R degradation (default -15%, i.e. liveRR < intendedRR * 0.85)
    if (minRrRetentionBN.minus(rrRetentionRatioBN).gt(epsilon)) {
      const degradationPct = new BigNumber(1).minus(rrRetentionRatioBN).multipliedBy(100).toFixed(1);
      return {
        isValid: false,
        code: 'EFFECTIVE_RR_DEGRADED',
        message: `Execution rejected: Live market price degraded effective Risk:Reward by ${degradationPct}% (from ${metrics.intendedRR.toFixed(2)}:1 to ${metrics.liveEffectiveRR.toFixed(2)}:1; limit: ${(thresholds.maxRrDegradationRatio * 100).toFixed(0)}%). A fresh TradeAlert is required.`,
        metrics,
      };
    }

    // 4. Check opt-in Phase 1C max dollar risk at live executable price (only when enabled)
    if (
      hasMaxRiskCap &&
      liveEstimatedWorstCaseRiskUsdt !== undefined &&
      new BigNumber(liveEstimatedWorstCaseRiskUsdt)
        .minus(new BigNumber(input.maxRiskPerTradeUsdt!))
        .gt(epsilon)
    ) {
      return {
        isValid: false,
        code: 'EXECUTION_DOLLAR_RISK_EXCEEDED',
        message: `Execution rejected: Live executable price increases estimated worst-case trade risk ($${liveEstimatedWorstCaseRiskUsdt.toFixed(2)} USDT) above your configured max risk ($${input.maxRiskPerTradeUsdt!.toFixed(2)} USDT). A fresh TradeAlert is required.`,
        metrics,
      };
    }

    return {
      isValid: true,
      metrics,
    };
  }

  /**
   * Read-only post-fill slippage audit for telemetry (FILL_SLIPPAGE_AUDIT).
   * Never mutates exchange orders, SL/TP, or positions.
   */
  public static computePostFillSlippageAudit(
    input: PostFillSlippageAuditInput
  ): PostFillSlippageAudit | null {
    if (
      !Number.isFinite(input.alertEntryPrice) || input.alertEntryPrice <= 0 ||
      !Number.isFinite(input.actualFillPrice) || input.actualFillPrice <= 0 ||
      !Number.isFinite(input.stopLoss) || input.stopLoss <= 0 ||
      !Number.isFinite(input.takeProfit) || input.takeProfit <= 0
    ) {
      return null;
    }

    const isBuy = input.side === 'BUY';
    const entryBN = new BigNumber(input.alertEntryPrice);
    const fillBN = new BigNumber(input.actualFillPrice);
    const slBN = new BigNumber(input.stopLoss);
    const tpBN = new BigNumber(input.takeProfit);

    const intendedSlDistBN = isBuy ? entryBN.minus(slBN) : slBN.minus(entryBN);
    const intendedTpDistBN = isBuy ? tpBN.minus(entryBN) : entryBN.minus(tpBN);
    if (intendedSlDistBN.lte(0) || intendedTpDistBN.lte(0)) {
      return null;
    }

    const actualSlDistBN = isBuy ? fillBN.minus(slBN) : slBN.minus(fillBN);
    const actualTpDistBN = isBuy ? tpBN.minus(fillBN) : fillBN.minus(tpBN);
    const intendedRRBN = intendedTpDistBN.dividedBy(intendedSlDistBN);

    const adverseDiffBN = isBuy ? fillBN.minus(entryBN) : entryBN.minus(fillBN);
    const slippageBps = Number(
      adverseDiffBN.dividedBy(entryBN).multipliedBy(10_000).toFixed(2)
    );
    const slExpansionPct = Number(
      actualSlDistBN.minus(intendedSlDistBN).dividedBy(intendedSlDistBN).multipliedBy(100).toFixed(2)
    );

    const actualPriceBreachedSl = actualSlDistBN.lte(0);
    const actualPriceBreachedTp = actualTpDistBN.lte(0);

    let effectiveFillRR: number | null = null;
    let rrDegradationPct: number | null = null;
    if (!actualPriceBreachedSl && !actualPriceBreachedTp) {
      const fillRRBN = actualTpDistBN.dividedBy(actualSlDistBN);
      effectiveFillRR = Number(fillRRBN.toFixed(4));
      rrDegradationPct = Number(
        new BigNumber(1).minus(fillRRBN.dividedBy(intendedRRBN)).multipliedBy(100).toFixed(2)
      );
    }

    const estimatedActualSlLossUsdt =
      typeof input.quantity === 'number' &&
      Number.isFinite(input.quantity) &&
      input.quantity > 0 &&
      actualSlDistBN.gt(0)
        ? Number(new BigNumber(input.quantity).multipliedBy(actualSlDistBN).toFixed(6))
        : undefined;

    return {
      side: input.side,
      alertEntryPrice: input.alertEntryPrice,
      actualFillPrice: input.actualFillPrice,
      slippageBps,
      intendedSlDist: Number(intendedSlDistBN.toFixed(8)),
      actualSlDist: Number(actualSlDistBN.toFixed(8)),
      slExpansionPct,
      intendedRR: Number(intendedRRBN.toFixed(4)),
      effectiveFillRR,
      rrDegradationPct,
      actualPriceBreachedSl,
      actualPriceBreachedTp,
      ...(estimatedActualSlLossUsdt !== undefined ? { estimatedActualSlLossUsdt } : {}),
      ...(typeof input.maxRiskPerTradeUsdt === 'number' && Number.isFinite(input.maxRiskPerTradeUsdt)
        ? { maxRiskPerTradeUsdt: input.maxRiskPerTradeUsdt }
        : {}),
    };
  }
}
