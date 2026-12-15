import BigNumber from 'bignumber.js';
import { RiskParameters } from './RiskParameters';
import {
  ExecutionEligibilityGate,
  ExecutionEligibilityResult,
} from '../scanner/ExecutionEligibilityGate';
import { RISK_LIMITS } from './RiskConfigValidator';

export interface RiskCappedSizingParams {
  readonly entryPrice: number;
  readonly stopLossPrice: number;
  readonly maxRiskPerTradeUsdt: number;
  readonly configuredBudgetUsdt: number;
  readonly maxExposureUsdt?: number;
  /** Estimated round-trip exchange fee rate (e.g. 0.0012 for 0.12% RT, or configurable fallback 0.0024). */
  readonly estimatedRoundTripFeeRate?: number;
  /** Estimated stop-market slippage buffer rate (configurable, default 0.0015 = 0.15%). */
  readonly estimatedSlippageBufferRate?: number;
  /** Optional exchange position leverage for liquidation-margin safety validation. */
  readonly leverage?: number;
  readonly qtyStep: number;
  readonly minOrderQty: number;
  readonly minNotional: number;
  readonly maxOrderQty?: number;
}

export type RiskSizingRejectionCode =
  | 'INVALID_RISK_SIZING_INPUTS'
  | 'STOP_LOSS_EXCEEDS_SAFE_LEVERAGE_MARGIN'
  | 'RISK_NOTIONAL_BELOW_MIN_NOTIONAL'
  | 'RISK_QTY_BELOW_MIN_ORDER_QTY'
  | 'RISK_POST_ROUNDING_NOTIONAL_BELOW_MIN'
  | 'POST_ROUNDING_RISK_EXCEEDED';

export interface RiskCappedSizingResult {
  readonly isEligible: boolean;
  readonly riskCappedNotional: number;
  readonly quantizedQty: number;
  readonly postRoundingNotional: number;
  readonly wasReducedByRiskSizing: boolean;
  readonly estimatedStopLossUsd: number;
  readonly estimatedRoundTripFeeUsdt: number;
  readonly estimatedSlippageUsdt: number;
  readonly estimatedWorstCaseRiskUsdt: number;
  readonly estimatedRoundTripFeeRateUsed: number;
  readonly estimatedSlippageBufferRateUsed: number;
  readonly eligibility?: ExecutionEligibilityResult;
  readonly rejectionCode?: RiskSizingRejectionCode;
  readonly rejectionReason?: string;
}

export class OrderSizing {
  /**
   * Calculates order size based on account risk and stop loss distance.
   * Preserved intact for backward compatibility with existing Model B/RiskEngine tests.
   *
   * @param accountBalance The total account balance in quote currency.
   * @param stopLossDistance The absolute price distance from entry to stop loss.
   * @param currentPrice The current price of the asset.
   * @param config The risk configuration parameters.
   * @returns The allowed order size in quote currency.
   */
  public static calculateSize(
    accountBalance: number,
    stopLossDistance: number,
    currentPrice: number,
    config: RiskParameters
  ): number {
    if (
      !Number.isFinite(accountBalance) ||
      accountBalance <= 0 ||
      !Number.isFinite(currentPrice) ||
      currentPrice <= 0 ||
      !Number.isFinite(stopLossDistance) ||
      stopLossDistance <= 0
    ) {
      return 0; // Invalid inputs or zero/unavailable account balance
    }

    // Amount we are willing to lose on this trade
    const accountRisk = config.accountRiskPercent ?? 1.0;
    const riskAmount = accountBalance * (accountRisk / 100);

    // Stop loss percentage
    const stopLossPercent = stopLossDistance / currentPrice;

    // Order size in quote currency to risk exactly 'riskAmount'
    const positionSize = riskAmount / stopLossPercent;

    // Ensure we don't exceed max exposure limits
    const maxAllowedExposure = accountBalance * (config.maxExposureLimit / 100);

    return Math.min(positionSize, maxAllowedExposure);
  }

  /**
   * Phase 1C Opt-In Risk-Based Position Sizing (Fail-Closed, BigNumber precision).
   *
   * Computes a quantized order quantity that satisfies BOTH:
   *   1. Estimated worst-case loss (SL distance + estimated round-trip fees + estimated slippage) <= maxRiskPerTradeUsdt
   *   2. Post-rounding notional <= configuredBudgetUsdt (and <= maxExposureUsdt when supplied)
   *   3. Exchange precision rules (qtyStep floor, minOrderQty, minNotional, maxOrderQty)
   *
   * If exchange minimums cannot satisfy maxRiskPerTradeUsdt, this method FAILS CLOSED
   * rather than silently rounding up or increasing dollar risk.
   */
  public static calculateRiskCappedNotional(
    params: RiskCappedSizingParams
  ): RiskCappedSizingResult {
    const feeRate =
      params.estimatedRoundTripFeeRate !== undefined && Number.isFinite(params.estimatedRoundTripFeeRate)
        ? params.estimatedRoundTripFeeRate
        : RISK_LIMITS.DEFAULT_ESTIMATED_FALLBACK_ROUND_TRIP_FEE_RATE;
    const slippageRate =
      params.estimatedSlippageBufferRate !== undefined && Number.isFinite(params.estimatedSlippageBufferRate)
        ? params.estimatedSlippageBufferRate
        : RISK_LIMITS.DEFAULT_ESTIMATED_SLIPPAGE_BUFFER_RATE;

    const fail = (
      rejectionCode: RiskSizingRejectionCode,
      rejectionReason: string,
      partial?: Partial<RiskCappedSizingResult>
    ): RiskCappedSizingResult => ({
      isEligible: false,
      riskCappedNotional: 0,
      quantizedQty: 0,
      postRoundingNotional: 0,
      wasReducedByRiskSizing: false,
      estimatedStopLossUsd: 0,
      estimatedRoundTripFeeUsdt: 0,
      estimatedSlippageUsdt: 0,
      estimatedWorstCaseRiskUsdt: 0,
      estimatedRoundTripFeeRateUsed: feeRate,
      estimatedSlippageBufferRateUsed: slippageRate,
      rejectionCode,
      rejectionReason,
      ...partial,
    });

    if (
      !Number.isFinite(params.entryPrice) || params.entryPrice <= 0 ||
      !Number.isFinite(params.stopLossPrice) || params.stopLossPrice <= 0 ||
      !Number.isFinite(params.maxRiskPerTradeUsdt) || params.maxRiskPerTradeUsdt <= 0 ||
      !Number.isFinite(params.configuredBudgetUsdt) || params.configuredBudgetUsdt <= 0 ||
      !Number.isFinite(params.qtyStep) || params.qtyStep <= 0 ||
      !Number.isFinite(feeRate) || feeRate < 0 || feeRate > RISK_LIMITS.ESTIMATED_RATE_MAX ||
      !Number.isFinite(slippageRate) || slippageRate < 0 || slippageRate > RISK_LIMITS.ESTIMATED_RATE_MAX
    ) {
      return fail('INVALID_RISK_SIZING_INPUTS', 'Invalid or non-positive risk sizing inputs.');
    }

    const entryBN = new BigNumber(params.entryPrice);
    const slBN = new BigNumber(params.stopLossPrice);
    const slDistBN = entryBN.minus(slBN).abs();
    if (slDistBN.lte(0)) {
      return fail('INVALID_RISK_SIZING_INPUTS', 'Stop Loss price must differ from entry price.');
    }

    const slRateBN = slDistBN.dividedBy(entryBN);

    // Leverage liquidation-margin safety check:
    // On linear perpetuals, liquidation occurs near (1 / leverage) minus maintenance margin.
    // Reject if SL distance reaches >= 70% of the nominal liquidation distance.
    if (typeof params.leverage === 'number' && Number.isFinite(params.leverage) && params.leverage > 1) {
      const safeLeverageSlLimitBN = new BigNumber(1).dividedBy(params.leverage).multipliedBy(0.7);
      if (slRateBN.gte(safeLeverageSlLimitBN)) {
        return fail(
          'STOP_LOSS_EXCEEDS_SAFE_LEVERAGE_MARGIN',
          `Stop Loss (${slRateBN.multipliedBy(100).toFixed(2)}%) exceeds safe liquidation margin (${safeLeverageSlLimitBN.multipliedBy(100).toFixed(2)}%) for ${params.leverage}x leverage.`
        );
      }
    }

    const feeRateBN = new BigNumber(feeRate);
    const slippageRateBN = new BigNumber(slippageRate);
    const effectiveLossRateBN = slRateBN.plus(feeRateBN).plus(slippageRateBN);

    const maxRiskBN = new BigNumber(params.maxRiskPerTradeUsdt);
    const budgetBN = new BigNumber(params.configuredBudgetUsdt);
    const riskDerivedNotionalBN = maxRiskBN.dividedBy(effectiveLossRateBN);

    let cappedNotionalBN = BigNumber.minimum(budgetBN, riskDerivedNotionalBN);
    if (
      typeof params.maxExposureUsdt === 'number' &&
      Number.isFinite(params.maxExposureUsdt) &&
      params.maxExposureUsdt > 0
    ) {
      cappedNotionalBN = BigNumber.minimum(cappedNotionalBN, new BigNumber(params.maxExposureUsdt));
    }

    const wasReducedByRiskSizing = cappedNotionalBN.lt(budgetBN);
    const minNotionalVal = params.minNotional > 0 ? params.minNotional : 5.0;
    const minNotionalBN = new BigNumber(minNotionalVal);

    if (cappedNotionalBN.lt(minNotionalBN)) {
      return fail(
        'RISK_NOTIONAL_BELOW_MIN_NOTIONAL',
        `Risk-capped notional ($${cappedNotionalBN.toFixed(2)} USDT for $${maxRiskBN.toFixed(2)} max risk) is below exchange minNotional ($${minNotionalBN.toFixed(2)} USDT).`,
        { riskCappedNotional: cappedNotionalBN.toNumber(), wasReducedByRiskSizing }
      );
    }

    const eligibility = ExecutionEligibilityGate.evaluate({
      tradeAmountUsdt: cappedNotionalBN.toNumber(),
      currentPrice: params.entryPrice,
      qtyStep: params.qtyStep,
      minOrderQty: params.minOrderQty,
      minNotional: minNotionalVal,
      maxOrderQty: params.maxOrderQty,
    });

    if (!eligibility.isExecutable) {
      const code: RiskSizingRejectionCode =
        eligibility.quantizedQty < (params.minOrderQty > 0 ? params.minOrderQty : 0)
          ? 'RISK_QTY_BELOW_MIN_ORDER_QTY'
          : 'RISK_POST_ROUNDING_NOTIONAL_BELOW_MIN';
      return fail(
        code,
        eligibility.rejectionReason ||
          `Risk-capped order ($${cappedNotionalBN.toFixed(2)} USDT) cannot meet exchange quantity/notional minimums without exceeding $${maxRiskBN.toFixed(2)} max risk.`,
        {
          riskCappedNotional: cappedNotionalBN.toNumber(),
          quantizedQty: eligibility.quantizedQty,
          postRoundingNotional: eligibility.postRoundingNotional,
          wasReducedByRiskSizing,
          eligibility,
        }
      );
    }

    const qtyBN = new BigNumber(eligibility.quantizedQty);
    const postNotionalBN = qtyBN.multipliedBy(entryBN);
    const estSlUsdBN = qtyBN.multipliedBy(slDistBN);
    const estFeeUsdBN = postNotionalBN.multipliedBy(feeRateBN);
    const estSlipUsdBN = postNotionalBN.multipliedBy(slippageRateBN);
    const estWorstCaseRiskBN = estSlUsdBN.plus(estFeeUsdBN).plus(estSlipUsdBN);

    // Final fail-closed invariants: MUST satisfy both maxRiskPerTradeUsdt and configuredBudgetUsdt
    if (estWorstCaseRiskBN.minus(maxRiskBN).gt(new BigNumber('1e-9'))) {
      return fail(
        'POST_ROUNDING_RISK_EXCEEDED',
        `Post-rounding estimated worst-case risk ($${estWorstCaseRiskBN.toFixed(4)} USDT) exceeds configured max risk ($${maxRiskBN.toFixed(4)} USDT).`,
        {
          riskCappedNotional: cappedNotionalBN.toNumber(),
          quantizedQty: eligibility.quantizedQty,
          postRoundingNotional: eligibility.postRoundingNotional,
          wasReducedByRiskSizing,
          estimatedStopLossUsd: estSlUsdBN.toNumber(),
          estimatedRoundTripFeeUsdt: estFeeUsdBN.toNumber(),
          estimatedSlippageUsdt: estSlipUsdBN.toNumber(),
          estimatedWorstCaseRiskUsdt: estWorstCaseRiskBN.toNumber(),
          eligibility,
        }
      );
    }

    if (postNotionalBN.gt(budgetBN)) {
      return fail(
        'INVALID_RISK_SIZING_INPUTS',
        `Post-rounding notional ($${postNotionalBN.toFixed(4)} USDT) exceeds configured budget ($${budgetBN.toFixed(4)} USDT).`,
        {
          riskCappedNotional: cappedNotionalBN.toNumber(),
          quantizedQty: eligibility.quantizedQty,
          postRoundingNotional: eligibility.postRoundingNotional,
          wasReducedByRiskSizing,
          eligibility,
        }
      );
    }

    return {
      isEligible: true,
      riskCappedNotional: cappedNotionalBN.toNumber(),
      quantizedQty: eligibility.quantizedQty,
      postRoundingNotional: eligibility.postRoundingNotional,
      wasReducedByRiskSizing,
      estimatedStopLossUsd: estSlUsdBN.toNumber(),
      estimatedRoundTripFeeUsdt: estFeeUsdBN.toNumber(),
      estimatedSlippageUsdt: estSlipUsdBN.toNumber(),
      estimatedWorstCaseRiskUsdt: estWorstCaseRiskBN.toNumber(),
      estimatedRoundTripFeeRateUsed: feeRate,
      estimatedSlippageBufferRateUsed: slippageRate,
      eligibility,
    };
  }
}
