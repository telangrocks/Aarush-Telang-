import { RiskParameters } from './RiskParameters';

export class StopLossCalculator {
  public static calculateDistance(
    currentAtr: number,
    config: RiskParameters,
    currentPrice?: number
  ): number {
    if (config.riskMode === 'PERCENTAGE') {
      if (
        typeof currentPrice !== 'number' ||
        !Number.isFinite(currentPrice) ||
        currentPrice <= 0 ||
        typeof config.stopLossPercent !== 'number' ||
        !Number.isFinite(config.stopLossPercent) ||
        config.stopLossPercent <= 0
      ) {
        return Number.NaN;
      }
      return currentPrice * (config.stopLossPercent / 100);
    }
    return currentAtr * config.atrStopLossMultiplier;
  }
}
