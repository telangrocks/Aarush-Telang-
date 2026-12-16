import { StrategyContext } from '../context/StrategyContext';
import { MarketSnapshot, NormalizedCandle } from '../market-data/MarketSnapshot';
import { Timeframe } from '../market-data/Timeframe';
import { MarketRegime, MarketRegimeEngine } from '../regime/MarketRegimeEngine';
import { DirectionalMtfArbitrator } from '../arbitration/DirectionalMtfArbitrator';
import { StrategyManifest } from '../strategies/StrategyManifest';

export interface ShadowTimeframeSpec {
  strategyId: string;
  primary: Timeframe;
  secondaries: Timeframe[];
}

export const SHADOW_TF_TABLE: readonly ShadowTimeframeSpec[] = [
  { strategyId: 'ScalperV2', primary: '1m', secondaries: ['3m', '5m'] },
  { strategyId: 'MeanReversion', primary: '5m', secondaries: ['1m', '15m'] },
  { strategyId: 'VWAP', primary: '5m', secondaries: ['1m', '15m'] },
  { strategyId: 'Breakout', primary: '15m', secondaries: ['5m', '1h'] },
  { strategyId: 'Momentum', primary: '5m', secondaries: ['15m', '1h'] },
];

export const BYBIT_TAKER_FEE_RATE_PER_SIDE = 0.00055;

const CANONICAL_TIMEFRAME_ORDER: Timeframe[] = ['1m', '3m', '5m', '15m', '30m', '1h', '4h'];

export function isShadowTfEnabled(envLike: any): boolean {
  return String(envLike?.SHADOW_TF_ENABLED ?? '').trim().toLowerCase() === 'true';
}

export function resolveEntryTimeframes(manifests: readonly StrategyManifest[]): Timeframe[] {
  const set = new Set<Timeframe>();
  for (const m of manifests || []) {
    for (const tf of m.entryTimeframes || m.supportedTimeframes || []) set.add(tf);
  }
  return CANONICAL_TIMEFRAME_ORDER.filter((tf) => set.has(tf));
}

export function resolveDataTimeframes(manifests: readonly StrategyManifest[]): Timeframe[] {
  const set = new Set<Timeframe>();
  for (const m of manifests || []) {
    for (const tf of m.dataTimeframes || m.entryTimeframes || m.supportedTimeframes || []) set.add(tf);
  }
  return CANONICAL_TIMEFRAME_ORDER.filter((tf) => set.has(tf));
}

export function resolveShadowOnlyTimeframes(manifests: readonly StrategyManifest[]): Timeframe[] {
  const entry = new Set(resolveEntryTimeframes(manifests));
  return resolveDataTimeframes(manifests).filter((tf) => !entry.has(tf));
}

export function isBybitRateLimitOrWafError(err: any): boolean {
  if (err === null || err === undefined) return false;
  if (typeof err === 'object') {
    const codeRaw = (err as any).code ?? (err as any).status ?? (err as any).statusCode ?? (err as any).response?.status;
    const code = String(codeRaw ?? '').trim();
    if (code === '403' || code === '429') return true;
    if (/RATE_LIMIT|TOO_MANY|WAF|FORBIDDEN/i.test(code)) return true;
  }
  const msg = String((err as any)?.message ?? err ?? '').toLowerCase();
  return (
    msg.includes('403') ||
    msg.includes('429') ||
    msg.includes('waf') ||
    msg.includes('rate limit') ||
    msg.includes('rate_limit') ||
    msg.includes('too many requests') ||
    msg.includes('ip banned') ||
    msg.includes('forbidden')
  );
}

export interface ShadowFeeMetrics {
  tpDistancePct: number | null;
  roundTripFeePct: number;
  netExpectedTpPct: number | null;
}

export function computeShadowFeeMetrics(
  entry: number | null,
  takeProfit: number | null,
  side: string,
  takerFeeRatePerSide: number = BYBIT_TAKER_FEE_RATE_PER_SIDE
): ShadowFeeMetrics {
  const rate = Number.isFinite(takerFeeRatePerSide) && takerFeeRatePerSide >= 0 ? takerFeeRatePerSide : BYBIT_TAKER_FEE_RATE_PER_SIDE;
  const roundTripFeePct = rate * 2 * 100;
  if (entry === null || takeProfit === null || !Number.isFinite(entry) || !Number.isFinite(takeProfit) || entry <= 0) {
    return { tpDistancePct: null, roundTripFeePct, netExpectedTpPct: null };
  }
  const tpDistancePct = side === 'SELL' ? ((entry - takeProfit) / entry) * 100 : ((takeProfit - entry) / entry) * 100;
  return { tpDistancePct, roundTripFeePct, netExpectedTpPct: tpDistancePct - roundTripFeePct };
}

export function buildShadowSnapshot(
  liveSnapshot: MarketSnapshot,
  shadowCandles: Partial<Record<Timeframe, NormalizedCandle[]>>
): MarketSnapshot {
  return {
    ...liveSnapshot,
    candles: { ...liveSnapshot.candles, ...shadowCandles },
  };
}

export interface ShadowFetchResult {
  candles: Partial<Record<Timeframe, NormalizedCandle[]>>;
  callsMade: number;
  rateLimitOrWafSeen: boolean;
  errors: string[];
}

export async function fetchShadowOnlyCandles(
  provider: { fetchCandles(symbol: string, timeframe: Timeframe, limit?: number): Promise<NormalizedCandle[]> },
  symbol: string,
  timeframes: readonly Timeframe[],
  limit: number = 200
): Promise<ShadowFetchResult> {
  const candles: Partial<Record<Timeframe, NormalizedCandle[]>> = {};
  const errors: string[] = [];
  let callsMade = 0;
  let rateLimitOrWafSeen = false;
  for (const tf of timeframes) {
    callsMade++;
    try {
      candles[tf] = await provider.fetchCandles(symbol, tf, limit);
    } catch (e: any) {
      if (isBybitRateLimitOrWafError(e)) rateLimitOrWafSeen = true;
      errors.push(`${tf}: ${e instanceof Error ? e.message : String(e)}`);
      candles[tf] = [];
    }
  }
  return { candles, callsMade, rateLimitOrWafSeen, errors };
}

export interface ShadowStrategyRegistryLike {
  createStrategy(id: string, configOverrides?: any): any;
}

export interface ShadowEvalDeps {
  registry: ShadowStrategyRegistryLike;
  snapshot: MarketSnapshot;
  strategyConfig?: any;
  accountBalance?: number;
  regime: MarketRegime | null;
  takerFeeRatePerSide?: number;
  emit: (strategyId: string, payload: Record<string, any>) => void;
  onError?: (strategyId: string, error: unknown) => void;
}

export interface ShadowEvalSummary {
  evaluated: number;
  signalsLogged: number;
  errors: number;
}

function toFiniteNumberOrNull(v: any): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

export function evaluateShadowTimeframes(deps: ShadowEvalDeps): ShadowEvalSummary {
  const context = new StrategyContext(deps.snapshot, deps.accountBalance).freeze();
  let evaluated = 0;
  let signalsLogged = 0;
  let errors = 0;

  for (const spec of SHADOW_TF_TABLE) {
    try {
      const strategy = deps.registry.createStrategy(spec.strategyId, deps.strategyConfig);
      if (!strategy) continue;
      evaluated++;
      const result: any = strategy.evaluate(context, spec.primary);
      const sig = result?.metadata?.signal;
      if (!result?.hasSignal || !sig || (sig.type !== 'BUY' && sig.type !== 'SELL')) continue;

      const entry = toFiniteNumberOrNull(sig.signalPrice ?? sig.entryPrice);
      const stopLoss = toFiniteNumberOrNull(sig.stopLoss);
      const takeProfit = toFiniteNumberOrNull(sig.takeProfit);
      const takerRate = deps.takerFeeRatePerSide;
      const fee = computeShadowFeeMetrics(entry, takeProfit, sig.type, takerRate);

      let regimeAllowed: boolean | null = null;
      let regimeReason: string | null = null;
      try {
        if (deps.regime) {
          const rc = MarketRegimeEngine.isStrategyAllowed(spec.strategyId, deps.regime);
          regimeAllowed = rc.allowed;
          regimeReason = rc.reason ?? null;
        } else {
          regimeAllowed = false;
          regimeReason = 'Market regime unavailable';
        }
      } catch {
        regimeAllowed = null;
        regimeReason = null;
      }

      let arbitrationPassed: boolean | null = null;
      let arbitrationGate: string | null = null;
      let arbitrationReasoning: string | null = null;
      try {
        const candidate = {
          ...result,
          metadata: { ...result.metadata, targetTimeframe: spec.primary, signal: sig },
        };
        const arb = DirectionalMtfArbitrator.evaluateCandidate(candidate, deps.snapshot, deps.regime);
        arbitrationPassed = arb.passed;
        arbitrationGate = arb.gate;
        arbitrationReasoning = arb.reasoning;
      } catch {
        arbitrationPassed = null;
        arbitrationGate = null;
        arbitrationReasoning = null;
      }

      deps.emit(spec.strategyId, {
        shadowOnly: true,
        discarded: true,
        strategy: spec.strategyId,
        primaryTimeframe: spec.primary,
        secondaryTimeframes: spec.secondaries.join(','),
        side: sig.type,
        confidence: toFiniteNumberOrNull(result.confidenceScore) ?? toFiniteNumberOrNull(sig.confidenceScore),
        entry,
        stopLoss,
        takeProfit,
        tpDistancePct: fee.tpDistancePct,
        roundTripFeePct: fee.roundTripFeePct,
        netExpectedTpPct: fee.netExpectedTpPct,
        takerFeeRatePerSide: typeof takerRate === 'number' && Number.isFinite(takerRate) ? takerRate : BYBIT_TAKER_FEE_RATE_PER_SIDE,
        regimeAllowed,
        regimeReason,
        arbitrationPassed,
        arbitrationGate,
        arbitrationReasoning,
      });
      signalsLogged++;
    } catch (e) {
      errors++;
      try {
        deps.onError?.(spec.strategyId, e);
      } catch {
        // Error reporting must never break the shadow loop.
      }
    }
  }

  return { evaluated, signalsLogged, errors };
}
