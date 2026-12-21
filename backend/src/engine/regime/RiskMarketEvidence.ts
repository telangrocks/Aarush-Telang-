import { calculateATR } from '../indicator/indicators/ATR';
import type { NormalizedCandle } from '../market-data/MarketSnapshot';
import type { MarketRegime } from './MarketRegimeEngine';

/** Inputs must all refer to one exchange, category, symbol and interval. */
export interface RiskMarketInput {
  readonly marketKey: string;
  readonly intervalMs: number;
  readonly asOfMs: number;
  readonly pivotRadius: number;
  readonly candles: readonly NormalizedCandle[];
}

export interface ConfirmedPivot {
  readonly index: number;
  readonly openTime: number;
  readonly price: number;
}

export type StructureDirection = 'UP' | 'DOWN' | 'MIXED' | 'UNKNOWN';

export interface RiskMarketEvidence {
  readonly marketKey: string;
  readonly intervalMs: number;
  readonly asOfMs: number;
  readonly pivotRadius: number;
  readonly lastCloseTime: number;
  readonly closedCount: number;
  readonly lastClose: number;
  readonly atr: number;
  readonly atrExpansion: number;
  readonly adx: number;
  readonly signedEmaSlopePercent: number;
  readonly regime: MarketRegime;
  readonly structure: StructureDirection;
  readonly highs: readonly ConfirmedPivot[];
  readonly lows: readonly ConfirmedPivot[];
}

export type RiskEvidenceResult =
  | { readonly ok: true; readonly evidence: RiskMarketEvidence }
  | { readonly ok: false; readonly reason: string };

interface RegimeCalculations {
  evaluate(highs: number[], lows: number[], closes: number[], atr: number): MarketRegime;
  calculateAdx(highs: number[], lows: number[], closes: number[], period: number): number;
  computeEma(closes: number[], period: number): number[];
}

const positive = (n: number): boolean => Number.isFinite(n) && n > 0;
const integer = (n: number): boolean => Number.isSafeInteger(n) && n > 0;

function structureOf(highs: ConfirmedPivot[], lows: ConfirmedPivot[]): StructureDirection {
  if (highs.length < 2 || lows.length < 2) return 'UNKNOWN';
  const h = highs[highs.length - 1].price - highs[highs.length - 2].price;
  const l = lows[lows.length - 1].price - lows[lows.length - 2].price;
  if (h > 0 && l > 0) return 'UP';
  if (h < 0 && l < 0) return 'DOWN';
  return 'MIXED';
}

/**
 * Builds evidence from closed, contiguous bars only. The caller supplies the
 * pivot radius and the evaluation clock. No trading thresholds are defaulted.
 */
export function buildRiskMarketEvidence(
  input: RiskMarketInput,
  indicators: RegimeCalculations,
): RiskEvidenceResult {
  const fail = (reason: string): RiskEvidenceResult => ({ ok: false, reason });
  const { marketKey, intervalMs, asOfMs, pivotRadius } = input;
  if (!marketKey.trim() || !integer(intervalMs) || !Number.isSafeInteger(asOfMs) ||
      asOfMs <= 0 || !integer(pivotRadius)) return fail('INVALID_EVIDENCE_PARAMETERS');
  const bars: NormalizedCandle[] = [];
  const times: number[] = [];
  let previous: number | undefined;
  for (const candle of input.candles) {
    const t = candle.openTime ?? candle.timestamp;
    if (t === undefined || !Number.isSafeInteger(t) || t < 0 ||
        (candle.openTime !== undefined && candle.timestamp !== undefined &&
          candle.openTime !== candle.timestamp) ||
        t % intervalMs !== 0 || t > asOfMs ||
        (previous !== undefined && t - previous !== intervalMs)) {
      return fail('INVALID_CANDLE_TIMESTAMPS');
    }
    previous = t;
    if (![candle.open, candle.high, candle.low, candle.close].every(positive) ||
        candle.high < Math.max(candle.open, candle.close, candle.low) ||
        candle.low > Math.min(candle.open, candle.close, candle.high) ||
        !Number.isFinite(candle.volume) || candle.volume < 0) {
      return fail('INVALID_CANDLE_VALUES');
    }
    if (t + intervalMs <= asOfMs) {
      bars.push(candle);
      times.push(t);
    }
  }

  // 51 bars provide the full 50 true ranges used by the existing regime.
  const required = Math.max(51, 2 * pivotRadius + 1);
  if (bars.length < required) return fail('INSUFFICIENT_CLOSED_CANDLES');
  const lastCloseTime = times[times.length - 1] + intervalMs;
  const expectedCloseTime = Math.floor(asOfMs / intervalMs) * intervalMs;
  if (lastCloseTime !== expectedCloseTime) return fail('STALE_CLOSED_CANDLES');

  const highs = bars.map(c => c.high);
  const lows = bars.map(c => c.low);
  const closes = bars.map(c => c.close);
  const atr = calculateATR(bars, 14).at(-1)!;
  let trSum = 0;
  for (let i = bars.length - 50; i < bars.length; i++) {
    trSum += Math.max(highs[i] - lows[i], Math.abs(highs[i] - closes[i - 1]),
      Math.abs(lows[i] - closes[i - 1]));
  }
  const baseline = trSum / 50;
  const ema = indicators.computeEma(closes, 20);
  const previousEma = ema.at(-6);
  const lastEma = ema.at(-1);
  if (!positive(atr) || !positive(baseline) || previousEma === undefined ||
      lastEma === undefined || !positive(previousEma) || !positive(lastEma)) {
    return fail('UNRELIABLE_INDICATORS');
  }
  const atrExpansion = atr / baseline;
  const signedEmaSlopePercent = 100 * (lastEma - previousEma) / previousEma;
  const adx = indicators.calculateAdx(highs, lows, closes, 14);
  const regime = indicators.evaluate(highs, lows, closes, atr);
  if (![atrExpansion, signedEmaSlopePercent, adx, regime.score].every(Number.isFinite)) {
    return fail('UNRELIABLE_INDICATORS');
  }

  const swingHighs: ConfirmedPivot[] = [];
  const swingLows: ConfirmedPivot[] = [];
  for (let i = pivotRadius; i < bars.length - pivotRadius; i++) {
    let isHigh = true;
    let isLow = true;
    for (let j = i - pivotRadius; j <= i + pivotRadius; j++) {
      if (j === i) continue;
      if (highs[i] <= highs[j]) isHigh = false;
      if (lows[i] >= lows[j]) isLow = false;
    }
    if (isHigh) swingHighs.push({ index: i, openTime: times[i], price: highs[i] });
    if (isLow) swingLows.push({ index: i, openTime: times[i], price: lows[i] });
  }
  return {
    ok: true,
    evidence: {
      marketKey, intervalMs, asOfMs, pivotRadius, lastCloseTime, closedCount: bars.length,
      lastClose: closes[closes.length - 1], atr, atrExpansion, adx,
      signedEmaSlopePercent, regime, structure: structureOf(swingHighs, swingLows),
      highs: swingHighs, lows: swingLows,
    },
  };
}
