import { TimeframeIndicators } from '../../indicator/IndicatorTypes';
import { VolumeConditionResult, ConditionConfig } from '../ConditionTypes';

export function evaluateVolume(indicators: TimeframeIndicators, _config: ConditionConfig): VolumeConditionResult {
  const volumeArray = indicators.volume;
  
  let volumeTrend: 'INCREASING' | 'DECREASING' | 'NEUTRAL' = 'NEUTRAL';
  let volumeConfirmation = false;

  if (volumeArray && volumeArray.length >= 2) {
    const currentVol = volumeArray[volumeArray.length - 1];
    const prevVol = volumeArray[volumeArray.length - 2];

    if (currentVol.averageVolume > prevVol.averageVolume) {
      volumeTrend = 'INCREASING';
    } else if (currentVol.averageVolume < prevVol.averageVolume) {
      volumeTrend = 'DECREASING';
    }

    // Volume confirmation requires current candle volume >= 1.2x trailing averageVolume (+20% above average).
    // Falls back to volumeChangePercent > 20 only when synthetic test snapshots omit currentVolume.
    if (
      typeof currentVol.currentVolume === 'number' &&
      Number.isFinite(currentVol.currentVolume) &&
      Number.isFinite(currentVol.averageVolume) &&
      currentVol.averageVolume > 0
    ) {
      if (currentVol.currentVolume >= currentVol.averageVolume * 1.2) {
        volumeConfirmation = true;
      }
    } else if (currentVol.volumeChangePercent > 20) {
      volumeConfirmation = true;
    }
  }

  return {
    volumeTrend,
    volumeConfirmation
  };
}
