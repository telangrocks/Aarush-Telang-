import { NormalizedCandle } from '../../market-data/MarketSnapshot';
import { VolumeResult } from '../IndicatorTypes';

export function calculateVolume(candles: NormalizedCandle[], averagePeriod: number): VolumeResult[] {
  const result: VolumeResult[] = new Array(candles.length).fill(null).map(() => ({
    averageVolume: NaN,
    volumeChangePercent: NaN,
    currentVolume: NaN
  }));

  if (candles.length === 0) return result;

  // Simple moving average of volume
  for (let i = 0; i < candles.length; i++) {
    const currentVol = candles[i].volume;
    result[i].currentVolume = currentVol;
    
    // Average volume over the trailing averagePeriod candles
    if (i >= averagePeriod - 1 && averagePeriod > 0) {
      let sum = 0;
      for (let j = 0; j < averagePeriod; j++) {
        sum += candles[i - j].volume;
      }
      result[i].averageVolume = sum / averagePeriod;
    }

    // Volume change compared against trailing averageVolume once available
    // (fallback to single previous candle only during warmup bars before averagePeriod is populated)
    const avgVol = result[i].averageVolume;
    if (Number.isFinite(avgVol) && avgVol > 0) {
      result[i].volumeChangePercent = ((currentVol - avgVol) / avgVol) * 100;
    } else if (i > 0) {
      const prevVol = candles[i - 1].volume;
      if (prevVol === 0) {
        result[i].volumeChangePercent = currentVol > 0 ? 100 : 0;
      } else {
        result[i].volumeChangePercent = ((currentVol - prevVol) / prevVol) * 100;
      }
    }
  }

  return result;
}
