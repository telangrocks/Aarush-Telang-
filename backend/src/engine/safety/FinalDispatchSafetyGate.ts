import { OrderRequest } from '../../exchanges/models/NormalizedDomain';
import { UnifiedError } from '../../exchanges/models/UnifiedError';
import BigNumber from 'bignumber.js';

export class FinalDispatchSafetyGate {
  /**
   * Validates the final payload JSON immediately prior to dispatch.
   * Throws a UnifiedError if any constraint is violated.
   */
  public static validate(
    payload: OrderRequest,
    constraints: {
      stepSize: number;
      tickSize: number;
      minQty: number;
      maxQty?: number;
      minNotional: number;
      maxExposure?: number;
      currentExposure?: number;
      executableExposurePrice?: number;
      maxLeverage?: number;
      referencePrice?: number;
      estimatedNotional?: number;
    }
  ): void {
    // 1. Numeric Sanity
    if (!payload.amount || payload.amount.isNaN() || !payload.amount.isFinite() || payload.amount.lte(0)) {
      throw new UnifiedError('Invalid quantity in payload', 'RISK_GATE_REJECTED');
    }

    if (payload.price && (payload.price.isNaN() || !payload.price.isFinite() || payload.price.lte(0))) {
      throw new UnifiedError('Invalid price in payload', 'RISK_GATE_REJECTED');
    }

    // 2. Minimums and Maximums
    if (payload.amount.lt(constraints.minQty)) {
      throw new UnifiedError(`Quantity ${payload.amount.toString()} is below minimum ${constraints.minQty}`, 'RISK_GATE_REJECTED');
    }

    if (constraints.maxQty !== undefined && constraints.maxQty !== null) {
      if (!Number.isFinite(constraints.maxQty) || constraints.maxQty <= 0) {
        throw new UnifiedError(`Exchange maximum order quantity (${constraints.maxQty}) is invalid`, 'RISK_GATE_REJECTED');
      }
      if (payload.amount.gt(constraints.maxQty)) {
        throw new UnifiedError(`Quantity ${payload.amount.toString()} exceeds maximum ${constraints.maxQty}`, 'RISK_GATE_REJECTED');
      }
    }

    const effectivePrice = (payload.price && !payload.price.isNaN() && payload.price.gt(0))
      ? payload.price
      : (constraints.referencePrice && constraints.referencePrice > 0 ? new BigNumber(constraints.referencePrice) : undefined);

    let effectiveNotional: BigNumber | undefined;
    if (effectivePrice) {
      const notional = payload.amount.multipliedBy(effectivePrice);
      effectiveNotional = notional;
      if (notional.lt(constraints.minNotional)) {
        throw new UnifiedError(`Notional ${notional.toString()} is below minimum ${constraints.minNotional}`, 'RISK_GATE_REJECTED');
      }
    }

    // 3. Modulo Math (Step / Tick sizes)
    const amountStr = payload.amount.toString();
    const qtyDecimals = amountStr.includes('.') ? amountStr.split('.')[1].length : 0;
    const stepDecimals = constraints.stepSize.toString().includes('.') ? constraints.stepSize.toString().split('.')[1].length : 0;
    
    if (qtyDecimals > stepDecimals) {
      throw new UnifiedError(`Quantity ${amountStr} violates stepSize precision ${constraints.stepSize}`, 'RISK_GATE_REJECTED');
    }

    const tickDecimals = constraints.tickSize.toString().includes('.') ? constraints.tickSize.toString().split('.')[1].length : 0;

    if (payload.price) {
      const priceStr = payload.price.toString();
      const priceDecimals = priceStr.includes('.') ? priceStr.split('.')[1].length : 0;

      if (priceDecimals > tickDecimals) {
        throw new UnifiedError(`Price ${priceStr} violates tickSize precision ${constraints.tickSize}`, 'RISK_GATE_REJECTED');
      }
    }

    if ((payload as any).takeProfit) {
      const tpStr = (payload as any).takeProfit.toString();
      const tpDecimals = tpStr.includes('.') ? tpStr.split('.')[1].length : 0;
      if (tpDecimals > tickDecimals) {
        throw new UnifiedError(`TakeProfit ${tpStr} violates tickSize precision ${constraints.tickSize}`, 'RISK_GATE_REJECTED');
      }
    }

    if ((payload as any).stopLoss) {
      const slStr = (payload as any).stopLoss.toString();
      const slDecimals = slStr.includes('.') ? slStr.split('.')[1].length : 0;
      if (slDecimals > tickDecimals) {
        throw new UnifiedError(`StopLoss ${slStr} violates tickSize precision ${constraints.tickSize}`, 'RISK_GATE_REJECTED');
      }
    }

    // 4. Exposure Limits
    if (constraints.maxExposure && constraints.currentExposure !== undefined) {
      let notional = 0;
      if (effectiveNotional !== undefined) {
        notional = effectiveNotional.toNumber();
      } else if (constraints.estimatedNotional && constraints.estimatedNotional > 0) {
        notional = constraints.estimatedNotional;
      }
      if (constraints.currentExposure + notional > constraints.maxExposure) {
        throw new UnifiedError(`Order notional ${notional} exceeds max exposure ${constraints.maxExposure}`, 'RISK_GATE_REJECTED');
      }
      if (
        constraints.executableExposurePrice !== undefined &&
        !(effectiveNotional !== undefined && effectivePrice?.isFinite() &&
          Number.isFinite(constraints.executableExposurePrice) && effectivePrice.eq(constraints.executableExposurePrice))
      ) {
        const executableNotional = payload.amount.multipliedBy(constraints.executableExposurePrice).toNumber();
        if (constraints.currentExposure + executableNotional > constraints.maxExposure) {
          throw new UnifiedError(`Order notional ${executableNotional} exceeds max exposure ${constraints.maxExposure}`, 'RISK_GATE_REJECTED');
        }
      }
    }

    // Note: Stale market data checks are typically handled by the strategy engine right before generating the signal,
    // but the final gate ensures the numbers themselves are exchange-compliant.
  }
}
