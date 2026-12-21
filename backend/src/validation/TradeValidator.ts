import BigNumber from "bignumber.js";
import { SymbolTradingRules, ValidationErrorReason } from "../exchanges/types";
import { emitStageSpan } from "../infrastructure/monitoring/PipelineTelemetry";

export interface TradeValidationParams {
  symbol: string;
  entryPrice: number;
  side?: 'BUY' | 'SELL' | 'buy' | 'sell';
  orderType?: 'LIMIT' | 'MARKET' | 'limit' | 'market';
  entryIntent?: 'WAIT_FOR_PRICE' | 'IMMEDIATE' | 'TRIGGER';
  markPrice?: number;
  currentMarketPrice?: number;
  tradeValueUsdt?: number;
  quantity?: number;
  isApprovedQuantity?: boolean;
  maxBudgetUsdt?: number;
  stopLoss?: number;
  takeProfit?: number;
}

export interface TradeValidationResult {
  isValid: boolean;
  errorCode?: ValidationErrorReason;
  errorMessage?: string;
  quantizedQuantity?: number;
  postRoundingNotional?: number;
  wasClampedToMax?: boolean;
  metrics?: {
    durationMs: number;
    stepReached: number;
  };
}

export class TradeValidator {
  /**
   * Evaluates trade parameters against verified exchange symbol trading rules using
   * high-precision arbitrary decimal arithmetic (BigNumber.js).
   */
  public static validate(
    params: TradeValidationParams,
    rules: SymbolTradingRules | null
  ): TradeValidationResult {
    const startTime = performance.now();
    console.log('[DIAGNOSTIC] Entry into TradeValidator.validate():', JSON.stringify({ params, rulesSummary: rules ? { symbol: rules.symbol, minNotional: rules.minNotional, minQty: rules.minQty, stepSize: rules.stepSize } : null }));

    // 1. Metadata Check
    if (!rules || !rules.symbol) {
      emitStageSpan({
        stage: 2,
        tier: 'TIER_1',
        eventType: 'VALIDATION_METADATA_FAILED',
        status: 'FAIL',
        severity: 'ERROR',
        component: 'TradeValidator',
        sourceFile: 'backend/src/validation/TradeValidator.ts',
        symbol: params.symbol,
        errorCode: ValidationErrorReason.EXCHANGE_METADATA_UNAVAILABLE,
        message: `Exchange trading rules for '${params.symbol}' could not be loaded from exchange.`,
        inputSummary: { symbol: params.symbol, stepReached: 1 },
        outputSummary: { isValid: false, errorCode: ValidationErrorReason.EXCHANGE_METADATA_UNAVAILABLE, stepReached: 1 },
      });
      const res = {
        isValid: false,
        errorCode: ValidationErrorReason.EXCHANGE_METADATA_UNAVAILABLE,
        errorMessage: `Exchange trading rules for '${params.symbol}' could not be loaded from exchange. Please try again.`,
        metrics: { durationMs: performance.now() - startTime, stepReached: 1 },
      };
      console.log('[DIAGNOSTIC] Exit TradeValidator.validate() (Metadata failure):', JSON.stringify(res));
      return res;
    }

    if (rules.maxQty !== undefined && rules.maxQty !== null && (!Number.isFinite(rules.maxQty) || rules.maxQty <= 0)) {
      emitStageSpan({
        stage: 2,
        tier: 'TIER_1',
        eventType: 'VALIDATION_METADATA_FAILED',
        status: 'FAIL',
        severity: 'ERROR',
        component: 'TradeValidator',
        sourceFile: 'backend/src/validation/TradeValidator.ts',
        symbol: rules.symbol,
        errorCode: ValidationErrorReason.EXCHANGE_METADATA_UNAVAILABLE,
        message: `Authoritative exchange maximum order quantity (maxQty) for '${rules.symbol}' is invalid.`,
        inputSummary: { symbol: rules.symbol, maxQty: rules.maxQty, stepReached: 1 },
        outputSummary: { isValid: false, errorCode: ValidationErrorReason.EXCHANGE_METADATA_UNAVAILABLE, stepReached: 1 },
      });
      const res = {
        isValid: false,
        errorCode: ValidationErrorReason.EXCHANGE_METADATA_UNAVAILABLE,
        errorMessage: `Authoritative exchange maximum order quantity (maxQty) for '${rules.symbol}' is invalid (${rules.maxQty}). Execution cannot safely proceed.`,
        metrics: { durationMs: performance.now() - startTime, stepReached: 1 },
      };
      console.log('[DIAGNOSTIC] Exit TradeValidator.validate() (maxQty metadata failure):', JSON.stringify(res));
      return res;
    }

    if (rules.marketMaxQty !== undefined && rules.marketMaxQty !== null && (!Number.isFinite(rules.marketMaxQty) || rules.marketMaxQty <= 0)) {
      emitStageSpan({
        stage: 2,
        tier: 'TIER_1',
        eventType: 'VALIDATION_METADATA_FAILED',
        status: 'FAIL',
        severity: 'ERROR',
        component: 'TradeValidator',
        sourceFile: 'backend/src/validation/TradeValidator.ts',
        symbol: rules.symbol,
        errorCode: ValidationErrorReason.EXCHANGE_METADATA_UNAVAILABLE,
        message: `Authoritative exchange market-order maximum order quantity (marketMaxQty) for '${rules.symbol}' is invalid.`,
        inputSummary: { symbol: rules.symbol, marketMaxQty: rules.marketMaxQty, stepReached: 1 },
        outputSummary: { isValid: false, errorCode: ValidationErrorReason.EXCHANGE_METADATA_UNAVAILABLE, stepReached: 1 },
      });
      const res = {
        isValid: false,
        errorCode: ValidationErrorReason.EXCHANGE_METADATA_UNAVAILABLE,
        errorMessage: `Authoritative exchange market-order maximum order quantity (marketMaxQty) for '${rules.symbol}' is invalid (${rules.marketMaxQty}). Execution cannot safely proceed.`,
        metrics: { durationMs: performance.now() - startTime, stepReached: 1 },
      };
      console.log('[DIAGNOSTIC] Exit TradeValidator.validate() (marketMaxQty metadata failure):', JSON.stringify(res));
      return res;
    }

    // 2. Input Parameter Validation
    const entryPriceBN = new BigNumber(params.entryPrice);
    if (entryPriceBN.isNaN() || !entryPriceBN.isFinite() || entryPriceBN.isLessThanOrEqualTo(0)) {
      emitStageSpan({
        stage: 2,
        tier: 'TIER_1',
        eventType: 'VALIDATION_INPUT_FAILED',
        status: 'FAIL',
        severity: 'ERROR',
        component: 'TradeValidator',
        sourceFile: 'backend/src/validation/TradeValidator.ts',
        symbol: params.symbol,
        errorCode: ValidationErrorReason.INVALID_INPUT_PARAMETERS,
        message: 'Entry price must be a valid positive number.',
        inputSummary: { symbol: params.symbol, entryPrice: params.entryPrice, stepReached: 2 },
        outputSummary: { isValid: false, errorCode: ValidationErrorReason.INVALID_INPUT_PARAMETERS, stepReached: 2 },
      });
      return {
        isValid: false,
        errorCode: ValidationErrorReason.INVALID_INPUT_PARAMETERS,
        errorMessage: "Entry price must be a valid positive number.",
        metrics: { durationMs: performance.now() - startTime, stepReached: 2 },
      };
    }

    // 3. Price & Tick Size Filter
    const minPriceBN = new BigNumber(rules.minPrice ?? 0);
    const maxPriceBN = new BigNumber(rules.maxPrice ?? 0);
    const tickSizeBN = new BigNumber(rules.tickSize ?? 0);
    if (minPriceBN.isGreaterThan(0) && entryPriceBN.isLessThan(minPriceBN)) {
      emitStageSpan({
        stage: 2,
        tier: 'TIER_1',
        eventType: 'VALIDATION_PRICE_FAILED',
        status: 'FAIL',
        severity: 'ERROR',
        component: 'TradeValidator',
        sourceFile: 'backend/src/validation/TradeValidator.ts',
        symbol: params.symbol,
        errorCode: ValidationErrorReason.PRICE_BELOW_MINIMUM,
        message: `Entry price is below exchange minimum price.`,
        inputSummary: { symbol: params.symbol, entryPrice: entryPriceBN.toString(), minPrice: minPriceBN.toString(), stepReached: 3 },
        outputSummary: { isValid: false, errorCode: ValidationErrorReason.PRICE_BELOW_MINIMUM, stepReached: 3 },
      });
      return {
        isValid: false,
        errorCode: ValidationErrorReason.PRICE_BELOW_MINIMUM,
        errorMessage: `Entry price ($${entryPriceBN.toFixed()}) is below exchange minimum price ($${minPriceBN.toFixed()}).`,
        metrics: { durationMs: performance.now() - startTime, stepReached: 3 },
      };
    }

    if (maxPriceBN.isGreaterThan(0) && entryPriceBN.isGreaterThan(maxPriceBN)) {
      emitStageSpan({
        stage: 2,
        tier: 'TIER_1',
        eventType: 'VALIDATION_PRICE_FAILED',
        status: 'FAIL',
        severity: 'ERROR',
        component: 'TradeValidator',
        sourceFile: 'backend/src/validation/TradeValidator.ts',
        symbol: params.symbol,
        errorCode: ValidationErrorReason.PRICE_ABOVE_MAXIMUM,
        message: `Entry price exceeds exchange maximum price.`,
        inputSummary: { symbol: params.symbol, entryPrice: entryPriceBN.toString(), maxPrice: maxPriceBN.toString(), stepReached: 3 },
        outputSummary: { isValid: false, errorCode: ValidationErrorReason.PRICE_ABOVE_MAXIMUM, stepReached: 3 },
      });
      return {
        isValid: false,
        errorCode: ValidationErrorReason.PRICE_ABOVE_MAXIMUM,
        errorMessage: `Entry price ($${entryPriceBN.toFixed()}) exceeds exchange maximum price ($${maxPriceBN.toFixed()}).`,
        metrics: { durationMs: performance.now() - startTime, stepReached: 3 },
      };
    }

    if (tickSizeBN.isGreaterThan(0)) {
      const remainder = entryPriceBN.modulo(tickSizeBN);
      // Epsilon tolerance check for float precision modulo
      if (!remainder.isEqualTo(0) && !remainder.isEqualTo(tickSizeBN)) {
        const threshold = tickSizeBN.multipliedBy(0.0001);
        if (remainder.isGreaterThan(threshold) && tickSizeBN.minus(remainder).isGreaterThan(threshold)) {
          emitStageSpan({
            stage: 2,
            tier: 'TIER_1',
            eventType: 'VALIDATION_PRICE_FAILED',
            status: 'FAIL',
            severity: 'ERROR',
            component: 'TradeValidator',
            sourceFile: 'backend/src/validation/TradeValidator.ts',
            symbol: params.symbol,
            errorCode: ValidationErrorReason.INVALID_TICK_SIZE,
            message: `Entry price does not align with exchange tick size.`,
            inputSummary: { symbol: params.symbol, entryPrice: entryPriceBN.toString(), tickSize: tickSizeBN.toString(), stepReached: 3 },
            outputSummary: { isValid: false, errorCode: ValidationErrorReason.INVALID_TICK_SIZE, stepReached: 3 },
          });
          return {
            isValid: false,
            errorCode: ValidationErrorReason.INVALID_TICK_SIZE,
            errorMessage: `Entry price ($${entryPriceBN.toFixed()}) does not align with exchange tick size (${tickSizeBN.toFixed()}).`,
            metrics: { durationMs: performance.now() - startTime, stepReached: 3 },
          };
        }
      }
    }

    // 3.5 Dynamic Price Band Validation (Bybit Dynamic Mark Price Bands)
    const refPrice = params.markPrice || params.currentMarketPrice || rules.markPrice;
    if (refPrice && refPrice > 0) {
      const refPriceBN = new BigNumber(refPrice);
      const ratioX = rules.priceLimitRatioX ? new BigNumber(rules.priceLimitRatioX) : new BigNumber(0.10);
      const ratioY = rules.priceLimitRatioY ? new BigNumber(rules.priceLimitRatioY) : new BigNumber(0.10);

      const isBuy = !params.side || params.side.toUpperCase() === 'BUY';
      const isLimitOrWait = !params.orderType || params.orderType.toUpperCase() === 'LIMIT' || params.entryIntent === 'WAIT_FOR_PRICE';

      if (isLimitOrWait) {
        if (isBuy && ratioX.isGreaterThan(0)) {
          const maxBandPrice = refPriceBN.multipliedBy(new BigNumber(1).plus(ratioX));
          if (entryPriceBN.isGreaterThan(maxBandPrice)) {
            emitStageSpan({
              stage: 2,
              tier: 'TIER_1',
              eventType: 'VALIDATION_PRICE_FAILED',
              status: 'FAIL',
              severity: 'ERROR',
              component: 'TradeValidator',
              sourceFile: 'backend/src/validation/TradeValidator.ts',
              symbol: params.symbol,
              errorCode: ValidationErrorReason.PRICE_ABOVE_MAXIMUM,
              message: `Limit Buy price exceeds exchange dynamic price band.`,
              inputSummary: { symbol: params.symbol, entryPrice: entryPriceBN.toString(), refPrice: refPriceBN.toString(), stepReached: 3.5 },
              outputSummary: { isValid: false, errorCode: ValidationErrorReason.PRICE_ABOVE_MAXIMUM, stepReached: 3.5 },
            });
            return {
              isValid: false,
              errorCode: ValidationErrorReason.PRICE_ABOVE_MAXIMUM,
              errorMessage: `Limit Buy price ($${entryPriceBN.toFixed()}) exceeds exchange dynamic price band ($${maxBandPrice.toFixed()}). Current mark price is $${refPriceBN.toFixed()}.`,
              metrics: { durationMs: performance.now() - startTime, stepReached: 3.5 },
            };
          }
        } else if (!isBuy && ratioY.isGreaterThan(0)) {
          const minBandPrice = refPriceBN.multipliedBy(new BigNumber(1).minus(ratioY));
          if (entryPriceBN.isLessThan(minBandPrice)) {
            emitStageSpan({
              stage: 2,
              tier: 'TIER_1',
              eventType: 'VALIDATION_PRICE_FAILED',
              status: 'FAIL',
              severity: 'ERROR',
              component: 'TradeValidator',
              sourceFile: 'backend/src/validation/TradeValidator.ts',
              symbol: params.symbol,
              errorCode: ValidationErrorReason.PRICE_BELOW_MINIMUM,
              message: `Limit Sell price below exchange dynamic price band.`,
              inputSummary: { symbol: params.symbol, entryPrice: entryPriceBN.toString(), refPrice: refPriceBN.toString(), stepReached: 3.5 },
              outputSummary: { isValid: false, errorCode: ValidationErrorReason.PRICE_BELOW_MINIMUM, stepReached: 3.5 },
            });
            return {
              isValid: false,
              errorCode: ValidationErrorReason.PRICE_BELOW_MINIMUM,
              errorMessage: `Limit Sell price ($${entryPriceBN.toFixed()}) is below exchange dynamic price band ($${minBandPrice.toFixed()}). Current mark price is $${refPriceBN.toFixed()}.`,
              metrics: { durationMs: performance.now() - startTime, stepReached: 3.5 },
            };
          }
        }
      }
    }

    // 4. Raw Quantity Calculation
    let rawQtyBN: BigNumber;
    const isApprovedQuantityValidation = params.isApprovedQuantity === true;
    if (params.quantity !== undefined && params.quantity !== null && params.quantity > 0) {
      rawQtyBN = new BigNumber(params.quantity!);
    } else if (params.tradeValueUsdt && params.tradeValueUsdt > 0) {
      rawQtyBN = new BigNumber(params.tradeValueUsdt).dividedBy(entryPriceBN);
    } else {
      emitStageSpan({
        stage: 2,
        tier: 'TIER_1',
        eventType: 'VALIDATION_QTY_FAILED',
        status: 'FAIL',
        severity: 'ERROR',
        component: 'TradeValidator',
        sourceFile: 'backend/src/validation/TradeValidator.ts',
        symbol: params.symbol,
        errorCode: ValidationErrorReason.INVALID_INPUT_PARAMETERS,
        message: 'Trade quantity or trade amount (USDT) must be provided.',
        inputSummary: { symbol: params.symbol, quantity: params.quantity, tradeValueUsdt: params.tradeValueUsdt, stepReached: 4 },
        outputSummary: { isValid: false, errorCode: ValidationErrorReason.INVALID_INPUT_PARAMETERS, stepReached: 4 },
      });
      return {
        isValid: false,
        errorCode: ValidationErrorReason.INVALID_INPUT_PARAMETERS,
        errorMessage: "Trade quantity or trade amount (USDT) must be provided.",
        metrics: { durationMs: performance.now() - startTime, stepReached: 4 },
      };
    }

    // 4.5. Maximum Quantity Constraint Enforcement
    const isMarketOrder = params.orderType?.toUpperCase() === 'MARKET';
    const applicableMax = isMarketOrder ? rules.marketMaxQty : rules.maxQty;

    const hasMaxQtyConstraint = applicableMax !== undefined && applicableMax !== null;
    const maxQtyBN = hasMaxQtyConstraint ? new BigNumber(applicableMax) : null;
    let clampedQtyBN = rawQtyBN;
    let wasClampedToMax = false;

    if (maxQtyBN) {
      if (isApprovedQuantityValidation) {
        // If verifying an already approved quantity, DO NOT silently modify it!
        // If the approved quantity exceeds maxQty, fail closed and require fresh confirmation.
        if (rawQtyBN.isGreaterThan(maxQtyBN)) {
          emitStageSpan({
            stage: 2,
            tier: 'TIER_1',
            eventType: 'VALIDATION_QTY_FAILED',
            status: 'FAIL',
            severity: 'ERROR',
            component: 'TradeValidator',
            sourceFile: 'backend/src/validation/TradeValidator.ts',
            symbol: params.symbol,
            errorCode: ValidationErrorReason.MAX_QTY_FAILED,
            message: `Approved order quantity exceeds exchange maximum order quantity.`,
            inputSummary: { symbol: params.symbol, rawQty: rawQtyBN.toString(), maxQty: maxQtyBN.toString(), stepReached: 4.5 },
            outputSummary: { isValid: false, errorCode: ValidationErrorReason.MAX_QTY_FAILED, stepReached: 4.5, wasClampedToMax: true },
          });
          return {
            isValid: false,
            errorCode: ValidationErrorReason.MAX_QTY_FAILED,
            errorMessage: `Approved order quantity (${rawQtyBN.toFixed()}) exceeds exchange maximum order quantity (${maxQtyBN.toFixed()}). Fresh confirmation is required.`,
            quantizedQuantity: rawQtyBN.toNumber(),
            postRoundingNotional: rawQtyBN.multipliedBy(entryPriceBN).toNumber(),
            wasClampedToMax: true,
            metrics: { durationMs: performance.now() - startTime, stepReached: 4.5 },
          };
        }
      } else {
        // During initial sizing (budget -> quantity), clamp raw quantity to exchange maximum limit before step-size quantization
        if (rawQtyBN.isGreaterThan(maxQtyBN)) {
          clampedQtyBN = maxQtyBN;
          wasClampedToMax = true;
        }
      }
    }

    // 5. Step Size Quantization (Floor rounding to stepSize)
    const stepSizeBN = new BigNumber(rules.stepSize ?? 0);
    let roundedQtyBN: BigNumber = clampedQtyBN;
    if (stepSizeBN.isGreaterThan(0)) {
      const steps = clampedQtyBN.dividedBy(stepSizeBN).integerValue(BigNumber.ROUND_FLOOR);
      roundedQtyBN = steps.multipliedBy(stepSizeBN);
    }

    if (isApprovedQuantityValidation) {
      // If verifying an already approved quantity, ensure it is aligned with step size and not modified
      if (!roundedQtyBN.isEqualTo(rawQtyBN)) {
        emitStageSpan({
          stage: 2,
          tier: 'TIER_1',
          eventType: 'VALIDATION_QTY_FAILED',
          status: 'FAIL',
          severity: 'ERROR',
          component: 'TradeValidator',
          sourceFile: 'backend/src/validation/TradeValidator.ts',
          symbol: params.symbol,
          errorCode: ValidationErrorReason.INVALID_STEP_SIZE,
          message: `Approved order quantity is not aligned with exchange step size.`,
          inputSummary: { symbol: params.symbol, rawQty: rawQtyBN.toString(), roundedQty: roundedQtyBN.toString(), stepSize: stepSizeBN.toString(), stepReached: 5 },
          outputSummary: { isValid: false, errorCode: ValidationErrorReason.INVALID_STEP_SIZE, stepReached: 5 },
        });
        return {
          isValid: false,
          errorCode: ValidationErrorReason.INVALID_STEP_SIZE,
          errorMessage: `Approved order quantity (${rawQtyBN.toFixed()}) is not aligned with exchange step size (${stepSizeBN.toFixed()}). Fresh confirmation is required.`,
          quantizedQuantity: roundedQtyBN.toNumber(),
          postRoundingNotional: roundedQtyBN.multipliedBy(entryPriceBN).toNumber(),
          metrics: { durationMs: performance.now() - startTime, stepReached: 5 },
        };
      }
    }

    // 6. Quantity Filter (Independent validation of final quantity against all exchange limits)
    const minQtyBN = new BigNumber(rules.minQty ?? 0);

    if (minQtyBN.isGreaterThan(0) && roundedQtyBN.isLessThan(minQtyBN)) {
      emitStageSpan({
        stage: 2,
        tier: 'TIER_1',
        eventType: 'VALIDATION_QTY_FAILED',
        status: 'FAIL',
        severity: 'ERROR',
        component: 'TradeValidator',
        sourceFile: 'backend/src/validation/TradeValidator.ts',
        symbol: params.symbol,
        errorCode: ValidationErrorReason.MIN_QTY_FAILED,
        message: `Order quantity is below exchange minimum order quantity.`,
        inputSummary: { symbol: params.symbol, roundedQty: roundedQtyBN.toString(), minQty: minQtyBN.toString(), stepReached: 6 },
        outputSummary: { isValid: false, errorCode: ValidationErrorReason.MIN_QTY_FAILED, stepReached: 6 },
      });
      return {
        isValid: false,
        errorCode: ValidationErrorReason.MIN_QTY_FAILED,
        errorMessage: `Order quantity (${roundedQtyBN.toFixed()}) is below exchange minimum order quantity (${minQtyBN.toFixed()}).`,
        quantizedQuantity: roundedQtyBN.toNumber(),
        metrics: { durationMs: performance.now() - startTime, stepReached: 6 },
      };
    }

    if (maxQtyBN && maxQtyBN.isGreaterThan(0) && roundedQtyBN.isGreaterThan(maxQtyBN)) {
      emitStageSpan({
        stage: 2,
        tier: 'TIER_1',
        eventType: 'VALIDATION_QTY_FAILED',
        status: 'FAIL',
        severity: 'ERROR',
        component: 'TradeValidator',
        sourceFile: 'backend/src/validation/TradeValidator.ts',
        symbol: params.symbol,
        errorCode: ValidationErrorReason.MAX_QTY_FAILED,
        message: `Order quantity exceeds exchange maximum order quantity.`,
        inputSummary: { symbol: params.symbol, roundedQty: roundedQtyBN.toString(), maxQty: maxQtyBN.toString(), stepReached: 6 },
        outputSummary: { isValid: false, errorCode: ValidationErrorReason.MAX_QTY_FAILED, stepReached: 6 },
      });
      return {
        isValid: false,
        errorCode: ValidationErrorReason.MAX_QTY_FAILED,
        errorMessage: `Order quantity (${roundedQtyBN.toFixed()}) exceeds exchange maximum order quantity (${maxQtyBN.toFixed()}).`,
        quantizedQuantity: roundedQtyBN.toNumber(),
        metrics: { durationMs: performance.now() - startTime, stepReached: 6 },
      };
    }

    // 7. Post-Rounding Notional Calculation
    const postRoundingNotionalBN = roundedQtyBN.multipliedBy(entryPriceBN);
    const minNotionalBN = new BigNumber(rules.minNotional ?? 0);

    if (minNotionalBN.isGreaterThan(0) && postRoundingNotionalBN.isLessThan(minNotionalBN)) {
      emitStageSpan({
        stage: 2,
        tier: 'TIER_1',
        eventType: 'VALIDATION_BUDGET_FAILED',
        status: 'FAIL',
        severity: 'ERROR',
        component: 'TradeValidator',
        sourceFile: 'backend/src/validation/TradeValidator.ts',
        symbol: params.symbol,
        errorCode: ValidationErrorReason.MIN_NOTIONAL_FAILED,
        message: `Order value is below exchange minimum notional requirement.`,
        inputSummary: { symbol: params.symbol, notional: postRoundingNotionalBN.toString(), minNotional: minNotionalBN.toString(), stepReached: 7 },
        outputSummary: { isValid: false, errorCode: ValidationErrorReason.MIN_NOTIONAL_FAILED, stepReached: 7 },
      });
      return {
        isValid: false,
        errorCode: ValidationErrorReason.MIN_NOTIONAL_FAILED,
        errorMessage: `Order value ($${postRoundingNotionalBN.toFixed(4)} USDT) is below exchange minimum notional requirement of $${minNotionalBN.toFixed(2)} USDT.`,
        quantizedQuantity: roundedQtyBN.toNumber(),
        postRoundingNotional: postRoundingNotionalBN.toNumber(),
        metrics: { durationMs: performance.now() - startTime, stepReached: 7 },
      };
    }

    if (params.maxBudgetUsdt !== undefined && params.maxBudgetUsdt > 0) {
      const maxBudgetBN = new BigNumber(params.maxBudgetUsdt);
      if (postRoundingNotionalBN.isGreaterThan(maxBudgetBN)) {
        emitStageSpan({
          stage: 2,
          tier: 'TIER_1',
          eventType: 'VALIDATION_BUDGET_FAILED',
          status: 'FAIL',
          severity: 'ERROR',
          component: 'TradeValidator',
          sourceFile: 'backend/src/validation/TradeValidator.ts',
          symbol: params.symbol,
          errorCode: ValidationErrorReason.BUDGET_EXCEEDED,
          message: `Order value exceeds approved budget.`,
          inputSummary: { symbol: params.symbol, notional: postRoundingNotionalBN.toString(), maxBudget: maxBudgetBN.toString(), stepReached: 7 },
          outputSummary: { isValid: false, errorCode: ValidationErrorReason.BUDGET_EXCEEDED, stepReached: 7 },
        });
        return {
          isValid: false,
          errorCode: ValidationErrorReason.BUDGET_EXCEEDED,
          errorMessage: `Order value ($${postRoundingNotionalBN.toFixed(4)} USDT) exceeds approved budget ($${maxBudgetBN.toFixed(4)} USDT).`,
          quantizedQuantity: roundedQtyBN.toNumber(),
          postRoundingNotional: postRoundingNotionalBN.toNumber(),
          metrics: { durationMs: performance.now() - startTime, stepReached: 7 },
        };
      }
    }

    if (rules.maxPosition && postRoundingNotionalBN.isGreaterThan(rules.maxPosition)) {
      emitStageSpan({
        stage: 2,
        tier: 'TIER_1',
        eventType: 'VALIDATION_BUDGET_FAILED',
        status: 'FAIL',
        severity: 'ERROR',
        component: 'TradeValidator',
        sourceFile: 'backend/src/validation/TradeValidator.ts',
        symbol: params.symbol,
        errorCode: ValidationErrorReason.MAX_POSITION_FAILED,
        message: `Order value exceeds exchange position limit.`,
        inputSummary: { symbol: params.symbol, notional: postRoundingNotionalBN.toString(), maxPosition: rules.maxPosition.toString(), stepReached: 8 },
        outputSummary: { isValid: false, errorCode: ValidationErrorReason.MAX_POSITION_FAILED, stepReached: 8 },
      });
      return {
        isValid: false,
        errorCode: ValidationErrorReason.MAX_POSITION_FAILED,
        errorMessage: `Order value ($${postRoundingNotionalBN.toFixed(2)} USDT) exceeds exchange position limit ($${rules.maxPosition} USDT).`,
        quantizedQuantity: roundedQtyBN.toNumber(),
        postRoundingNotional: postRoundingNotionalBN.toNumber(),
        metrics: { durationMs: performance.now() - startTime, stepReached: 8 },
      };
    }

    const finalResult = {
      isValid: true,
      quantizedQuantity: roundedQtyBN.toNumber(),
      postRoundingNotional: postRoundingNotionalBN.toNumber(),
      wasClampedToMax,
      metrics: { durationMs: performance.now() - startTime, stepReached: 9 },
    };
    emitStageSpan({
      stage: 2,
      tier: 'TIER_1',
      eventType: 'VALIDATION_PASS',
      status: 'PASS',
      severity: 'INFO',
      component: 'TradeValidator',
      sourceFile: 'backend/src/validation/TradeValidator.ts',
      symbol: params.symbol,
      message: 'Trade validation passed.',
      inputSummary: { symbol: params.symbol, entryPrice: params.entryPrice, stepReached: 9 },
      outputSummary: { isValid: true, quantizedQuantity: finalResult.quantizedQuantity, postRoundingNotional: finalResult.postRoundingNotional, wasClampedToMax: finalResult.wasClampedToMax, stepReached: 9 },
    });
    console.log('[DIAGNOSTIC] Exit TradeValidator.validate() (Success):', JSON.stringify(finalResult));
    return finalResult;
  }
}
