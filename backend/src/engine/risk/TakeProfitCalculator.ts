import { RiskParameters } from './RiskParameters';

export class TakeProfitCalculator {
  /**
   * Model A: Take Profit Distance is calculated either from configured percentage
   * (when riskMode === 'PERCENTAGE') or directly and independently from ATR
   * (default / legacy 'ATR' mode: TP Distance = currentAtr * atrTakeProfitMultiplier).
   *
   * Note: config.riskRewardRatio is supported strictly as a legacy migration fallback
   * for persisted bot states that have not yet migrated to atrTakeProfitMultiplier.
   */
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
        typeof config.takeProfitPercent !== 'number' ||
        !Number.isFinite(config.takeProfitPercent) ||
        config.takeProfitPercent <= 0
      ) {
        return Number.NaN;
      }
      return currentPrice * (config.takeProfitPercent / 100);
    }
    const multiplier = config.atrTakeProfitMultiplier ?? config.riskRewardRatio ?? 2.0;
    return currentAtr * multiplier;
  }
}

