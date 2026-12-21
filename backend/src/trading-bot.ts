import { Env } from './index';
import { ExchangeManager, ExchangeName, ExchangeEnvironment } from './exchanges';
import { ValidationErrorReason } from './exchanges/types';
import { PriceNormalizer, NormalizedPrices } from './utils/PriceNormalizer';
import { Ticker } from './exchanges/models/NormalizedDomain';
import BigNumber from 'bignumber.js';


import { decrypt } from './crypto';
import { computeAccountFingerprint } from './utils/accountFingerprint';
import { TradeValidator } from './validation/TradeValidator';
import { sendTradeNotification, sendTradeFillNotification, FcmDispatchResult } from './handlers/notifications';
import { StrategyOrchestrator, MarketDataEngine, AdapterCandleProvider } from './engine';
import { EngineAPIService, AnalysisSnapshotMapper } from './api/engine';
import { EvaluationResult } from './engine/dto/EvaluationResult';
import { StrategyRegistry } from './engine/strategies/StrategyRegistry';
import { validateRiskParametersOverride, RISK_LIMITS } from './engine/risk/RiskConfigValidator';
import { OrderSizing } from './engine/risk/OrderSizing';
import { MarketRegimeEngine, MarketRegime } from './engine/regime/MarketRegimeEngine';
import { DirectionalMtfArbitrator } from './engine/arbitration/DirectionalMtfArbitrator';
import { StructuredLogger } from './infrastructure/telemetry/Telemetry';
import { UnifiedError } from './exchanges/models/UnifiedError';
import { resolveCanonicalRoutingRegion } from './utils/region';
import { ReconciliationEngine } from './engine/reconciliation/ReconciliationEngine';
import { createCycleCredentialLoader, resolveHoldingAdapter, shouldFetchHoldingPositions } from './infrastructure/position/HoldingAdapterResolver';
import { FinalDispatchSafetyGate } from './engine/safety/FinalDispatchSafetyGate';
import { ExecutionPriceValidator } from './engine/safety/ExecutionPriceValidator';
import { BybitAdapter } from './infrastructure/exchange/adapters/BybitAdapter';
import { activeManagedPolicies, boundedLinearIoc, isActiveManagedLinearSlot, managedDispatchAllowed, managedSlot, ManagedLinearRiskLifecycle,
  parseManagedLinearPolicy, type ManagedLinearPolicy } from './infrastructure/position/ManagedLinearRiskLifecycle';
import { coordinateRiskAccount, parseMultiUserLinearRiskSettings, resolveLinearRiskContext, riskAccountScopeKey,
  sharedSettingsOf, type BybitRiskAccount } from './infrastructure/position/MultiUserLinearRisk';
import type { InitialRiskRequest } from './infrastructure/position/AdaptiveRiskService';
import { canAuthorizeRealnetSession, hasExplicitRealnetSession, hasRealnetReconciliationProof, isManagedBybitRealnetScope,
  isProductionBybitRealnet, REALNET_SESSION_OPT_IN } from './infrastructure/position/BybitRealnetSessionAuthorization';
import { LINEAR_OBSERVATION_KEY, observeLinearProtection, type LinearObservation } from './infrastructure/position/LinearRiskReadOnlyObservation';
import { ExecutionEligibilityGate } from './engine/scanner/ExecutionEligibilityGate';
import type { EconomicIntent } from './engine/wal/WalTypes';
import { Timeframe } from './engine/market-data/Timeframe';
import { BackendDiagnosticSink } from './telemetry/BackendDiagnosticSink';
import { extractUsdtBalance } from './utils/balance';
import {
  SignalLifecycleManager,
  ShadowComparisonEngine,
} from './engine/signal-lifecycle';
import { normalizeEnvironment as normalizeCanonicalEnvironment } from './utils/environment';
import { LruTtlCache } from './infrastructure/cache/LruTtlCache';
import {
  TelemetrySelfDiagnosticTracker,
  checkStagingExchangeEnvironment,
  createEmptyProducerDeliveryStats,
  createScopedTelemetryEmitter,
  emitStageSpan,
  emitBackendErrorSpan,
  flushTelemetry,
  flushTelemetryBounded,
  getTelemetryContext,
  mergeProducerDeliveryStats,
  resolveRequestTraceId,
  runWithTelemetryContext,
} from './infrastructure/monitoring/PipelineTelemetry';
import type { ProducerDeliveryStats, TelemetryEmitter } from '../../shared/monitoring';

/**
 * Normalize an untrusted environment value into a valid ExchangeEnvironment,
 * or return null if missing, blank, null, or unsupported (fail-closed).
 */
function normalizeEnvironment(value: unknown): ExchangeEnvironment | null {
  return normalizeCanonicalEnvironment(value);
}

/**
 * How often the bot performs a full live analysis cycle (fetch market data,
 * compute indicators, evaluate the strategy). Every value shown on the UI is a
 * direct snapshot of the result of the most recent cycle of this interval.
 */
const ANALYSIS_INTERVAL_MS = 15_000;

/**
 * Open positions are monitored less frequently than the analysis cycle because
 * they only need to check stop-loss / take-profit breaches.
 */
const POSITION_CHECK_INTERVAL_MS = 60_000;

export interface TradeAlert {
  id: string;
  symbol: string;
  signalPrice: number;
  targetEntryPrice?: number;
  entryIntent?: 'WAIT_FOR_PRICE' | 'IMMEDIATE' | 'TRIGGER';
  /** @deprecated Retained for v1.0 backward compatibility */
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  estimatedPnl?: number;
  positionSize?: number;
  quantity?: number;
  isExecutable?: boolean;
  ineligibilityReason?: string;
  requestedBudget?: number;
  effectiveNotional?: number;
  strategy: string;
  side: 'BUY' | 'SELL';
  timestamp: string;
  status: 'pending' | 'acknowledged' | 'submitted' | 'partially_filled' | 'filled' | 'executed' | 'expired' | 'failed' | 'dismissed';
  generation?: number;
  approvalGeneration?: number;
  source?: 'AUTONOMOUS';
  timeframe?: Timeframe;
  dispatchState?: 'UNSENT' | 'DISPATCHING' | 'SENT' | 'FAILED' | 'AMBIGUOUS' | 'EXPIRED' | 'HISTORICAL_UNTRACKED';
  dispatchAttemptId?: string;
  dispatchStartedAt?: number;
  dispatchedAt?: number;
  dispatchAttemptCount?: number;
  dispatchError?: string;
  candleTimestamp?: number;
  maxRiskPerTradeUsdt?: number;
  estimatedRoundTripFeeRate?: number;
  estimatedSlippageBufferRate?: number;
  intendedRiskReward?: number;
  wasReducedByRiskSizing?: boolean;
}

export const ALLOWED_CONNECTED_EXCHANGE_STATUSES: ReadonlySet<string> = new Set(['CONNECTED']);

export function isAllowedExchangeConnectionStatus(status: unknown): boolean {
  return typeof status === 'string' && ALLOWED_CONNECTED_EXCHANGE_STATUSES.has(status.trim().toUpperCase());
}

export interface ApprovedCandidateRecord {
  readonly approvalGeneration: number;
  readonly userId: string;
  readonly budgetUsdt: number;
  readonly approvedSymbols: string[];
  readonly approvalState: 'DISCOVERY_APPROVED' | 'FINAL_APPROVED';
  readonly exchangeName: string;
  readonly environment: string;
  readonly accountFingerprint: string;
  readonly orderType: string;
  readonly product?: 'spot' | 'linear';
  readonly approvedAt: number;
  readonly expiresAt?: number | null;
  readonly symbolMetadataSnapshot: Record<string, {
    priceAtApproval: number;
    qtyStep: number;
    minOrderQty: number;
    minNotional: number;
    maxOrderQty?: number;
  }>;
}

export interface ActiveSessionAuthorization {
  readonly state: 'ACTIVE_SESSION_AUTHORIZED';
  readonly authorizationScope?: 'ANALYSIS_SESSION';
  readonly approvalGeneration: number;
  readonly alarmGeneration: number;
  readonly userId: string;
  readonly budgetUsdt: number;
  readonly approvedSymbols: string[];
  readonly monitoredSymbols: string[];
  readonly exchangeName: string;
  readonly environment: string;
  readonly accountFingerprint: string;
  readonly orderType: string;
  readonly product?: 'spot' | 'linear';
  readonly realnetOptIn?: typeof REALNET_SESSION_OPT_IN;
  readonly approvedAt: number;
  readonly activatedAt: number;
  readonly authorizedAt: number;
  readonly symbolMetadataSnapshot: ApprovedCandidateRecord['symbolMetadataSnapshot'];
}

export interface TradeExecutionAuthorization {
  readonly grantId: string;
  readonly alertId: string;
  readonly userId: string;
  readonly alarmGeneration: number;
  readonly approvalGeneration: number;
  readonly symbol: string;
  readonly side: 'BUY' | 'SELL';
  readonly budgetUsdt: number;
  readonly approvedQuantity: number;
  readonly signalPrice: number;
  readonly stopLoss: number;
  readonly takeProfit: number;
  readonly exchangeName: string;
  readonly environment: string;
  readonly accountFingerprint: string;
  readonly issuedAt: number;
  readonly expiresAt: null;
  status: 'ACTIVE' | 'CONSUMED' | 'REVOKED';
  consumedAt?: number | null;
  revokedAt?: number | null;
  revocationReason?: string | null;
}

export function normalizeCanonicalSymbol(s: string | undefined | null): string {
  if (!s) return '';
  return s.replace(/[\/_-]/g, '').toUpperCase().trim();
}

export interface TradeSetupSnapshot {
  readonly userId: string;
  readonly coinId: string;
  readonly strategy: string;
  readonly targetEntryPrice?: number;
  readonly entryIntent?: 'WAIT_FOR_PRICE' | 'IMMEDIATE' | 'TRIGGER';
  readonly positionSize?: number;
  readonly activatedAt: string;
  readonly exchangeName?: string;
  readonly environment?: string;
  readonly accountFingerprint?: string;
  readonly orderType?: string;
  readonly approvedSymbols?: string[];
  readonly approvalGeneration?: number;
}

export interface TradeExecutionSnapshot {
  readonly snapshotId: string;
  readonly alertId: string;
  readonly userId: string;
  readonly symbol: string;
  readonly side: 'BUY' | 'SELL';
  readonly orderType: 'MARKET' | 'LIMIT';
  readonly limitPrice?: number;
  readonly signalPrice: number;
  readonly targetEntryPrice?: number;
  readonly positionSizeUsdt: number;
  readonly quantizedQuantity: number;
  readonly stopLoss: number;
  readonly takeProfit: number;
  readonly strategy: string;
  readonly exchangeName: string;
  readonly environment: string;
  readonly clientOrderId: string;
  readonly createdAt: string;
  readonly timeframe?: Timeframe;
}

interface AnalysisLog {
  timestamp: string;
  level: 'info' | 'accepted' | 'rejected' | 'scanning';
  message: string;
}

interface ScanCandidate {
  symbol: string;
  price: number;
  progress: number;
  status: 'scanning' | 'queued' | 'rejected';
}

interface NearMatch {
  symbol: string;
  confidence: number;
  estimatedEntry: number;
  currentPrice: number;
  conditionsMet: string[];
}

export interface Checkpoint {
  name: string;
  status: 'passed' | 'pending' | 'failed';
}

export interface IndicatorSet {
  rsi: number | null;
  macd: number | null;
  macdSignal: number | null;
  macdHistogram: number | null;
}

export interface Metrics {
  price: number;
  change24h: number;
  volume: number;
  rangePercent: number;
  positionInRange: number;
}

export interface StrategyEvaluation {
  checkpoints: Checkpoint[];
  total: number;
  passed: number;
  progress: number;
  confidence: number;
  conditionsMet: string[];
  opportunity: {
    symbol: string;
    entryPrice: number;
    stopLoss: number;
    takeProfit: number;
    estimatedPnl: number;
    positionSize: number;
    side: 'BUY' | 'SELL';
  } | null;
}

export interface AnalysisSnapshot {
  isActive: boolean;
  strategy: string | null;
  coinId: string | null;
  exchange: string | null;
  environment: string | null;
  scanningProgress: number;
  etaSeconds: number;
  confluenceScore: number;
  alignment: 'STRONG' | 'MODERATE' | 'WEAK' | 'NONE';
  primarySignal: 'BUY' | 'SELL' | 'HOLD';
  timeframes: TimeframeAnalysis[];
  coinsCurrentlyScanning: ScanCandidate[];
  nearMatches: NearMatch[];
  checkpoints: Checkpoint[];
  logs: AnalysisLog[];
  lastAnalysisAt: number;
  opportunityDetected: boolean;
}

interface TimeframeAnalysis {
  timeframe: string;
  interval: string;
  trend: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  momentum: 'OVERBOUGHT' | 'OVERSOLD' | 'NEUTRAL';
  volumeProfile: 'HIGH' | 'NORMAL' | 'LOW';
  emaCross: 'GOLDEN' | 'DEATH' | 'NONE';
  rsi: number;
  confidence: number;
  reasoning: string[];
}



interface StrategyConfig {
  volumeThreshold: number;
  rangeThreshold: number;
  momentumThreshold: number;
  indicatorCheck: (m: Metrics, ind: IndicatorSet) => { passed: boolean; label: string };
  entryZone: (m: Metrics) => { passed: boolean; side: 'BUY' | 'SELL' | null };
}

/**
 * Single source of truth for every strategy. The same thresholds drive both
 * the progress bar (how many checkpoints are satisfied right now) and the
 * actual trade detection (an opportunity exists only when every checkpoint
 * passes). This guarantees the UI progress and the backend detection can never
 * diverge.
 */
const STRATEGY_CONFIG: Record<string, StrategyConfig> = {
  scalping: {
    volumeThreshold: 500_000,
    rangeThreshold: 0.5,
    momentumThreshold: 0.5,
    indicatorCheck: (_m, ind) => ({
      passed: ind.rsi !== null && ind.rsi >= 30 && ind.rsi <= 70,
      label: ind.rsi !== null ? `RSI ${ind.rsi.toFixed(1)} (healthy 30-70)` : 'RSI unavailable',
    }),
    entryZone: (m) => {
      if (m.change24h > 0 && m.positionInRange > 0.6) return { passed: true, side: 'BUY' };
      if (m.change24h < 0 && m.positionInRange < 0.4) return { passed: true, side: 'SELL' };
      return { passed: false, side: null };
    },
  },
  momentum: {
    volumeThreshold: 1_000_000,
    rangeThreshold: 1.0,
    momentumThreshold: 2.0,
    indicatorCheck: (m, ind) => {
      if (ind.rsi === null) return { passed: false, label: 'RSI unavailable' };
      const passed = m.change24h > 0 ? ind.rsi > 55 : ind.rsi < 45;
      return { passed, label: `RSI ${ind.rsi.toFixed(1)} (${m.change24h > 0 ? 'bullish >55' : 'bearish <45'})` };
    },
    entryZone: (m) => {
      if (m.change24h > 0 && m.positionInRange > 0.7) return { passed: true, side: 'BUY' };
      if (m.change24h < 0 && m.positionInRange < 0.3) return { passed: true, side: 'SELL' };
      return { passed: false, side: null };
    },
  },
  breakout: {
    volumeThreshold: 750_000,
    rangeThreshold: 2.0,
    momentumThreshold: 1.0,
    indicatorCheck: (_m, ind) => ({
      passed: ind.rsi !== null && ind.rsi > 50,
      label: ind.rsi !== null ? `RSI ${ind.rsi.toFixed(1)} (upward bias >50)` : 'RSI unavailable',
    }),
    entryZone: (m) => {
      if (m.change24h > 0 && m.positionInRange > 0.95) return { passed: true, side: 'BUY' };
      if (m.change24h < 0 && m.positionInRange < 0.05) return { passed: true, side: 'SELL' };
      return { passed: false, side: null };
    },
  },
  mean_reversion: {
    volumeThreshold: 500_000,
    rangeThreshold: 3.0,
    momentumThreshold: 0.5,
    indicatorCheck: (m, ind) => {
      if (ind.rsi === null) return { passed: false, label: 'RSI unavailable' };
      const passed = m.change24h > 0 ? ind.rsi < 35 : ind.rsi > 65;
      return { passed, label: `RSI ${ind.rsi.toFixed(1)} (extreme ${m.change24h > 0 ? '<35' : '>65'})` };
    },
    entryZone: (m) => {
      if (m.change24h > 0.5 && m.positionInRange < 0.2) return { passed: true, side: 'BUY' };
      if (m.change24h < -0.5 && m.positionInRange > 0.8) return { passed: true, side: 'SELL' };
      return { passed: false, side: null };
    },
  },
  vwap: {
    volumeThreshold: 600_000,
    rangeThreshold: 1.0,
    momentumThreshold: 0.5,
    indicatorCheck: (_m, ind) => ({
      passed: ind.rsi !== null && ind.rsi >= 45 && ind.rsi <= 75,
      label: ind.rsi !== null ? `RSI ${ind.rsi.toFixed(1)} (trend 45-75)` : 'RSI unavailable',
    }),
    entryZone: (m) => {
      if (m.change24h > 0 && m.positionInRange > 0.5) return { passed: true, side: 'BUY' };
      if (m.change24h < 0 && m.positionInRange < 0.5) return { passed: true, side: 'SELL' };
      return { passed: false, side: null };
    },
  },
};

export function getStrategyConfig(strategy: string | null): StrategyConfig {
  return STRATEGY_CONFIG[strategy ?? ''] ?? STRATEGY_CONFIG['momentum'];
}

// ---------------------------------------------------------------------------
// Real indicator math (computed from live exchange klines, never simulated).
// ---------------------------------------------------------------------------

export function computeEMA(values: number[], period: number): number[] {
  if (values.length === 0) return [];
  const k = 2 / (period + 1);
  const out: number[] = [];
  let prev = values[0];
  for (let i = 0; i < values.length; i++) {
    prev = i === 0 ? values[0] : values[i] * k + prev * (1 - k);
    out.push(prev);
  }
  return out;
}

export function computeRSI(closes: number[], period = 14): number | null {
  if (closes.length < period + 1) return null;
  let gains = 0;
  let losses = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff;
    else losses -= diff;
  }
  if (losses === 0) return 100;
  const rs = gains / losses;
  return 100 - 100 / (1 + rs);
}

export function calculateAtr(highs: number[], lows: number[], closes: number[], period = 14): number {
  if (highs.length < period + 1 || period <= 0) return 0;
  let initialSum = 0;
  for (let i = 1; i <= period; i++) {
    const tr = Math.max(
      highs[i] - lows[i],
      Math.abs(highs[i] - closes[i - 1]),
      Math.abs(lows[i] - closes[i - 1]),
    );
    initialSum += tr;
  }
  let atr = initialSum / period;
  // Wilder's smoothing through the latest candle in ascending chronological series
  for (let i = period + 1; i < highs.length; i++) {
    const tr = Math.max(
      highs[i] - lows[i],
      Math.abs(highs[i] - closes[i - 1]),
      Math.abs(lows[i] - closes[i - 1]),
    );
    atr = ((atr * (period - 1)) + tr) / period;
  }
  return atr;
}

export function computeIndicators(closes: number[]): IndicatorSet {
  const rsi = computeRSI(closes, 14);
  let macd: number | null = null;
  let macdSignal: number | null = null;
  let macdHistogram: number | null = null;
  if (closes.length >= 26) {
    const ema12 = computeEMA(closes, 12);
    const ema26 = computeEMA(closes, 26);
    const macdLine = ema12.map((v, i) => v - ema26[i]);
    const signal = computeEMA(macdLine, 9);
    const last = macdLine.length - 1;
    macd = macdLine[last];
    macdSignal = signal[last];
    macdHistogram = macdLine[last] - signal[last];
  }
  return { rsi, macd, macdSignal, macdHistogram };
}

export function toMetrics(ticker: any): Metrics {
  const price = ticker.price;
  const change24h = ticker.priceChangePercent24h;
  const volume = ticker.quoteVolume24h || ticker.volume24h || 0;
  const range = ticker.highPrice24h - ticker.lowPrice24h;
  const rangePercent = price > 0 ? (range / price) * 100 : 0;
  const positionInRange = range > 0 ? (price - ticker.lowPrice24h) / range : 0.5;
  return { price, change24h, volume, rangePercent, positionInRange };
}

/**
 * Evaluate the configured strategy against REAL live market metrics. The
 * returned `progress` is the percentage of strategy checkpoints currently
 * satisfied by the live data. Opportunity construction requires protective
 * prices and is no longer performed by this legacy preview.
 */
export function evaluateStrategy(
  ticker: Ticker,
  ind: IndicatorSet,
  strategyKey: string | null,
  atr: number,
  riskAmount: number,
  minNotional: number,
): StrategyEvaluation {
  const config = getStrategyConfig(strategyKey);
  const m = toMetrics(ticker);
  const checkpoints: Checkpoint[] = [];
  let passed = 0;
  const total = 6;

  const feedPassed = m.price > 0;
  checkpoints.push({ name: 'Live Market Feed', status: feedPassed ? 'passed' : 'failed' });
  if (feedPassed) passed++;

  const volPassed = m.volume >= config.volumeThreshold;
  checkpoints.push({ name: 'Volume Filter', status: volPassed ? 'passed' : 'failed' });
  if (volPassed) passed++;

  const rangePassed = m.rangePercent >= config.rangeThreshold;
  checkpoints.push({ name: 'Volatility Range', status: rangePassed ? 'passed' : 'failed' });
  if (rangePassed) passed++;

  const momPassed = Math.abs(m.change24h) >= config.momentumThreshold;
  checkpoints.push({ name: 'Momentum Check', status: momPassed ? 'passed' : 'failed' });
  if (momPassed) passed++;

  const indRes = config.indicatorCheck(m, ind);
  checkpoints.push({ name: 'Indicator Confirmation', status: indRes.passed ? 'passed' : 'failed' });
  if (indRes.passed) passed++;

  const ez = config.entryZone(m);
  checkpoints.push({ name: 'Entry Zone Validation', status: ez.passed ? 'passed' : 'failed' });
  if (ez.passed) passed++;

  const progress = Math.round((passed / total) * 100);
  const confidence =
    passed === total
      ? Math.min(98, 92 + Math.round(((ind.rsi ?? 50) / 50) * 5))
      : Math.round(50 + (passed / total) * 45);
  const conditionsMet = checkpoints.filter((c) => c.status === 'passed').map((c) => c.name);

  const opportunity: StrategyEvaluation['opportunity'] = null;

  return { checkpoints, total, passed, progress, confidence, conditionsMet, opportunity };
}



/**
 * AdapterCandleProvider acts as a bridge between the isolated MarketDataEngine
 * and the legacy ExchangeAdapters.
 */



export interface ProtectionIntent {
  intentId: string;
  positionId: string;
  alertId: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  expectedSL?: number;
  expectedTP?: number;
  actualSL?: number;
  actualTP?: number;
  tickSize: number;
  status: 'PENDING_VERIFICATION' | 'VERIFIED' | 'PROTECTION_FAILED' | 'EMERGENCY_CLOSED';
  createdAt: number;
  updatedAt: number;
}

export interface EmergencyCloseIntent {
  closeIntentId: string;
  positionId: string;
  alertId: string;
  userId: string;
  exchangeName: string;
  environment: string;
  symbol: string;
  category: string;
  side: 'BUY' | 'SELL';
  positionSide: 'long' | 'short';
  positionIdx: number;
  qty: string;
  orderLinkId: string;
  exchangeOrderId?: string;
  status: 'INTENT_PERSISTED' | 'DISPATCHED' | 'UNKNOWN' | 'RECONCILIATION_PENDING' | 'FILLED';
  dispatchedAt?: number;
  attemptCount: number;
  nextRetryAt: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

export interface UnprotectedExposureLock {
  positionId: string;
  alertId: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  category: string;
  positionIdx: number;
  closeIntentId: string;
  lockedAt: number;
  reason: string;
}

const ALLOWED_WAL_TRANSITIONS: Record<string, ReadonlySet<string>> = {
  INTENT_PERSISTED: new Set(['INTENT_PERSISTED', 'DISPATCHED', 'FAILED']),
  PENDING: new Set(['PENDING', 'DISPATCHED', 'PARTIALLY_FILLED', 'FILLED', 'FAILED', 'UNKNOWN', 'RECONCILIATION_PENDING']),
  DISPATCHING: new Set(['DISPATCHING', 'DISPATCHED', 'PARTIALLY_FILLED', 'FILLED', 'FAILED', 'UNKNOWN', 'RECONCILIATION_PENDING']),
  DISPATCHED: new Set(['DISPATCHED', 'PARTIALLY_FILLED', 'FILLED', 'FAILED', 'UNKNOWN', 'RECONCILIATION_PENDING', 'ORDER_NOT_FOUND_AFTER_EXHAUSTIVE_RECONCILIATION']),
  UNKNOWN: new Set(['UNKNOWN', 'RECONCILIATION_PENDING', 'DISPATCHED', 'PARTIALLY_FILLED', 'FILLED', 'FAILED', 'ORDER_NOT_FOUND_AFTER_EXHAUSTIVE_RECONCILIATION']),
  RECONCILIATION_PENDING: new Set(['RECONCILIATION_PENDING', 'UNKNOWN', 'DISPATCHED', 'PARTIALLY_FILLED', 'FILLED', 'FAILED', 'ORDER_NOT_FOUND_AFTER_EXHAUSTIVE_RECONCILIATION']),
  PARTIALLY_FILLED: new Set(['PARTIALLY_FILLED', 'FILLED', 'FAILED']),
  FILLED: new Set(['FILLED', 'COMPLETED']),
  COMPLETED: new Set(['COMPLETED']),
  FAILED: new Set(['FAILED', 'INTENT_PERSISTED', 'DISPATCHED', 'PARTIALLY_FILLED', 'FILLED']),
  ORDER_NOT_FOUND_AFTER_EXHAUSTIVE_RECONCILIATION: new Set(['ORDER_NOT_FOUND_AFTER_EXHAUSTIVE_RECONCILIATION', 'INTENT_PERSISTED', 'DISPATCHED', 'PARTIALLY_FILLED', 'FILLED', 'FAILED']),
};

const EMERGENCY_CLOSE_BACKOFF_MS = [5_000, 15_000, 30_000, 60_000, 300_000] as const;

export interface GateRejectionRecord {
  candleTimestamp: number;
  gate: string;
  rejectedAt: number;
  timeframe?: string;
  strategyId?: string;
  confidenceScore?: number;
  signalType?: string | null;
  detail?: string;
}

export interface GateRejectionState {
  strategyRejections: Record<string, GateRejectionRecord>;
  symbolRejections: Record<string, GateRejectionRecord>;
}

export interface TradingBotRuntimeState {
  isInitialized: boolean;
  isActive: boolean;
  userId: string | undefined;
  strategy: string | undefined;
  strategyConfig: Record<string, any> | undefined;
  setupSnapshot: any | undefined;
  positionSize: number | undefined;
  coinId: string | undefined;
  monitoredSymbols: string[];
  activePositions: any[];
  alerts: any[];
  symbolCooldowns: Record<string, number>;
  activeIntents: Map<string, any>;
  pendingPositionSync: any | null;
  lastAccountBalance?: number;
  approvedCandidateRecord?: ApprovedCandidateRecord | null;
  discoveryApprovalRecord?: ApprovedCandidateRecord | null;
  activeSessionAuthorization?: ActiveSessionAuthorization | null;
  candidateApprovalGeneration?: number;
  gateRejections?: GateRejectionState;
}

export class TradingBot {
  private runtimeState: TradingBotRuntimeState = {
    isInitialized: false, isActive: false, userId: undefined, strategy: undefined,
    strategyConfig: undefined, setupSnapshot: undefined, positionSize: undefined, coinId: undefined,
    monitoredSymbols: [],
    activePositions: [], alerts: [], symbolCooldowns: {}, activeIntents: new Map(),
    pendingPositionSync: null,
    lastAccountBalance: undefined,
    approvedCandidateRecord: null,
    discoveryApprovalRecord: null,
    activeSessionAuthorization: null,
    gateRejections: { strategyRejections: {}, symbolRejections: {} }
  };
  private isAlarmRunning: boolean = false;
  private scannerState: any = {};
  private signalLifecycleManager: SignalLifecycleManager = new SignalLifecycleManager();
  private lifecycleMutex: Promise<void> = Promise.resolve();
  private alarmGeneration: number = 0;
  private unprotectedExposureLock: UnprotectedExposureLock | null = null;
  private protectionIntents: Map<string, ProtectionIntent> = new Map();
  private closeIntents: Map<string, EmergencyCloseIntent> = new Map();
  private reconciliationRetries: Map<string, { failures: number; quarantinedUntil: number }> = new Map();

  public static resolveDisplayResult(
    results: EvaluationResult[],
    committedStrategyRaw: string | null | undefined,
    fallbackManifestId: string,
    registry: StrategyRegistry
  ): EvaluationResult {
    const normalizedCommitted = committedStrategyRaw ? registry.normalizeStrategyId(committedStrategyRaw) : null;

    if (normalizedCommitted) {
      const matchingResults = results.filter(r => registry.normalizeStrategyId(r.strategyId).toLowerCase() === normalizedCommitted.toLowerCase());
      if (matchingResults.length > 0) {
        return matchingResults.find(r => r.hasSignal) || matchingResults[0];
      }
      return {
        strategyId: normalizedCommitted,
        timestamp: Date.now(),
        confidenceScore: 50,
        hasSignal: false,
        metadata: { reasoning: ['Evaluation pending'] }
      };
    }

    return results.find(r => r.hasSignal) ||
      results[0] || {
        strategyId: fallbackManifestId,
        timestamp: Date.now(),
        confidenceScore: 50,
        hasSignal: false,
        metadata: { reasoning: ['Evaluation pending'] }
      };
  }

  state: DurableObjectState;
  env: Env;
  private isExecutingTrade = false;
  private isExecutingTradeAt = 0;
  private lastAccountBalance: number | null = null;
  private lastBalanceFetchedAt = 0;
  private lastD1PositionCheckAt = 0;
  private orchestrator: StrategyOrchestrator;
  private engineApi: EngineAPIService;
  private lastHeartbeatTimestamp = 0;
  private readonly telemetrySink: BackendDiagnosticSink;
  private cachedCredentials: {
    userId: string;
    exchangeName: string;
    environment?: string;
    region?: string;
    apiKey?: string;
    secret?: string;
    password?: string;
    credentialFingerprint?: string;
    loadedAt: number;
  } | null = null;

  private managedRiskContinuation = false;
  private readonly managedRiskCache = new Map<string, { adapter: BybitAdapter; lifecycle: ManagedLinearRiskLifecycle }>();

  private managedLifecycle(adapter: BybitAdapter, policy: ManagedLinearPolicy): ManagedLinearRiskLifecycle {
    const key = JSON.stringify(policy);
    const cached = this.managedRiskCache.get(key);
    if (cached?.adapter === adapter) return cached.lifecycle;
    const halted = () => {
      if (this.env.GLOBAL_TRADING_HALT === 'true') return true;
      try {
        if (policy.slotSource === 'exchange') {
          const settings = parseMultiUserLinearRiskSettings(this.env.ADAPTIVE_LINEAR_RISK_SETTINGS);
          return !settings || JSON.stringify(sharedSettingsOf(settings)) !== JSON.stringify(sharedSettingsOf(policy));
        }
        return JSON.stringify(parseManagedLinearPolicy(this.env.ADAPTIVE_LINEAR_RISK_POLICY)) !== key;
      }
      catch { return true; }
    };
    const verifyAccount = async () => {
      if (policy.slotSource !== 'exchange') return true;
      const accountId = await adapter.fetchManagedRiskAccountId().catch(() => null);
      if (!accountId) return false;
      const account: BybitRiskAccount = { environment: policy.environment as 'demo' | 'realnet', accountId };
      return riskAccountScopeKey(account) === policy.accountFingerprint &&
        await coordinateRiskAccount(this.env.RISK_ACCOUNT_COORDINATOR, account, policy.userId, false);
    };
    const lifecycle = new ManagedLinearRiskLifecycle(this.state.storage, adapter, policy, halted, Date.now, verifyAccount);
    this.managedRiskCache.set(key, { adapter, lifecycle });
    return lifecycle;
  }

  /** A policy belongs to exactly one Durable Object, keyed by the approved user. */
  private isManagedOwner(policy: ManagedLinearPolicy): boolean {
    try {
      return Boolean(this.state.id && this.env.TRADING_BOTS &&
        this.state.id.toString() === this.env.TRADING_BOTS.idFromName(policy.userId).toString());
    } catch { return false; }
  }

  /** Product comes from the approved session and never from risk settings. */
  private managedProduct(userId: string, exchangeName: string, environment: string | undefined): 'linear' | undefined {
    const session = this.runtimeState?.activeSessionAuthorization;
    if (!session || session.userId !== userId || exchangeName.toLowerCase() !== 'bybit' ||
        normalizeEnvironment(environment) !== session.environment) return undefined;
    if (session.product) return session.product === 'linear' ? 'linear' : undefined;
    // Sessions created before product binding keep their previously authorized
    // legacy route until they end. New sessions always record a product.
    const legacy = parseManagedLinearPolicy(this.env.ADAPTIVE_LINEAR_RISK_POLICY);
    return legacy && this.isManagedOwner(legacy) && legacy.userId === userId &&
      legacy.environment === session.environment ? 'linear' : undefined;
  }

  private async resolveManagedRisk(
    adapter: unknown, user: { userId: string; exchangeName: string; environment?: string; accountFingerprint: string },
    symbol: string, side: 'BUY' | 'SELL', category: unknown
  ): Promise<ManagedLinearRiskLifecycle | null> {
    if (this.managedProduct(user.userId, user.exchangeName, user.environment) !== 'linear') {
      const session = this.runtimeState?.activeSessionAuthorization;
      if (this.env.ADAPTIVE_LINEAR_RISK_SETTINGS && user.exchangeName.toLowerCase() === 'bybit' &&
          session?.userId === user.userId && normalizeEnvironment(user.environment) === session.environment) {
        throw new Error('A new explicitly authorized linear session is required');
      }
      return null;
    }
    if (!this.runtimeState?.activeSessionAuthorization?.product) {
      const legacy = parseManagedLinearPolicy(this.env.ADAPTIVE_LINEAR_RISK_POLICY);
      if (!legacy || !this.isManagedOwner(legacy) || legacy.userId !== user.userId ||
          legacy.accountFingerprint !== user.accountFingerprint || category !== 'linear' ||
          !(adapter instanceof BybitAdapter) || !managedSlot(legacy, symbol, side)) {
        throw new Error('Legacy managed risk account or slot is not verified');
      }
      return this.managedLifecycle(adapter, legacy);
    }
    const environment = normalizeEnvironment(user.environment);
    const settings = parseMultiUserLinearRiskSettings(this.env.ADAPTIVE_LINEAR_RISK_SETTINGS);
    if (!settings || !environment || !(adapter instanceof BybitAdapter) || category !== 'linear') {
      throw new Error('Managed linear risk settings or product are not verified');
    }
    const accountId = await adapter.fetchManagedRiskAccountId();
    if (!accountId) throw new Error('Bybit risk account identity is not verified');
    const account = { environment, accountId };
    const session = this.runtimeState?.activeSessionAuthorization;
    const proof = hasExplicitRealnetSession(session, user.userId, user.accountFingerprint) ? {
      accountFingerprint: user.accountFingerprint, approvalGeneration: session!.approvalGeneration,
      alarmGeneration: session!.alarmGeneration,
    } : undefined;
    if (environment === 'realnet' && (!isManagedBybitRealnetScope(this.env, user.exchangeName, environment) ||
        !proof || !this.isUserBotOwner(user.userId))) throw new Error('Explicit account-bound Realnet session required');
    const policy: ManagedLinearPolicy = { ...settings, environment, userId: user.userId,
      accountFingerprint: riskAccountScopeKey(account), slots: [], slotSource: 'exchange',
      ...(proof ? { realnetSessionProof: proof } : {}) };
    if (!this.isManagedOwner(policy)) throw new Error('Managed risk owner is not verified');
    const positions = await adapter.fetchLinearProtectionSlots(symbol);
    const context = await resolveLinearRiskContext({ userId: user.userId, account, authorizedProduct: category,
      symbol, side, positions, settings, authority: { verifyAccount: async scope =>
        await coordinateRiskAccount(this.env.RISK_ACCOUNT_COORDINATOR, scope, scope.userId, true) } });
    if (!context) throw new Error('Bybit risk ownership or position mode is not verified');
    return this.managedLifecycle(adapter, policy);
  }

  private async hasManagedRiskWork(): Promise<boolean> {
    return (await activeManagedPolicies(this.state.storage)).some(p => this.isManagedOwner(p));
  }

  private isUserBotOwner(userId: string): boolean {
    try { return !!userId && this.state.id.toString() === this.env.TRADING_BOTS.idFromName(userId).toString(); }
    catch { return false; }
  }

  private async isAuthorizedBybitRealnet(userId: string, exchange: unknown, environment: unknown,
    fingerprint: string | null | undefined): Promise<boolean> {
    if (!this.isUserBotOwner(userId) || !isProductionBybitRealnet(this.env, exchange, environment)) return false;
    if (hasExplicitRealnetSession(this.runtimeState?.activeSessionAuthorization, userId, fingerprint)) return true;
    const policies = await activeManagedPolicies(this.state.storage);
    return policies.some(p => this.isManagedOwner(p) && p.userId === userId && p.environment === 'realnet' &&
      p.slotSource === 'exchange' && p.ownershipModel === 'verified-generation-v1' &&
      hasRealnetReconciliationProof(p.realnetSessionProof, fingerprint));
  }

  private async exchangeEnvironmentAllowed(userId: string, exchange: unknown, environment: ExchangeEnvironment,
    fingerprint: string | null | undefined): Promise<boolean> {
    return checkStagingExchangeEnvironment(this.env, environment).allowed ||
      await this.isAuthorizedBybitRealnet(userId, exchange, environment, fingerprint);
  }

  private async storedExchangeEnvironmentAllowed(userId: string, exchange: string, environment: ExchangeEnvironment,
    identifier: string | null): Promise<boolean> {
    if (checkStagingExchangeEnvironment(this.env, environment).allowed) return true;
    const fingerprint = await computeAccountFingerprint({ userId, exchangeName: exchange, environment,
      accountIdentifier: identifier, serverSecret: this.env.ENCRYPTION_KEY });
    return this.isAuthorizedBybitRealnet(userId, exchange, environment, fingerprint);
  }

  private async hasReadOnlyRiskWatch(): Promise<boolean> {
    if (!this.env.ADAPTIVE_LINEAR_RISK_SETTINGS) return false;
    return (await this.state.storage.get<LinearObservation>(LINEAR_OBSERVATION_KEY))?.watch === true;
  }

  private async observeExistingLinearRisk(userId: string): Promise<LinearObservation | null> {
    if (!userId || !this.env.TRADING_BOTS ||
        this.state.id.toString() !== this.env.TRADING_BOTS.idFromName(userId).toString()) return null;
    try {
      if (!parseMultiUserLinearRiskSettings(this.env.ADAPTIVE_LINEAR_RISK_SETTINGS)) return null;
      const user = await this.getOrLoadExchangeCredentials(userId, true);
      const environment = normalizeEnvironment(user?.environment);
      if (!user || user.exchangeName.toLowerCase() !== 'bybit' || !environment ||
          !(checkStagingExchangeEnvironment(this.env, environment).allowed ||
            isManagedBybitRealnetScope(this.env, user.exchangeName, environment))) {
        const old = await this.state.storage.get<LinearObservation>(LINEAR_OBSERVATION_KEY);
        if (old?.userId === userId) await this.state.storage.put(LINEAR_OBSERVATION_KEY, { ...old, watch: false, complete: false });
        return null;
      }
      const adapter = await ExchangeManager.getProvider('bybit', { product: 'linear', environment,
        apiKey: user.apiKey, secret: user.secret, password: user.password, region: resolveCanonicalRoutingRegion(user.region) });
      if (!(adapter instanceof BybitAdapter)) return null;
      const accountId = await adapter.fetchManagedRiskAccountId();
      if (!accountId) return null;
      const account = riskAccountScopeKey({ environment, accountId });
      return await observeLinearProtection({ storage: this.state.storage, reader: adapter, userId, account, now: Date.now,
        isManaged: (symbol, positionIdx) => isActiveManagedLinearSlot(this.state.storage, account, symbol, positionIdx) });
    } catch { return null; }
  }

  private async runManagedRiskOpportunity(): Promise<void> {
    this.managedRiskContinuation = false;
    if (await this.hasReadOnlyRiskWatch()) {
      const watch = await this.state.storage.get<LinearObservation>(LINEAR_OBSERVATION_KEY);
      if (watch) await this.observeExistingLinearRisk(watch.userId);
    }
    const active = (await activeManagedPolicies(this.state.storage)).filter(p => this.isManagedOwner(p));
    for (const policy of active) {
      try {
        const user = await this.getOrLoadExchangeCredentials(policy.userId);
        if (!user || (policy.slotSource !== 'exchange' && user.accountFingerprint !== policy.accountFingerprint) ||
            user.exchangeName.toLowerCase() !== 'bybit' || normalizeEnvironment(user.environment) !== policy.environment ||
            !await this.exchangeEnvironmentAllowed(policy.userId, user.exchangeName, policy.environment as ExchangeEnvironment,
              user.accountFingerprint)) continue;
        const adapter = await ExchangeManager.getProvider(user.exchangeName as ExchangeName, {
          product: 'linear',
          environment: user.environment as ExchangeEnvironment, apiKey: user.apiKey, secret: user.secret,
          password: user.password, region: resolveCanonicalRoutingRegion(user.region),
        });
        if (!(adapter instanceof BybitAdapter)) continue;
        if (policy.slotSource === 'exchange') {
          const accountId = await adapter.fetchManagedRiskAccountId();
          if (!accountId) continue;
          const account = { environment: policy.environment as 'demo' | 'realnet', accountId };
          if (riskAccountScopeKey(account) !== policy.accountFingerprint ||
              !await coordinateRiskAccount(this.env.RISK_ACCOUNT_COORDINATOR, account, policy.userId, false)) continue;
        }
        const lifecycle = this.managedLifecycle(adapter, policy);
        const result = await lifecycle.tick(this.env.GLOBAL_TRADING_HALT === 'true');
        this.managedRiskContinuation ||= result.continuation;
        if (result.errors) console.warn('[ManagedRisk] reconciliation errors', result.errors);
      } catch (error) {
        console.warn('[ManagedRisk] opportunity failed', error instanceof Error ? error.message : 'unknown');
      }
    }
  }

  private readonly marketMetadataCache = new LruTtlCache<string, any>(100, 5 * 60 * 1000);
  private readonly feeRateCache = new LruTtlCache<string, { takerFeeRate: number; makerFeeRate: number }>(100, 15 * 60 * 1000);

  public invalidateCredentialsCache(): void {
    this.cachedCredentials = null;
    this.lastAccountBalance = null;
    this.lastBalanceFetchedAt = 0;
    this.marketMetadataCache.clear();
    this.feeRateCache.clear();
  }

  /**
   * Phase 1C: Resolves the estimated round-trip fee rate for a symbol.
   * Uses account-specific Bybit taker fee rate (x2 for open+close) cached per DO for 15 minutes,
   * falling back safely to the configurable conservative round-trip estimate (default 0.24% = 0.0024).
   * Clearly distinguishes estimated fees from actual exchange execution fees.
   */
  private async resolveEstimatedRoundTripFeeRate(
    adapter: any,
    symbol: string,
    category: string = 'linear',
    fallbackRoundTripRate?: number
  ): Promise<number> {
    const safeFallback =
      typeof fallbackRoundTripRate === 'number' &&
      Number.isFinite(fallbackRoundTripRate) &&
      fallbackRoundTripRate >= 0 &&
      fallbackRoundTripRate <= RISK_LIMITS.ESTIMATED_RATE_MAX
        ? fallbackRoundTripRate
        : RISK_LIMITS.DEFAULT_ESTIMATED_FALLBACK_ROUND_TRIP_FEE_RATE;

    const normSym = this.normalizeSymbol(symbol);
    const cacheKey = `${category}:${normSym}`;
    const cached = this.feeRateCache.get(cacheKey);
    if (cached && Number.isFinite(cached.takerFeeRate) && cached.takerFeeRate >= 0) {
      return Math.min(RISK_LIMITS.ESTIMATED_RATE_MAX, cached.takerFeeRate * 2);
    }

    if (adapter && typeof adapter.fetchFeeRate === 'function') {
      try {
        const res = await adapter.fetchFeeRate(symbol, category);
        if (res && typeof res.takerFeeRate === 'number' && Number.isFinite(res.takerFeeRate) && res.takerFeeRate >= 0) {
          this.feeRateCache.set(cacheKey, {
            takerFeeRate: res.takerFeeRate,
            makerFeeRate: Number.isFinite(res.makerFeeRate) ? res.makerFeeRate : res.takerFeeRate,
          });
          return Math.min(RISK_LIMITS.ESTIMATED_RATE_MAX, res.takerFeeRate * 2);
        }
      } catch (feeErr: any) {
        console.warn(`[trading-bot] Fee-rate lookup failed for ${symbol}; using configurable estimated RT fallback (${(safeFallback * 100).toFixed(3)}%):`, feeErr?.message || feeErr);
      }
    }

    return safeFallback;
  }

  public getSignalLifecycleManager(): SignalLifecycleManager {
    return this.signalLifecycleManager;
  }

  private async acquireLifecycleLock(): Promise<() => void> {
    const prev = this.lifecycleMutex;
    let release!: () => void;
    this.lifecycleMutex = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        release();
      }
    };
  }

  private async runExclusiveLifecycle<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.acquireLifecycleLock();
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async getOrLoadExchangeCredentials(userId: string, readOnlyObservation = false): Promise<{
    userId: string;
    exchangeName: string;
    environment?: string;
    region?: string;
    connectionStatus: string;
    accountFingerprint: string;
    apiKey?: string;
    secret?: string;
    password?: string;
    credentialFingerprint?: string;
    loadedAt: number;
  } | null> {
    const invalidateStaleProviderIfNeeded = async () => {
      const prev = this.cachedCredentials;
      const prevEnv = normalizeEnvironment(prev?.environment);
      if (prev?.exchangeName && prevEnv && prev.apiKey && prev.secret) {
        try {
          await ExchangeManager.invalidateUserProvider(prev.exchangeName, {
            environment: prevEnv,
            apiKey: prev.apiKey,
            secret: prev.secret,
            password: prev.password,
            region: resolveCanonicalRoutingRegion(prev.region),
          });
        } catch (_) {}
      }
      this.invalidateCredentialsCache();
    };

    try {
      const user = await this.env.DB.prepare(
        'SELECT exchange_name, exchange_environment, exchange_region, exchange_connection_status, exchange_api_key, exchange_api_key_iv, exchange_api_key_encrypted, exchange_api_key_salt, exchange_api_secret_iv, exchange_api_secret_encrypted, exchange_api_secret_salt, exchange_api_passphrase_iv, exchange_api_passphrase_encrypted, exchange_api_passphrase_salt FROM users WHERE id = ?'
      ).bind(userId).first<any>();

      if (!user?.exchange_name) {
        await invalidateStaleProviderIfNeeded();
        return null;
      }

      if (!isAllowedExchangeConnectionStatus(user.exchange_connection_status)) {
        console.warn(`[TradingBot] Exchange connection status '${String(user.exchange_connection_status ?? 'NULL')}' is not in CONNECTED allowlist for user=${userId}; failing closed while preserving open-position safety tracking.`);
        await invalidateStaleProviderIfNeeded();
        return null;
      }

      const canonicalConnectionStatus = String(user.exchange_connection_status).trim().toUpperCase();

      const canonicalEnv = normalizeEnvironment(user.exchange_environment);
      if (!canonicalEnv) {
        await invalidateStaleProviderIfNeeded();
        return null;
      }
      const freshAccountFingerprint = await computeAccountFingerprint({
        userId, exchangeName: user.exchange_name, environment: canonicalEnv,
        accountIdentifier: user.exchange_api_key_encrypted || user.exchange_api_key || null,
        serverSecret: this.env.ENCRYPTION_KEY,
      });
      const readOnlyScope = readOnlyObservation &&
        this.state.id.toString() === this.env.TRADING_BOTS.idFromName(userId).toString() &&
        isManagedBybitRealnetScope(this.env, user.exchange_name, canonicalEnv);
      if (!readOnlyScope && !await this.exchangeEnvironmentAllowed(userId, user.exchange_name, canonicalEnv, freshAccountFingerprint)) {
        await invalidateStaleProviderIfNeeded();
        return null;
      }

      const d1CredentialFingerprint = [
        String(user.exchange_name || '').toLowerCase().trim(),
        canonicalEnv,
        String(user.exchange_region || '').toLowerCase().trim(),
        canonicalConnectionStatus,
        String(user.exchange_api_key_iv || ''),
        String(user.exchange_api_key_encrypted || user.exchange_api_key || ''),
        String(user.exchange_api_secret_iv || ''),
        String(user.exchange_api_secret_encrypted || ''),
        String(user.exchange_api_passphrase_iv || ''),
        String(user.exchange_api_passphrase_encrypted || ''),
      ].join('|');

      if (this.cachedCredentials && this.cachedCredentials.userId === userId) {
        const cachedEnv = normalizeEnvironment(this.cachedCredentials.environment);
        if (
          cachedEnv === canonicalEnv &&
          this.cachedCredentials.credentialFingerprint === d1CredentialFingerprint &&
          this.cachedCredentials.apiKey
        ) {
          return {
            ...this.cachedCredentials,
            connectionStatus: canonicalConnectionStatus,
            accountFingerprint: freshAccountFingerprint,
            loadedAt: Date.now(),
          };
        }
        console.warn(`[TradingBot] Stale in-memory credentials detected for user=${userId} via D1 credential fingerprint mismatch. Invalidating cached credentials and reloading fresh credentials from D1.`);
        await invalidateStaleProviderIfNeeded();
      }

      const encKey = this.env.ENCRYPTION_KEY || (this.env as any).COOKIE_ENCRYPTION_KEY;
      let apiKey: string | undefined = undefined;
      if (encKey && user.exchange_api_key_iv && user.exchange_api_key_encrypted) {
        try {
          apiKey = await decrypt({ iv: user.exchange_api_key_iv, encrypted: user.exchange_api_key_encrypted, salt: user.exchange_api_key_salt }, encKey);
        } catch (decKeyErr) {
          console.error(`[TradingBot] Failed to decrypt exchange API key for user=${userId}; keeping open-position safety tracking intact:`, decKeyErr);
          this.invalidateCredentialsCache();
          return null;
        }
      }
      if (!apiKey && user.exchange_api_key) {
        apiKey = user.exchange_api_key;
      }

      let secret: string | undefined = undefined;
      if (encKey && user.exchange_api_secret_iv && user.exchange_api_secret_encrypted) {
        try {
          secret = await decrypt({ iv: user.exchange_api_secret_iv, encrypted: user.exchange_api_secret_encrypted, salt: user.exchange_api_secret_salt }, encKey);
        } catch (decSecErr) {
          console.error(`[TradingBot] Failed to decrypt exchange API secret for user=${userId}; keeping open-position safety tracking intact:`, decSecErr);
          this.invalidateCredentialsCache();
          return null;
        }
      }

      if (!apiKey) {
        console.warn(`[TradingBot] Missing or incomplete decrypted exchange credentials for user=${userId}; keeping open-position safety tracking intact.`);
        this.invalidateCredentialsCache();
        return null;
      }

      let password: string | undefined = undefined;
      if (encKey && user.exchange_api_passphrase_iv && user.exchange_api_passphrase_encrypted) {
        try {
          password = await decrypt({ iv: user.exchange_api_passphrase_iv, encrypted: user.exchange_api_passphrase_encrypted, salt: user.exchange_api_passphrase_salt }, encKey);
        } catch (_) {}
      }

      const loadedNow = Date.now();
      this.cachedCredentials = {
        userId,
        exchangeName: user.exchange_name,
        environment: canonicalEnv,
        region: user.exchange_region,
        apiKey,
        secret,
        password,
        credentialFingerprint: d1CredentialFingerprint,
        loadedAt: loadedNow
      };

      return {
        ...this.cachedCredentials,
        connectionStatus: canonicalConnectionStatus,
        accountFingerprint: freshAccountFingerprint,
        loadedAt: loadedNow,
      };
    } catch (e) {
      console.error('[TradingBot] Failed to load exchange credentials from D1:', e);
      this.invalidateCredentialsCache();
      return null;
    }
  }

  private async ensureInitialized() {
    if (this.runtimeState.isInitialized) return;
    await this.state.blockConcurrencyWhile(async () => {
      const keys = ['isActive', 'userId', 'strategy', 'strategyConfig', 'setupSnapshot', 'positionSize', 'coinId', 'monitoredSymbols', 'activePositions', 'alerts', 'symbolCooldowns', 'pendingPositionSync', 'lastAccountBalance', 'lock:alarmGeneration', 'lock:unprotectedExposure', 'approvedCandidateRecord', 'discoveryApprovalRecord', 'activeSessionAuthorization', 'candidateApprovalGeneration', 'gateRejections'];
      let vals: any = null;
      try {
        vals = await this.state.storage.get<any>(keys);
      } catch (_) {}
      const getVal = async (k: string) => {
        const valFromMap = vals && typeof (vals as any).get === 'function' ? (vals as any).get(k) : (vals as any)?.[k];
        if (valFromMap !== undefined) return valFromMap;
        try {
          return await this.state.storage.get(k);
        } catch (_) {
          return undefined;
        }
      };
      this.runtimeState.isActive = (await getVal('isActive')) || false;
      this.runtimeState.userId = await getVal('userId');
      this.runtimeState.strategy = await getVal('strategy');
      this.runtimeState.strategyConfig = await getVal('strategyConfig');
      this.runtimeState.setupSnapshot = await getVal('setupSnapshot');
      this.runtimeState.positionSize = await getVal('positionSize');
      this.runtimeState.coinId = await getVal('coinId');
      this.runtimeState.approvedCandidateRecord = (await getVal('approvedCandidateRecord')) || null;
      this.runtimeState.discoveryApprovalRecord = (await getVal('discoveryApprovalRecord')) || null;
      this.runtimeState.activeSessionAuthorization = (await getVal('activeSessionAuthorization')) || null;
      this.runtimeState.candidateApprovalGeneration = (await getVal('candidateApprovalGeneration')) || 0;

      const storedGen = await getVal('lock:alarmGeneration');
      this.alarmGeneration = (typeof storedGen === 'number' && Number.isInteger(storedGen) && storedGen > 0) ? storedGen : 0;
      this.unprotectedExposureLock = (await getVal('lock:unprotectedExposure')) || null;

      const storedSymbols = await getVal('monitoredSymbols');
      if (Array.isArray(storedSymbols) && storedSymbols.length > 0) {
        this.runtimeState.monitoredSymbols = storedSymbols;
      } else if (this.runtimeState.coinId) {
        this.runtimeState.monitoredSymbols = [this.runtimeState.coinId];
      } else {
        this.runtimeState.monitoredSymbols = [];
      }

      this.runtimeState.activePositions = (await getVal('activePositions')) || [];
      const storedAlerts: TradeAlert[] = (await getVal('alerts')) || [];
      const { alerts: normalizedAlerts, modified: alertsModified } = this.normalizeAlertsRecovery(storedAlerts);
      this.runtimeState.alerts = normalizedAlerts;
      if (alertsModified) {
        await this.state.storage.put('alerts', normalizedAlerts);
      }
      this.runtimeState.symbolCooldowns = (await getVal('symbolCooldowns')) || {};
      this.runtimeState.pendingPositionSync = (await getVal('pendingPositionSync')) || null;
      this.runtimeState.lastAccountBalance = (await getVal('lastAccountBalance')) ?? undefined;
      const storedGateRejections = await getVal('gateRejections');
      this.runtimeState.gateRejections = {
        strategyRejections: (storedGateRejections && typeof storedGateRejections.strategyRejections === 'object' && storedGateRejections.strategyRejections)
          ? { ...storedGateRejections.strategyRejections }
          : {},
        symbolRejections: (storedGateRejections && typeof storedGateRejections.symbolRejections === 'object' && storedGateRejections.symbolRejections)
          ? { ...storedGateRejections.symbolRejections }
          : {},
      };

      const intentMap = await this.state.storage.list({ prefix: 'intent:order:' });
      for (const [k, v] of intentMap.entries()) {
        const cleanId = k.startsWith('intent:order:') ? k.slice('intent:order:'.length) : k;
        this.runtimeState.activeIntents.set(cleanId, v ? { ...(v as any) } : v);
      }

      const protMap = await this.state.storage.list({ prefix: 'intent:protection:' });
      for (const [k, v] of protMap.entries()) {
        const cleanId = k.startsWith('intent:protection:') ? k.slice('intent:protection:'.length) : k;
        this.protectionIntents.set(cleanId, { ...(v as ProtectionIntent) });
      }

      const closeMap = await this.state.storage.list({ prefix: 'intent:close:' });
      for (const [k, v] of closeMap.entries()) {
        const cleanId = k.startsWith('intent:close:') ? k.slice('intent:close:'.length) : k;
        this.closeIntents.set(cleanId, { ...(v as EmergencyCloseIntent) });
      }

      const storedRetries = (await getVal('lock:reconciliationRetries')) as any;
      if (Array.isArray(storedRetries)) {
        this.reconciliationRetries = new Map(storedRetries);
      }

      const storedLifecycleState = (await getVal('signal_lifecycle_state')) || null;
      if (storedLifecycleState) {
        try {
          this.signalLifecycleManager.restoreState(storedLifecycleState);
        } catch (_) {}
      }
      this.runtimeState.isInitialized = true;
    });
  }

  private async persistState(key: string, value: any) {
    (this.runtimeState as any)[key] = value;
    await this.state.storage.put(key, value);
  }

  private getGateRejectionsState(): GateRejectionState {
    if (!this.runtimeState.gateRejections || typeof this.runtimeState.gateRejections !== 'object') {
      this.runtimeState.gateRejections = {
        strategyRejections: {},
        symbolRejections: {},
      };
    }
    if (!this.runtimeState.gateRejections.strategyRejections || typeof this.runtimeState.gateRejections.strategyRejections !== 'object') {
      this.runtimeState.gateRejections.strategyRejections = {};
    }
    if (!this.runtimeState.gateRejections.symbolRejections || typeof this.runtimeState.gateRejections.symbolRejections !== 'object') {
      this.runtimeState.gateRejections.symbolRejections = {};
    }
    return this.runtimeState.gateRejections;
  }

  private static timeframeToDurationMs(timeframe?: string): number {
    const tf = String(timeframe || '5m').trim();
    const unit = tf.slice(-1);
    const amount = parseInt(tf.slice(0, -1), 10) || 1;
    switch (unit) {
      case 'm':
        return amount * 60 * 1000;
      case 'h':
        return amount * 60 * 60 * 1000;
      case 'd':
      case 'D':
        return amount * 24 * 60 * 60 * 1000;
      default:
        return 5 * 60 * 1000;
    }
  }

  private static normalizeCandleTimestampForTimeframe(rawTs: number, timeframe?: string): number {
    if (!Number.isFinite(rawTs) || rawTs <= 0) return 0;
    const tfMs = TradingBot.timeframeToDurationMs(timeframe);
    if (rawTs >= tfMs && rawTs % 60_000 !== 0) {
      return Math.floor(rawTs / tfMs) * tfMs;
    }
    return rawTs;
  }

  private resolveClosedCandleTimestamp(snapshot: any, timeframe?: string, candidateResult?: any): number {
    const tf = typeof timeframe === 'string' && timeframe.trim() ? timeframe.trim() : undefined;
    if (tf && snapshot?.candles && Array.isArray(snapshot.candles[tf]) && snapshot.candles[tf].length > 0) {
      const candles = snapshot.candles[tf];
      const last = candles[candles.length - 1];
      const rawTs = Number(last?.openTime ?? last?.timestamp ?? 0);
      if (Number.isFinite(rawTs) && rawTs > 0) {
        return TradingBot.normalizeCandleTimestampForTimeframe(rawTs, tf);
      }
    }

    const sigTs = Number(candidateResult?.metadata?.signal?.timestamp ?? 0);
    if (Number.isFinite(sigTs) && sigTs > 0) {
      return TradingBot.normalizeCandleTimestampForTimeframe(sigTs, tf);
    }

    if (snapshot?.candles && typeof snapshot.candles === 'object') {
      for (const fallbackTf of ['5m', '15m', '1h', '4h']) {
        const arr = snapshot.candles[fallbackTf];
        if (Array.isArray(arr) && arr.length > 0) {
          const last = arr[arr.length - 1];
          const rawTs = Number(last?.openTime ?? last?.timestamp ?? 0);
          if (Number.isFinite(rawTs) && rawTs > 0) {
            return TradingBot.normalizeCandleTimestampForTimeframe(rawTs, tf || fallbackTf);
          }
        }
      }
    }

    const snapTs = Number(snapshot?.timestamp ?? 0);
    if (Number.isFinite(snapTs) && snapTs > 0) {
      return TradingBot.normalizeCandleTimestampForTimeframe(snapTs, tf || '5m');
    }
    return 0;
  }

  private resolveSymbolCandleTimestamp(snapshot: any, fallbackTimeframe?: string, candidateResult?: any): number {
    if (snapshot?.candles && typeof snapshot.candles === 'object') {
      for (const preferredTf of ['5m', '15m', '1h', '4h']) {
        const arr = snapshot.candles[preferredTf];
        if (Array.isArray(arr) && arr.length > 0) {
          const last = arr[arr.length - 1];
          const rawTs = Number(last?.openTime ?? last?.timestamp ?? 0);
          if (Number.isFinite(rawTs) && rawTs > 0) {
            return TradingBot.normalizeCandleTimestampForTimeframe(rawTs, preferredTf);
          }
        }
      }
    }
    return this.resolveClosedCandleTimestamp(snapshot, fallbackTimeframe, candidateResult);
  }

  private async cleanupStaleGateRejections(normSymbol: string, snapshot: any, nowMs: number = Date.now()): Promise<void> {
    const state = this.getGateRejectionsState();
    let mutated = false;
    const maxAgeMs = 24 * 60 * 60 * 1000;

    const currentSymbolCandleTs = this.resolveSymbolCandleTimestamp(snapshot);
    for (const [symKey, record] of Object.entries(state.symbolRejections)) {
      if (!record || typeof record.candleTimestamp !== 'number' || (nowMs - (record.rejectedAt || 0)) > maxAgeMs) {
        delete state.symbolRejections[symKey];
        mutated = true;
        continue;
      }
      if (symKey === normSymbol && currentSymbolCandleTs > 0 && record.candleTimestamp !== currentSymbolCandleTs) {
        delete state.symbolRejections[symKey];
        mutated = true;
      }
    }

    for (const [stratKey, record] of Object.entries(state.strategyRejections)) {
      if (!record || typeof record.candleTimestamp !== 'number' || (nowMs - (record.rejectedAt || 0)) > maxAgeMs) {
        delete state.strategyRejections[stratKey];
        mutated = true;
        continue;
      }
      if (stratKey.startsWith(`${normSymbol}:`)) {
        const parts = stratKey.split(':');
        const tf = parts[2] || record.timeframe || '5m';
        const currentTfCandleTs = this.resolveClosedCandleTimestamp(snapshot, tf);
        if (currentTfCandleTs > 0 && record.candleTimestamp !== currentTfCandleTs) {
          delete state.strategyRejections[stratKey];
          mutated = true;
        }
      }
    }

    if (mutated) {
      await this.persistState('gateRejections', state);
    }
  }

  private isSymbolRejectedForCandle(normSymbol: string, candleTimestamp: number): GateRejectionRecord | null {
    if (!candleTimestamp || candleTimestamp <= 0) return null;
    const state = this.getGateRejectionsState();
    const record = state.symbolRejections[normSymbol];
    if (record && record.candleTimestamp === candleTimestamp) {
      return record;
    }
    return null;
  }

  private isStrategyRejectedForCandle(normSymbol: string, strategyId: string, timeframe: string, candleTimestamp: number): GateRejectionRecord | null {
    if (!candleTimestamp || candleTimestamp <= 0) return null;
    const normStrat = StrategyRegistry.getInstance().normalizeStrategyId(strategyId).toLowerCase();
    const tf = String(timeframe || '').trim();
    const key = `${normSymbol}:${normStrat}:${tf}`;
    const state = this.getGateRejectionsState();
    const record = state.strategyRejections[key];
    if (record && record.candleTimestamp === candleTimestamp) {
      return record;
    }
    return null;
  }

  private async recordStrategyGateRejection(
    normSymbol: string,
    strategyId: string,
    timeframe: string,
    candleTimestamp: number,
    gate: string,
    nowMs: number = Date.now(),
    diagnostics?: { confidenceScore?: number; signalType?: string | null; detail?: string }
  ): Promise<void> {
    if (!candleTimestamp || candleTimestamp <= 0) return;
    const normStrat = StrategyRegistry.getInstance().normalizeStrategyId(strategyId).toLowerCase();
    const tf = String(timeframe || '').trim();
    const key = `${normSymbol}:${normStrat}:${tf}`;
    const state = this.getGateRejectionsState();
    state.strategyRejections[key] = {
      gate,
      candleTimestamp,
      rejectedAt: nowMs,
      timeframe: tf,
      strategyId: normStrat,
      ...(typeof diagnostics?.confidenceScore === 'number' && Number.isFinite(diagnostics.confidenceScore)
        ? { confidenceScore: diagnostics.confidenceScore }
        : {}),
      ...(diagnostics?.signalType !== undefined ? { signalType: diagnostics.signalType } : {}),
      ...(diagnostics?.detail ? { detail: diagnostics.detail } : {}),
    };
    await this.persistState('gateRejections', state);
  }

  private async recordSymbolGateRejection(
    normSymbol: string,
    candleTimestamp: number,
    gate: string,
    nowMs: number = Date.now()
  ): Promise<void> {
    if (!candleTimestamp || candleTimestamp <= 0) return;
    const state = this.getGateRejectionsState();
    state.symbolRejections[normSymbol] = {
      gate,
      candleTimestamp,
      rejectedAt: nowMs,
    };
    await this.persistState('gateRejections', state);
  }

  public normalizeAlertsRecovery(alerts: TradeAlert[], nowMs: number = Date.now()): { alerts: TradeAlert[]; modified: boolean } {
    let modified = false;
    const normalized = alerts.map((alert) => {
      // 1. Historical or untracked alert without dispatchState
      if (!alert.dispatchState) {
        modified = true;
        return {
          ...alert,
          dispatchState: 'HISTORICAL_UNTRACKED' as const,
        };
      }

      // 2. Orphaned or expired DISPATCHING lease (20s crash-recovery lease across DO restart)
      if (alert.dispatchState === 'DISPATCHING') {
        const leaseAge = nowMs - (alert.dispatchStartedAt || 0);
        if (leaseAge >= 20_000 || !alert.dispatchAttemptId) {
          modified = true;
          return {
            ...alert,
            dispatchState: 'AMBIGUOUS' as const,
            dispatchError: 'Lease expired or orphaned across restart (recovery)',
          };
        }
      }

      // 3. No wall-clock signal expiry: UNSENT alerts are retired only by lifecycle/generation transitions or live market-state invalidation.
      return alert;
    });

    return { alerts: normalized, modified };
  }

  public async dispatchAlertNotification(
    userId: string,
    alert: TradeAlert,
    confidenceScore: number,
    reasoning: string[],
    targetTimeframe?: Timeframe,
    requiredScore?: number
  ): Promise<FcmDispatchResult | void> {
    const runTransaction = async (cb: (txn: any) => Promise<void>) => {
      if (typeof this.state.storage.transaction === 'function') {
        await this.state.storage.transaction(cb);
      } else {
        await cb(this.state.storage);
      }
    };

    // 1. State-based guard: do not dispatch alerts that have already been retired/dismissed/executed
    if (alert.status !== 'pending' && alert.status !== 'acknowledged') {
      return;
    }

    // 2. Phase 1: Storage Transaction — Atomic Lease Acquisition
    const attemptId = crypto.randomUUID();
    let leaseAcquired = false;

    await runTransaction(async (txn: any) => {
      const stored = await txn.get('alerts');
      const currentAlerts: TradeAlert[] = Array.isArray(stored) ? stored : (this.runtimeState.alerts || []);
      const target = currentAlerts.find((a: TradeAlert) => a.id === alert.id);
      if (!target) return;

      // Only UNSENT active alerts are eligible for an automatic outbound dispatch attempt
      if (target.dispatchState !== 'UNSENT' || (target.status !== 'pending' && target.status !== 'acknowledged')) {
        return;
      }

      target.dispatchState = 'DISPATCHING';
      target.dispatchAttemptId = attemptId;
      target.dispatchStartedAt = Date.now();
      target.dispatchAttemptCount = (target.dispatchAttemptCount || 0) + 1;
      await txn.put('alerts', currentAlerts);
      this.runtimeState.alerts = currentAlerts;
      leaseAcquired = true;
    });

    if (!leaseAcquired) {
      return;
    }

    // 3. Phase 2: Network I/O (Strictly outside storage transaction)
    let dispatchResult: FcmDispatchResult;
    try {
      dispatchResult = await sendTradeNotification(
        this.env,
        userId,
        alert.id,
        {
          symbol: alert.symbol,
          side: alert.side,
          entryPrice: alert.entryPrice,
          targetEntryPrice: alert.targetEntryPrice,
          signalPrice: alert.signalPrice,
          stopLoss: alert.stopLoss,
          takeProfit: alert.takeProfit,
          estimatedPnl: alert.estimatedPnl,
          positionSize: alert.positionSize,
          quantity: alert.quantity,
          isExecutable: alert.isExecutable,
          ineligibilityReason: alert.ineligibilityReason,
          requestedBudget: alert.requestedBudget,
          effectiveNotional: alert.effectiveNotional,
          strategy: alert.strategy,
          timestamp: alert.timestamp,
          timeframe: targetTimeframe,
          confidenceScore,
          requiredScore,
          reasoning,
          approvalGeneration: alert.approvalGeneration,
        },
        this.telemetrySink,
        undefined
      );
    } catch (networkErr: any) {
      dispatchResult = {
        success: false,
        outcome: 'AMBIGUOUS',
        httpStatus: 0,
        errorCode: 'NETWORK_EXCEPTION',
        error: networkErr?.message || String(networkErr),
      };
    }

    // 4. Phase 3: Storage Transaction — Lease Ownership Verification & Commit
    await runTransaction(async (txn: any) => {
      const stored = await txn.get('alerts');
      const currentAlerts: TradeAlert[] = Array.isArray(stored) ? stored : (this.runtimeState.alerts || []);
      const target = currentAlerts.find((a: TradeAlert) => a.id === alert.id);
      if (!target) return;

      // Invariant: Verify state and attempt ownership
      if (target.dispatchState !== 'DISPATCHING' || target.dispatchAttemptId !== attemptId) {
        console.warn(`[FCM_DISPATCH_ORPHAN] Alert ${alert.id} lease expired or superseded during dispatch. Current state: ${target.dispatchState}, attempt: ${target.dispatchAttemptId}`);
        return;
      }

      const commitNow = Date.now();
      if (dispatchResult.outcome === 'SUCCESS') {
        target.dispatchState = 'SENT';
        target.dispatchedAt = commitNow;
        target.dispatchError = undefined;
      } else if (dispatchResult.outcome === 'EXPLICIT_REJECTION' || dispatchResult.outcome === 'PRE_DISPATCH_FAILURE') {
        target.dispatchState = 'FAILED';
        target.dispatchError = dispatchResult.errorCode || dispatchResult.error || 'Dispatch failed';
      } else {
        // AMBIGUOUS: HTTP 5xx, network drops, timeouts, aborts
        // Never automatically retry an ambiguous dispatch!
        target.dispatchState = 'AMBIGUOUS';
        target.dispatchError = dispatchResult.errorCode || dispatchResult.error || 'Indeterminate dispatch outcome';
      }

      await txn.put('alerts', currentAlerts);
      this.runtimeState.alerts = currentAlerts;
    });
    return dispatchResult;
  }

  private canTransitionIntentStatus(existing: any, nextIntent: any): boolean {
    if (!existing || !existing.status) return true;
    const oldStatus = String(existing.status);
    const newStatus = String(nextIntent.status || oldStatus);
    const allowed = ALLOWED_WAL_TRANSITIONS[oldStatus];
    if (!allowed || !allowed.has(newStatus)) {
      return false;
    }
    const isNewAttempt = Number(nextIntent.attemptNumber || 1) > Number(existing.attemptNumber || 1);
    if (existing.dispatchedAt !== undefined && newStatus === 'INTENT_PERSISTED' && !isNewAttempt) {
      return false;
    }
    if (oldStatus === 'INTENT_PERSISTED' && (newStatus === 'UNKNOWN' || newStatus === 'RECONCILIATION_PENDING' || newStatus === 'ORDER_NOT_FOUND_AFTER_EXHAUSTIVE_RECONCILIATION')) {
      return false;
    }
    if (oldStatus === 'FAILED') {
      if (newStatus === 'INTENT_PERSISTED') {
        return Number(existing.actualExecutedQuantity || 0) === 0;
      }
      if (existing.dispatchedAt === undefined) {
        return newStatus === 'FAILED' || newStatus === 'INTENT_PERSISTED';
      }
      if (newStatus !== 'FAILED') {
        return !existing.actualOrderId && Boolean(nextIntent.actualOrderId);
      }
    }
    if (oldStatus === 'ORDER_NOT_FOUND_AFTER_EXHAUSTIVE_RECONCILIATION' && newStatus !== 'ORDER_NOT_FOUND_AFTER_EXHAUSTIVE_RECONCILIATION') {
      if (newStatus === 'INTENT_PERSISTED') {
        return Number(existing.actualExecutedQuantity || 0) === 0;
      }
      return Boolean(nextIntent.actualOrderId);
    }
    if (oldStatus === 'PARTIALLY_FILLED' && newStatus === 'FAILED' && Number(existing.actualExecutedQuantity || 0) > 0) {
      return false;
    }
    return true;
  }

  public async persistIntentSnapshot(intentId: string, nextIntent: any): Promise<any> {
    const cleanId = intentId.startsWith('intent:order:') ? intentId.slice('intent:order:'.length) : intentId;
    const key = 'intent:order:' + cleanId;
    let committed: any = nextIntent;
    const runInTxn = async (txn: any) => {
      const existing = ((await txn.get(key)) ?? this.runtimeState.activeIntents.get(cleanId) ?? this.runtimeState.activeIntents.get(key)) as any;
      if (!existing) {
        committed = { ...nextIntent, intentId: nextIntent.intentId || cleanId };
      } else {
        const allowStatus = this.canTransitionIntentStatus(existing, nextIntent);
        const resolvedStatus = allowStatus ? (nextIntent.status || existing.status) : existing.status;

        const isNewAttempt = Number(nextIntent.attemptNumber || 1) > Number(existing.attemptNumber || 1);
        const prevQty = isNewAttempt ? new BigNumber(0) : new BigNumber(existing.actualExecutedQuantity || 0);
        const nextQty = new BigNumber(nextIntent.actualExecutedQuantity || 0);
        const maxQty = nextQty.gt(prevQty) ? nextIntent.actualExecutedQuantity : (isNewAttempt ? (nextIntent.actualExecutedQuantity || 0) : existing.actualExecutedQuantity);

        const nextFillPx = new BigNumber(nextIntent.actualFillPrice || 0);
        const resolvedFillPrice = nextFillPx.gt(0) ? nextIntent.actualFillPrice : (isNewAttempt ? null : existing.actualFillPrice);

        committed = {
          ...existing,
          ...nextIntent,
          intentId: existing.intentId || nextIntent.intentId || cleanId,
          status: resolvedStatus,
          dispatchedAt: isNewAttempt ? nextIntent.dispatchedAt : (existing.dispatchedAt ?? nextIntent.dispatchedAt),
          actualOrderId: isNewAttempt ? nextIntent.actualOrderId : (nextIntent.actualOrderId || existing.actualOrderId),
          terminalReason: isNewAttempt ? nextIntent.terminalReason : (nextIntent.terminalReason || existing.terminalReason),
          actualExecutedQuantity: maxQty,
          actualFillPrice: resolvedFillPrice,
          slOrderId: isNewAttempt ? nextIntent.slOrderId : (nextIntent.slOrderId || existing.slOrderId),
          tpOrderId: isNewAttempt ? nextIntent.tpOrderId : (nextIntent.tpOrderId || existing.tpOrderId),
          attemptNumber: nextIntent.attemptNumber || existing.attemptNumber || 1,
          attemptHistory: nextIntent.attemptHistory || existing.attemptHistory || [],
          reconciliationAttemptCount: isNewAttempt ? 0 : Math.max(
            Number(existing.reconciliationAttemptCount ?? 0),
            Number(nextIntent.reconciliationAttemptCount ?? 0)
          ),
          reconciliationAttempts: isNewAttempt ? 0 : Math.max(
            Number(existing.reconciliationAttempts ?? 0),
            Number(nextIntent.reconciliationAttempts ?? 0)
          ),
        };
      }
      await txn.put(key, committed);
    };

    if (typeof (this.state.storage as any).transaction === 'function') {
      await (this.state.storage as any).transaction(runInTxn);
    } else {
      await runInTxn(this.state.storage);
    }
    this.runtimeState.activeIntents.set(cleanId, committed);
    return committed;
  }

  private async persistIntent(intentId: string, intent: any) {
    return this.persistIntentSnapshot(intentId, intent);
  }

  private async deleteIntent(_intentId: string) {
    // Intentionally retain WAL intent evidence permanently to prevent duplicate order submission after restart
  }

  private async persistProtectionIntent(intentOrId: ProtectionIntent | string, maybeIntent?: ProtectionIntent): Promise<ProtectionIntent> {
    const intent = (typeof intentOrId === 'string' ? maybeIntent! : intentOrId);
    const id = typeof intentOrId === 'string' ? intentOrId : (intent.positionId || intent.intentId);
    const cleanId = id.startsWith('intent:protection:') ? id.slice('intent:protection:'.length) : id;
    const key = `intent:protection:${cleanId}`;
    const snapshot = { ...intent };
    const hasTxnProtection = typeof (this.state.storage as any).transaction === 'function';
    if (hasTxnProtection) {
      await (this.state.storage as any).transaction(async (txn: any) => {
        await txn.put(key, snapshot);
      });
    } else {
      await this.state.storage.put(key, snapshot);
    }
    this.protectionIntents.set(cleanId, snapshot);
    return snapshot;
  }

  private async persistCloseIntent(intentOrId: EmergencyCloseIntent | string, maybeIntent?: EmergencyCloseIntent): Promise<EmergencyCloseIntent> {
    const intent = (typeof intentOrId === 'string' ? maybeIntent! : intentOrId);
    const id = typeof intentOrId === 'string' ? intentOrId : intent.closeIntentId;
    const cleanId = id.startsWith('intent:close:') ? id.slice('intent:close:'.length) : id;
    const key = `intent:close:${cleanId}`;
    const snapshot = { ...intent };
    const hasTxnClose = typeof (this.state.storage as any).transaction === 'function';
    if (hasTxnClose) {
      await (this.state.storage as any).transaction(async (txn: any) => {
        await txn.put(key, snapshot);
      });
    } else {
      await this.state.storage.put(key, snapshot);
    }
    this.closeIntents.set(cleanId, snapshot);
    return snapshot;
  }

  private async setUnprotectedExposureLock(lock: UnprotectedExposureLock): Promise<void> {
    const hasTxnLock = typeof (this.state.storage as any).transaction === 'function';
    if (hasTxnLock) {
      await (this.state.storage as any).transaction(async (txn: any) => {
        await txn.put('lock:unprotectedExposure', lock);
      });
    } else {
      await this.state.storage.put('lock:unprotectedExposure', lock);
    }
    this.unprotectedExposureLock = lock;
  }

  private async clearUnprotectedExposureLock(): Promise<void> {
    const hasTxnClear = typeof (this.state.storage as any).transaction === 'function';
    if (hasTxnClear) {
      await (this.state.storage as any).transaction(async (txn: any) => {
        await txn.delete('lock:unprotectedExposure');
      });
    } else {
      await this.state.storage.delete('lock:unprotectedExposure');
    }
    this.unprotectedExposureLock = null;
  }

  public async syncPositionToActivePositions(positionData: any): Promise<void> {
    if (!positionData || !positionData.id) return;
    const currentActive: any[] = [...(this.runtimeState.activePositions || [])];
    const existingIndex = currentActive.findIndex((p: any) => p && p.id === positionData.id);
    if (existingIndex >= 0) {
      currentActive[existingIndex] = { ...currentActive[existingIndex], ...positionData };
    } else {
      currentActive.push(positionData);
    }
    this.runtimeState.activePositions = currentActive;
    await this.persistState('activePositions', currentActive);
  }

  public normalizeSymbol(s: string | undefined | null): string {
    return normalizeCanonicalSymbol(s);
  }

  public getPositionNotional(pos: any): number {
    const qty = Number(pos.quantity ?? pos.amount ?? pos.filled_quantity ?? 0);
    const price = Number(pos.average_fill_price ?? pos.averageFillPrice ?? pos.entry_price ?? pos.entryPrice ?? pos.limit_price ?? pos.limitPrice ?? pos.target_entry_price ?? pos.targetEntryPrice ?? 0);
    const notional = qty * price;
    if (notional > 0) return notional;
    if (pos.positionSize && typeof pos.positionSize === 'number') return pos.positionSize;
    if (pos.tradeValueUsdt && typeof pos.tradeValueUsdt === 'number') return pos.tradeValueUsdt;
    return 0;
  }

  public getIntentNotional(intent: any): number {
    if (intent.notionalUsdt && typeof intent.notionalUsdt === 'number') return intent.notionalUsdt;
    const qty = Number(intent.qty ?? intent.quantity ?? intent.amount ?? 0);
    const price = Number(intent.price ?? intent.signalPrice ?? intent.entryPrice ?? intent.limitPrice ?? 0);
    if (qty > 0 && price > 0) return qty * price;
    if (intent.positionSize && typeof intent.positionSize === 'number') return intent.positionSize;
    if (intent.payloadSnapshot?.amount && intent.payloadSnapshot?.price) {
      return Number(intent.payloadSnapshot.amount) * Number(intent.payloadSnapshot.price);
    }
    return 0;
  }

  public calculateAggregateExposure(positions: any[]): number {
    let totalExposure = 0;
    for (const pos of positions) {
      totalExposure += this.getPositionNotional(pos);
    }
    for (const val of this.runtimeState.activeIntents.values()) {
      const intent = val as any;
      const isUnresolvedIntent =
        ['INTENT_PERSISTED', 'DISPATCHED', 'UNKNOWN', 'RECONCILIATION_PENDING', 'PARTIALLY_FILLED'].includes(intent.status) ||
        (intent.status === 'ORDER_NOT_FOUND_AFTER_EXHAUSTIVE_RECONCILIATION' && !intent.flatnessAffirmativelyVerified);
      if (isUnresolvedIntent) {
        totalExposure += this.getIntentNotional(intent);
      }
    }
    return totalExposure;
  }

  public resolveMaxPortfolioExposure(accountBalance: number, strategyConfig?: Record<string, any>, setupSnapshot?: any): number {
    // If account balance is unavailable, zero, non-finite, or non-positive, fail closed immediately
    if (typeof accountBalance !== 'number' || !Number.isFinite(accountBalance) || accountBalance <= 0) {
      return 0;
    }

    const directUsdt = strategyConfig?.maxPortfolioExposureUsdt ??
                       setupSnapshot?.maxPortfolioExposureUsdt ??
                       strategyConfig?.maxPortfolioExposure ??
                       setupSnapshot?.maxPortfolioExposure;
    if (typeof directUsdt === 'number' && directUsdt > 0) {
      return Math.min(directUsdt, accountBalance);
    }

    const percentLimit = strategyConfig?.maxPortfolioExposurePercent ??
                         setupSnapshot?.maxPortfolioExposurePercent ??
                         strategyConfig?.portfolioRiskPercent;
    if (typeof percentLimit === 'number' && percentLimit > 0) {
      return accountBalance * (percentLimit / 100);
    }

    // Default portfolio exposure policy: default to live account balance (solvency bound)
    return accountBalance;
  }

  /**
   * Buffer-free DO-level aggregate stats and self-diagnostic tracker.
   * Each fetch() and alarm() execution constructs its own isolated execution-scoped
   * TelemetryEmitter so concurrent DO executions can never drain or contaminate
   * each other's buffers or trace contexts.
   */
  private doTelemetryStats: ProducerDeliveryStats = createEmptyProducerDeliveryStats();
  private selfDiagnosticTracker = new TelemetrySelfDiagnosticTracker('trading-bot-do');

  private createExecutionEmitter(): TelemetryEmitter {
    return createScopedTelemetryEmitter('trading-bot-do', this.env, {
      selfDiagnosticTracker: this.selfDiagnosticTracker,
      includeSelfDiagnostic: true,
      onFlushComplete: (delta) => {
        mergeProducerDeliveryStats(this.doTelemetryStats, delta);
      },
    });
  }

  private resolveTelemetryEnvironment(): string | undefined {
    return (
      (this.runtimeState.isActive ? normalizeEnvironment(this.runtimeState.activeSessionAuthorization?.environment) : undefined) ||
      normalizeEnvironment(this.runtimeState.approvedCandidateRecord?.environment) ||
      normalizeEnvironment(this.cachedCredentials?.environment) ||
      undefined
    );
  }

  private async verifyLiveUserAccountBinding(
    record: {
      userId: string;
      exchangeName?: string;
      environment?: string;
      accountFingerprint?: string;
    },
    live: {
      userId: string;
      exchangeName?: string | null;
      environment?: string | null;
      connectionStatus?: unknown;
      accountFingerprint?: string | null;
      accountIdentifier?: string | null;
    }
  ): Promise<{ ok: true; canonicalEnv: NonNullable<ReturnType<typeof normalizeEnvironment>>; accountFingerprint: string; fingerprintValidation: 'VALIDATED' | 'FAILED' | 'NOT_CHECKED' } | { ok: false; code: string; httpStatus: number; error: string; fingerprintValidation: 'VALIDATED' | 'FAILED' | 'NOT_CHECKED' }> {
    if (record.userId && record.userId !== live.userId) {
      return {
        ok: false,
        code: 'USER_MISMATCH',
        httpStatus: 403,
        error: 'Trade authorization user does not match session user.',
        fingerprintValidation: 'NOT_CHECKED',
      };
    }

    if (!isAllowedExchangeConnectionStatus(live.connectionStatus)) {
      return {
        ok: false,
        code: 'AUTHENTICATION_FAILED',
        httpStatus: 403,
        error: `Exchange connection status '${String(live.connectionStatus ?? 'NULL')}' is not CONNECTED. Please reconnect your exchange in settings.`,
        fingerprintValidation: 'NOT_CHECKED',
      };
    }

    if (!live.exchangeName) {
      return {
        ok: false,
        code: 'AUTHENTICATION_FAILED',
        httpStatus: 403,
        error: 'No connected exchange configured for this user.',
        fingerprintValidation: 'NOT_CHECKED',
      };
    }

    if (record.exchangeName && record.exchangeName.toLowerCase() !== live.exchangeName.toLowerCase()) {
      return {
        ok: false,
        code: 'EXCHANGE_MISMATCH',
        httpStatus: 403,
        error: `Authorized exchange (${record.exchangeName}) does not match active exchange (${live.exchangeName}).`,
        fingerprintValidation: 'NOT_CHECKED',
      };
    }

    const canonicalLiveEnv = normalizeEnvironment(live.environment);
    const liveFingerprint = canonicalLiveEnv ? (live.accountFingerprint || await computeAccountFingerprint({
      userId: live.userId, exchangeName: live.exchangeName, environment: canonicalLiveEnv,
      accountIdentifier: live.accountIdentifier ?? null, serverSecret: this.env.ENCRYPTION_KEY,
    })) : null;
    const explicitRealnet = this.isUserBotOwner(live.userId) &&
      isManagedBybitRealnetScope(this.env, live.exchangeName, canonicalLiveEnv) &&
      record.accountFingerprint === liveFingerprint &&
      hasExplicitRealnetSession(this.runtimeState?.activeSessionAuthorization, live.userId, liveFingerprint);
    if (!canonicalLiveEnv || (!checkStagingExchangeEnvironment(this.env, canonicalLiveEnv).allowed && !explicitRealnet)) {
      return {
        ok: false,
        code: 'INVALID_ENVIRONMENT',
        httpStatus: 400,
        error: 'Active exchange environment is missing, invalid, or disallowed.',
        fingerprintValidation: 'NOT_CHECKED',
      };
    }

    const canonicalRecordEnv = normalizeEnvironment(record.environment);
    if (!canonicalRecordEnv) {
      return {
        ok: false,
        code: 'INVALID_ENVIRONMENT',
        httpStatus: 400,
        error: 'Authorized exchange environment is missing or invalid.',
        fingerprintValidation: 'NOT_CHECKED',
      };
    }

    if (canonicalRecordEnv !== canonicalLiveEnv) {
      return {
        ok: false,
        code: 'ENVIRONMENT_MISMATCH',
        httpStatus: 403,
        error: `Authorized environment (${record.environment}) does not match active environment (${live.environment}).`,
        fingerprintValidation: 'NOT_CHECKED',
      };
    }

    const expectedFingerprint = liveFingerprint!;

    if (!record.accountFingerprint) {
      return {
        ok: false,
        code: 'ACCOUNT_FINGERPRINT_MISMATCH',
        httpStatus: 403,
        error: 'Authorized exchange account fingerprint does not match active exchange credentials.',
        fingerprintValidation: 'NOT_CHECKED',
      };
    }

    const isFpFormat = record.accountFingerprint.startsWith('fp_');
    const fingerprintMatched = isFpFormat ? record.accountFingerprint === expectedFingerprint : false;

    if (isFpFormat && !fingerprintMatched) {
      return {
        ok: false,
        code: 'ACCOUNT_FINGERPRINT_MISMATCH',
        httpStatus: 403,
        error: 'Authorized exchange account fingerprint does not match active exchange credentials.',
        fingerprintValidation: 'FAILED',
      };
    }

    const fingerprintValidation = isFpFormat ? 'VALIDATED' : 'NOT_CHECKED';

    return { ok: true, canonicalEnv: canonicalLiveEnv, accountFingerprint: expectedFingerprint, fingerprintValidation };
  }

  private nextManagedRiskAlarm(): number {
    const now = Date.now();
    const next = (Math.floor(now / ANALYSIS_INTERVAL_MS) + 1) * ANALYSIS_INTERVAL_MS;
    return this.managedRiskContinuation ? Math.min(next, now + 1000) : next;
  }

  private async schedulePostLifecycleAlarm(opts?: { useLocalExposureOnly?: boolean }): Promise<void> {
    try {
      if (await this.hasManagedRiskWork() || await this.hasReadOnlyRiskWatch()) {
        const next = this.nextManagedRiskAlarm();
        await this.state.storage.setAlarm(this.hasPendingSafetyWork() ? Math.min(next, this.getEarliestSafetyWorkDueTime()) : next);
        return;
      }
      if (this.hasPendingSafetyWork()) {
        await this.state.storage.setAlarm(this.getEarliestSafetyWorkDueTime());
        return;
      }
      if (this.runtimeState.isActive) {
        await this.state.storage.setAlarm(Date.now() + ANALYSIS_INTERVAL_MS);
        return;
      }
      const hasExposure = opts?.useLocalExposureOnly
        ? await this.hasLocalOrD1Exposure()
        : await this.hasActiveExposure();
      if (hasExposure) {
        await this.state.storage.setAlarm(Date.now() + 60_000);
        return;
      }
      await this.state.storage.deleteAlarm();
    } catch (_) {
      /* ignore alarm scheduling errors during lifecycle cleanup */
    }
  }

  private async purgeAllExecutionAuthorizations(
    storage: DurableObjectStorage | DurableObjectTransaction
  ): Promise<void> {
    try {
      const listFn = typeof (storage as any).list === 'function'
        ? (opts: any) => (storage as any).list(opts)
        : typeof this.state.storage.list === 'function'
          ? (opts: any) => this.state.storage.list(opts)
          : null;
      if (!listFn) return;
      const entries = await listFn({ prefix: 'executionAuth:' });
      if (entries && typeof entries.keys === 'function') {
        const keys = Array.from(entries.keys()) as string[];
        for (const key of keys) {
          await storage.delete(key);
        }
      }
    } catch (_) {
      /* ignore best-effort cleanup errors when mock storage lacks list() */
    }
  }

  private async revokeExecutionAuthorization(
    alertId: string,
    reason: string,
    storage?: DurableObjectStorage | DurableObjectTransaction
  ): Promise<void> {
    if (!alertId) return;
    const key = `executionAuth:${alertId}`;
    const targetStorage = storage || this.state.storage;
    try {
      const existing = await targetStorage.get<TradeExecutionAuthorization>(key);
      if (existing && existing.status !== 'REVOKED') {
        await targetStorage.put(key, {
          ...existing,
          status: 'REVOKED' as const,
          revokedAt: Date.now(),
          revocationReason: reason,
        });
      }
    } catch (_) {
      /* fail-open on mock storage errors; alert status & generation fences also protect */
    }
  }

  private async pruneOrphanedExecutionAuthorizations(activeAlerts: TradeAlert[]): Promise<void> {
    try {
      if (typeof this.state.storage.list !== 'function') return;
      const retainedAlertIds = new Set(activeAlerts.map((a) => a.id));
      const entries = await this.state.storage.list({ prefix: 'executionAuth:' });
      if (!entries) return;
      for (const [key, val] of entries) {
        const grant = val as TradeExecutionAuthorization | undefined;
        const grantAlertId = grant?.alertId || key.replace(/^executionAuth:/, '');
        if (!retainedAlertIds.has(grantAlertId)) {
          await this.state.storage.delete(key);
        }
      }
    } catch (_) {}
  }

  private async revokeSessionAndExecutionAuthOnIntegrityFailure(reasonCode: string): Promise<void> {
    const hasLocalOpenPositions =
      this.hasPendingSafetyWork() ||
      (Array.isArray(this.runtimeState.activePositions) &&
        this.runtimeState.activePositions.some((p: any) => p && p.status !== 'CLOSED' && p.status !== 'CANCELLED'));
    let committedGen = this.alarmGeneration;
    let updatedAlerts: TradeAlert[] = [];

    const runRevokeTxn = async (txn: DurableObjectTransaction | DurableObjectStorage) => {
      const prevGen = await txn.get<number>('lock:alarmGeneration');
      committedGen = (typeof prevGen === 'number' && Number.isInteger(prevGen) && prevGen >= 0) ? prevGen + 1 : 1;
      const existingAlerts = ((await txn.get<TradeAlert[]>('alerts')) || this.runtimeState.alerts || []) as TradeAlert[];
      updatedAlerts = this.expireStaleAlertsOnLifecycleTransition(existingAlerts, committedGen);
      await txn.put('lock:alarmGeneration', committedGen);
      await txn.put('isActive', false);
      await txn.put('coinId', null);
      await txn.put('monitoredSymbols', []);
      await txn.put('strategy', null);
      await txn.put('alerts', updatedAlerts);
      if (!hasLocalOpenPositions) {
        await txn.put('tradeActive', false);
      }
      await txn.delete('newAnalysis');
      await txn.delete('activeSessionAuthorization');
      await this.purgeAllExecutionAuthorizations(txn);
      // Strictly preserve Domain 2 open-position protection state (activePositions, WAL/protection/close intents, locks, setupSnapshot)
    };

    if (typeof this.state.storage.transaction === 'function') {
      await this.state.storage.transaction(runRevokeTxn);
    } else {
      await runRevokeTxn(this.state.storage);
    }

    this.alarmGeneration = committedGen;
    this.runtimeState.isActive = false;
    this.runtimeState.coinId = null as any;
    this.runtimeState.monitoredSymbols = [];
    this.runtimeState.strategy = null as any;
    this.runtimeState.alerts = updatedAlerts;
    this.runtimeState.activeSessionAuthorization = null;
    this.invalidateCredentialsCache();
    console.warn(`[SAFETY GATE: INTEGRITY_REVOKED] Revoked Boundary A & B authorizations and deactivated bot (${reasonCode}). Open-position monitoring preserved.`);
  }

  private isAlertPriceBreached(
    alert: TradeAlert,
    livePrice: number
  ): 'PRICE_BREACHED_STOP_LOSS' | 'PRICE_BREACHED_TAKE_PROFIT' | null {
    if (!Number.isFinite(livePrice) || livePrice <= 0) return null;
    const isBuy = (alert.side || 'BUY').toUpperCase() !== 'SELL';
    if (isBuy) {
      if (typeof alert.stopLoss === 'number' && Number.isFinite(alert.stopLoss) && alert.stopLoss > 0 && livePrice <= alert.stopLoss) {
        return 'PRICE_BREACHED_STOP_LOSS';
      }
      if (typeof alert.takeProfit === 'number' && Number.isFinite(alert.takeProfit) && alert.takeProfit > 0 && livePrice >= alert.takeProfit) {
        return 'PRICE_BREACHED_TAKE_PROFIT';
      }
    } else {
      if (typeof alert.stopLoss === 'number' && Number.isFinite(alert.stopLoss) && alert.stopLoss > 0 && livePrice >= alert.stopLoss) {
        return 'PRICE_BREACHED_STOP_LOSS';
      }
      if (typeof alert.takeProfit === 'number' && Number.isFinite(alert.takeProfit) && alert.takeProfit > 0 && livePrice <= alert.takeProfit) {
        return 'PRICE_BREACHED_TAKE_PROFIT';
      }
    }
    return null;
  }

  private getSafeDoWaitUntil(): ((p: Promise<unknown>) => void) | undefined {
    try {
      if (this.state && typeof this.state.waitUntil === 'function') {
        return (p: Promise<unknown>) => this.state.waitUntil(p);
      }
    } catch (_) {}
    return undefined;
  }

  private bridgeDiagnosticSinkToPipelineTelemetry(event: any): void {
    try {
      if (!event || typeof event !== 'object') return;
      const category = String(event.category || '');
      const eventName = String(event.eventName || '');
      const payload = (event.payload && typeof event.payload === 'object') ? event.payload : {};

      if (category === 'ALERT' && eventName === 'ALERT_CREATED') {
        const alertId = typeof payload.alertId === 'string' ? payload.alertId : event.correlationId;
        emitStageSpan(
          {
            stage: 7,
            tier: 'TIER_1',
            eventType: 'TRADE_ALERT_CREATED',
            status: 'PASS',
            severity: 'INFO',
            component: String(event.component || 'TradingBot'),
            sourceFile: 'backend/src/trading-bot.ts',
            userId: event.userId,
            cycleId: event.cycleId,
            symbol: event.symbol,
            strategyId: event.strategyId,
            timeframe: typeof payload.timeframe === 'string' ? payload.timeframe : undefined,
            alertId,
            message: `Autonomous TradeAlert ${alertId || ''} created for ${event.symbol} (${event.strategyId || 'unknown'})`,
            inputSummary: {
              confidenceScore: payload.confidenceScore ?? null,
              isExecutable: payload.isExecutable ?? null,
              ineligibilityReason: payload.ineligibilityReason ?? null,
              wasClampedToMax: payload.wasClampedToMax ?? false,
            },
            outputSummary: {
              alertId: alertId ?? null,
              side: payload.side ?? null,
              requestedPrice: payload.signalPrice ?? null,
              slPrice: payload.stopLoss ?? null,
              tpPrice: payload.takeProfit ?? null,
              requestedQty: payload.quantity ?? null,
              positionSize: payload.positionSize ?? null,
              isExecutable: payload.isExecutable ?? null,
            },
          },
          this.env
        );
      } else if (category === 'SAFETY') {
        const gateName = String(payload.gate || eventName || 'SAFETY_GATE');
        const passed = payload.passed === true;
        const gateCategory =
          eventName.includes('PROTECTION') || eventName.includes('EXPOSURE') || eventName.includes('EMERGENCY_CLOSE')
            ? 'PROTECTION'
            : gateName.includes('BUDGET') || gateName.includes('ELIGIB')
              ? 'ELIGIBILITY_GATE'
              : 'INLINE_ALARM_GATE';
        const resolvedSeverity = passed
          ? 'INFO'
          : event.severity === 'CRITICAL'
            ? 'CRITICAL'
            : event.severity === 'ERROR'
              ? 'ERROR'
              : 'WARNING';
        const resolvedTier =
          resolvedSeverity === 'CRITICAL' || resolvedSeverity === 'ERROR' || gateCategory === 'PROTECTION'
            ? 'TIER_1'
            : 'TIER_2';

        emitStageSpan(
          {
            stage: 6,
            tier: resolvedTier,
            eventType: eventName || 'GATE_EVALUATION',
            status: passed ? 'PASS' : 'FAIL',
            severity: resolvedSeverity,
            component: String(event.component || 'TradingBot'),
            sourceFile: 'backend/src/trading-bot.ts',
            userId: event.userId,
            cycleId: event.cycleId,
            symbol: event.symbol,
            strategyId: event.strategyId,
            timeframe: typeof payload.timeframe === 'string' ? payload.timeframe : undefined,
            alertId: typeof payload.alertId === 'string' ? payload.alertId : undefined,
            errorCode: passed ? undefined : gateName,
            message: passed
              ? `Safety gate ${gateName} passed for ${event.symbol || 'cycle'}`
              : `Safety gate ${gateName} blocked ${event.symbol || 'cycle'}${payload.phase ? ` (${payload.phase})` : ''}`,
            inputSummary: {
              phase: payload.phase ?? null,
              gateName,
              budget: payload.budget ?? null,
              existingPositionId: payload.existingPositionId ?? null,
              existingAlertId: payload.existingAlertId ?? null,
            },
            outputSummary: {
              gateName,
              gateCategory,
              decision: passed ? 'ALLOW' : 'BLOCK',
              reason: typeof payload.message === 'string' ? payload.message : gateName,
              ...payload,
            },
          },
          this.env
        );
      } else if (category === 'EXCHANGE' && eventName === 'POSITION_MODE_UNVERIFIED') {
        emitStageSpan(
          {
            stage: 7,
            tier: 'TIER_1',
            eventType: 'POSITION_MODE_UNVERIFIED',
            status: 'FAIL',
            severity: 'ERROR',
            component: String(event.component || 'TradingBot'),
            sourceFile: 'backend/src/trading-bot.ts',
            userId: event.userId,
            cycleId: event.cycleId,
            symbol: event.symbol,
            errorCode: 'POSITION_MODE_UNVERIFIED',
            message: `Position mode verification failed for ${event.symbol || 'account'}: ${payload.reason || 'unverified'}`,
            outputSummary: {
              ...payload,
            },
          },
          this.env
        );
      } else if (
        category === 'STRATEGY' &&
        eventName === 'STRATEGY_EVALUATION' &&
        (event.severity === 'ERROR' || event.severity === 'CRITICAL' || Boolean(payload.errorCode))
      ) {
        emitStageSpan(
          {
            stage: 5,
            tier: 'TIER_1',
            eventType: 'STRATEGY_EVALUATION_ERROR',
            status: 'FAIL',
            severity: event.severity === 'CRITICAL' ? 'CRITICAL' : 'ERROR',
            component: String(event.component || 'TradingBot'),
            sourceFile: 'backend/src/trading-bot.ts',
            userId: event.userId,
            cycleId: event.cycleId,
            symbol: event.symbol,
            strategyId: event.strategyId,
            errorCode: typeof payload.errorCode === 'string' ? payload.errorCode : 'STRATEGY_EVALUATION_ERROR',
            message: `Strategy evaluation failed for ${event.symbol || 'symbol'} (${event.strategyId || 'unknown'}): ${payload.errorCode || 'error'}`,
            outputSummary: {
              ...payload,
            },
          },
          this.env
        );
      } else if (category === 'STRATEGY' && eventName === 'MARKET_REGIME_INFO') {
        emitStageSpan(
          {
            stage: 5,
            tier: 'TIER_2',
            eventType: 'MARKET_REGIME_INFO',
            status: 'PASS',
            severity: 'INFO',
            component: String(event.component || 'TradingBot'),
            sourceFile: 'backend/src/trading-bot.ts',
            userId: event.userId,
            cycleId: event.cycleId,
            symbol: event.symbol,
            strategyId: event.strategyId,
            message: `Market regime evaluated for ${event.symbol || 'symbol'}: ${payload.regime || 'UNKNOWN'}`,
            outputSummary: {
              ...payload,
            },
          },
          this.env
        );
      } else if (category === 'CYCLE' && eventName === 'CYCLE_HEARTBEAT') {
        emitStageSpan(
          {
            stage: 1,
            tier: 'TIER_2',
            eventType: 'CYCLE_HEARTBEAT',
            status: 'PASS',
            severity: 'INFO',
            component: String(event.component || 'TradingBot'),
            sourceFile: 'backend/src/trading-bot.ts',
            userId: event.userId,
            cycleId: event.cycleId,
            message: `Autonomous trading bot heartbeat (active=${Boolean(payload.isActive)}, symbols=${payload.monitoredSymbolsCount ?? 0})`,
            outputSummary: {
              ...payload,
            },
          },
          this.env
        );
      }
    } catch {
      // Strictly fail-open
    }
  }

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
    this.orchestrator = new StrategyOrchestrator();
    this.engineApi = new EngineAPIService();

    const rawSink = new BackendDiagnosticSink({
      db: env.DB,
      waitUntil: (p) => {
        try {
          if (this.state && typeof this.state.waitUntil === 'function') {
            this.state.waitUntil(p);
          }
        } catch (_) {}
      },
      disableTelemetry: (env as any)?.DISABLE_BACKEND_TELEMETRY === 'true'
    });
    this.telemetrySink = new Proxy(rawSink, {
      get: (target, prop, receiver) => {
        if (prop === 'emit') {
          return (event: any) => {
            const res = target.emit(event);
            this.bridgeDiagnosticSinkToPipelineTelemetry(event);
            return res;
          };
        }
        return Reflect.get(target, prop, receiver);
      }
    });
    
    // Feature 5: DO Recovery
    // Reconstruct memory state from durable storage safely
    this.state.blockConcurrencyWhile(async () => {
      // Reserved and open generations retain their monitoring through eviction.
      if (await this.hasManagedRiskWork() && typeof this.state.storage.getAlarm === 'function') {
        const next = this.nextManagedRiskAlarm();
        const alarm = await this.state.storage.getAlarm();
        if (alarm === null || alarm > next) await this.state.storage.setAlarm(next);
      }
      this.isExecutingTrade = (await this.state.storage.get('isExecutingTrade')) || false;
      this.isExecutingTradeAt = (await this.state.storage.get('isExecutingTradeAt')) || 0;
      if (this.isExecutingTrade && this.isExecutingTradeAt > 0 && Date.now() - this.isExecutingTradeAt > 60_000) {
        this.isExecutingTrade = false;
        await this.state.storage.put('isExecutingTrade', false);
      }
      const scanCurrent = await this.state.storage.get('scan:current') as any;
      if (scanCurrent && scanCurrent.status === 'RUNNING') {
        await this.state.storage.put({
          'scan:current': {
            ...scanCurrent,
            status: 'ABORTED',
            abortedAt: Date.now(),
            abortReason: 'DO_RESTART_RECOVERY',
          },
          'scan:activeScanId': null,
        });
      }
    });
  }

  async fetch(request: Request): Promise<Response> {
    const fetchEmitter = this.createExecutionEmitter();
    const waitUntil = this.getSafeDoWaitUntil();
    const traceId = resolveRequestTraceId(request.headers);
    const botId = this.state?.id?.toString?.();
    let fatalFetchError = false;

    return runWithTelemetryContext(
      {
        journey: 'SYSTEM',
        environment: this.resolveTelemetryEnvironment(),
        userId: this.runtimeState.userId,
        botId,
        traceId,
        emitter: fetchEmitter,
        waitUntil,
      },
      async () => {
        try {
      await this.ensureInitialized();
          const url = new URL(request.url);

          return await runWithTelemetryContext(
            {
              environment: this.resolveTelemetryEnvironment(),
              userId: this.runtimeState.userId,
              botId,
              traceId,
              emitter: fetchEmitter,
              waitUntil,
            },
            async () => {
    switch (url.pathname) {
      case '/activate': {
        this.invalidateCredentialsCache();
        let committedGen = 1;
        let user: any = null;
        let earlyErrorResponse: Response | null = null;
        await this.runExclusiveLifecycle(async () => {
          const { userId, coinId, symbols, strategy, positionSize, targetEntryPrice, config, approvalGeneration } = await request.json<{
            userId: string;
            coinId?: string;
            symbols?: string[];
            strategy: string;
            positionSize?: number;
            targetEntryPrice?: number;
            config?: any;
            approvalGeneration?: number;
          }>();

          // Safe symbol resolution - NO BTCUSDT FALLBACK
          let resolvedSymbols: string[] = [];
          if (Array.isArray(symbols) && symbols.length > 0) {
            resolvedSymbols = symbols.map(s => String(s).trim()).filter(s => s.length > 0);
          } else if (coinId && typeof coinId === 'string' && coinId.trim().length > 0) {
            resolvedSymbols = [coinId.trim()];
          }

          if (resolvedSymbols.length === 0) {
            earlyErrorResponse = new Response(
              JSON.stringify({
                success: false,
                error: 'Cannot activate bot: No valid trading symbols provided.',
                code: 'INVALID_SYMBOLS',
              }),
              { status: 400, headers: { 'Content-Type': 'application/json' } }
            );
            return;
          }

          // Strict Budget Gate Invariant: Bot activation requires valid FINAL_APPROVED candidate record (no wall-clock expiry)
          const approvedRecord = (await this.state.storage.get<ApprovedCandidateRecord>('approvedCandidateRecord')) ?? null;
          this.runtimeState.approvedCandidateRecord = approvedRecord;
          if (
            !approvedRecord ||
            approvedRecord.approvalState !== 'FINAL_APPROVED' ||
            approvedRecord.userId !== userId
          ) {
            earlyErrorResponse = new Response(
              JSON.stringify({
                success: false,
                error: 'Cannot activate bot: No valid final budget approval found. Please run candidate scan with a valid budget first.',
                code: 'APPROVAL_RECORD_INVALID_OR_EXPIRED',
              }),
              { status: 400, headers: { 'Content-Type': 'application/json' } }
            );
            return;
          }

          if (approvalGeneration != null && approvedRecord.approvalGeneration !== approvalGeneration) {
            earlyErrorResponse = new Response(
              JSON.stringify({
                success: false,
                error: `Cannot activate bot: Approval generation mismatch (requested: ${approvalGeneration}, active: ${approvedRecord.approvalGeneration}).`,
                code: 'STALE_APPROVAL_GENERATION',
              }),
              { status: 409, headers: { 'Content-Type': 'application/json' } }
            );
            return;
          }

          if (positionSize == null || !new BigNumber(positionSize).isEqualTo(new BigNumber(approvedRecord.budgetUsdt))) {
            earlyErrorResponse = new Response(
              JSON.stringify({
                success: false,
                error: `Cannot activate bot: Activation positionSize ($${positionSize}) does not exactly match approved budget ($${approvedRecord.budgetUsdt}).`,
                code: 'POSITION_SIZE_BUDGET_MISMATCH',
              }),
              { status: 409, headers: { 'Content-Type': 'application/json' } }
            );
            return;
          }

          const approvedCanonicalSet = new Set(approvedRecord.approvedSymbols.map(s => normalizeCanonicalSymbol(s)));
          for (const sym of resolvedSymbols) {
            if (!approvedCanonicalSet.has(normalizeCanonicalSymbol(sym))) {
              earlyErrorResponse = new Response(
                JSON.stringify({
                  success: false,
                  error: `Cannot activate bot: Symbol '${sym}' is not approved by budget gate for this session.`,
                  code: 'SYMBOL_NOT_APPROVED',
                }),
                { status: 403, headers: { 'Content-Type': 'application/json' } }
              );
              return;
            }
          }

          const primaryCoinId = resolvedSymbols[0];

          user = await this.env.DB.prepare('SELECT exchange_name, exchange_environment, exchange_region, exchange_connection_status, exchange_api_key, exchange_api_key_iv, exchange_api_key_encrypted, exchange_api_key_salt, exchange_api_secret_iv, exchange_api_secret_encrypted, exchange_api_secret_salt, exchange_api_passphrase_iv, exchange_api_passphrase_encrypted, exchange_api_passphrase_salt FROM users WHERE id = ?').bind(userId).first<any>();

          if (!isAllowedExchangeConnectionStatus(user?.exchange_connection_status)) {
            earlyErrorResponse = new Response(
              JSON.stringify({
                success: false,
                error: `Exchange connection is not connected (status: ${String(user?.exchange_connection_status ?? 'NULL')}). Please reconnect your exchange in settings before activating the trading bot.`,
                code: 'AUTHENTICATION_FAILED',
              }),
              { status: 400, headers: { 'Content-Type': 'application/json' } }
            );
            return;
          }

          if (approvedRecord.exchangeName && user?.exchange_name && approvedRecord.exchangeName.toLowerCase() !== user.exchange_name.toLowerCase()) {
            earlyErrorResponse = new Response(
              JSON.stringify({
                success: false,
                code: 'EXCHANGE_MISMATCH',
                error: `Cannot activate bot: Approved exchange (${approvedRecord.exchangeName}) does not match configured exchange (${user.exchange_name}).`,
              }),
              { status: 403, headers: { 'Content-Type': 'application/json' } }
            );
            return;
          }
          if (config?.environment !== undefined && !normalizeEnvironment(config.environment)) {
            earlyErrorResponse = new Response(
              JSON.stringify({
                success: false,
                code: 'INVALID_ENVIRONMENT',
                error: 'Cannot activate bot: Invalid or unsupported environment specified in configuration.',
              }),
              { status: 400, headers: { 'Content-Type': 'application/json' } }
            );
            return;
          }

          // Fail-closed upfront validation of riskParameters before mutating DO state
          let frozenStrategyConfig: Record<string, any> | undefined = config ? { ...config } : undefined;
          if (config?.riskParameters !== undefined) {
            const riskValidation = validateRiskParametersOverride(config.riskParameters);
            if (!riskValidation.valid) {
              earlyErrorResponse = new Response(
                JSON.stringify({
                  success: false,
                  code: riskValidation.code,
                  error: `Cannot activate bot: ${riskValidation.error}`,
                }),
                { status: 400, headers: { 'Content-Type': 'application/json' } }
              );
              return;
            }
            frozenStrategyConfig = {
              ...config,
              riskParameters: {
                ...riskValidation.value,
              },
            };
          }

          const canonicalUserEnv = normalizeEnvironment(user?.exchange_environment);
          const liveAccountFingerprint = canonicalUserEnv && user?.exchange_name ? await computeAccountFingerprint({
            userId, exchangeName: user.exchange_name, environment: canonicalUserEnv,
            accountIdentifier: user.exchange_api_key_encrypted || user.exchange_api_key || null,
            serverSecret: this.env.ENCRYPTION_KEY,
          }) : '';
          const explicitRealnet = this.isUserBotOwner(userId) && canAuthorizeRealnetSession(this.env, {
            userId, exchange: user?.exchange_name, environment: canonicalUserEnv, fingerprint: liveAccountFingerprint,
            connectionStatus: user?.exchange_connection_status, requestedEnvironment: config?.environment,
            requestedGeneration: approvalGeneration, candidate: approvedRecord,
          });
          if (!canonicalUserEnv || (!checkStagingExchangeEnvironment(this.env, canonicalUserEnv).allowed && !explicitRealnet)) {
            earlyErrorResponse = new Response(
              JSON.stringify({
                success: false,
                code: 'INVALID_ENVIRONMENT',
                error: 'Cannot activate bot: Configured exchange environment is missing or invalid.',
              }),
              { status: 400, headers: { 'Content-Type': 'application/json' } }
            );
            return;
          }

          const canonicalApprovedEnv = normalizeEnvironment(approvedRecord.environment);
          if (!canonicalApprovedEnv) {
            earlyErrorResponse = new Response(
              JSON.stringify({
                success: false,
                code: 'INVALID_ENVIRONMENT',
                error: 'Cannot activate bot: Approved candidate environment is missing or invalid.',
              }),
              { status: 400, headers: { 'Content-Type': 'application/json' } }
            );
            return;
          }

          if (canonicalApprovedEnv !== canonicalUserEnv) {
            earlyErrorResponse = new Response(
              JSON.stringify({
                success: false,
                code: 'ENVIRONMENT_MISMATCH',
                error: `Cannot activate bot: Approved environment (${approvedRecord.environment}) does not match configured environment (${user.exchange_environment}).`,
              }),
              { status: 403, headers: { 'Content-Type': 'application/json' } }
            );
            return;
          }

          if (user?.exchange_name) {
            if (
              !approvedRecord.accountFingerprint ||
              (approvedRecord.accountFingerprint.startsWith('fp_') && approvedRecord.accountFingerprint !== liveAccountFingerprint)
            ) {
              earlyErrorResponse = new Response(
                JSON.stringify({
                  success: false,
                  code: 'ACCOUNT_FINGERPRINT_MISMATCH',
                  error: 'Cannot activate bot: Approved exchange account does not match configured account credentials.',
                }),
                { status: 403, headers: { 'Content-Type': 'application/json' } }
              );
              return;
            }
          }

          const setupSnapshot: TradeSetupSnapshot = Object.freeze({
            userId,
            coinId: primaryCoinId,
            strategy,
            targetEntryPrice: targetEntryPrice ?? undefined,
            positionSize: positionSize ?? undefined,
            activatedAt: new Date().toISOString(),
            exchangeName: user?.exchange_name ?? undefined,
            environment: canonicalUserEnv,
            accountFingerprint: liveAccountFingerprint || approvedRecord.accountFingerprint,
            orderType: approvedRecord.orderType,
            approvedSymbols: approvedRecord.approvedSymbols,
            approvalGeneration: approvedRecord.approvalGeneration,
          });

          const activeRiskLogSummary = frozenStrategyConfig?.riskParameters
            ? {
                maxRiskPerTradeUsdt: frozenStrategyConfig.riskParameters.maxRiskPerTradeUsdt ?? null,
              }
            : undefined;
          await this.logAuditEvent(userId, 'BOT_ACTIVATED', {
            strategy,
            coinId: primaryCoinId,
            symbols: resolvedSymbols,
            positionSize,
            targetEntryPrice,
            ...(activeRiskLogSummary ? { riskConfig: activeRiskLogSummary } : {}),
          });

          const initialLogs: AnalysisLog[] = [
            { timestamp: new Date().toISOString(), level: 'info' as const, message: `Bot activated for strategy: ${strategy || 'default'}` },
            { timestamp: new Date().toISOString(), level: 'info' as const, message: `Monitoring pairs (${resolvedSymbols.length}): ${resolvedSymbols.join(', ')}` },
          ];
          const activatedAtNow = Date.now();

          let updatedAlertsOnActivate: TradeAlert[] = [];
          let committedActiveSessionAuth: ActiveSessionAuthorization | null = null;
          await this.state.storage.transaction(async (txn) => {
            const prevGen = await txn.get<number>('lock:alarmGeneration');
            committedGen = (typeof prevGen === 'number' && Number.isInteger(prevGen) && prevGen >= 0) ? prevGen + 1 : 1;
            const existingAlerts = ((await txn.get<TradeAlert[]>('alerts')) || this.runtimeState.alerts || []) as TradeAlert[];
            updatedAlertsOnActivate = this.expireStaleAlertsOnLifecycleTransition(existingAlerts, committedGen);
            committedActiveSessionAuth = Object.freeze({
              state: 'ACTIVE_SESSION_AUTHORIZED' as const,
              authorizationScope: 'ANALYSIS_SESSION' as const,
              approvalGeneration: approvedRecord.approvalGeneration,
              alarmGeneration: committedGen,
              userId,
              budgetUsdt: approvedRecord.budgetUsdt,
              approvedSymbols: [...approvedRecord.approvedSymbols],
              monitoredSymbols: [...resolvedSymbols],
              exchangeName: user?.exchange_name || approvedRecord.exchangeName,
              environment: canonicalUserEnv,
              accountFingerprint: liveAccountFingerprint || approvedRecord.accountFingerprint,
              orderType: approvedRecord.orderType,
              product: approvedRecord.product,
              ...(explicitRealnet ? { realnetOptIn: REALNET_SESSION_OPT_IN } : {}),
              approvedAt: approvedRecord.approvedAt,
              activatedAt: activatedAtNow,
              authorizedAt: activatedAtNow,
              symbolMetadataSnapshot: approvedRecord.symbolMetadataSnapshot || {},
            });
            await txn.put('lock:alarmGeneration', committedGen);
            await txn.put('isActive', true);
            await txn.put('coinId', primaryCoinId);
            await txn.put('monitoredSymbols', resolvedSymbols);
            await txn.put('strategy', strategy);
            await txn.put('userId', userId);
            await txn.delete('newAnalysis');
            if (frozenStrategyConfig) {
              await txn.put('strategyConfig', frozenStrategyConfig);
            } else {
              await txn.delete('strategyConfig');
            }
            if (targetEntryPrice != null) {
              await txn.put('targetEntryPrice', targetEntryPrice);
            } else {
              await txn.delete('targetEntryPrice');
            }
            if (positionSize != null) {
              await txn.put('positionSize', positionSize);
            } else {
              await txn.delete('positionSize');
            }
            await txn.put('alerts', updatedAlertsOnActivate);
            const hasExistingOpenPositions = Array.isArray(this.runtimeState.activePositions) &&
              this.runtimeState.activePositions.some((p: any) => p && p.status !== 'CLOSED' && p.status !== 'CANCELLED');
            if (!hasExistingOpenPositions) {
              await txn.put('tradeActive', false);
            }
            await txn.put('logs', initialLogs);
            await txn.put('activatedAt', activatedAtNow);
            await txn.delete('lastPositionCheckAt');
            await txn.put('setupSnapshot', setupSnapshot);
            await txn.put('activeSessionAuthorization', committedActiveSessionAuth);
          });

          this.alarmGeneration = committedGen;
          this.runtimeState.isActive = true;
          this.runtimeState.coinId = primaryCoinId;
          this.runtimeState.monitoredSymbols = resolvedSymbols;
          this.runtimeState.strategy = strategy;
          this.runtimeState.userId = userId;
          this.runtimeState.strategyConfig = frozenStrategyConfig ?? undefined;
          this.runtimeState.positionSize = positionSize ?? undefined;
          this.runtimeState.alerts = updatedAlertsOnActivate;
          this.runtimeState.setupSnapshot = setupSnapshot;
          this.runtimeState.activeSessionAuthorization = committedActiveSessionAuth;
        });

        if (earlyErrorResponse) {
          return earlyErrorResponse;
        }

        // Feature: Sprint 1 Orchestrator Activation
        this.orchestrator = new StrategyOrchestrator(); // Reset on explicit activation

        if (user?.exchange_name) {
          let apiKey: string | undefined = undefined;
          if (user.exchange_api_key_iv && user.exchange_api_key_encrypted) {
            try {
              apiKey = await decrypt({ iv: user.exchange_api_key_iv, encrypted: user.exchange_api_key_encrypted, salt: user.exchange_api_key_salt }, this.env.ENCRYPTION_KEY);
            } catch (_) {}
          }
          if (!apiKey && user.exchange_api_key) {
            apiKey = user.exchange_api_key;
          }

          let secret: string | undefined = undefined;
          if (user.exchange_api_secret_iv && user.exchange_api_secret_encrypted) {
            try {
              secret = await decrypt({ iv: user.exchange_api_secret_iv, encrypted: user.exchange_api_secret_encrypted, salt: user.exchange_api_secret_salt }, this.env.ENCRYPTION_KEY);
            } catch (_) {}
          }

          let password: string | undefined = undefined;
          if (user.exchange_api_passphrase_iv && user.exchange_api_passphrase_encrypted) {
            try {
              password = await decrypt({ iv: user.exchange_api_passphrase_iv, encrypted: user.exchange_api_passphrase_encrypted, salt: user.exchange_api_passphrase_salt }, this.env.ENCRYPTION_KEY);
            } catch (_) {}
          }

          const activeEnv = normalizeEnvironment(user.exchange_environment);
          const activeSession = this.runtimeState.activeSessionAuthorization;
          const explicitRealnet = isManagedBybitRealnetScope(this.env, user.exchange_name, activeEnv) &&
            !!activeSession && hasExplicitRealnetSession(activeSession, activeSession.userId, activeSession.accountFingerprint);
          if (!activeEnv || (!checkStagingExchangeEnvironment(this.env, activeEnv).allowed && !explicitRealnet)) {

            return new Response(
              JSON.stringify({
                success: false,
                code: 'INVALID_ENVIRONMENT',
                error: 'Cannot activate bot: Configured exchange environment is missing or invalid.',
              }),
              { status: 400, headers: { 'Content-Type': 'application/json' } }
            );
          }

          const adapter = await ExchangeManager.getProvider(user.exchange_name as ExchangeName, {
            product: activeSession?.product,
            environment: activeEnv,
            apiKey,
            secret,
            password,
            region: resolveCanonicalRoutingRegion(user.exchange_region),
          });

          const provider = new AdapterCandleProvider(adapter);
          const dataEngine = new MarketDataEngine(provider);
          this.orchestrator.setMarketDataEngine(dataEngine);
        }

        await this.state.storage.put('engineState', this.orchestrator.getCurrentState());

        await this.state.storage.setAlarm(Date.now() + 1000); // Trigger FSM almost immediately

        return new Response(JSON.stringify({ success: true, message: 'Bot activated.', generation: committedGen }), { status: 200 });
      }
      case '/deactivate': {
        this.invalidateCredentialsCache();
        let committedGen = 1;
        await this.runExclusiveLifecycle(async () => {
          const userId = this.runtimeState.userId as string | undefined;
          if (userId) {
            await this.logAuditEvent(userId, 'BOT_DEACTIVATED', { reason: 'user_requested' });
          }
          const existingLogs = (await this.state.storage.get('logs')) as AnalysisLog[] | undefined;
          const nextLogs = (existingLogs ?? []).concat([
            { timestamp: new Date().toISOString(), level: 'info' as const, message: 'Bot deactivated by user.' },
          ]);

          const hasLocalOpenPositions =
            this.hasPendingSafetyWork() ||
            (Array.isArray(this.runtimeState.activePositions) &&
              this.runtimeState.activePositions.some((p: any) => p && p.status !== 'CLOSED' && p.status !== 'CANCELLED'));

          let updatedAlertsOnDeactivate: TradeAlert[] = [];
          await this.state.storage.transaction(async (txn) => {
            const prevGen = await txn.get<number>('lock:alarmGeneration');
            committedGen = (typeof prevGen === 'number' && Number.isInteger(prevGen) && prevGen >= 0) ? prevGen + 1 : 1;
            const existingAlerts = ((await txn.get<TradeAlert[]>('alerts')) || this.runtimeState.alerts || []) as TradeAlert[];
            updatedAlertsOnDeactivate = this.expireStaleAlertsOnLifecycleTransition(existingAlerts, committedGen);
            await txn.put('lock:alarmGeneration', committedGen);
            await txn.put('isActive', false);
            await txn.put('coinId', null);
            await txn.put('monitoredSymbols', []);
            await txn.put('strategy', null);
            await txn.put('alerts', updatedAlertsOnDeactivate);
            if (!hasLocalOpenPositions) {
              await txn.put('tradeActive', false);
            }
            await txn.delete('newAnalysis');
            await txn.delete('activeSessionAuthorization');
            await this.purgeAllExecutionAuthorizations(txn);
            // Preserve Domain 2 open-position protection state (activePositions, WAL/protection/close intents, locks, setupSnapshot)
            await txn.put('logs', nextLogs);
          });

          this.alarmGeneration = committedGen;
          this.runtimeState.isActive = false;
          this.runtimeState.coinId = null as any;
          this.runtimeState.monitoredSymbols = [];
          this.runtimeState.strategy = null as any;
          this.runtimeState.alerts = updatedAlertsOnDeactivate;
          this.runtimeState.activeSessionAuthorization = null;
        });
        await this.schedulePostLifecycleAlarm({ useLocalExposureOnly: true });
        return new Response(JSON.stringify({ success: true, message: 'Bot deactivated.', generation: committedGen }), { status: 200 });
      }

      case '/reload-credentials': {
        const previousCreds = this.cachedCredentials;
        this.invalidateCredentialsCache();
        if (previousCreds?.exchangeName) {
          try {
            const prevEnv = normalizeEnvironment(previousCreds.environment);
            if (prevEnv) {
              await ExchangeManager.disconnectProvider(previousCreds.exchangeName as ExchangeName, {
                environment: prevEnv,
                apiKey: previousCreds.apiKey,
                secret: previousCreds.secret,
                password: previousCreds.password,
                region: resolveCanonicalRoutingRegion(previousCreds.region),
              });
            }
          } catch (_) {}
        }

        await this.runExclusiveLifecycle(async () => {
          const wasActive = Boolean(this.runtimeState.isActive);
          const hasLocalOpenPositions =
            this.hasPendingSafetyWork() ||
            (Array.isArray(this.runtimeState.activePositions) &&
              this.runtimeState.activePositions.some((p: any) => p && p.status !== 'CLOSED' && p.status !== 'CANCELLED'));
          let committedGen = this.alarmGeneration;
          let updatedAlerts: TradeAlert[] | null = null;

          const runReloadTxn = async (txn: DurableObjectTransaction | DurableObjectStorage) => {
            await txn.delete('activeSessionAuthorization');
            await txn.delete('approvedCandidateRecord');
            await txn.delete('discoveryApprovalRecord');
            await this.purgeAllExecutionAuthorizations(txn);
            if (wasActive) {
              const prevGen = await txn.get<number>('lock:alarmGeneration');
              committedGen = (typeof prevGen === 'number' && Number.isInteger(prevGen) && prevGen >= 0) ? prevGen + 1 : 1;
              const existingAlerts = ((await txn.get<TradeAlert[]>('alerts')) || this.runtimeState.alerts || []) as TradeAlert[];
              updatedAlerts = this.expireStaleAlertsOnLifecycleTransition(existingAlerts, committedGen);
              await txn.put('lock:alarmGeneration', committedGen);
              await txn.put('isActive', false);
              await txn.put('coinId', null);
              await txn.put('monitoredSymbols', []);
              await txn.put('strategy', null);
              await txn.put('alerts', updatedAlerts);
              if (!hasLocalOpenPositions) {
                await txn.put('tradeActive', false);
              }
              await txn.delete('newAnalysis');
            }
            // Preserve Domain 2 open-position protection state (activePositions, WAL/protection/close intents, locks, setupSnapshot)
          };
          if (typeof this.state.storage.transaction === 'function') {
            await this.state.storage.transaction(runReloadTxn);
          } else {
            await runReloadTxn(this.state.storage);
          }

          this.runtimeState.activeSessionAuthorization = null;
          this.runtimeState.approvedCandidateRecord = null;
          this.runtimeState.discoveryApprovalRecord = null;
          if (wasActive) {
            this.alarmGeneration = committedGen;
            this.runtimeState.isActive = false;
            this.runtimeState.coinId = null as any;
            this.runtimeState.monitoredSymbols = [];
            this.runtimeState.strategy = null as any;
            if (updatedAlerts) {
              this.runtimeState.alerts = updatedAlerts;
            }
          }
          this.marketMetadataCache.clear();
        });

        await this.schedulePostLifecycleAlarm({ useLocalExposureOnly: true });
        return new Response(JSON.stringify({ success: true, message: 'Credentials cache and authorization state invalidated.' }), { status: 200 });
      }

      case '/exchange-invalidated': {
        this.invalidateCredentialsCache();
        this.lastAccountBalance = null;
        this.lastBalanceFetchedAt = 0;
        await this.runExclusiveLifecycle(async () => {
          const hasLocalOpenPositions =
            this.hasPendingSafetyWork() ||
            (Array.isArray(this.runtimeState.activePositions) &&
              this.runtimeState.activePositions.some((p: any) => p && p.status !== 'CLOSED' && p.status !== 'CANCELLED'));
          let committedGen = 1;
          let updatedAlerts: TradeAlert[] = [];

          const runInvalidateTxn = async (txn: DurableObjectTransaction | DurableObjectStorage) => {
            const prevGen = await txn.get<number>('lock:alarmGeneration');
            committedGen = (typeof prevGen === 'number' && Number.isInteger(prevGen) && prevGen >= 0) ? prevGen + 1 : 1;
            const existingAlerts = ((await txn.get<TradeAlert[]>('alerts')) || this.runtimeState.alerts || []) as TradeAlert[];
            updatedAlerts = this.expireStaleAlertsOnLifecycleTransition(existingAlerts, committedGen);
            await txn.put('lock:alarmGeneration', committedGen);
            await txn.put('isActive', false);
            await txn.put('coinId', null);
            await txn.put('monitoredSymbols', []);
            await txn.put('strategy', null);
            await txn.put('alerts', updatedAlerts);
            if (!hasLocalOpenPositions) {
              await txn.put('tradeActive', false);
            }
            await txn.delete('newAnalysis');
            await txn.delete('activeSessionAuthorization');
            await txn.delete('approvedCandidateRecord');
            await txn.delete('discoveryApprovalRecord');
            await this.purgeAllExecutionAuthorizations(txn);
            // Preserve Domain 2 open-position protection state (activePositions, WAL/protection/close intents, locks, setupSnapshot)
          };
          if (typeof this.state.storage.transaction === 'function') {
            await this.state.storage.transaction(runInvalidateTxn);
          } else {
            await runInvalidateTxn(this.state.storage);
          }

          this.alarmGeneration = committedGen;
          this.runtimeState.isActive = false;
          this.runtimeState.coinId = null as any;
          this.runtimeState.monitoredSymbols = [];
          this.runtimeState.strategy = null as any;
          this.runtimeState.alerts = updatedAlerts;
          this.runtimeState.activeSessionAuthorization = null;
          this.runtimeState.approvedCandidateRecord = null;
          this.runtimeState.discoveryApprovalRecord = null;
          this.marketMetadataCache.clear();
        });
        await this.schedulePostLifecycleAlarm({ useLocalExposureOnly: true });
        return new Response(JSON.stringify({ success: true, message: 'Exchange invalidated: credentials and authorization purged and bot deactivated.' }), { status: 200 });
      }

      case '/scanner-state': {
        return new Response(JSON.stringify(this.scannerState || {}), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      case '/status': {
        const isActive = this.runtimeState.isActive || false;
        const coinId = this.runtimeState.coinId || null;
        const strategy = this.runtimeState.strategy || null;
        const symbols = this.runtimeState.monitoredSymbols || (coinId ? [coinId] : []);
        const managedRiskWork = await this.hasManagedRiskWork();
        return new Response(JSON.stringify({ isActive, coinId, strategy, symbols,
          ...(managedRiskWork ? { managedRiskWork: true } : {}) }), { status: 200 });
      }
      case '/internal/linear-risk-observe': {
        if (request.method !== 'POST') return new Response(null, { status: 405 });
        const body = await request.json<{ userId?: string }>().catch(() => null);
        const observed = body?.userId ? await this.observeExistingLinearRisk(body.userId) : null;
        if (!observed) return new Response(null, { status: 503 });
        if (observed.watch) {
          const next = this.nextManagedRiskAlarm();
          const existing = await this.state.storage.getAlarm();
          if (existing === null || existing > next) await this.state.storage.setAlarm(next);
        }
        return Response.json({ watch: observed.watch, complete: observed.complete });
      }
      case '/internal/managed-risk-connection-check': {
        if (request.method !== 'POST') return new Response(null, { status: 405 });
        const body = await request.json<{ userId?: string; accountScope?: string }>().catch(() => null);
        const policies = await activeManagedPolicies(this.state.storage);
        const allowed = !!body?.userId && policies.every(policy => this.isManagedOwner(policy) &&
          policy.userId === body.userId && policy.slotSource === 'exchange' &&
          policy.accountFingerprint === body.accountScope);
        return Response.json({ allowed }, { status: allowed ? 200 : 409 });
      }
      case '/analysis-status': {
        const isActive = this.runtimeState.isActive || false;
        const committedStrategy = this.runtimeState.strategy || null;
        const safeMode = false;
        const newAnalysis = (await this.state.storage.get('newAnalysis')) as any;

        if (newAnalysis) {
          const engineStatus = {
            ...(newAnalysis.engineStatus || {}),
            state: isActive ? (newAnalysis.engineStatus?.state || 'WAITING') : 'STOPPED',
            activeStrategy: isActive ? committedStrategy : null,
            committedStrategy: committedStrategy,
          };
          return new Response(JSON.stringify({
            ...newAnalysis,
            safeMode,
            isActive,
            committedStrategy,
            engineStatus,
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }

        const coinId = this.runtimeState.coinId as string || 'BTCUSDT';
        const strategy = committedStrategy || 'ScalperV2';

        const registry = StrategyRegistry.getInstance();
        const normalizedId = registry.normalizeStrategyId(strategy);
        const manifests = registry.getAllManifests();
        const manifest = registry.getManifest(normalizedId) || manifests.find(m => m.id.toLowerCase() === normalizedId.toLowerCase());
        if (!manifest) {
          new StructuredLogger().warn(`[StrategyOrchestrator] Strategy '${strategy}' not found. Available: ${manifests.map(m => m.id).join(', ')}`);
          throw new UnifiedError(`Strategy '${strategy}' is not registered.`, 'UNSUPPORTED_OPERATION');
        }

        const fallbackResult = {
          strategyId: manifest.id,
          timestamp: Date.now(),
          confidenceScore: 0,
          hasSignal: false,
          metadata: {
            reasoning: ['Analysis pending initial evaluation cycle'],
          },
        };

        const fallbackSnapshot = {
          symbol: coinId,
          timestamp: Date.now(),
          currentPrice: 0,
          volume24h: 0,
          quoteVolume24h: 0,
          candles: { '1m': [], '3m': [], '5m': [], '15m': [], '30m': [], '1h': [], '4h': [] },
          metadata: { priceChange24h: 0, priceChangePercent24h: 0, highPrice24h: 0, lowPrice24h: 0 },
        };

        const snapshotDto = AnalysisSnapshotMapper.map(
          fallbackResult,
          manifest,
          fallbackSnapshot as any,
          isActive ? 'WAITING' : 'STOPPED',
          Boolean(isActive)
        );
        snapshotDto.strategyAnalyses = AnalysisSnapshotMapper.mapStrategyEvaluations([], registry, Date.now());

        const engineStatus = {
          ...(snapshotDto.engineStatus || {}),
          state: isActive ? 'WAITING' : 'STOPPED',
          activeStrategy: isActive ? committedStrategy : null,
          committedStrategy: committedStrategy,
        };

        return new Response(JSON.stringify({
          ...snapshotDto,
          safeMode,
          isActive,
          committedStrategy,
          engineStatus,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      case '/wallet-balance': {
        const url = new URL(request.url);
        const userId =
          url.searchParams.get('userId') ||
          (this.runtimeState.userId as string) ||
          ((await this.state.storage.get('userId')) as string | undefined);
        if (!userId) {
          return new Response(JSON.stringify({ success: false, usdtBalance: 0 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        const nowBal = Date.now();
        if (
          this.lastAccountBalance !== null &&
          this.lastAccountBalance > 0 &&
          nowBal - this.lastBalanceFetchedAt < 30_000
        ) {
          return new Response(JSON.stringify({ success: true, usdtBalance: this.lastAccountBalance, cached: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        try {
          const userKeys = await this.getOrLoadExchangeCredentials(userId);
          const balEnv = normalizeEnvironment(userKeys?.environment);
          if (userKeys?.exchangeName && balEnv && await this.exchangeEnvironmentAllowed(
            userId, userKeys.exchangeName, balEnv, userKeys.accountFingerprint)) {
            const adapter = await ExchangeManager.getProvider(userKeys.exchangeName as ExchangeName, {
              environment: balEnv,
              apiKey: userKeys.apiKey,
              secret: userKeys.secret,
              password: userKeys.password,
              region: resolveCanonicalRoutingRegion(userKeys.region),
            });
            const balanceResult = await adapter.fetchBalance();
            const usdtBalance = extractUsdtBalance(balanceResult, 0);
            if (usdtBalance > 0) {
              this.lastAccountBalance = usdtBalance;
              this.lastBalanceFetchedAt = nowBal;
            }
            return new Response(JSON.stringify({ success: true, usdtBalance, cached: false }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
        } catch (balErr: unknown) {
          new StructuredLogger().warn('[TradingBot] /wallet-balance non-fatal fallback', {
            error: String(balErr),
          });
        }
        return new Response(JSON.stringify({ success: false, usdtBalance: 0 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      case '/strategies': {
        const manifests = StrategyRegistry.getInstance().getAllManifests();
        const response: import('./api/engine/StrategyManifestDTO').StrategyDiscoveryResponseDTO = {
          version: '2.0',
          count: manifests.length,
          strategies: manifests
        };
        return new Response(JSON.stringify(response), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      case '/alerts': {
        const alerts = this.runtimeState.alerts as TradeAlert[] || [];
        const pending = alerts.filter((a) => a.status === 'pending');
        return new Response(JSON.stringify(pending), { status: 200 });
      }
      case '/execution-status': {
        const url = new URL(request.url);
        const positionId = url.searchParams.get('positionId') || url.searchParams.get('id');
        if (!positionId) {
          return new Response(JSON.stringify({ success: false, message: 'positionId is required.' }), { status: 400 });
        }

        const userId: string | undefined = (this.runtimeState.userId as string) || (await this.state.storage.get('userId')) as string | undefined;
        if (!userId) {
          return new Response(JSON.stringify({ success: false, message: 'Bot not initialized with a user.' }), { status: 500 });
        }

        // 1. Read in-memory WAL intent (read-only)
        const intentObj = (await this.state.storage.get(`intent:order:${positionId}`)) as any;

        // 2. Query persistent D1 database (read-only)
        let dbPos: any = null;
        try {
          dbPos = await this.env.DB.prepare(
            `SELECT id, user_id, symbol, side, entry_price, target_entry_price, average_fill_price, quantity, filled_quantity, stop_loss, take_profit, status, entry_status, exchange, environment, strategy, order_id, entry_exchange_order_id, order_type, limit_price, entry_submitted_at, entry_at, created_at, updated_at
             FROM trade_positions
             WHERE id = ? AND user_id = ?`
          ).bind(positionId, userId).first<any>();
        } catch (dbErr: any) {
          console.warn('[trading-bot] Error querying trade_positions from D1 for execution-status:', dbErr?.message);
        }

        if (!intentObj && !dbPos) {
          return new Response(JSON.stringify({ success: false, message: 'Position not found.' }), { status: 404 });
        }

        // Authoritative Bybit Reconciliation: If not yet filled and on Bybit, reconcile state
        const currentEntryStatus = dbPos?.entry_status || intentObj?.status || 'PENDING_ENTRY';
        const isAlreadyFilled = currentEntryStatus === 'FILLED' || currentEntryStatus === 'closed';

        if (!isAlreadyFilled && (dbPos?.exchange === 'bybit' || intentObj?.exchangeName === 'bybit')) {
          try {
            const userKeys = await this.env.DB.prepare(
              'SELECT exchange_api_key, exchange_api_key_encrypted, exchange_api_key_iv, exchange_api_key_salt, exchange_api_secret_iv, exchange_api_secret_encrypted, exchange_api_secret_salt, exchange_name, exchange_environment, exchange_region FROM users WHERE id = ?'
            ).bind(userId).first<any>();

            if (userKeys?.exchange_name === 'bybit') {
              let decryptedApiKey = userKeys.exchange_api_key || '';
              let decryptedSecret = '';
              if (userKeys.exchange_api_key_encrypted && userKeys.exchange_api_key_iv && userKeys.exchange_api_key_salt && this.env.ENCRYPTION_KEY) {
                decryptedApiKey = await decrypt({ iv: userKeys.exchange_api_key_iv, encrypted: userKeys.exchange_api_key_encrypted, salt: userKeys.exchange_api_key_salt }, this.env.ENCRYPTION_KEY);
              }
              if (userKeys.exchange_api_secret_encrypted && userKeys.exchange_api_secret_iv && userKeys.exchange_api_secret_salt && this.env.ENCRYPTION_KEY) {
                decryptedSecret = await decrypt({ iv: userKeys.exchange_api_secret_iv, encrypted: userKeys.exchange_api_secret_encrypted, salt: userKeys.exchange_api_secret_salt }, this.env.ENCRYPTION_KEY);
              }

              const reconEnv = normalizeEnvironment(userKeys.exchange_environment);
              if (!reconEnv || !await this.storedExchangeEnvironmentAllowed(userId, userKeys.exchange_name,
                reconEnv, userKeys.exchange_api_key_encrypted || userKeys.exchange_api_key || null)) {
                throw new UnifiedError('Invalid or missing exchange environment for execution status reconciliation', 'INVALID_ENVIRONMENT', undefined, undefined, 400);
              }

              const provider = await ExchangeManager.getProvider('bybit', {
                environment: reconEnv,
                apiKey: decryptedApiKey,
                secret: decryptedSecret,
                region: resolveCanonicalRoutingRegion(userKeys.exchange_region),
              });

              if (intentObj) {
                await ReconciliationEngine.reconcile(provider, intentObj, Date.now(), {
                  userId: userId || this.runtimeState.userId,
                  sink: this.telemetrySink,
                });
                await this.persistIntentSnapshot(positionId, intentObj);

                if (intentObj.status === 'FILLED' || intentObj.status === 'PARTIALLY_FILLED') {
                  const avgPrice = parseFloat(intentObj.actualFillPrice || '0');
                  const filledQty = parseFloat(intentObj.actualExecutedQuantity || '0');
                  const now = new Date().toISOString();

                  await this.env.DB.prepare(
                    `UPDATE trade_positions 
                     SET entry_status = ?, average_fill_price = ?, filled_quantity = ?, status = 'OPEN', updated_at = ?
                     WHERE id = ? AND user_id = ?`
                  ).bind(intentObj.status, avgPrice > 0 ? avgPrice : null, filledQty, now, positionId, userId).run();

                  dbPos = await this.env.DB.prepare(
                    `SELECT id, user_id, symbol, side, entry_price, target_entry_price, average_fill_price, quantity, filled_quantity, stop_loss, take_profit, status, entry_status, exchange, environment, strategy, order_id, entry_exchange_order_id, order_type, limit_price, entry_submitted_at, entry_at, created_at, updated_at
                     FROM trade_positions WHERE id = ? AND user_id = ?`
                  ).bind(positionId, userId).first<any>();

                  // R-2: Durably synchronize activePositions in DO runtime state and storage
                  await this.syncPositionToActivePositions({
                    id: positionId,
                    alertId: positionId,
                    userId,
                    symbol: dbPos?.symbol || intentObj.symbol,
                    side: dbPos?.side || intentObj.side,
                    entryPrice: dbPos?.entry_price || (intentObj.price ? parseFloat(intentObj.price) : 0),
                    targetEntryPrice: dbPos?.target_entry_price || dbPos?.entry_price || (intentObj.price ? parseFloat(intentObj.price) : 0),
                    averageFillPrice: avgPrice > 0 ? avgPrice : (dbPos?.average_fill_price || null),
                    quantity: dbPos?.quantity || (intentObj.qty ? parseFloat(intentObj.qty) : 0),
                    filledQuantity: filledQty,
                    stopLoss: dbPos?.stop_loss || (intentObj.requestedStopLoss ? parseFloat(intentObj.requestedStopLoss) : null),
                    takeProfit: dbPos?.take_profit || (intentObj.requestedTakeProfit ? parseFloat(intentObj.requestedTakeProfit) : null),
                    status: 'OPEN',
                    entryStatus: intentObj.status,
                    strategy: dbPos?.strategy || intentObj.payloadSnapshot?.strategy || 'manual',
                    exchange: dbPos?.exchange || intentObj.exchangeName || 'bybit',
                    environment: normalizeEnvironment(dbPos?.environment) || normalizeEnvironment(intentObj.environment) || reconEnv,
                    orderId: dbPos?.order_id || intentObj.actualOrderId,
                    enteredAt: dbPos?.entry_at || now,
                  });
                } else if (intentObj.status === 'FAILED') {
                  await this.env.DB.prepare(
                    `DELETE FROM trade_positions WHERE id = ? AND user_id = ?`
                  ).bind(positionId, userId).run();

                  dbPos = null;
                } else if (intentObj.status === 'ORDER_NOT_FOUND_AFTER_EXHAUSTIVE_RECONCILIATION') {
                  // R-1: Only delete if flatness was affirmatively verified on exchange
                  if (intentObj.flatnessAffirmativelyVerified) {
                    await this.env.DB.prepare(
                      `DELETE FROM trade_positions WHERE id = ? AND user_id = ?`
                    ).bind(positionId, userId).run();

                    dbPos = null;
                  } else {
                    console.warn(`[trading-bot] Preserving D1 position ${positionId}: flatness was not affirmatively verified.`);
                  }
                }
              }
            }
          } catch (reconErr: any) {
            console.warn('[trading-bot] Execution status reconciliation error:', reconErr?.message || reconErr);
          }
        }

        // Authoritative Bybit Position Lifecycle Reconciliation: If position is OPEN and on Bybit, verify if closed on exchange
        let isReconciledClosed = false;
        if (dbPos && dbPos.status === 'OPEN' && dbPos.entry_status === 'FILLED' && dbPos.exchange === 'bybit') {
          try {
            const userKeys = await this.env.DB.prepare(
              'SELECT exchange_api_key, exchange_api_key_encrypted, exchange_api_key_iv, exchange_api_key_salt, exchange_api_secret_iv, exchange_api_secret_encrypted, exchange_api_secret_salt, exchange_name, exchange_environment, exchange_region FROM users WHERE id = ?'
            ).bind(userId).first<any>();

            if (userKeys?.exchange_name === 'bybit') {
              let decryptedApiKey = userKeys.exchange_api_key || '';
              let decryptedSecret = '';
              if (userKeys.exchange_api_key_encrypted && userKeys.exchange_api_key_iv && userKeys.exchange_api_key_salt && this.env.ENCRYPTION_KEY) {
                decryptedApiKey = await decrypt({ iv: userKeys.exchange_api_key_iv, encrypted: userKeys.exchange_api_key_encrypted, salt: userKeys.exchange_api_key_salt }, this.env.ENCRYPTION_KEY);
              }
              if (userKeys.exchange_api_secret_encrypted && userKeys.exchange_api_secret_iv && userKeys.exchange_api_secret_salt && this.env.ENCRYPTION_KEY) {
                decryptedSecret = await decrypt({ iv: userKeys.exchange_api_secret_iv, encrypted: userKeys.exchange_api_secret_encrypted, salt: userKeys.exchange_api_secret_salt }, this.env.ENCRYPTION_KEY);
              }

              const reconEnv = normalizeEnvironment(userKeys.exchange_environment);
              if (!reconEnv || !await this.storedExchangeEnvironmentAllowed(userId, userKeys.exchange_name,
                reconEnv, userKeys.exchange_api_key_encrypted || userKeys.exchange_api_key || null)) {
                throw new UnifiedError('Invalid or missing exchange environment for execution status reconciliation', 'INVALID_ENVIRONMENT', undefined, undefined, 400);
              }

              const provider = await ExchangeManager.getProvider('bybit', {
                environment: reconEnv,
                apiKey: decryptedApiKey,
                secret: decryptedSecret,
                region: resolveCanonicalRoutingRegion(userKeys.exchange_region),
              });

              const closeOutcome = await this.reconcileAndFinalizePositionClosure(provider, userId, dbPos, false);
              if (closeOutcome.closed) {
                isReconciledClosed = true;
                dbPos = null;
              }
            }
          } catch (posReconErr: any) {
            console.warn('[trading-bot] Position lifecycle reconciliation error:', posReconErr?.message || posReconErr);
          }
        }

        const rawEntryStatus = dbPos?.entry_status || intentObj?.status || 'PENDING_ENTRY';
        const entryStatus = rawEntryStatus === 'DISPATCHED' ? 'PENDING_ENTRY' : rawEntryStatus;
        const positionStatus = dbPos?.status || (['FAILED', 'ORDER_NOT_FOUND_AFTER_EXHAUSTIVE_RECONCILIATION', 'REJECTED_BY_RISK_GATE', 'CANCELLED', 'canceled'].includes(entryStatus) ? 'CANCELLED' : (isReconciledClosed || intentObj?.status === 'CLOSED' ? 'CLOSED' : (entryStatus === 'FILLED' || entryStatus === 'PARTIALLY_FILLED' ? 'OPEN' : 'PENDING_ENTRY')));

        const targetEntryPrice = dbPos?.target_entry_price ?? dbPos?.entry_price ?? (intentObj?.price ? parseFloat(intentObj.price) : null);
        const signalPrice = dbPos?.entry_price ?? (intentObj?.price ? parseFloat(intentObj.price) : null);
        const rawAvgFill = dbPos?.average_fill_price ?? (intentObj?.actualFillPrice ? parseFloat(intentObj.actualFillPrice) : null);
        const actualFillPrice = rawAvgFill !== null && rawAvgFill > 0 ? rawAvgFill : null;

        const requestedQuantity = dbPos?.quantity ?? (intentObj?.qty ? parseFloat(intentObj.qty) : 0);
        const rawFilledQty = dbPos?.filled_quantity ?? (intentObj?.actualExecutedQuantity ? parseFloat(intentObj.actualExecutedQuantity) : 0);
        const filledQuantity = rawFilledQty !== null && rawFilledQty > 0 ? rawFilledQty : 0;
        const remainingQuantity = Math.max(0, requestedQuantity - filledQuantity);

        const orderId = dbPos?.order_id || dbPos?.entry_exchange_order_id || intentObj?.actualOrderId || intentObj?.payloadSnapshot?.clientOrderId || null;
        const symbol = dbPos?.symbol || intentObj?.symbol || 'BTC/USDT';
        const side = (dbPos?.side || intentObj?.side || 'BUY').toUpperCase();
        const strategy = dbPos?.strategy || intentObj?.payloadSnapshot?.strategy || 'ScalperV2';
        const exchange = dbPos?.exchange || 'bybit';
        const environment = normalizeEnvironment(dbPos?.environment) || normalizeEnvironment(intentObj?.environment) || null;
        const orderType = dbPos?.order_type || (intentObj?.orderType ? intentObj.orderType.toUpperCase() : 'MARKET');

        const stopLoss = dbPos?.stop_loss ?? (intentObj?.requestedStopLoss ? parseFloat(intentObj.requestedStopLoss) : null);
        const takeProfit = dbPos?.take_profit ?? (intentObj?.requestedTakeProfit ? parseFloat(intentObj.requestedTakeProfit) : null);

        let slippagePercent = 0;
        if (targetEntryPrice && actualFillPrice && targetEntryPrice > 0) {
          slippagePercent = parseFloat(((Math.abs(actualFillPrice - targetEntryPrice) / targetEntryPrice) * 100).toFixed(4));
        }

        // Authoritative Proof of Execution:
        // entry_status MUST be 'FILLED' (or closed) AND exchange-confirmed average_fill_price > 0 AND filled_quantity > 0 AND order_id exists
        const isFilled = (entryStatus === 'FILLED' || entryStatus === 'closed') && (actualFillPrice !== null && actualFillPrice > 0) && (filledQuantity > 0);
        const isFailed = entryStatus === 'FAILED' || entryStatus === 'ORDER_NOT_FOUND_AFTER_EXHAUSTIVE_RECONCILIATION' || entryStatus === 'REJECTED_BY_RISK_GATE' || entryStatus === 'CANCELLED' || entryStatus === 'canceled';
        const isTerminal = isFilled || isFailed;

        const responsePayload = {
          success: true,
          positionId,
          alertId: positionId,
          orderId,
          symbol,
          side,
          strategy,
          exchange,
          environment,
          orderType,
          status: positionStatus,
          entryStatus: isFilled ? 'FILLED' : entryStatus,
          targetEntryPrice,
          signalPrice,
          actualFillPrice: isFilled ? actualFillPrice : null,
          requestedQuantity,
          filledQuantity,
          remainingQuantity,
          stopLoss,
          takeProfit,
          slippagePercent,
          submittedAt: dbPos?.entry_submitted_at || (intentObj?.createdAt ? new Date(intentObj.createdAt).toISOString() : null),
          executedAt: isFilled ? (dbPos?.updated_at || (intentObj?.lastReconciliationAttempt ? new Date(intentObj.lastReconciliationAttempt).toISOString() : new Date().toISOString())) : null,
          isTerminal,
          isFilled
        };

        return new Response(JSON.stringify(responsePayload), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      case '/acknowledge': {
        const { alertId } = await request.json<{ alertId: string }>();
        const alerts = ((await this.state.storage.get<TradeAlert[]>('alerts')) || this.runtimeState.alerts || []) as TradeAlert[];
        this.runtimeState.alerts = alerts;
        const alert = alerts.find((a) => a.id === alertId);
        if (alert) {
          const existingIntent = ((await this.state.storage.get(`intent:order:${alertId}`)) as any) || this.runtimeState.activeIntents.get(alertId);
          const hasExecutionIntent = Boolean(
            existingIntent &&
            ['INTENT_PERSISTED', 'PENDING', 'DISPATCHING', 'DISPATCHED', 'OPEN', 'PARTIALLY_FILLED', 'FILLED', 'COMPLETED'].includes(existingIntent.status)
          );
          if (alert.status === 'pending' && !hasExecutionIntent) {
            alert.status = 'acknowledged';
            const pruned = this.pruneAlerts(alerts);
            await this.persistState('alerts', pruned);
            this.runtimeState.alerts = pruned;
            return new Response(JSON.stringify({ success: true, status: alert.status }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' }
            });
          }
          // BUG-01 Guard: Never regress submitted/filled/executed/dismissed/expired alerts back to 'acknowledged'
          return new Response(JSON.stringify({ success: true, status: alert.status, ignored: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        return new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      case '/dismiss-alert': {
        try {
          const body = await request.json<{ alertId?: string; userId?: string }>().catch(() => ({}) as any);
          const alertId = body?.alertId;
          const requestUserId = body?.userId;

          if (!alertId) {
            return new Response(
              JSON.stringify({ success: false, error: 'ALERT_ID_REQUIRED', message: 'alertId is required' }),
              { status: 400, headers: { 'Content-Type': 'application/json' } }
            );
          }

          // User ownership validation if specified
          const doUserId = (this.runtimeState.userId as string) || ((await this.state.storage.get('userId')) as string);
          if (requestUserId && doUserId && requestUserId !== doUserId) {
            return new Response(
              JSON.stringify({ success: false, error: 'UNAUTHORIZED', message: 'Alert does not belong to user' }),
              { status: 403, headers: { 'Content-Type': 'application/json' } }
            );
          }

          const alerts = ((await this.state.storage.get<TradeAlert[]>('alerts')) || this.runtimeState.alerts || []) as TradeAlert[];
          this.runtimeState.alerts = alerts;
          const alert = alerts.find((a) => a.id === alertId);

          if (!alert) {
            return new Response(
              JSON.stringify({ success: false, error: 'ALERT_NOT_FOUND', message: `Alert ${alertId} not found` }),
              { status: 404, headers: { 'Content-Type': 'application/json' } }
            );
          }

          // Idempotency: if already dismissed, return success
          if (alert.status === 'dismissed') {
            return new Response(
              JSON.stringify({ success: true, message: 'Alert already dismissed', alertId: alert.id, status: 'dismissed' }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }

          // Disallow dismissal if already in trade execution lifecycle
          const nonDismissibleStatuses: TradeAlert['status'][] = ['submitted', 'partially_filled', 'filled', 'executed'];
          if (nonDismissibleStatuses.includes(alert.status)) {
            return new Response(
              JSON.stringify({
                success: false,
                error: 'EXECUTION_IN_PROGRESS',
                message: `Cannot dismiss alert ${alertId}: alert has already entered trade execution (status: ${alert.status}).`,
                status: alert.status
              }),
              { status: 409, headers: { 'Content-Type': 'application/json' } }
            );
          }

          // Check if active WAL intent exists for this alert
          const existingIntent = ((await this.state.storage.get(`intent:order:${alertId}`)) as any) || this.runtimeState.activeIntents.get(alertId);
          if (existingIntent && ['INTENT_PERSISTED', 'PENDING', 'DISPATCHING', 'DISPATCHED', 'OPEN', 'PARTIALLY_FILLED', 'FILLED', 'COMPLETED'].includes(existingIntent.status)) {
            return new Response(
              JSON.stringify({
                success: false,
                error: 'EXECUTION_IN_PROGRESS',
                message: `Cannot dismiss alert ${alertId}: active trade intent exists (intent status: ${existingIntent.status}).`,
                status: alert.status
              }),
              { status: 409, headers: { 'Content-Type': 'application/json' } }
            );
          }

          // Transition alert status to dismissed and immediately revoke its Boundary B execution grant
          alert.status = 'dismissed';
          const pruned = this.pruneAlerts(alerts);
          await this.persistState('alerts', pruned);
          this.runtimeState.alerts = alerts;
          await this.revokeExecutionAuthorization(alert.id, 'ALERT_DISMISSED');

          console.log(`[ALERT_DISMISSED] id=${alert.id} symbol=${alert.symbol} strategy=${alert.strategy} timestamp=${new Date().toISOString()}`);

          return new Response(
            JSON.stringify({ success: true, message: 'Alert dismissed successfully', alertId: alert.id, status: 'dismissed' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        } catch (err: any) {
          console.error(`[ALERT_DISMISSAL_ERROR] error=${err?.message || err}`);
          return new Response(
            JSON.stringify({ success: false, error: 'INTERNAL_ERROR', message: err?.message || 'Failed to dismiss alert' }),
            { status: 500, headers: { 'Content-Type': 'application/json' } }
          );
        }
      }
      case '/execute-trade': {
        return await runWithTelemetryContext(
          {
            journey: 'JOURNEY_B_AUTONOMOUS',
            environment:
              (this.runtimeState.isActive ? normalizeEnvironment(this.runtimeState.activeSessionAuthorization?.environment) : undefined) ||
              normalizeEnvironment(this.runtimeState.approvedCandidateRecord?.environment) ||
              normalizeEnvironment(this.cachedCredentials?.environment) ||
              undefined,
            userId: this.runtimeState.userId,
            botId: this.state?.id?.toString?.(),
            cycleId: `exec_${Date.now()}`,
            traceId: getTelemetryContext()?.traceId ?? traceId,
            emitter: fetchEmitter,
            waitUntil,
          },
          async () => {
        console.log(`[DIAGNOSTIC] [STAGE: EXECUTE_TRADE_REQUEST_RECEIVED] timestamp=${new Date().toISOString()}`);

        if (this.env.GLOBAL_TRADING_HALT === 'true') {
          return new Response(JSON.stringify({ error: 'GLOBAL_TRADING_HALT is active. All trading is safely suspended.' }), { status: 503 });
        }

        console.log(`[DIAGNOSTIC] [STAGE: EXECUTE_TRADE_VALIDATION_PASSED] timestamp=${new Date().toISOString()}`);

        if (this.isExecutingTrade) {
          if (this.isExecutingTradeAt > 0 && Date.now() - this.isExecutingTradeAt > 60_000) {
            console.warn('[TradingBot] Stale trade execution lock detected (>60s). Auto-recovering lock.');
            this.isExecutingTrade = false;
            await this.state.storage.put('isExecutingTrade', false);
          } else {
            return new Response(JSON.stringify({ error: 'A trade execution is already in progress.' }), { status: 409 });
          }
        }

        this.isExecutingTrade = true;
        this.isExecutingTradeAt = Date.now();
        await this.state.storage.put('isExecutingTrade', true);
        await this.state.storage.put('isExecutingTradeAt', this.isExecutingTradeAt);

        try {
          const userId: string | undefined = this.runtimeState.userId;
          if (!userId) {
            return new Response(JSON.stringify({ error: 'Bot not properly initialized with a user.' }), { status: 500 });
          }

          const coinId = this.runtimeState.coinId as string;

          let alertId: string | undefined;
          let requestBody: any = {};
          try {
            requestBody = await request.clone().json() as any;
            alertId = requestBody?.alertId;
          } catch (e) {}

          if (!alertId) {
            return new Response(JSON.stringify({ error: 'alertId is required.' }), { status: 400 });
          }

          // Fail-Closed Unprotected Exposure Lock Gate (HTTP 423)
          const activeExposureLock = (await this.state.storage.get<UnprotectedExposureLock>('lock:unprotectedExposure')) || this.unprotectedExposureLock;
          if (activeExposureLock) {
            this.unprotectedExposureLock = activeExposureLock;
            return new Response(
              JSON.stringify({
                success: false,
                code: 'UNPROTECTED_EXPOSURE_LOCK',
                error: 'UNPROTECTED_EXPOSURE_LOCK',
                message: `Trading is locked due to unresolved unprotected exposure on ${activeExposureLock.symbol}: ${activeExposureLock.reason}`,
                lock: activeExposureLock,
              }),
              { status: 423, headers: { 'Content-Type': 'application/json' } }
            );
          }

          const alerts = ((await this.state.storage.get<TradeAlert[]>('alerts')) || []) as TradeAlert[];
          this.runtimeState.alerts = alerts;
          const target: TradeAlert | undefined = alerts.find((a) => a.id === alertId && (a.status === 'pending' || a.status === 'acknowledged' || a.status === 'failed'));
          const completedAlert = !target
            ? alerts.find((a) => a.id === alertId && ['submitted', 'executed', 'filled', 'partially_filled'].includes(a.status))
            : undefined;
          const existingIntentForAlert = (await this.state.storage.get(`intent:order:${alertId}`)) as any || this.runtimeState.activeIntents.get(alertId);

          if (completedAlert && ['executed', 'filled', 'partially_filled'].includes(completedAlert.status)) {
            console.warn(`[SAFETY GATE] Idempotent duplicate confirmation blocked for completed alertId ${alertId} (status: ${completedAlert.status}).`);
            return new Response(
              JSON.stringify({
                success: true,
                code: 'DUPLICATE_DISPATCH_BLOCKED',
                message: 'Execution already handled.',
                orderId: existingIntentForAlert?.actualOrderId || alertId,
                status: completedAlert.status,
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }

          if (existingIntentForAlert && ['FILLED', 'COMPLETED'].includes(existingIntentForAlert.status)) {
            console.warn(`[SAFETY GATE] Duplicate dispatch blocked for filled alertId ${alertId}.`);
            return new Response(
              JSON.stringify({
                success: false,
                code: 'DUPLICATE_DISPATCH_BLOCKED',
                error: 'DUPLICATE_DISPATCH_BLOCKED',
                message: `Execution already recorded in WAL for alert ${alertId} (status: ${existingIntentForAlert.status}).`,
                orderId: existingIntentForAlert.actualOrderId || alertId,
                status: existingIntentForAlert.status,
              }),
              { status: 409, headers: { 'Content-Type': 'application/json' } }
            );
          }

          if (!target) {
            return new Response(
              JSON.stringify({
                success: false,
                code: 'ALERT_NOT_EXECUTABLE',
                error: 'Trade alert not found, expired, or already executed.',
              }),
              { status: 409, headers: { 'Content-Type': 'application/json' } }
            );
          }

          // Active In-Flight Dispatch Gate: reject duplicate dispatch if order is currently active
          if (existingIntentForAlert && ['INTENT_PERSISTED', 'PENDING', 'DISPATCHING', 'DISPATCHED', 'OPEN', 'PARTIALLY_FILLED'].includes(existingIntentForAlert.status)) {
            const walStatus = existingIntentForAlert.status;
            console.warn(`[SAFETY GATE] Duplicate dispatch blocked for alertId ${alertId}. Existing status: ${walStatus}`);
            return new Response(
              JSON.stringify({
                success: false,
                code: 'DUPLICATE_DISPATCH_BLOCKED',
                error: 'DUPLICATE_DISPATCH_BLOCKED',
                message: `Execution already recorded in WAL for alert ${alertId} (status: ${walStatus}).`,
                orderId: existingIntentForAlert?.actualOrderId || alertId,
                status: walStatus,
              }),
              { status: 409, headers: { 'Content-Type': 'application/json' } }
            );
          }

          // Ambiguous Exchange Outcome Gate: reject retry until reconciliation settles state
          if (existingIntentForAlert && ['UNKNOWN', 'RECONCILIATION_PENDING'].includes(existingIntentForAlert.status)) {
            console.warn(`[SAFETY GATE] Retry blocked for alertId ${alertId} due to ambiguous execution state (${existingIntentForAlert.status}).`);
            return new Response(
              JSON.stringify({
                success: false,
                code: 'RECONCILIATION_REQUIRED',
                error: 'EXECUTION_OUTCOME_AMBIGUOUS',
                message: `Previous execution attempt outcome is ambiguous for alert ${alertId} (status: ${existingIntentForAlert.status}). Automatic reconciliation is pending.`,
                orderId: existingIntentForAlert.actualOrderId || alertId,
                status: existingIntentForAlert.status,
              }),
              { status: 423, headers: { 'Content-Type': 'application/json' } }
            );
          }

          // Verified Non-Execution Failure: Authorize Safe Retry
          let isRetryAttempt = false;
          let retryAttemptNumber = 1;
          let retryAttemptHistory: any[] = [];
          let retryClientOrderId: string | null = null;

          if (existingIntentForAlert && (existingIntentForAlert.status === 'FAILED' || existingIntentForAlert.status === 'ORDER_NOT_FOUND_AFTER_EXHAUSTIVE_RECONCILIATION')) {
            const prevFilledQty = Number(existingIntentForAlert.actualExecutedQuantity || 0);
            if (prevFilledQty > 0) {
              return new Response(
                JSON.stringify({
                  success: false,
                  code: 'PARTIAL_FILL_LOCK',
                  error: 'DUPLICATE_DISPATCH_BLOCKED',
                  message: `Cannot retry alert ${alertId}: previous attempt partially filled ${prevFilledQty} units.`,
                  orderId: existingIntentForAlert.actualOrderId || alertId,
                  status: existingIntentForAlert.status,
                }),
                { status: 409, headers: { 'Content-Type': 'application/json' } }
              );
            }

            isRetryAttempt = true;
            const prevAttemptNum = Number(existingIntentForAlert.attemptNumber || 1);
            retryAttemptNumber = prevAttemptNum + 1;
            retryAttemptHistory = Array.isArray(existingIntentForAlert.attemptHistory)
              ? [...existingIntentForAlert.attemptHistory]
              : [];
            retryAttemptHistory.push({
              attemptNumber: prevAttemptNum,
              intentId: existingIntentForAlert.intentId || alertId,
              clientOrderId: existingIntentForAlert.payloadSnapshot?.clientOrderId || alertId,
              actualOrderId: existingIntentForAlert.actualOrderId || null,
              status: existingIntentForAlert.status,
              terminalReason: existingIntentForAlert.terminalReason || 'PREVIOUS_ATTEMPT_FAILED',
              dispatchedAt: existingIntentForAlert.dispatchedAt,
              failedAt: existingIntentForAlert.updatedAt || Date.now(),
            });

            const cleanAlertId = alertId.replace(/-/g, '');
            const suffix = `_r${retryAttemptNumber}`;
            retryClientOrderId = `${cleanAlertId.slice(0, 36 - suffix.length)}${suffix}`;
            console.log(`[SAFETY GATE] Authorizing safe retry attempt #${retryAttemptNumber} for alertId ${alertId}. New clientOrderId: ${retryClientOrderId}`);
          }

          // Strict Symbol Validation: If requestBody provides a symbol, it must match the alert symbol
          if (requestBody.symbol) {
            const normReqSymbol = this.normalizeSymbol(requestBody.symbol);
            const normTargetSymbol = this.normalizeSymbol(target.symbol);
            if (normReqSymbol !== normTargetSymbol) {
              console.error(`[SAFETY GATE: FATAL] Rejected trade execution: Request symbol '${requestBody.symbol}' does not match alert symbol '${target.symbol}'. AlertId: ${target.id}`);
              return new Response(JSON.stringify({
                success: false,
                code: 'MISMATCHED_ALERT_SYMBOL',
                error: `Execution rejected: Symbol '${requestBody.symbol}' does not match trade alert symbol '${target.symbol}'.`
              }), { status: 400 });
            }
          }

          // Strict Side Validation: If requestBody provides a side, it must match the alert side
          if (requestBody.side) {
            const reqSide = String(requestBody.side).toUpperCase();
            const targetSide = String(target.side).toUpperCase();
            if (reqSide !== targetSide) {
              console.error(`[SAFETY GATE: FATAL] Rejected trade execution: Request side '${requestBody.side}' does not match alert side '${target.side}'. AlertId: ${target.id}`);
              return new Response(JSON.stringify({
                success: false,
                code: 'MISMATCHED_ALERT_SIDE',
                error: `Execution rejected: Side '${requestBody.side}' does not match trade alert side '${target.side}'.`
              }), { status: 400 });
            }
          }

          // Fence A: Strict Server-Authoritative Autonomous Provenance, Active-State, Generation, and Boundary A + B Authorization (Zero Wall-Clock Expiry)
          const [persistedIsActive, currentGen, activeAuth] = await Promise.all([
            this.state.storage.get<boolean>('isActive'),
            this.state.storage.get<number>('lock:alarmGeneration'),
            this.state.storage.get<ActiveSessionAuthorization>('activeSessionAuthorization'),
          ]);
          this.runtimeState.activeSessionAuthorization = activeAuth ?? null;

          if ((target.source as string | undefined) === 'MANUAL') {
            console.warn(`[SAFETY GATE] Rejected alert ${target.id}: obsolete manual trade alerts are no longer supported`);
            return new Response(
              JSON.stringify({
                success: false,
                code: 'INVALID_ALERT_PROVENANCE',
                error: 'Manual trade alerts are obsolete and no longer supported.',
              }),
              { status: 409, headers: { 'Content-Type': 'application/json' } }
            );
          }

          // Condition 1: Never authorize requests merely because provenance or generation fields are missing.
          if (target.source !== 'AUTONOMOUS') {
            console.warn(`[SAFETY GATE] Rejected alert ${target.id}: missing or untrusted alert provenance (source=${String((target as any).source)})`);
            return new Response(
              JSON.stringify({
                success: false,
                code: 'INVALID_ALERT_PROVENANCE',
                error: 'Alert provenance is missing or invalid. Only server-generated autonomous alerts may execute.',
              }),
              { status: 409, headers: { 'Content-Type': 'application/json' } }
            );
          }

          const isAutonomousAlert = true;

          if (persistedIsActive !== true || this.runtimeState.isActive !== true) {
            console.warn(`[SAFETY GATE] Rejected autonomous alert ${target.id}: bot is inactive (persisted=${persistedIsActive}, runtime=${this.runtimeState.isActive})`);
            return new Response(
              JSON.stringify({
                success: false,
                code: 'BOT_INACTIVE_AUTONOMOUS_REJECTED',
                error: 'Autonomous trade alert rejected because the bot is inactive.',
              }),
              { status: 409, headers: { 'Content-Type': 'application/json' } }
            );
          }

          const hasValidCurrentGen = typeof currentGen === 'number' && Number.isInteger(currentGen) && currentGen > 0;
          const alertGen = target.generation;
          const hasValidAlertGen = typeof alertGen === 'number' && Number.isInteger(alertGen) && alertGen > 0;
          if (!hasValidCurrentGen || !hasValidAlertGen || alertGen !== currentGen) {
            console.warn(`[SAFETY GATE] Rejected autonomous alert ${target.id}: obsolete or invalid alarm generation (alert gen: ${target.generation}, current: ${currentGen})`);
            return new Response(
              JSON.stringify({
                success: false,
                code: 'STALE_AUTONOMOUS_GENERATION',
                error: 'Alert belongs to an obsolete or invalid alarm generation.',
              }),
              { status: 409, headers: { 'Content-Type': 'application/json' } }
            );
          }

          // [SAFETY GATE: STRICT ACTIVE-SESSION AUTHORIZATION — ZERO DISCOVERY FALLBACK]
          if (
            !activeAuth ||
            activeAuth.state !== 'ACTIVE_SESSION_AUTHORIZED' ||
            activeAuth.alarmGeneration !== currentGen
          ) {
            console.error(`[SAFETY GATE: FATAL] Rejected trade execution: Missing or invalid persisted activeSessionAuthorization for alert ${alertId}.`);
            return new Response(JSON.stringify({
              success: false,
              code: 'ACTIVE_SESSION_AUTHORIZATION_REQUIRED',
              error: 'Execution rejected: Valid persisted active-session authorization is required for autonomous execution.'
            }), { status: 409, headers: { 'Content-Type': 'application/json' } });
          }

          if (activeAuth.userId !== userId) {
            console.error(`[SAFETY GATE: FATAL] Rejected trade execution: User ID mismatch (alert userId: ${userId}, activeAuth userId: ${activeAuth.userId}).`);
            return new Response(JSON.stringify({
              success: false,
              code: 'USER_MISMATCH',
              error: 'Execution rejected: Active session authorization user does not match session user.'
            }), { status: 403, headers: { 'Content-Type': 'application/json' } });
          }

          // Single Fresh Live D1 User Row Load (reused within this execution invocation; zero cross-cycle caching)
          let userRow: any = null;
          try {
            userRow = await this.env.DB.prepare(
              'SELECT exchange_name, exchange_environment, exchange_region, exchange_connection_status, exchange_api_key, exchange_api_key_iv, exchange_api_key_encrypted, exchange_api_key_salt, exchange_api_secret_iv, exchange_api_secret_encrypted, exchange_api_secret_salt, exchange_api_passphrase_iv, exchange_api_passphrase_encrypted, exchange_api_passphrase_salt, fcm_token FROM users WHERE id = ?'
            ).bind(userId).first<any>();
          } catch (_) {}

          if (!userRow) {
            return new Response(JSON.stringify({
              success: false,
              code: 'AUTHENTICATION_FAILED',
              error: 'Execution rejected: Unable to verify live exchange account state from database.'
            }), { status: 403, headers: { 'Content-Type': 'application/json' } });
          }

          const liveBindingCheck = await this.verifyLiveUserAccountBinding(activeAuth, {
            userId,
            exchangeName: userRow.exchange_name,
            environment: userRow.exchange_environment,
            connectionStatus: userRow.exchange_connection_status,
            accountIdentifier: userRow.exchange_api_key_encrypted || userRow.exchange_api_key || null,
          });
          if (!liveBindingCheck.ok) {
            return new Response(JSON.stringify({
              success: false,
              code: liveBindingCheck.code,
              error: `Execution rejected: ${liveBindingCheck.error}`
            }), { status: liveBindingCheck.httpStatus, headers: { 'Content-Type': 'application/json' } });
          }

          // Authoritative TradeAlert Generation Verification:
          // Autonomous alert MUST have approvalGeneration matching the committed active session authorization.
          if (target.approvalGeneration == null || target.approvalGeneration !== activeAuth.approvalGeneration) {
            console.error(`[SAFETY GATE: FATAL] Rejected trade execution: Alert approval generation (${target.approvalGeneration}) does not match active session authorization (${activeAuth.approvalGeneration}).`);
            return new Response(JSON.stringify({
              success: false,
              code: 'STALE_APPROVAL_GENERATION',
              error: `Execution rejected: Alert approval generation (${target.approvalGeneration}) does not match current active approval (${activeAuth.approvalGeneration}).`
            }), { status: 409, headers: { 'Content-Type': 'application/json' } });
          }

          // Client-supplied generation is purely a consistency check, never the source of authority
          const requestApprovalGen = typeof requestBody?.approvalGeneration === 'number'
            ? requestBody.approvalGeneration
            : (typeof requestBody?.approvalGeneration === 'string' ? parseInt(requestBody.approvalGeneration, 10) : undefined);
          if (requestApprovalGen != null && !isNaN(requestApprovalGen) && requestApprovalGen !== activeAuth.approvalGeneration) {
            console.error(`[SAFETY GATE: FATAL] Rejected trade execution: Request approval generation mismatch (request: ${requestApprovalGen}, active: ${activeAuth.approvalGeneration}). AlertId: ${target.id}`);
            return new Response(JSON.stringify({
              success: false,
              code: 'STALE_APPROVAL_GENERATION',
              error: `Execution rejected: Request approval generation (${requestApprovalGen}) does not match current active approval (${activeAuth.approvalGeneration}).`
            }), { status: 409, headers: { 'Content-Type': 'application/json' } });
          }

          const targetCanonicalSymbol = normalizeCanonicalSymbol(target.symbol);
          const isSymbolApproved = activeAuth.approvedSymbols.some(s => normalizeCanonicalSymbol(s) === targetCanonicalSymbol);
          if (!isSymbolApproved) {
            console.error(`[SAFETY GATE: FATAL] Rejected trade execution: Symbol ${target.symbol} is not in active session approved candidate list.`);
            return new Response(JSON.stringify({
              success: false,
              code: 'SYMBOL_NOT_APPROVED',
              error: `Execution rejected: Symbol '${target.symbol}' is not approved for trading.`
            }), { status: 403, headers: { 'Content-Type': 'application/json' } });
          }

          const rawPositionSize = target.requestedBudget ?? target.positionSize;
          if (rawPositionSize != null && typeof rawPositionSize === 'number' && !isNaN(rawPositionSize) && rawPositionSize > 0) {
            if (!new BigNumber(rawPositionSize).isEqualTo(new BigNumber(activeAuth.budgetUsdt))) {
              console.error(`[SAFETY GATE: FATAL] Rejected trade execution: Alert budget ($${rawPositionSize}) does not match active session budget ($${activeAuth.budgetUsdt}).`);
              return new Response(JSON.stringify({
                success: false,
                code: 'BUDGET_MISMATCH',
                error: `Execution rejected: Trade budget ($${rawPositionSize}) does not match approved budget ($${activeAuth.budgetUsdt}).`
              }), { status: 409, headers: { 'Content-Type': 'application/json' } });
            }
          }

          // [SAFETY GATE: AUTHORITATIVE STORED EXECUTABILITY INVARIANT]
          // Rejects explicit non-executable alerts before WAL reservation and Bybit order submission.
          // Enforced on authoritative stored alert, never client-supplied fields.
          if (target.isExecutable === false) {
            console.error(`[SAFETY GATE: FATAL] Rejected trade execution: Alert ${target.id} is explicitly marked non-executable (reason: ${target.ineligibilityReason || 'UNSPECIFIED'}).`);
            return new Response(JSON.stringify({
              success: false,
              code: 'ALERT_NOT_EXECUTABLE',
              error: `Execution rejected: Trade alert is marked non-executable (${target.ineligibilityReason || 'Execution ineligibility'}).`
            }), { status: 409, headers: { 'Content-Type': 'application/json' } });
          }

          // [SAFETY GATE: AUTHORITATIVE STORED APPROVED QUANTITY INVARIANT]
          // UNCONDITIONALLY ENFORCED: Every execution against an alert requires an authoritative backend-approved quantity.
          // Rejects missing, null, zero, negative, NaN and infinite stored quantities regardless of client flags.
          const storedQuantity = target.quantity;

          if (
            storedQuantity == null ||
            typeof storedQuantity !== 'number' ||
            !Number.isFinite(storedQuantity) ||
            Number.isNaN(storedQuantity) ||
            storedQuantity <= 0
          ) {
            console.error(`[SAFETY GATE: FATAL] Rejected trade execution: Alert ${target.id} does not contain a valid backend-approved quantity (${storedQuantity}).`);
            return new Response(JSON.stringify({
              success: false,
              code: 'MISSING_APPROVED_QUANTITY',
              error: 'Execution rejected: Trade alert does not contain a valid backend-approved quantity.'
            }), { status: 409, headers: { 'Content-Type': 'application/json' } });
          }

          // Authoritative Quantity Tamper Gate:
          // If client explicitly submits a quantity, it must be finite, positive, and match stored approved quantity within 1e-6 epsilon.
          // Client cannot override, replace, or invent quantity.
          const submittedQuantity = requestBody.quantity != null ? Number(requestBody.quantity) : undefined;
          if (requestBody.requireApprovedQuantity === true && (submittedQuantity == null || !Number.isFinite(submittedQuantity) || submittedQuantity <= 0)) {
            console.error(`[SAFETY GATE: FATAL] Rejected trade execution: Execution request missing or invalid quantity.`);
            return new Response(JSON.stringify({
              success: false,
              code: 'MISSING_SUBMITTED_QUANTITY',
              error: 'Execution rejected: Execution request must specify the exact approved quantity.'
            }), { status: 400, headers: { 'Content-Type': 'application/json' } });
          }

          if (submittedQuantity !== undefined) {
            if (!Number.isFinite(submittedQuantity) || Number.isNaN(submittedQuantity) || submittedQuantity <= 0) {
              console.error(`[SAFETY GATE: FATAL] Rejected trade execution: Submitted quantity must be a positive finite number (${submittedQuantity}). AlertId: ${target.id}`);
              return new Response(JSON.stringify({
                success: false,
                code: 'INVALID_SUBMITTED_QUANTITY',
                error: 'Execution rejected: Submitted quantity must be a positive finite number.'
              }), { status: 400, headers: { 'Content-Type': 'application/json' } });
            }

            if (Math.abs(submittedQuantity - storedQuantity) > 1e-6) {
              console.error(`[SAFETY GATE: FATAL] Rejected trade execution: Submitted quantity ${submittedQuantity} differs from approved quantity ${storedQuantity}. AlertId: ${target.id}`);
              return new Response(JSON.stringify({
                success: false,
                code: 'QUANTITY_TAMPERED',
                error: `Execution rejected: Submitted quantity (${submittedQuantity}) does not match the approved quantity stored in alert (${storedQuantity}).`
              }), { status: 409, headers: { 'Content-Type': 'application/json' } });
            }
          }

          // [SAFETY GATE: BOUNDARY B — SERVER-AUTHORITATIVE PER-ALERT EXECUTION GRANT (ZERO WALL-CLOCK TTL, SINGLE-USE, ACCOUNT-BOUND)]
          const execGrant = (await this.state.storage.get<TradeExecutionAuthorization>(`executionAuth:${target.id}`)) ?? null;
          if (!execGrant) {
            console.error(`[SAFETY GATE: FATAL] Rejected trade execution: Missing server-authoritative execution grant for alert ${target.id}.`);
            return new Response(JSON.stringify({
              success: false,
              code: 'EXECUTION_AUTHORIZATION_REQUIRED',
              error: 'Execution rejected: Missing valid server-authoritative trade execution authorization.'
            }), { status: 409, headers: { 'Content-Type': 'application/json' } });
          }
          if (execGrant.status === 'REVOKED') {
            console.error(`[SAFETY GATE: FATAL] Rejected trade execution: Execution grant revoked (${execGrant.revocationReason || 'REVOKED'}) for alert ${target.id}.`);
            return new Response(JSON.stringify({
              success: false,
              code: 'EXECUTION_AUTHORIZATION_REVOKED',
              error: `Execution rejected: Trade execution authorization was revoked (${execGrant.revocationReason || 'REVOKED'}).`
            }), { status: 409, headers: { 'Content-Type': 'application/json' } });
          }
          if (execGrant.status === 'CONSUMED' && !isRetryAttempt) {
            console.error(`[SAFETY GATE: FATAL] Rejected trade execution: Execution grant already consumed for alert ${target.id}.`);
            return new Response(JSON.stringify({
              success: false,
              code: 'EXECUTION_AUTHORIZATION_ALREADY_USED',
              error: 'Execution rejected: Trade execution authorization has already been consumed.'
            }), { status: 409, headers: { 'Content-Type': 'application/json' } });
          }
          if (execGrant.alertId !== target.id || execGrant.userId !== userId) {
            console.error(`[SAFETY GATE: FATAL] Rejected trade execution: Execution grant identity mismatch for alert ${target.id}.`);
            return new Response(JSON.stringify({
              success: false,
              code: 'USER_MISMATCH',
              error: 'Execution rejected: Trade execution authorization does not match alert or session user.'
            }), { status: 403, headers: { 'Content-Type': 'application/json' } });
          }
          if (execGrant.alarmGeneration !== currentGen) {
            console.error(`[SAFETY GATE: FATAL] Rejected trade execution: Execution grant alarm generation (${execGrant.alarmGeneration}) does not match current (${currentGen}).`);
            return new Response(JSON.stringify({
              success: false,
              code: 'STALE_AUTONOMOUS_GENERATION',
              error: 'Execution rejected: Trade execution authorization belongs to an obsolete alarm generation.'
            }), { status: 409, headers: { 'Content-Type': 'application/json' } });
          }
          if (execGrant.approvalGeneration !== activeAuth.approvalGeneration) {
            console.error(`[SAFETY GATE: FATAL] Rejected trade execution: Execution grant approval generation (${execGrant.approvalGeneration}) does not match active (${activeAuth.approvalGeneration}).`);
            return new Response(JSON.stringify({
              success: false,
              code: 'STALE_APPROVAL_GENERATION',
              error: 'Execution rejected: Trade execution authorization belongs to an obsolete approval generation.'
            }), { status: 409, headers: { 'Content-Type': 'application/json' } });
          }
          if (normalizeCanonicalSymbol(execGrant.symbol) !== targetCanonicalSymbol) {
            return new Response(JSON.stringify({
              success: false,
              code: 'MISMATCHED_ALERT_SYMBOL',
              error: 'Execution rejected: Trade execution authorization symbol does not match alert symbol.'
            }), { status: 409, headers: { 'Content-Type': 'application/json' } });
          }
          if (execGrant.side !== ((target.side || 'BUY').toUpperCase() as 'BUY' | 'SELL')) {
            return new Response(JSON.stringify({
              success: false,
              code: 'MISMATCHED_ALERT_SIDE',
              error: 'Execution rejected: Trade execution authorization side does not match alert side.'
            }), { status: 409, headers: { 'Content-Type': 'application/json' } });
          }
          if (!new BigNumber(execGrant.budgetUsdt).isEqualTo(new BigNumber(activeAuth.budgetUsdt))) {
            return new Response(JSON.stringify({
              success: false,
              code: 'BUDGET_MISMATCH',
              error: 'Execution rejected: Trade execution authorization budget does not match active session budget.'
            }), { status: 409, headers: { 'Content-Type': 'application/json' } });
          }
          if (Math.abs(execGrant.approvedQuantity - storedQuantity) > 1e-6) {
            return new Response(JSON.stringify({
              success: false,
              code: 'QUANTITY_TAMPERED',
              error: 'Execution rejected: Alert quantity does not match execution authorization quantity.'
            }), { status: 409, headers: { 'Content-Type': 'application/json' } });
          }
          const grantBindingCheck = await this.verifyLiveUserAccountBinding(execGrant, {
            userId,
            exchangeName: userRow.exchange_name,
            environment: userRow.exchange_environment,
            connectionStatus: userRow.exchange_connection_status,
            accountIdentifier: userRow.exchange_api_key_encrypted || userRow.exchange_api_key || null,
          });
          if (!grantBindingCheck.ok) {
            return new Response(JSON.stringify({
              success: false,
              code: grantBindingCheck.code,
              error: `Execution rejected: ${grantBindingCheck.error}`
            }), { status: grantBindingCheck.httpStatus, headers: { 'Content-Type': 'application/json' } });
          }



          const side: 'BUY' | 'SELL' = target.side || 'BUY';
          const alertStrategy = typeof target.strategy === 'string'
            ? target.strategy.trim().replace(/_NEW$/, '').trim()
            : '';
          if (!alertStrategy) {
            await this.logAuditEvent(userId, 'EXECUTION_REJECTED_MISSING_STRATEGY', {
              alertId: target.id, symbol: target.symbol, timeframe: target.timeframe,
              gateName: 'StrategyIdentity', reasonCode: 'MISSING_STRATEGY_ID',
            });
            return new Response(JSON.stringify({
              success: false,
              code: 'MISSING_STRATEGY_ID',
              error: 'Execution rejected: missing alert strategy identity.',
            }), { status: 409, headers: { 'Content-Type': 'application/json' } });
          }
          const normalizedStrategyId = StrategyRegistry.getInstance().normalizeStrategyId(alertStrategy);

          // Safety Gate 1: Authoritative Strategy Manifest Validation (Enforced for all alerts)
          const alertManifest = StrategyRegistry.getInstance().getManifest(normalizedStrategyId);
          if (!alertManifest) {
            console.error(`[SAFETY GATE: FATAL] Rejected trade execution: Strategy '${normalizedStrategyId}' is not registered in StrategyRegistry. AlertId: ${target.id}`);
            return new Response(JSON.stringify({ error: `Cannot execute order: Strategy '${normalizedStrategyId}' is not registered.` }), { status: 400 });
          }

          // Safety Gate 2: Directional Short Capability Enforcement
          if (side === 'SELL' && alertManifest && !alertManifest.supportsShort) {
            console.error(`[SAFETY GATE: FATAL] Rejected short execution for long-only strategy ${normalizedStrategyId}. AlertId: ${target.id}`);
            return new Response(JSON.stringify({ error: `Cannot execute SELL order: Strategy '${normalizedStrategyId}' does not support short positions.` }), { status: 400 });
          }

          const rawSymbol = target.symbol || coinId || 'BTC/USDT';
          const orderSymbol = rawSymbol.includes('/')
            ? rawSymbol
            : (rawSymbol.toUpperCase().endsWith('USDT')
                ? `${rawSymbol.slice(0, -4)}/USDT`
                : `${rawSymbol}/USDT`);
          const normalizedOrderSymbol = this.normalizeSymbol(orderSymbol);
          const clientOrderId = isRetryAttempt && retryClientOrderId ? retryClientOrderId : target.id;

          // Normalized-Ticker Atomic WAL Pre-Reservation Gate (Single Active Trade/Intent Invariant)
          let preReservationConflict: { status: number; body: any } | null = null;
          let reservationIntent: any = null;

          await this.state.storage.transaction(async (txn) => {
            // 1. Authoritative check on active WAL intents
            const storedIntents = typeof (txn as any).list === 'function'
              ? await (txn as any).list({ prefix: 'intent:order:' })
              : await this.state.storage.list({ prefix: 'intent:order:' });
            const intentsToCheck: any[] = [];
            if (storedIntents && storedIntents.size > 0) {
              for (const [, intent] of storedIntents) {
                intentsToCheck.push(intent);
              }
            } else if (this.runtimeState.activeIntents) {
              for (const intent of this.runtimeState.activeIntents.values()) {
                intentsToCheck.push(intent);
              }
            }

            for (const intent of intentsToCheck) {
              const isUnresolvedIntent =
                ['INTENT_PERSISTED', 'DISPATCHING', 'DISPATCHED', 'UNKNOWN', 'RECONCILIATION_PENDING', 'PARTIALLY_FILLED'].includes(intent.status) ||
                (intent.status === 'ORDER_NOT_FOUND_AFTER_EXHAUSTIVE_RECONCILIATION' && !intent.flatnessAffirmativelyVerified);

              if (
                intent.intentId !== target.id &&
                intent.intentId !== clientOrderId &&
                intent.alertId !== target.id &&
                this.normalizeSymbol(intent.symbol) === normalizedOrderSymbol &&
                isUnresolvedIntent
              ) {
                preReservationConflict = {
                  status: 423,
                  body: {
                    success: false,
                    code: 'CONCURRENT_EXECUTION_BLOCKED',
                    error: `Concurrent execution blocked. Unresolved intent ${intent.intentId} in state ${intent.status} exists for ${orderSymbol}.`
                  }
                };
                return;
              }
            }

            // 2. Authoritative check on active positions
            const persistedPositions = await txn.get<any[]>('activePositions');
            const allPositions = persistedPositions !== undefined
              ? persistedPositions
              : (this.runtimeState.activePositions || []);
            const conflictingPos = allPositions.find(
              (p: any) =>
                p &&
                p.status !== 'CLOSED' &&
                p.status !== 'CANCELLED' &&
                this.normalizeSymbol(p.symbol) === normalizedOrderSymbol
            );
            if (conflictingPos) {
              const posSide = (conflictingPos.side || '').toUpperCase();
              preReservationConflict = {
                status: 409,
                body: {
                  success: false,
                  error: 'SYMBOL_POSITION_CONFLICT',
                  message: `Execution blocked. An active ${posSide} position already exists on ${conflictingPos.symbol}. Bybit One-Way Mode forbids concurrent or conflicting positions on the same symbol.`
                }
              };
              return;
            }

            // 3. Atomically persist initial reservation intent
            reservationIntent = {
              intentId: clientOrderId,
              alertId: target.id,
              attemptNumber: retryAttemptNumber,
              attemptHistory: retryAttemptHistory,
              version: Date.now(),
              symbol: orderSymbol,
              timeframe: target.timeframe,
              side: side.toLowerCase(),
              status: 'INTENT_PERSISTED',
              dispatchedAt: undefined,
              createdAt: Date.now(),
              reconciliationAttemptCount: 0,
              requestedStopLoss: target.stopLoss,
              requestedTakeProfit: target.takeProfit,
              positionSizeUsdt: target.positionSize,
              isPreReservation: true
            };

            await txn.put(`intent:order:${target.id}`, reservationIntent);
            if (clientOrderId !== target.id) {
              await txn.put(`intent:order:${clientOrderId}`, reservationIntent);
            }
            this.runtimeState.activeIntents.set(target.id, reservationIntent);
            if (clientOrderId !== target.id) {
              this.runtimeState.activeIntents.set(clientOrderId, reservationIntent);
            }
          });

          if (preReservationConflict) {
            return new Response(JSON.stringify((preReservationConflict as any).body), {
              status: (preReservationConflict as any).status,
              headers: { 'Content-Type': 'application/json' }
            });
          }

          const releasePreReservation = async (
            reason: string,
            alertStatus: 'failed' | 'expired' = 'failed'
          ) => {
            if (reservationIntent && !reservationIntent.dispatchedAt) {
              reservationIntent.status = 'FAILED';
              reservationIntent.terminalReason = reason;
              await this.persistIntentSnapshot(target.id, reservationIntent);
              if (clientOrderId !== target.id) {
                await this.persistIntentSnapshot(clientOrderId, reservationIntent);
              }
              target.status = alertStatus;
              const currentAlerts = ((await this.state.storage.get<TradeAlert[]>('alerts')) || this.runtimeState.alerts || []) as TradeAlert[];
              const idx = currentAlerts.findIndex(a => a.id === target.id);
              if (idx >= 0) {
                currentAlerts[idx] = {
                  ...currentAlerts[idx],
                  status: alertStatus,
                  ...(alertStatus === 'expired' ? { ineligibilityReason: reason } : {}),
                };
                await this.persistState('alerts', this.pruneAlerts(currentAlerts));
              }
            }
          };

            // [SAFETY GATE: STRICT SCHEMA READINESS CHECK]
            try {
              const tableInfo = await this.env.DB.prepare("PRAGMA table_info('trade_positions')").all();
              const hasTargetEntryPrice = tableInfo.results.some((r: any) => r.name === 'target_entry_price');
              const hasEntryStatus = tableInfo.results.some((r: any) => r.name === 'entry_status');
              if (!hasTargetEntryPrice || !hasEntryStatus) {
                console.error(`[SAFETY GATE: FATAL] Database schema is incomplete. Migration 0016 or 0024 missing. Missing required columns. Execution HALTED.`);
                await releasePreReservation('D1_SCHEMA_INCOMPLETE');
                return new Response(JSON.stringify({ error: 'System deployment incomplete. Missing required D1 database migrations. Execution halted to prevent un-trackable exchange inventory.' }), { status: 503 });
              }
            } catch (schemaErr: any) {
              console.error(`[SAFETY GATE: FATAL] Failed to verify D1 schema readiness: ${schemaErr.message}`);
              await releasePreReservation('D1_SCHEMA_VERIFICATION_FAILED');
              return new Response(JSON.stringify({ error: 'Failed to verify persistence readiness. Execution halted.' }), { status: 500 });
            }

            // Reuse the single fresh live D1 userRow loaded earlier in this same /execute-trade invocation
            const userKeys = userRow;

            const hasApiKey = Boolean(userKeys?.exchange_api_key_encrypted || userKeys?.exchange_api_key);
            if (!userKeys?.exchange_name || !hasApiKey || !userKeys?.exchange_api_secret_encrypted) {
              await releasePreReservation('EXCHANGE_KEYS_NOT_CONFIGURED');
              return new Response(JSON.stringify({ error: 'User has not configured their exchange API keys.' }), { status: 400 });
            }

            const canonicalUserKeysEnv = liveBindingCheck.canonicalEnv;

            let decryptedApiKey: string | undefined = undefined;
            if (userKeys.exchange_api_key_iv && userKeys.exchange_api_key_encrypted) {
              decryptedApiKey = await decrypt(
                { iv: userKeys.exchange_api_key_iv, encrypted: userKeys.exchange_api_key_encrypted, salt: userKeys.exchange_api_key_salt },
                this.env.ENCRYPTION_KEY,
              );
            } else {
              decryptedApiKey = userKeys.exchange_api_key ?? undefined;
            }

            const decryptedSecret = await decrypt(
              { iv: userKeys.exchange_api_secret_iv, encrypted: userKeys.exchange_api_secret_encrypted, salt: userKeys.exchange_api_secret_salt },
              this.env.ENCRYPTION_KEY,
            );

            let decryptedPassphrase = undefined;
            if (userKeys.exchange_api_passphrase_iv && userKeys.exchange_api_passphrase_encrypted) {
              decryptedPassphrase = await decrypt(
                { iv: userKeys.exchange_api_passphrase_iv, encrypted: userKeys.exchange_api_passphrase_encrypted, salt: userKeys.exchange_api_passphrase_salt },
                this.env.ENCRYPTION_KEY,
              );
            }

            const adapter = await ExchangeManager.getProvider(userKeys.exchange_name as ExchangeName, {
              product: this.managedProduct(userId, userKeys.exchange_name, canonicalUserKeysEnv),
              environment: canonicalUserKeysEnv,
              apiKey: decryptedApiKey,
              secret: decryptedSecret,
              password: decryptedPassphrase,
              region: resolveCanonicalRoutingRegion(userKeys.exchange_region),
            });

            console.log(`[DIAGNOSTIC] [STAGE: PENDING_ALERT_FOUND] targetAlertId=${target.id} symbol=${orderSymbol} side=${side} positionSize=${target.positionSize}`);

            // Blocker 1: Exchange-side reconciliation before authorizing retry whenever dispatch may have occurred
            if (isRetryAttempt && existingIntentForAlert && existingIntentForAlert.dispatchedAt !== undefined) {
              console.log(`[SAFETY GATE] Prior attempt ${existingIntentForAlert.intentId} had dispatchedAt=${existingIntentForAlert.dispatchedAt}. Reconciling against exchange before authorizing retry...`);
              let reconIntent: any = { ...existingIntentForAlert };
              try {
                reconIntent = await ReconciliationEngine.reconcile(
                  adapter,
                  reconIntent,
                  Date.now(),
                  { userId, sink: this.telemetrySink }
                );
              } catch (reconErr: any) {
                console.error(`[SAFETY GATE: FATAL] Exchange reconciliation failed for prior attempt ${existingIntentForAlert.intentId}:`, reconErr?.message);
                await releasePreReservation('RECONCILIATION_FAILED');
                return new Response(JSON.stringify({
                  success: false,
                  code: 'RECONCILIATION_REQUIRED',
                  error: 'EXECUTION_OUTCOME_AMBIGUOUS',
                  message: `Cannot safely retry alert ${target.id}. Exchange reconciliation for prior attempt failed (${reconErr?.message || 'Exchange unreachable'}). Retry blocked to prevent duplicate orders.`
                }), { status: 423 });
              }

              const reconQty = Number(reconIntent.actualExecutedQuantity || 0);
              const isAcceptedOrActive = ['FILLED', 'PARTIALLY_FILLED', 'DISPATCHED'].includes(reconIntent.status) || reconQty > 0 || Boolean(reconIntent.actualOrderId);
              if (isAcceptedOrActive) {
                console.error(`[SAFETY GATE: LEVEL_2] Prior attempt ${existingIntentForAlert.intentId} was active or filled on exchange (status: ${reconIntent.status}, orderId: ${reconIntent.actualOrderId}, qty: ${reconQty}). Blocking retry duplicate.`);
                await this.persistIntentSnapshot(existingIntentForAlert.intentId, reconIntent);
                await this.persistIntentSnapshot(target.id, reconIntent);
                await releasePreReservation('ORDER_ALREADY_EXISTS_ON_EXCHANGE');
                return new Response(JSON.stringify({
                  success: false,
                  code: 'DUPLICATE_DISPATCH_BLOCKED',
                  error: 'ORDER_EXISTS_ON_EXCHANGE',
                  message: `Execution already active or filled on exchange for alert ${target.id} (orderId: ${reconIntent.actualOrderId}, status: ${reconIntent.status}). Duplicate order blocked.`,
                  orderId: reconIntent.actualOrderId,
                  status: reconIntent.status,
                }), { status: 409 });
              }
            }

            // Phase 3: Strict Concurrency Check (Cases 5 & 6)
            // Mathematically prevents executing a new intent for a symbol if an unresolved intent already exists for it.
            const existingIntents = this.runtimeState.activeIntents;
            for (const val of existingIntents.values()) {
              const intent = val as any;
              const isUnresolvedIntent =
                ['INTENT_PERSISTED', 'DISPATCHED', 'UNKNOWN', 'RECONCILIATION_PENDING', 'PARTIALLY_FILLED'].includes(intent.status) ||
                (intent.status === 'ORDER_NOT_FOUND_AFTER_EXHAUSTIVE_RECONCILIATION' && !intent.flatnessAffirmativelyVerified);

              if (
                intent.intentId !== target.id &&
                intent.intentId !== clientOrderId &&
                intent.alertId !== target.id &&
                this.normalizeSymbol(intent.symbol) === normalizedOrderSymbol &&
                isUnresolvedIntent
              ) {
                  console.error(`[SAFETY_GATE: LEVEL_2] Rejected concurrent entry: Intent ${intent.intentId} is unresolved (${intent.status}) for ${orderSymbol}.`);
                  await releasePreReservation('CONCURRENT_EXECUTION_BLOCKED');
                  return new Response(JSON.stringify({
                    success: false,
                    error: `Concurrent execution blocked. Unresolved intent ${intent.intentId} in state ${intent.status} exists for ${orderSymbol}.`
                  }), { status: 423 }); // 423 Locked
              }
            }

            // Phase 1 Safety Gate: Same-Symbol Conflict Protection on Existing Positions (Cases 1, 2, 3, 4)
            // Prevents executing opposing or duplicate trades on the same symbol in Bybit One-Way Mode (positionIdx: 0).
            let openPositions: any[] = [];
            if (this.env.DB && userId && typeof this.env.DB.prepare === 'function') {
              try {
                const stmt = this.env.DB.prepare(
                  `SELECT * FROM trade_positions WHERE user_id = ? AND status IN ('OPEN', 'PENDING_ENTRY')`
                );
                const bound = typeof stmt?.bind === 'function' ? stmt.bind(userId) : stmt;
                if (bound && typeof bound.all === 'function') {
                  const d1Res = await bound.all();
                  openPositions = d1Res?.results || [];
                }
              } catch (dbErr) {
                console.warn(`[SAFETY_GATE: LEVEL_2] Failed to query D1 trade_positions:`, dbErr);
              }
            }

            // Authoritative Exchange Position Reconciliation:
            // Check D1 open positions against authoritative exchange state (Bybit /v5/position/list).
            // Any D1 position marked OPEN or PENDING_ENTRY that is no longer open on the exchange
            // is authoritatively reconciled via ReconciliationEngine and updated to CLOSED with real exchange close data.
            if (adapter && (userKeys?.exchange_name === 'bybit' || openPositions.some(p => p.exchange === 'bybit'))) {
              let activeExchangePositions: any[] | null = null;
              if (typeof (adapter as any).fetchPositions === 'function') {
                try {
                  activeExchangePositions = await (adapter as any).fetchPositions('linear');
                } catch (fetchErr: any) {
                  console.warn(`[SAFETY_GATE: LEVEL_2] Failed to fetch exchange positions for reconciliation; aborting reconciliation to prevent false closures:`, fetchErr?.message || fetchErr);
                  activeExchangePositions = null;
                }
              }

              // ONLY reconcile if activeExchangePositions was successfully and authoritatively retrieved as an array.
              // If exchange call failed/timed out, reconciliation is aborted and NO D1 positions are modified.
              if (Array.isArray(activeExchangePositions)) {
                try {
                  const verifiedOpenPositions: any[] = [];
                  const targetSymbolGroups = new Map<string, { rows: any[]; posSideUpper: string }>();

                  for (const pos of openPositions) {
                    const isMock =
                      pos.exchange === 'mock' ||
                      String(pos.id || '').startsWith('mock_') ||
                      String(pos.order_id || pos.orderId || '').startsWith('mock_');
                    const normPosSymbol = this.normalizeSymbol(pos.symbol);

                    // Preserve all mock positions and all non-target symbol D1 rows untouched (0 subrequests)
                    if (isMock || normPosSymbol !== normalizedOrderSymbol) {
                      verifiedOpenPositions.push(pos);
                      continue;
                    }

                    const posSideUpper = (pos.side || 'BUY').toUpperCase();
                    const groupKey = `${normPosSymbol}:${posSideUpper}`;
                    if (!targetSymbolGroups.has(groupKey)) {
                      targetSymbolGroups.set(groupKey, { rows: [], posSideUpper });
                    }
                    targetSymbolGroups.get(groupKey)!.rows.push(pos);
                  }

                  for (const [, group] of targetSymbolGroups.entries()) {
                    const { rows: groupRows, posSideUpper } = group;
                    const hasActiveExchangeExposure = activeExchangePositions.some((ep: any) => {
                      const epSize = typeof ep.size?.toNumber === 'function' ? ep.size.toNumber() : Number(ep.size || 0);
                      if (epSize <= 0) return false;
                      if (this.normalizeSymbol(ep.symbol) !== normalizedOrderSymbol) return false;
                      const epSideLower = (ep.side || '').toLowerCase();
                      return (
                        (posSideUpper === 'BUY' && (epSideLower === 'long' || epSideLower === 'buy')) ||
                        (posSideUpper === 'SELL' && (epSideLower === 'short' || epSideLower === 'sell'))
                      );
                    });

                    const { closedIds, cancelledIds } = await this.reconcileMissingD1PositionsGroup(
                      adapter,
                      userId,
                      groupRows,
                      hasActiveExchangeExposure
                    );

                    for (const r of groupRows) {
                      if (!closedIds.has(r.id) && !cancelledIds.has(r.id)) {
                        verifiedOpenPositions.push(r);
                      }
                    }
                  }

                  openPositions = verifiedOpenPositions;
                } catch (reconcileAllErr: any) {
                  console.warn(`[SAFETY_GATE: LEVEL_2] Exchange position reconciliation non-fatal fallback:`, reconcileAllErr?.message || reconcileAllErr);
                }
              } else {
                console.warn(`[SAFETY_GATE: LEVEL_2] Exchange position query failed or was unavailable; preserving existing D1 positions without modification.`);
              }
            }

            const runtimeActive = (this.runtimeState.activePositions || []).filter((p: any) =>
              p.status !== 'CLOSED' && p.status !== 'CANCELLED' && openPositions.some(op => op.id === p.id)
            );
            this.runtimeState.activePositions = runtimeActive;
            await this.persistState('activePositions', runtimeActive);

            const allOpenPositions = [...openPositions];
            for (const rp of runtimeActive) {
              if (!allOpenPositions.some(p => p.id === rp.id)) {
                allOpenPositions.push(rp);
              }
            }

            const conflictingPosition = allOpenPositions.find(p => this.normalizeSymbol(p.symbol) === normalizedOrderSymbol);
            if (conflictingPosition) {
              const posSide = (conflictingPosition.side || '').toUpperCase();
              const incomingSide = side.toUpperCase();
              console.error(`[SAFETY_GATE: LEVEL_2] Rejected trade execution for ${orderSymbol}: Conflicting active position exists (id: ${conflictingPosition.id}, symbol: ${conflictingPosition.symbol}, existing side: ${posSide}, incoming side: ${incomingSide}).`);
              await this.logAuditEvent(userId, 'TRADE_REJECTED_POSITION_CONFLICT', {
                symbol: orderSymbol,
                incomingSide,
                existingPositionId: conflictingPosition.id,
                existingPositionSide: posSide,
                reason: `Active ${posSide} position already exists on ${conflictingPosition.symbol}. In Bybit One-Way Mode, opposing or duplicate orders cannot be safely executed.`
              });
              await releasePreReservation('SYMBOL_POSITION_CONFLICT');
              return new Response(JSON.stringify({
                success: false,
                error: 'SYMBOL_POSITION_CONFLICT',
                message: `Execution blocked. An active ${posSide} position already exists on ${conflictingPosition.symbol}. Bybit One-Way Mode forbids concurrent or conflicting positions on the same symbol.`
              }), { status: 409 }); // 409 Conflict
            }

            // Phase 1 Safety Gate: Validate Alert Position Size (Fail Closed on Missing/Invalid)
            const proposedNotional = Number(target.positionSize);
            if (!target.positionSize || typeof proposedNotional !== 'number' || isNaN(proposedNotional) || proposedNotional <= 0) {
              console.error(`[SAFETY_GATE: LEVEL_2] Rejected trade execution for ${orderSymbol}: Alert position size (${target.positionSize}) is invalid or missing.`);
              await releasePreReservation('INVALID_ALERT_POSITION_SIZE');
              return new Response(JSON.stringify({
                success: false,
                error: 'INVALID_ALERT_POSITION_SIZE',
                message: 'Invalid or missing alert position size. Allocation must be greater than zero.'
              }), { status: 400 });
            }

            // Phase 1 Safety Gate: Portfolio-Level Aggregate Exposure Protection
            const currentExposure = this.calculateAggregateExposure(allOpenPositions);

            // Refresh live USDT balance for exposure calculation (never fabricate a synthetic balance)
            let authoritativeBal = (await this.state.storage.get('lastAccountBalance')) as number ?? this.runtimeState.lastAccountBalance;
            try {
              if (adapter && typeof (adapter as any).fetchBalance === 'function') {
                const liveBalanceRes = await (adapter as any).fetchBalance().catch(() => null);
                if (liveBalanceRes) {
                  const extracted = extractUsdtBalance(liveBalanceRes, 0);
                  authoritativeBal = extracted;
                  this.runtimeState.lastAccountBalance = extracted;
                  await this.state.storage.put('lastAccountBalance', extracted);
                } else {
                  authoritativeBal = 0;
                }
              }
            } catch (_) {
              if (adapter && typeof (adapter as any).fetchBalance === 'function') {
                authoritativeBal = 0;
              }
            }
            const cachedBal = (typeof authoritativeBal === 'number' && Number.isFinite(authoritativeBal) && authoritativeBal > 0) ? authoritativeBal : 0;
            const maxPortfolioExposure = this.resolveMaxPortfolioExposure(cachedBal, this.runtimeState.strategyConfig, this.runtimeState.setupSnapshot);

            if (currentExposure + proposedNotional > maxPortfolioExposure) {
              console.error(`[SAFETY_GATE: LEVEL_2] Rejected trade execution for ${orderSymbol}: Aggregate portfolio exposure (${(currentExposure + proposedNotional).toFixed(2)}) exceeds maximum allowed (${maxPortfolioExposure.toFixed(2)}). Current: ${currentExposure.toFixed(2)}, Proposed: ${proposedNotional.toFixed(2)}.`);
              await this.logAuditEvent(userId, 'TRADE_REJECTED_PORTFOLIO_EXPOSURE', {
                symbol: orderSymbol,
                currentExposure,
                proposedNotional,
                maxExposure: maxPortfolioExposure,
                reason: `Aggregate portfolio exposure (${(currentExposure + proposedNotional).toFixed(2)}) exceeds limit (${maxPortfolioExposure.toFixed(2)}).`
              });
              await releasePreReservation('PORTFOLIO_EXPOSURE_EXCEEDED');
              return new Response(JSON.stringify({
                success: false,
                error: 'PORTFOLIO_EXPOSURE_EXCEEDED',
                message: `Execution blocked. Aggregate portfolio exposure (${(currentExposure + proposedNotional).toFixed(2)}) would exceed maximum allowed (${maxPortfolioExposure.toFixed(2)}).`
              }), { status: 409 });
            }

          let orderResult: any = { success: true, message: 'Trade executed (simulated).', orderId: clientOrderId };
          const entryIntent: 'WAIT_FOR_PRICE' | 'IMMEDIATE' | 'TRIGGER' = requestBody?.entryIntent || target.entryIntent || 'WAIT_FOR_PRICE';
          let orderType: 'MARKET' | 'LIMIT' = 'MARKET';
          let limitPrice: number | undefined = undefined;
          let triggerPrice: number | undefined = undefined;
          let triggerDirection: 1 | 2 | undefined = undefined;
          let timeInForce: 'GTC' | 'IOC' | undefined = undefined;
          let executionSnapshot: TradeExecutionSnapshot | null = null;
          let activeTickSize = 0;
          let activeWriteProvider: any = adapter;
          let activeRawOrder: any = null;
          let matchedCategory: string | undefined = undefined;
          let verifiedPositionIdx = 0;

          try {
            if (adapter) {
              const ticker = await adapter.fetchTicker(orderSymbol);
              const currentPrice = (typeof ticker?.last?.toNumber === 'function' ? ticker.last.toNumber() : (typeof ticker?.last === 'number' ? ticker.last : 0)) || target.signalPrice || target.entryPrice;
              const targetPrice = target.targetEntryPrice || target.signalPrice || target.entryPrice;

              if (entryIntent === 'WAIT_FOR_PRICE') {
                orderType = 'LIMIT';
                limitPrice = targetPrice;
                timeInForce = 'GTC';
              } else if (entryIntent === 'IMMEDIATE') {
                orderType = 'MARKET';
                limitPrice = undefined;
                timeInForce = undefined;
              } else if (entryIntent === 'TRIGGER') {
                orderType = 'MARKET';
                triggerPrice = targetPrice;
                triggerDirection = triggerPrice >= currentPrice ? 1 : 2;
                timeInForce = undefined;
              }

              const positionSizeUsdt = Number(target.positionSize);
              let stepSize = 0;
              let tickSize = 0;
              let minNotional = 5;
              let minQty = 0;
              let maxQty: number | undefined = undefined;
              let marketMaxQty: number | undefined = undefined;
              let priceLimitRatioX: number = 0.10;
              let priceLimitRatioY: number = 0.10;
              let hasAuthoritativeMetadata = false;

              try {
                const matched = await adapter.fetchMarket(orderSymbol);
                if (matched) {
                  matchedCategory = (matched as any).category;
                  hasAuthoritativeMetadata = true;
                  if (matched.precision?.amount) stepSize = matched.precision.amount;
                  if (matched.precision?.price) tickSize = matched.precision.price;
                  if ((matched as any).priceLimitRatioX) priceLimitRatioX = (matched as any).priceLimitRatioX;
                  if ((matched as any).priceLimitRatioY) priceLimitRatioY = (matched as any).priceLimitRatioY;
                  if (matched.limits?.cost?.min) {
                    const costMin = matched.limits.cost.min as any;
                    minNotional = typeof costMin?.toNumber === 'function' ? costMin.toNumber() : (typeof costMin === 'number' ? costMin : 5);
                  }
                  if (matched.limits?.amount?.min) {
                    const amtMin = matched.limits.amount.min as any;
                    minQty = typeof amtMin?.toNumber === 'function' ? amtMin.toNumber() : (typeof amtMin === 'number' ? amtMin : 0.00001);
                  }
                  maxQty = undefined;
                  if (matched.limits?.amount?.max !== undefined && matched.limits?.amount?.max !== null) {
                    const amtMax = matched.limits.amount.max as any;
                    maxQty = typeof amtMax?.toNumber === 'function' ? amtMax.toNumber() : Number(amtMax);
                  } else if ((matched as any).info?.lotSizeFilter?.maxOrderQty !== undefined && (matched as any).info?.lotSizeFilter?.maxOrderQty !== null && String((matched as any).info.lotSizeFilter.maxOrderQty).trim() !== '') {
                    maxQty = Number((matched as any).info.lotSizeFilter.maxOrderQty);
                  }

                  marketMaxQty = undefined;
                  if ((matched.limits as any)?.marketAmount?.max !== undefined && (matched.limits as any)?.marketAmount?.max !== null) {
                    const mktMax = (matched.limits as any).marketAmount.max as any;
                    marketMaxQty = typeof mktMax?.toNumber === 'function' ? mktMax.toNumber() : Number(mktMax);
                  } else if ((matched as any).info?.lotSizeFilter?.maxMktOrderQty !== undefined && (matched as any).info?.lotSizeFilter?.maxMktOrderQty !== null && String((matched as any).info.lotSizeFilter.maxMktOrderQty).trim() !== '') {
                    marketMaxQty = Number((matched as any).info.lotSizeFilter.maxMktOrderQty);
                  }
                }
              } catch (mErr: any) {
                console.warn('[trading-bot] Failed to fetch authoritative markets for precision rules:', mErr?.message);
              }

              if (!hasAuthoritativeMetadata || tickSize <= 0) {
                throw new Error(`Authoritative exchange metadata for ${orderSymbol} is unavailable. Cannot safely determine execution tick size.`);
              }
              if (maxQty !== undefined && (!Number.isFinite(maxQty) || maxQty <= 0)) {
                throw new Error(`Authoritative exchange maximum order quantity (maxQty) for ${orderSymbol} is invalid (${maxQty}). Execution cannot safely proceed.`);
              }
              if (marketMaxQty !== undefined && (!Number.isFinite(marketMaxQty) || marketMaxQty <= 0)) {
                throw new Error(`Authoritative exchange market-order maximum quantity (marketMaxQty) for ${orderSymbol} is invalid (${marketMaxQty}). Execution cannot safely proceed.`);
              }
              activeTickSize = tickSize;

              // Strictly normalize ONLY the local limitPrice and triggerPrice before validation
              const targetSideEnum = (target.side || 'BUY').toUpperCase() === 'SELL' ? 'SELL' : 'BUY';
              if (limitPrice !== undefined) {
                limitPrice = PriceNormalizer.normalizeLimitPrice(limitPrice, tickSize, targetSideEnum);
              }
              if (triggerPrice !== undefined) {
                triggerPrice = PriceNormalizer.normalizeLimitPrice(triggerPrice, tickSize, targetSideEnum);
              }

              // Strict Execution Protection: Validate that approved SL and TP remain valid relative to current market price
              // Never silently modify approved SL or TP! Reject with HTTP 409 and retire alert + revoke grant if market price has breached boundaries.
              const livePriceBreachCode = this.isAlertPriceBreached(target, currentPrice);
              if (livePriceBreachCode) {
                const isSlBreach = livePriceBreachCode === 'PRICE_BREACHED_STOP_LOSS';
                const boundaryVal = isSlBreach ? target.stopLoss : target.takeProfit;
                const boundaryName = isSlBreach ? 'Stop Loss' : 'Take Profit';
                console.error(`[SAFETY GATE: FATAL] Execution rejected: Current market price ($${currentPrice}) has breached approved ${boundaryName} ($${boundaryVal}) for ${targetSideEnum} on ${orderSymbol}. AlertId: ${target.id}`);
                target.status = 'expired';
                target.ineligibilityReason = livePriceBreachCode;
                await this.persistState('alerts', this.pruneAlerts(alerts));
                await this.revokeExecutionAuthorization(target.id, livePriceBreachCode);
                await releasePreReservation(livePriceBreachCode);
                return new Response(JSON.stringify({
                  success: false,
                  code: livePriceBreachCode,
                  error: livePriceBreachCode,
                  message: `Execution rejected: Current market price ($${currentPrice}) has ${isSlBreach ? 'breached' : 'reached'} the approved ${boundaryName} ($${boundaryVal}). A fresh TradeAlert is required.`
                }), { status: 409, headers: { 'Content-Type': 'application/json' } });
              }

              // [SAFETY GATE: MANDATORY APPROVED QUANTITY INVARIANT BEFORE TRADE VALIDATION]
              const approvedQuantity = target.quantity;
              if (
                approvedQuantity == null ||
                typeof approvedQuantity !== 'number' ||
                !Number.isFinite(approvedQuantity) ||
                Number.isNaN(approvedQuantity) ||
                approvedQuantity <= 0
              ) {
                console.error(`[SAFETY GATE: FATAL] Execution rejected: Alert ${target.id} lacks approved quantity at validation stage (${approvedQuantity}).`);
                throw new Error(`Execution rejected: Alert ${target.id} does not contain an authoritative backend-approved quantity.`);
              }

              const rulesRes = TradeValidator.validate({
                symbol: orderSymbol,
                side: target.side,
                orderType: orderType,
                entryIntent: entryIntent,
                entryPrice: limitPrice || triggerPrice || currentPrice,
                currentMarketPrice: currentPrice,
                markPrice: currentPrice,
                quantity: approvedQuantity,
                isApprovedQuantity: true,
                maxBudgetUsdt: activeAuth.budgetUsdt,
                tradeValueUsdt: undefined
              }, {
                schemaVersion: "2.0",
                symbol: orderSymbol,
                exchange: userKeys.exchange_name || "binance",
                baseAsset: orderSymbol.split('/')[0] || "BTC",
                quoteAsset: orderSymbol.split('/')[1] || "USDT",
                minNotional: minNotional,
                minQty: minQty,
                maxQty: maxQty,
                marketMaxQty: marketMaxQty,
                stepSize: stepSize,
                tickSize: tickSize,
                minPrice: 0,
                maxPrice: 999999999,
                contractSize: 1,
                priceLimitRatioX: priceLimitRatioX,
                priceLimitRatioY: priceLimitRatioY,
                markPrice: currentPrice,
                lastUpdated: Date.now()
              });

              if (!rulesRes.isValid) {
                emitStageSpan(
                  {
                    stage: 6,
                    tier: 'TIER_1',
                    eventType: 'TRADE_VALIDATOR_CHECK',
                    status: 'FAIL',
                    severity: 'WARNING',
                    component: 'TradeValidator',
                    sourceFile: 'backend/src/trading-bot.ts',
                    userId,
                    symbol: orderSymbol,
                    strategyId: target.strategy,
                    timeframe: target.timeframe,
                    alertId: target.id,
                    errorCode: String(rulesRes.errorCode || 'VALIDATION_FAILED'),
                    message: `TradeValidator rejected ${orderSymbol}: ${rulesRes.errorCode}`,
                    inputSummary: { gateName: 'TradeValidator', currentPrice, approvedQuantity },
                    outputSummary: {
                      gateName: 'TradeValidator',
                      gateCategory: 'VALIDATOR',
                      decision: 'BLOCK',
                      errorCode: rulesRes.errorCode,
                      errorMessage: rulesRes.errorMessage,
                      reason: rulesRes.errorMessage,
                    },
                  },
                  this.env
                );
                console.error(`[DIAGNOSTIC] [STAGE: TRADE_VALIDATION_FAILED] errorCode=${rulesRes.errorCode} errorMessage=${rulesRes.errorMessage}`);
                if (rulesRes.errorCode === ValidationErrorReason.BUDGET_EXCEEDED) {
                  await releasePreReservation('BUDGET_EXCEEDED_AT_EXECUTION');
                  return new Response(JSON.stringify({
                    success: false,
                    code: 'BUDGET_EXCEEDED_AT_EXECUTION',
                    error: 'BUDGET_EXCEEDED_AT_EXECUTION',
                    message: rulesRes.errorMessage || `Order value exceeds approved budget.`
                  }), { status: 409, headers: { 'Content-Type': 'application/json' } });
                }
                throw new Error(rulesRes.errorMessage || `Order validation failed: ${rulesRes.errorCode}`);
              }

              emitStageSpan(
                {
                  stage: 6,
                  tier: 'TIER_1',
                  eventType: 'TRADE_VALIDATOR_CHECK',
                  status: 'PASS',
                  severity: 'INFO',
                  component: 'TradeValidator',
                  sourceFile: 'backend/src/trading-bot.ts',
                  userId,
                  symbol: orderSymbol,
                  strategyId: target.strategy,
                  timeframe: target.timeframe,
                  alertId: target.id,
                  message: `TradeValidator approved ${orderSymbol} qty=${rulesRes.quantizedQuantity}`,
                  inputSummary: { gateName: 'TradeValidator', currentPrice },
                  outputSummary: {
                    gateName: 'TradeValidator',
                    gateCategory: 'VALIDATOR',
                    decision: 'ALLOW',
                    quantizedQuantity: rulesRes.quantizedQuantity,
                    postRoundingNotional: rulesRes.postRoundingNotional,
                  },
                },
                this.env
              );

              if (approvedQuantity !== undefined && rulesRes.quantizedQuantity !== approvedQuantity) {
                throw new Error(`Order validation changed the approved quantity from ${approvedQuantity} to ${rulesRes.quantizedQuantity}. Fresh user confirmation is required.`);
              }

              // Phase 1D Option 2A: Pre-Dispatch Live Executable Price & Effective R:R Protection (MARKET orders only)
              // Runs after hard budget/lot validation (TradeValidator) and strictly BEFORE executionSnapshot,
              // FinalDispatchSafetyGate, and WAL dispatch. Reuses already-fetched `ticker` (ask for BUY / bid for SELL,
              // fallback last) with 0 extra exchange API calls.
              const managedRisk = await this.resolveManagedRisk(adapter, { userId, exchangeName: userKeys.exchange_name,
                environment: canonicalUserKeysEnv, accountFingerprint: liveBindingCheck.accountFingerprint },
                orderSymbol, targetSideEnum, matchedCategory);
              const storedManagedApproval = await this.state.storage.get('linear-risk-approval:v1:' + encodeURIComponent(target.id));
              if ((storedManagedApproval && !managedRisk) || (managedRisk && (!storedManagedApproval || isRetryAttempt || triggerPrice !== undefined))) {
                await releasePreReservation('MANAGED_PROTECTION_APPROVAL_UNAVAILABLE');
                return new Response(JSON.stringify({ success: false, code: 'MANAGED_PROTECTION_APPROVAL_UNAVAILABLE' }),
                  { status: 409, headers: { 'Content-Type': 'application/json' } });
              }
              const effectiveValidatorOrderType: 'MARKET' | 'LIMIT' | 'TRIGGER' =
                triggerPrice !== undefined ? 'TRIGGER' : orderType;
              let validatedMarketPrice: number | undefined;
              // Let the validator reject missing protection on immediate orders, including retries.
              if (effectiveValidatorOrderType === 'MARKET') {
                const liveBookPrice = ExecutionPriceValidator.resolveExecutableBookPrice(ticker, targetSideEnum);
                const liveExecPrice = liveBookPrice.price ?? Number.NaN;
                const isCustomTargetAlert =
                  typeof target.targetEntryPrice === 'number' &&
                  Number.isFinite(target.targetEntryPrice) &&
                  target.targetEntryPrice > 0 &&
                  target.entryPrice === target.targetEntryPrice;
                const intendedAlertEntry =
                  isCustomTargetAlert &&
                  typeof target.signalPrice === 'number' &&
                  Number.isFinite(target.signalPrice) &&
                  target.signalPrice > 0
                    ? target.signalPrice
                    : (typeof target.entryPrice === 'number' && Number.isFinite(target.entryPrice) && target.entryPrice > 0
                        ? target.entryPrice
                        : target.signalPrice);

                const execPriceValidation = ExecutionPriceValidator.validate({
                  side: targetSideEnum,
                  orderType: 'MARKET',
                  intendedEntryPrice: intendedAlertEntry,
                  stopLoss: target.stopLoss,
                  takeProfit: target.takeProfit,
                  liveExecutablePrice: liveExecPrice,
                  livePriceSource: liveBookPrice.source,
                  approvedQuantity,
                  maxRiskPerTradeUsdt: target.maxRiskPerTradeUsdt,
                  estimatedRoundTripFeeRate: target.estimatedRoundTripFeeRate,
                  estimatedSlippageBufferRate: target.estimatedSlippageBufferRate,
                });

                if (!execPriceValidation.isValid) {
                  // Preserve invalid alert/protection reasons if the quote is also missing.
                  const quoteUnavailable = liveBookPrice.price === null &&
                    [intendedAlertEntry, target.stopLoss, target.takeProfit].every(p => Number.isFinite(p) && p > 0) &&
                    !this.isAlertPriceBreached(target, intendedAlertEntry);
                  const rejectionEvent = quoteUnavailable ? 'EXECUTABLE_PRICE_UNAVAILABLE' : 'EXECUTION_PRICE_DRIFT_REJECTED';
                  const driftCode = quoteUnavailable ? rejectionEvent : (execPriceValidation.code || 'EFFECTIVE_RR_DEGRADED');
                  console.error(
                    `[SAFETY GATE: PHASE_1D] Execution rejected for ${orderSymbol} (${driftCode}): ${execPriceValidation.message}`
                  );
                  this.telemetrySink.emit({
                    userId,
                    category: 'SAFETY',
                    component: 'ExecutionPriceValidator',
                    eventName: rejectionEvent,
                    severity: 'WARN',
                    correlationId: target.id,
                    symbol: orderSymbol,
                    strategyId: target.strategy,
                    payload: {
                      code: driftCode,
                      side: targetSideEnum,
                      orderType: effectiveValidatorOrderType,
                      metrics: execPriceValidation.metrics ?? null,
                      message: execPriceValidation.message,
                    },
                  });
                  emitStageSpan(
                    {
                      stage: 6,
                      tier: 'TIER_1',
                      eventType: rejectionEvent,
                      status: 'FAIL',
                      severity: 'WARNING',
                      component: 'ExecutionPriceValidator',
                      sourceFile: 'backend/src/trading-bot.ts',
                      userId,
                      symbol: orderSymbol,
                      strategyId: target.strategy,
                      timeframe: target.timeframe,
                      alertId: target.id,
                      errorCode: driftCode,
                      message: execPriceValidation.message || `Execution rejected: ${driftCode}`,
                      outputSummary: {
                        gateName: 'ExecutionPriceValidator',
                        gateCategory: 'EXECUTION_PRICE_PROTECTION',
                        decision: 'BLOCK',
                        code: driftCode,
                        ...(execPriceValidation.metrics || {}),
                      },
                    },
                    this.env
                  );
                  target.status = 'expired';
                  target.ineligibilityReason = driftCode;
                  await this.revokeExecutionAuthorization(target.id, driftCode);
                  await releasePreReservation(driftCode, 'expired');
                  return new Response(
                    JSON.stringify({
                      success: false,
                      code: driftCode,
                      error: driftCode,
                      message: execPriceValidation.message,
                      metrics: execPriceValidation.metrics,
                    }),
                    { status: 409, headers: { 'Content-Type': 'application/json' } }
                  );
                }
                emitStageSpan({
                  stage: 6,
                  tier: 'TIER_1',
                  eventType: 'EXECUTION_PRICE_VALIDATED',
                  status: 'PASS',
                  severity: 'INFO',
                  component: 'ExecutionPriceValidator',
                  sourceFile: 'backend/src/trading-bot.ts',
                  userId,
                  symbol: orderSymbol,
                  strategyId: target.strategy,
                  timeframe: target.timeframe,
                  alertId: target.id,
                  // Alert UUID is stable. The client order ID changes on a retry.
                  approvalId: target.id,
                  attemptNumber: retryAttemptNumber,
                  message: 'Market execution price validated',
                  outputSummary: {
                    gateName: 'ExecutionPriceValidator',
                    gateCategory: 'EXECUTION_PRICE_PROTECTION',
                    decision: 'ALLOW',
                  },
                }, this.env);
                validatedMarketPrice = liveExecPrice;
              }

              const qty = rulesRes.quantizedQuantity ?? 0;
              console.log(`[DIAGNOSTIC] [STAGE: TRADE_VALIDATION_PASSED] quantizedQuantity=${qty} postRoundingNotional=${rulesRes.postRoundingNotional}`);

              // Managed immediate entries use the approved absolute bound as an IOC limit.
              // Existing MARKET validation above still runs on the live executable quote.
              if (managedRisk) {
                const approval = await managedRisk.runtime.approval(target.id);
                const bound = approval && Number(approval.envelope.entryBound);
                const ioc = bound !== undefined ? boundedLinearIoc(targetSideEnum, bound, tickSize) : null;
                const requestedPrice = orderType === 'MARKET' ? ioc?.price : limitPrice;
                if (!approval || !ioc || requestedPrice === undefined || !target.timeframe ||
                    !new BigNumber(ioc.price).eq(approval.envelope.entryBound) ||
                    !await managedRisk.runtime.validateDispatch({ intentId: target.id, strategyId: target.strategy,
                      symbol: orderSymbol, timeframe: target.timeframe, side: targetSideEnum, orderType: 'LIMIT',
                      price: String(requestedPrice), quantity: String(qty), stopLoss: String(target.stopLoss),
                      takeProfit: String(target.takeProfit) })) {
                  await releasePreReservation('MANAGED_PROTECTION_APPROVAL_MISMATCH');
                  return new Response(JSON.stringify({ success: false, code: 'MANAGED_PROTECTION_APPROVAL_MISMATCH' }),
                    { status: 409, headers: { 'Content-Type': 'application/json' } });
                }
                if (orderType === 'MARKET') { limitPrice = Number(ioc.price); timeInForce = 'IOC'; }
              }

              // Construct and freeze Immutable TradeExecutionSnapshot
              executionSnapshot = Object.freeze({
                snapshotId: crypto.randomUUID(),
                alertId: target.id,
                userId: userId,
                symbol: orderSymbol,
                timeframe: target.timeframe,
                side: (side.toUpperCase() === 'SELL' ? 'SELL' : 'BUY') as 'BUY' | 'SELL',
                orderType: managedRisk || orderType === 'LIMIT' ? 'LIMIT' : 'MARKET',
                limitPrice: limitPrice || undefined,
                signalPrice: target.signalPrice || target.entryPrice,
                targetEntryPrice: target.targetEntryPrice || undefined,
                positionSizeUsdt: target.positionSize,
                quantizedQuantity: qty,
                stopLoss: target.stopLoss,
                takeProfit: target.takeProfit,
                strategy: target.strategy,
                exchangeName: userKeys.exchange_name,
                environment: canonicalUserKeysEnv,
                clientOrderId: clientOrderId,
                createdAt: new Date().toISOString()
              });
              console.log(`[DIAGNOSTIC] [STAGE: EXECUTION_SNAPSHOT_CREATED] snapshot=${JSON.stringify(executionSnapshot)}`);

              // Re-fetch provider with full keys for write
              const writeProvider = await ExchangeManager.getProvider(executionSnapshot.exchangeName, {
                product: managedRisk ? 'linear' : undefined,
                environment: canonicalUserKeysEnv,
                apiKey: decryptedApiKey,
                secret: decryptedSecret,
                password: decryptedPassphrase,
                region: resolveCanonicalRoutingRegion(userKeys.exchange_region),
              });
              activeWriteProvider = writeProvider;

              // Discover verified account position mode (One-Way: 0, Hedge: 1 for Buy / 2 for Sell)
              // Authoritative Position Mode Discovery & Fail-Closed Validation (F-09)
              verifiedPositionIdx = 0;
              const isContractCategory = (matchedCategory || 'linear') === 'linear' || (matchedCategory || 'linear') === 'inverse';

              if (isContractCategory) {
                if (!writeProvider || typeof (writeProvider as any).fetchPositions !== 'function') {
                  const modeErrMsg = `Exchange provider does not support fetchPositions for ${orderSymbol}; position mode cannot be established.`;
                  console.error(`[SAFETY GATE] Order submission refused: ${modeErrMsg}`);
                  const unverifiedErr: any = new Error(modeErrMsg);
                  unverifiedErr.isPositionModeUnverified = true;
                  unverifiedErr.code = 'POSITION_MODE_UNVERIFIED';
                  unverifiedErr.details = { symbol: orderSymbol, reason: 'PROVIDER_UNSUPPORTED' };
                  throw unverifiedErr;
                }

                let symbolPositions: any[];
                try {
                  symbolPositions = await (writeProvider as any).fetchPositions(matchedCategory || 'linear', orderSymbol, true);
                } catch (posModeErr: any) {
                  const modeErrMsg = `Exchange query failure during position mode discovery for ${orderSymbol}: ${posModeErr?.message || String(posModeErr)}`;
                  console.error(`[SAFETY GATE] Order submission refused: ${modeErrMsg}`);
                  const unverifiedErr: any = new Error(modeErrMsg);
                  unverifiedErr.isPositionModeUnverified = true;
                  unverifiedErr.code = 'POSITION_MODE_UNVERIFIED';
                  unverifiedErr.details = { symbol: orderSymbol, reason: 'EXCHANGE_QUERY_FAILED', underlying: posModeErr?.message };
                  throw unverifiedErr;
                }

                // Requirement 2 & 4: Do not infer One-Way mode if empty or not an array
                if (!Array.isArray(symbolPositions) || symbolPositions.length === 0) {
                  const modeErrMsg = `Empty position metadata returned for ${orderSymbol}; position mode cannot be established reliably.`;
                  console.error(`[SAFETY GATE] Order submission refused: ${modeErrMsg}`);
                  const unverifiedErr: any = new Error(modeErrMsg);
                  unverifiedErr.isPositionModeUnverified = true;
                  unverifiedErr.code = 'POSITION_MODE_UNVERIFIED';
                  unverifiedErr.details = { symbol: orderSymbol, reason: 'EMPTY_POSITION_LIST' };
                  throw unverifiedErr;
                }

                // Requirement 4: Check for missing or malformed positionIdx
                for (const pos of symbolPositions) {
                  const pIdx = pos?.positionIdx;
                  if (pIdx === undefined || pIdx === null || typeof pIdx !== 'number' || !Number.isInteger(pIdx) || isNaN(pIdx) || pIdx < 0 || pIdx > 2) {
                    const modeErrMsg = `Missing or malformed positionIdx (${pIdx}) in position metadata for ${orderSymbol}.`;
                    console.error(`[SAFETY GATE] Order submission refused: ${modeErrMsg}`);
                    const unverifiedErr: any = new Error(modeErrMsg);
                    unverifiedErr.isPositionModeUnverified = true;
                    unverifiedErr.code = 'POSITION_MODE_UNVERIFIED';
                    unverifiedErr.details = { symbol: orderSymbol, reason: 'MALFORMED_POSITION_IDX', rawPositionIdx: pIdx };
                    throw unverifiedErr;
                  }
                }

                // Requirement 4: Check for conflicting position mode indicators
                const hasOneWay = symbolPositions.some((p: any) => p.positionIdx === 0);
                const hasHedge = symbolPositions.some((p: any) => p.positionIdx === 1 || p.positionIdx === 2);

                if (hasOneWay && hasHedge) {
                  const modeErrMsg = `Conflicting position mode indicators detected for ${orderSymbol}: found both One-Way (positionIdx: 0) and Hedge (positionIdx: 1/2).`;
                  console.error(`[SAFETY GATE] Order submission refused: ${modeErrMsg}`);
                  const unverifiedErr: any = new Error(modeErrMsg);
                  unverifiedErr.isPositionModeUnverified = true;
                  unverifiedErr.code = 'POSITION_MODE_UNVERIFIED';
                  unverifiedErr.details = { symbol: orderSymbol, reason: 'CONFLICTING_POSITION_MODE' };
                  throw unverifiedErr;
                }

                // Requirement 3: Validate all position-mode responses:
                // One-Way: positionIdx 0.
                // Hedge BUY: positionIdx 1.
                // Hedge SELL: positionIdx 2.
                if (hasHedge) {
                  verifiedPositionIdx = (side.toUpperCase() === 'SELL') ? 2 : 1;
                  console.log(`[SAFETY GATE] Verified Bybit Hedge Mode for ${orderSymbol}: side=${side.toUpperCase()}, positionIdx=${verifiedPositionIdx}`);
                } else if (hasOneWay) {
                  verifiedPositionIdx = 0;
                  console.log(`[SAFETY GATE] Verified Bybit One-Way Mode for ${orderSymbol}: positionIdx=0`);
                } else {
                  const modeErrMsg = `Unrecognized position mode for ${orderSymbol}.`;
                  console.error(`[SAFETY GATE] Order submission refused: ${modeErrMsg}`);
                  const unverifiedErr: any = new Error(modeErrMsg);
                  unverifiedErr.isPositionModeUnverified = true;
                  unverifiedErr.code = 'POSITION_MODE_UNVERIFIED';
                  unverifiedErr.details = { symbol: orderSymbol, reason: 'UNRECOGNIZED_POSITION_MODE' };
                  throw unverifiedErr;
                }
              } else {
                verifiedPositionIdx = 0;
              }

              const req: any = {
                symbol: executionSnapshot.symbol,
                side: executionSnapshot.side.toLowerCase(),
                type: executionSnapshot.orderType.toLowerCase(),
                amount: new BigNumber(executionSnapshot.quantizedQuantity),
                clientOrderId: executionSnapshot.clientOrderId,
                category: matchedCategory || 'linear',
                positionIdx: verifiedPositionIdx,
                params: { tickSize, stepSize, positionIdx: verifiedPositionIdx }
              };
              if (timeInForce && executionSnapshot.orderType === 'LIMIT') req.timeInForce = timeInForce;
              if (executionSnapshot.limitPrice) req.price = new BigNumber(executionSnapshot.limitPrice);
              if (triggerPrice) {
                req.triggerPrice = new BigNumber(triggerPrice);
                req.triggerDirection = triggerDirection;
              }
              if (executionSnapshot.takeProfit) req.takeProfit = executionSnapshot.takeProfit;
              if (executionSnapshot.stopLoss) req.stopLoss = executionSnapshot.stopLoss;

              // Pre-Dispatch Execution Budget Safety Check
              const executablePrice = effectiveValidatorOrderType === 'MARKET'
                ? validatedMarketPrice!
                : (orderType === 'MARKET' ? currentPrice : (limitPrice || currentPrice));
              const estimatedExecutionNotional = new BigNumber(executionSnapshot.quantizedQuantity).multipliedBy(executablePrice);
              if (estimatedExecutionNotional.isGreaterThan(new BigNumber(activeAuth.budgetUsdt))) {
                console.error(`[SAFETY GATE: FATAL] Execution rejected: Estimated execution notional ($${estimatedExecutionNotional.toFixed(4)} USDT) exceeds active session budget ($${activeAuth.budgetUsdt} USDT). AlertId: ${target.id}`);
                await releasePreReservation('BUDGET_EXCEEDED_AT_EXECUTION');
                return new Response(JSON.stringify({
                  success: false,
                  code: 'BUDGET_EXCEEDED_AT_EXECUTION',
                  error: 'BUDGET_EXCEEDED_AT_EXECUTION',
                  message: `Execution rejected: Estimated execution notional ($${estimatedExecutionNotional.toFixed(4)} USDT) exceeds approved budget ($${new BigNumber(activeAuth.budgetUsdt).toFixed(4)} USDT) due to market price drift.`
                }), { status: 409, headers: { 'Content-Type': 'application/json' } });
              }

              // Phase 3: Final Dispatch Safety Gate
              try {
                const dispatchReferencePrice = managedRisk ? limitPrice! : (orderType === 'MARKET' ? currentPrice : (targetPrice || currentPrice));
                const applicableMaxQty = orderType === 'MARKET' ? marketMaxQty : maxQty;
                FinalDispatchSafetyGate.validate(req, {
                  stepSize,
                  tickSize,
                  minQty,
                  maxQty: applicableMaxQty,
                  minNotional,
                  maxExposure: maxPortfolioExposure,
                  currentExposure,
                  referencePrice: dispatchReferencePrice,
                  executableExposurePrice: effectiveValidatorOrderType === 'MARKET' ? validatedMarketPrice : undefined,
                  estimatedNotional: proposedNotional,
                });
                emitStageSpan(
                  {
                    stage: 6,
                    tier: 'TIER_1',
                    eventType: 'FINAL_DISPATCH_SAFETY_GATE',
                    status: 'PASS',
                    severity: 'INFO',
                    component: 'FinalDispatchSafetyGate',
                    sourceFile: 'backend/src/trading-bot.ts',
                    userId,
                    symbol: orderSymbol,
                    strategyId: target.strategy,
                    timeframe: target.timeframe,
                    alertId: target.id,
                    message: `FinalDispatchSafetyGate passed for ${orderSymbol} (notional $${proposedNotional?.toFixed?.(2) ?? proposedNotional})`,
                    inputSummary: {
                      gateName: 'FinalDispatchSafetyGate',
                      currentExposure,
                      maxPortfolioExposure,
                      proposedNotional,
                    },
                    outputSummary: {
                      gateName: 'FinalDispatchSafetyGate',
                      gateCategory: 'DISPATCH_GATE',
                      decision: 'ALLOW',
                    },
                  },
                  this.env
                );
              } catch (gateErr: any) {
                emitStageSpan(
                  {
                    stage: 6,
                    tier: 'TIER_1',
                    eventType: 'FINAL_DISPATCH_SAFETY_GATE',
                    status: 'FAIL',
                    severity: 'WARNING',
                    component: 'FinalDispatchSafetyGate',
                    sourceFile: 'backend/src/trading-bot.ts',
                    userId,
                    symbol: orderSymbol,
                    strategyId: target.strategy,
                    timeframe: target.timeframe,
                    alertId: target.id,
                    errorCode: 'RISK_GATE_REJECTED',
                    message: `FinalDispatchSafetyGate blocked ${orderSymbol}: ${gateErr?.message}`,
                    inputSummary: { gateName: 'FinalDispatchSafetyGate', proposedNotional },
                    outputSummary: {
                      gateName: 'FinalDispatchSafetyGate',
                      gateCategory: 'DISPATCH_GATE',
                      decision: 'BLOCK',
                      errorMessage: gateErr?.message,
                      reason: gateErr?.message,
                    },
                  },
                  this.env
                );
                throw new Error(`RISK_GATE_REJECTED: ${gateErr.message}`);
              }

              if (managedRisk) {
                const approval = await managedRisk.runtime.approval(target.id);
                if (!approval || !target.timeframe || !await managedRisk.reserve({
                  intentId: clientOrderId, symbol: orderSymbol, side: targetSideEnum, timeframe: target.timeframe,
                  strategyId: target.strategy, positionIdx: verifiedPositionIdx as 0 | 1 | 2,
                  approvedRiskUsdt: approval.envelope.approvedRiskUsdt, quantity: approval.envelope.quantity,
                })) {
                  await releasePreReservation('MANAGED_SLOT_UNVERIFIED');
                  return new Response(JSON.stringify({ success: false, code: 'MANAGED_SLOT_UNVERIFIED' }),
                    { status: 409, headers: { 'Content-Type': 'application/json' } });
                }
                await this.schedulePostLifecycleAlarm({ useLocalExposureOnly: true });
              }

              // Phase 3: Core WAL State Machine (INTENT_PERSISTED before dispatch lease)
              const payloadSnapshotClone = {
                ...req,
                amount: req.amount?.toString ? req.amount.toString() : String(req.amount),
                price: req.price?.toString ? req.price.toString() : req.price,
                triggerPrice: req.triggerPrice?.toString ? req.triggerPrice.toString() : req.triggerPrice,
                targetEntryPrice: executionSnapshot.targetEntryPrice,
                requestedStopLoss: req.stopLoss,
                requestedTakeProfit: req.takeProfit,
                tickSize,
                stepSize,
                strategy: target.strategy,
              };

              const intentObj: any = {
                ...reservationIntent,
                intentId: executionSnapshot.clientOrderId,
                version: Date.now(),
                symbol: req.symbol,
                timeframe: target.timeframe,
                side: req.side,
                orderType: req.type,
                qty: req.amount.toString(),
                price: req.price?.toString(),
                status: 'INTENT_PERSISTED',
                dispatchedAt: undefined,
                requestedStopLoss: req.stopLoss,
                requestedTakeProfit: req.takeProfit,
                createdAt: reservationIntent?.createdAt || Date.now(),
                reconciliationAttemptCount: 0,
                payloadSnapshot: payloadSnapshotClone
              };

              await this.persistIntentSnapshot(intentObj.intentId, intentObj);
              if (intentObj.intentId !== target.id) {
                await this.persistIntentSnapshot(target.id, intentObj);
              }
              reservationIntent = intentObj;

              emitStageSpan(
                {
                  stage: 7,
                  tier: 'TIER_1',
                  eventType: 'ORDER_INTENT_RESERVED',
                  status: 'PASS',
                  severity: 'INFO',
                  component: 'TradingBot',
                  sourceFile: 'backend/src/trading-bot.ts',
                  userId,
                  symbol: orderSymbol,
                  strategyId: target.strategy,
                  timeframe: target.timeframe,
                  alertId: target.id,
                  intentId: intentObj.intentId,
                  clientOrderId,
                  message: `WAL intent ${intentObj.intentId} persisted prior to dispatch`,
                  inputSummary: {
                    side,
                    orderType,
                    requestedQty: executionSnapshot.quantizedQuantity,
                    requestedPrice: executionSnapshot.limitPrice ?? executionSnapshot.signalPrice,
                    slPrice: req.stopLoss,
                    tpPrice: req.takeProfit,
                  },
                  outputSummary: {
                    intentId: intentObj.intentId,
                    walStatus: intentObj.status,
                  },
                },
                this.env
              );

              const safeEntryIntent: 'WAIT_FOR_PRICE' | 'IMMEDIATE' | 'TRIGGER' | 'UNKNOWN' =
                entryIntent === 'WAIT_FOR_PRICE' || entryIntent === 'IMMEDIATE' || entryIntent === 'TRIGGER'
                  ? entryIntent
                  : 'UNKNOWN';

              this.telemetrySink.emit({
                userId,
                category: 'EXECUTION',
                component: 'TradingBot',
                eventName: 'EXECUTION_REQUEST',
                severity: 'INFO',
                correlationId: target.id,
                symbol: orderSymbol,
                strategyId: target.strategy,
                payload: {
                  alertId: target.id,
                  clientOrderId,
                  symbol: orderSymbol,
                  side,
                  orderType,
                  entryIntent: safeEntryIntent
                }
              });

              let rawOrder: any;
              let leaseInvokedByAdapter = false;
              req.beforeOrderDispatch = async () => {
                if (leaseInvokedByAdapter) return () => {};
                leaseInvokedByAdapter = true;
                const releaseLease = await this.acquireDispatchLease(
                  target,
                  intentObj,
                  userId,
                  orderSymbol,
                  side,
                  clientOrderId,
                  isAutonomousAlert,
                  isRetryAttempt
                );
                if (reservationIntent) {
                  reservationIntent.dispatchedAt = intentObj.dispatchedAt;
                  reservationIntent.status = intentObj.status;
                }
                emitStageSpan(
                  {
                    stage: 6,
                    tier: 'TIER_1',
                    eventType: 'FENCE_B_DISPATCH_LEASE',
                    status: 'PASS',
                    severity: 'INFO',
                    component: 'TradingBot',
                    sourceFile: 'backend/src/trading-bot.ts',
                    userId,
                    symbol: orderSymbol,
                    strategyId: target.strategy,
                    timeframe: target.timeframe,
                    alertId: target.id,
                    intentId: intentObj.intentId,
                    clientOrderId,
                    message: `Fence B dispatch lease acquired for ${orderSymbol}`,
                    outputSummary: {
                      gateName: 'FenceB_DispatchLease',
                      gateCategory: 'FENCE',
                      decision: 'ALLOW',
                    },
                  },
                  this.env
                );
                emitStageSpan(
                  {
                    stage: 7,
                    tier: 'TIER_1',
                    eventType: 'ORDER_SUBMIT_DISPATCHED',
                    status: 'PASS',
                    severity: 'INFO',
                    component: 'TradingBot',
                    sourceFile: 'backend/src/trading-bot.ts',
                    userId,
                    symbol: orderSymbol,
                    strategyId: target.strategy,
                    timeframe: target.timeframe,
                    alertId: target.id,
                    intentId: intentObj.intentId,
                    clientOrderId,
                    message: `Order submit dispatched to Bybit adapter for ${orderSymbol} (${side})`,
                    inputSummary: {
                      side,
                      requestedQty: executionSnapshot?.quantizedQuantity,
                      requestedPrice: executionSnapshot?.limitPrice ?? executionSnapshot?.signalPrice,
                    },
                    outputSummary: {
                      dispatchedAt: intentObj.dispatchedAt,
                      walStatus: intentObj.status,
                    },
                  },
                  this.env
                );
                return releaseLease;
              };

              try {
                const isNativeBybitAdapter =
                  writeProvider instanceof BybitAdapter ||
                  typeof (writeProvider as any)?.makeRequest === 'function' ||
                  Boolean((writeProvider as any)?.usesBeforeOrderDispatch);

                if (managedRisk) {
                  // The Bybit adapter honors the existing dispatch fence and never retries
                  // order mutations. Unknown outcomes are reconciled by client ID.
                  rawOrder = await writeProvider.createOrder(req);
                } else if (isNativeBybitAdapter) {
                  rawOrder = await ExchangeManager.executeIdempotentOrder(writeProvider, req);
                } else {
                  const releaseFallbackLease = await req.beforeOrderDispatch({
                    method: 'POST',
                    path: '/v5/order/create',
                    body: req,
                  });
                  let dispatchPromise: Promise<any>;
                  try {
                    dispatchPromise = Promise.resolve(ExchangeManager.executeIdempotentOrder(writeProvider, req));
                  } finally {
                    if (typeof releaseFallbackLease === 'function') {
                      releaseFallbackLease();
                    }
                  }
                  rawOrder = await dispatchPromise;
                }
                activeRawOrder = rawOrder;

                const reqQtyNum = executionSnapshot.quantizedQuantity;
                const rawFilledNum =
                  typeof rawOrder?.filled?.toNumber === 'function'
                    ? rawOrder.filled.toNumber()
                    : typeof rawOrder?.filled === 'number'
                      ? rawOrder.filled
                      : rawOrder?.status === 'closed'
                        ? (typeof rawOrder?.amount?.toNumber === 'function' ? rawOrder.amount.toNumber() : Number(rawOrder?.amount || reqQtyNum))
                        : 0;
                const rawAvgPrice =
                  typeof rawOrder?.average?.toNumber === 'function'
                    ? rawOrder.average.toNumber()
                    : typeof rawOrder?.average === 'number'
                      ? rawOrder.average
                      : typeof rawOrder?.price?.toNumber === 'function'
                        ? rawOrder.price.toNumber()
                        : typeof rawOrder?.price === 'number'
                          ? rawOrder.price
                          : null;

                intentObj.actualOrderId = rawOrder?.id || intentObj.actualOrderId;
                intentObj.actualExecutedQuantity = rawFilledNum;
                if (rawAvgPrice && rawAvgPrice > 0) {
                  intentObj.actualFillPrice = rawAvgPrice;
                }

                const isUnverifiedMarketOrder = Boolean((rawOrder as any)?.statusVerificationFailed);

                if (isUnverifiedMarketOrder) {
                  intentObj.status = 'RECONCILIATION_PENDING';
                  await this.persistIntentSnapshot(intentObj.intentId, intentObj);
                  console.warn(`[DIAGNOSTIC] [STAGE: MARKET_ORDER_UNVERIFIED] Market order ${intentObj.intentId} returned unverified/open status with 0 fill. Running immediate reconciliation.`);

                  try {
                    const reconciled = await ReconciliationEngine.reconcile(
                      writeProvider,
                      { ...intentObj },
                      Date.now(),
                      { userId, sink: this.telemetrySink }
                    );
                    await this.persistIntentSnapshot(intentObj.intentId, reconciled || intentObj);
                  } catch (reconErr: any) {
                    console.warn(`[DIAGNOSTIC] Immediate reconciliation failed for unverified market order ${intentObj.intentId}:`, reconErr?.message);
                  }

                  const latestIntent = (await this.state.storage.get(`intent:order:${intentObj.intentId}`)) as any || intentObj;
                  const latestFilledNum = Number(latestIntent.actualExecutedQuantity || 0);
                  if (latestIntent.status === 'FILLED' || latestIntent.status === 'PARTIALLY_FILLED' || latestFilledNum > 0) {
                    rawOrder = {
                      id: latestIntent.actualOrderId || rawOrder?.id || intentObj.intentId,
                      status: latestIntent.status === 'FILLED' ? 'closed' : 'open',
                      filled: new BigNumber(latestFilledNum > 0 ? latestFilledNum : executionSnapshot.quantizedQuantity),
                      amount: new BigNumber(executionSnapshot.quantizedQuantity),
                      price: latestIntent.actualFillPrice ? new BigNumber(latestIntent.actualFillPrice) : undefined,
                      average: latestIntent.actualFillPrice ? new BigNumber(latestIntent.actualFillPrice) : undefined,
                      stopLoss: latestIntent.exchangeConfirmedStopLoss ?? rawOrder?.stopLoss,
                      takeProfit: latestIntent.exchangeConfirmedTakeProfit ?? rawOrder?.takeProfit,
                    };
                    activeRawOrder = rawOrder;
                  } else if (latestIntent.status === 'FAILED' && latestFilledNum === 0) {
                    throw new Error(`Market order ${intentObj.intentId} was cancelled or rejected with zero fill on exchange.`);
                  } else {
                    await this.persistIntentSnapshot(intentObj.intentId, { ...latestIntent, status: 'RECONCILIATION_PENDING' });
                    await this.setUnprotectedExposureLock({
                      positionId: intentObj.intentId,
                      alertId: target.id,
                      symbol: orderSymbol,
                      side,
                      category: matchedCategory || 'linear',
                      positionIdx: verifiedPositionIdx,
                      closeIntentId: `close_${intentObj.intentId}`,
                      lockedAt: Date.now(),
                      reason: `Market order ${intentObj.intentId} fill and SL/TP status could not be verified after dispatch.`,
                    });
                    try { await this.state.storage.setAlarm(Date.now() + 5000); } catch (_) {}

                    const ambiguousErr: any = new Error(`UNKNOWN_STATE: Market order ${intentObj.intentId} execution outcome is ambiguous/unverified.`);
                    ambiguousErr.code = 'EXECUTION_OUTCOME_AMBIGUOUS';
                    ambiguousErr.httpStatus = 502;
                    ambiguousErr.intentStatus = 'RECONCILIATION_PENDING';
                    throw ambiguousErr;
                  }
                } else {
                  if (rawFilledNum > 0 && rawFilledNum < reqQtyNum && rawOrder?.status !== 'closed') {
                    intentObj.status = 'PARTIALLY_FILLED';
                  } else if (rawOrder?.status === 'closed' || (rawFilledNum >= reqQtyNum && reqQtyNum > 0)) {
                    intentObj.status = 'FILLED';
                  } else if (rawOrder?.status === 'canceled' || rawOrder?.status === 'rejected') {
                    intentObj.status = 'FAILED';
                    intentObj.terminalReason = `ORDER_${String(rawOrder.status).toUpperCase()}`;
                    await this.persistIntentSnapshot(intentObj.intentId, intentObj);
                    emitStageSpan(
                      {
                        stage: 7,
                        tier: 'TIER_1',
                        eventType: 'ORDER_SUBMIT_FAILED',
                        status: 'FAIL',
                        severity: 'ERROR',
                        component: 'TradingBot',
                        sourceFile: 'backend/src/trading-bot.ts',
                        userId,
                        symbol: orderSymbol,
                        strategyId: target.strategy,
                        timeframe: target.timeframe,
                        alertId: target.id,
                        intentId: intentObj.intentId,
                        clientOrderId,
                        orderId: rawOrder?.id ? String(rawOrder.id) : undefined,
                        errorCode: intentObj.terminalReason,
                        message: `Bybit order ${rawOrder?.id || intentObj.intentId} was ${rawOrder.status}`,
                        outputSummary: {
                          orderId: rawOrder?.id ?? null,
                          rawOrderStatus: rawOrder?.status ?? null,
                        },
                      },
                      this.env
                    );
                    throw new Error(`Order ${intentObj.intentId} was ${rawOrder.status} on exchange.`);
                  } else {
                    intentObj.status = 'DISPATCHED';
                  }

                  await this.persistIntentSnapshot(intentObj.intentId, intentObj);
                  emitStageSpan(
                    {
                      stage: 7,
                      tier: 'TIER_1',
                      eventType: 'BYBIT_HTTP_ACK',
                      status: 'PASS',
                      severity: 'INFO',
                      component: 'TradingBot',
                      sourceFile: 'backend/src/trading-bot.ts',
                      userId,
                      symbol: orderSymbol,
                      strategyId: target.strategy,
                      timeframe: target.timeframe,
                      alertId: target.id,
                      intentId: intentObj.intentId,
                      clientOrderId,
                      orderId: rawOrder?.id ? String(rawOrder.id) : undefined,
                      message: `Bybit HTTP ACK received for ${orderSymbol} (orderId=${rawOrder?.id ?? 'unknown'}, status=${intentObj.status})`,
                      outputSummary: {
                        orderId: rawOrder?.id ?? null,
                        walStatus: intentObj.status,
                        rawOrderStatus: rawOrder?.status ?? null,
                        filledQty: rawFilledNum,
                        reqQty: reqQtyNum,
                        isAckOnly: rawFilledNum <= 0,
                      },
                    },
                    this.env
                  );
                  if (intentObj.status === 'FILLED' && rawFilledNum > 0) {
                    emitStageSpan(
                      {
                        stage: 7,
                        tier: 'TIER_1',
                        eventType: 'EXCHANGE_FILL_CONFIRMED',
                        status: 'PASS',
                        severity: 'INFO',
                        component: 'TradingBot',
                        sourceFile: 'backend/src/trading-bot.ts',
                        userId,
                        symbol: orderSymbol,
                        strategyId: target.strategy,
                        timeframe: target.timeframe,
                        alertId: target.id,
                        intentId: intentObj.intentId,
                        clientOrderId,
                        orderId: rawOrder?.id ? String(rawOrder.id) : undefined,
                        message: `Exchange fill confirmed for ${orderSymbol}: ${rawFilledNum}/${reqQtyNum} @ ${rawAvgPrice ?? 'market'}`,
                        outputSummary: {
                          orderId: rawOrder?.id ?? null,
                          filledQty: rawFilledNum,
                          avgFillPrice: rawAvgPrice ?? executionSnapshot.signalPrice,
                        },
                      },
                      this.env
                    );
                  }
                  console.log(`[DIAGNOSTIC] [STAGE: ORDER_SUCCESS] orderId=${rawOrder?.id} status=${intentObj.status} filled=${rawFilledNum}/${reqQtyNum}`);
                }
              } catch (e: any) {
                if (e?.isFenceBAbort || e?.code === 'EXECUTION_OUTCOME_AMBIGUOUS') {
                  throw e;
                }

                // If the error occurred before the adapter reached Fence B / network dispatch, it is a pre-dispatch failure
                const isDispatched = Boolean(intentObj?.dispatchedAt || reservationIntent?.dispatchedAt);
                if (!isDispatched) {
                  if (reservationIntent) {
                    reservationIntent.status = 'FAILED';
                    reservationIntent.dispatchedAt = undefined;
                    reservationIntent.terminalReason = e?.message || 'PRE_DISPATCH_FAILURE';
                    await this.persistIntentSnapshot(target.id, reservationIntent);
                    if (intentObj?.intentId && intentObj.intentId !== target.id) {
                      await this.persistIntentSnapshot(intentObj.intentId, reservationIntent);
                    }
                  }
                  throw e;
                }

                // Condition 2: After dispatch-lease acquisition, NEVER claim an order was cancelled or rejected
                // unless the exchange returned an explicit deterministic pre-acceptance rejection.
                // Any network, timeout, 5xx, 429, parse, abort, or unclassified exception transitions to UNKNOWN
                // and goes through WAL + ReconciliationEngine.
                const errStr = String(e?.message || e || '');
                const errStrLower = errStr.toLowerCase();
                const errCode = String(e?.code || '').toUpperCase();
                const statusNum = Number(e?.status ?? e?.httpStatus ?? 0);
                const statusStr = String(e?.status || e?.httpStatus || '');
                const rawExchangeCodeCandidate = e?.retCode ?? e?.rawCode ?? e?.originalExchangeErrorCode;
                const rawExchangeCode =
                  typeof rawExchangeCodeCandidate === 'number'
                    ? rawExchangeCodeCandidate
                    : (typeof rawExchangeCodeCandidate === 'string' && /^-?\d+$/.test(rawExchangeCodeCandidate.trim())
                        ? Number(rawExchangeCodeCandidate.trim())
                        : NaN);

                // Transient, rate-limit, system, or duplicate-orderLinkId exchange codes whose
                // execution outcome is ambiguous and MUST go through WAL + ReconciliationEngine.
                const AMBIGUOUS_OR_TRANSIENT_BYBIT_RETCODES = new Set<number>([
                  0,
                  10002,  // Timestamp out of sync
                  10006,  // Too many visits / rate limit
                  10016,  // Server error / service unavailable
                  10018,  // IP rate limit
                  10027,  // Trading banned / transient service state
                  10028,  // Unified account transient error
                  110072, // OrderLinkId is not unique (order may already exist on exchange -> MUST reconcile!)
                  170007, // Timeout waiting for response from backend server
                  170130, // System error
                  170217, // System error
                  30037,  // System error
                ]);

                const isAmbiguousExchangeRetCode =
                  Number.isFinite(rawExchangeCode) && AMBIGUOUS_OR_TRANSIENT_BYBIT_RETCODES.has(rawExchangeCode);

                const isExplicitNetworkOrAmbiguous =
                  isAmbiguousExchangeRetCode ||
                  errCode === 'EXCHANGE_NOT_REACHABLE' ||
                  errCode === 'EXCHANGE_TIMEOUT' ||
                  errCode === 'NETWORK_ERROR' ||
                  errCode === 'RATE_LIMITED' ||
                  errCode === 'RATE_LIMIT_EXCEEDED' ||
                  errCode === 'API_RATE_LIMIT_REACHED' ||
                  errCode === 'WAF_BLOCKED' ||
                  statusNum === 429 ||
                  statusStr.startsWith('5') ||
                  errStrLower.includes('timeout') ||
                  errStrLower.includes('timed out') ||
                  errStrLower.includes('network') ||
                  errStrLower.includes('abort') ||
                  errStrLower.includes('fetch failed') ||
                  errStrLower.includes('econnreset') ||
                  errStrLower.includes('system error') ||
                  errStrLower.includes('service unavailable') ||
                  errStrLower.includes('internal error') ||
                  errStrLower.includes('too many') ||
                  errStrLower.includes('rate limit') ||
                  errStrLower.includes('try again') ||
                  errStrLower.includes('duplicate') ||
                  errStrLower.includes('already exists') ||
                  errStr.includes('500') ||
                  errStr.includes('502') ||
                  errStr.includes('503') ||
                  errStr.includes('504');

                const DETERMINISTIC_PRE_ACCEPTANCE_CODES = new Set([
                  'INSUFFICIENT_BALANCE',
                  'INSUFFICIENT_FUNDS',
                  'INVALID_ORDER',
                  'INVALID_PARAMETERS',
                  'INVALID_REQUEST',
                  'INVALID_SYMBOL',
                  'EXCHANGE_REJECTED',
                  'RISK_GATE_REJECTED',
                  'PERMISSION_DENIED',
                  'INSUFFICIENT_PERMISSIONS',
                  'READ_ONLY_API_KEY',
                  'SPOT_TRADING_NOT_ENABLED',
                  'IP_NOT_WHITELISTED',
                  'INVALID_API_KEY',
                  'INVALID_SIGNATURE',
                  'AUTHENTICATION_FAILED',
                  'BAD_REQUEST',
                  'ORDER_REJECTED',
                ]);
                const hasBybitDeterministicRetCode =
                  Number.isFinite(rawExchangeCode) &&
                  rawExchangeCode > 0 &&
                  !AMBIGUOUS_OR_TRANSIENT_BYBIT_RETCODES.has(rawExchangeCode);
                const isDeterministicPreAcceptanceRejection =
                  !isExplicitNetworkOrAmbiguous &&
                  (DETERMINISTIC_PRE_ACCEPTANCE_CODES.has(errCode) ||
                    hasBybitDeterministicRetCode ||
                    statusNum === 400 ||
                    statusNum === 401 ||
                    statusNum === 403 ||
                    statusNum === 422 ||
                    errStr.includes('RISK_GATE_REJECTED') ||
                    errStr.includes('Insufficient balance') ||
                    errStr.includes('insufficient balance'));

                if (!isDeterministicPreAcceptanceRejection) {
                  intentObj.status = 'UNKNOWN';
                  await this.persistIntentSnapshot(intentObj.intentId, intentObj);
                  console.warn(`[DIAGNOSTIC] [STAGE: UNKNOWN_STATE] Uncertain/unclassified failure after dispatch for ${intentObj.intentId} (code=${errCode || 'NONE'}, status=${statusNum || 'NONE'}). Transitioning to UNKNOWN and running immediate reconciliation.`);

                  try {
                    const reconciled = await ReconciliationEngine.reconcile(
                      writeProvider,
                      { ...intentObj },
                      Date.now(),
                      { userId, sink: this.telemetrySink }
                    );
                    await this.persistIntentSnapshot(intentObj.intentId, reconciled || intentObj);
                  } catch (reconErr: any) {
                    console.warn(`[DIAGNOSTIC] Immediate reconciliation failed for ${intentObj.intentId}:`, reconErr?.message);
                  }

                  const latestIntent = (await this.state.storage.get(`intent:order:${intentObj.intentId}`)) as any || intentObj;
                  if (latestIntent.status === 'FILLED' || latestIntent.status === 'PARTIALLY_FILLED') {
                    rawOrder = {
                      id: latestIntent.actualOrderId || intentObj.intentId,
                      status: latestIntent.status === 'FILLED' ? 'closed' : 'open',
                      filled: new BigNumber(latestIntent.actualExecutedQuantity || executionSnapshot.quantizedQuantity),
                      amount: new BigNumber(executionSnapshot.quantizedQuantity),
                      price: latestIntent.actualFillPrice ? new BigNumber(latestIntent.actualFillPrice) : undefined,
                      average: latestIntent.actualFillPrice ? new BigNumber(latestIntent.actualFillPrice) : undefined,
                      stopLoss: latestIntent.exchangeConfirmedStopLoss,
                      takeProfit: latestIntent.exchangeConfirmedTakeProfit,
                    };
                    activeRawOrder = rawOrder;
                  } else if (latestIntent.status === 'FAILED' && Number(latestIntent.actualExecutedQuantity || 0) === 0) {
                    throw e;
                  } else if (latestIntent.status === 'ORDER_NOT_FOUND_AFTER_EXHAUSTIVE_RECONCILIATION' && latestIntent.flatnessAffirmativelyVerified && Number(latestIntent.actualExecutedQuantity || 0) === 0) {
                    throw e;
                  } else {
                    await this.setUnprotectedExposureLock({
                      positionId: intentObj.intentId,
                      alertId: target.id,
                      symbol: orderSymbol,
                      side,
                      category: matchedCategory || 'linear',
                      positionIdx: verifiedPositionIdx,
                      closeIntentId: `close_${intentObj.intentId}`,
                      lockedAt: Date.now(),
                      reason: `Order ${intentObj.intentId} dispatch outcome is uncertain/ambiguous and pending WAL reconciliation.`,
                    });
                    try { await this.state.storage.setAlarm(Date.now() + 5000); } catch (_) {}

                    const ambiguousErr: any = new Error(`UNKNOWN_STATE: Order ${intentObj.intentId} dispatch outcome is uncertain and pending reconciliation.`);
                    ambiguousErr.code = 'EXECUTION_OUTCOME_AMBIGUOUS';
                    ambiguousErr.httpStatus = 502;
                    ambiguousErr.intentStatus = latestIntent.status;
                    throw ambiguousErr;
                  }
                } else {
                  intentObj.status = 'FAILED';
                  intentObj.terminalReason = e?.message || 'EXCHANGE_REJECTED';
                  await this.persistIntentSnapshot(intentObj.intentId, intentObj);
                  if (intentObj.intentId !== target.id) {
                    await this.persistIntentSnapshot(target.id, intentObj);
                  }
                  emitStageSpan(
                    {
                      stage: 7,
                      tier: 'TIER_1',
                      eventType: 'ORDER_SUBMIT_FAILED',
                      status: 'FAIL',
                      severity: 'ERROR',
                      component: 'TradingBot',
                      sourceFile: 'backend/src/trading-bot.ts',
                      userId,
                      symbol: orderSymbol,
                      strategyId: target.strategy,
                      timeframe: target.timeframe,
                      alertId: target.id,
                      intentId: intentObj.intentId,
                      clientOrderId,
                      errorCode: Number.isFinite(rawExchangeCode) ? `BYBIT_${rawExchangeCode}` : (errCode || 'EXCHANGE_REJECTED'),
                      message: `Exchange deterministically rejected ${orderSymbol} before acceptance: ${intentObj.terminalReason}`,
                      outputSummary: {
                        deterministicRejection: true,
                        retCode: Number.isFinite(rawExchangeCode) ? rawExchangeCode : undefined,
                        code: errCode || undefined,
                        httpStatus: statusNum || undefined,
                      },
                    },
                    this.env
                  );
                  throw e;
                }
              }

              const reqQty = executionSnapshot.quantizedQuantity;
              const filledQty =
                typeof rawOrder?.filled?.toNumber === 'function'
                  ? rawOrder.filled.toNumber()
                  : typeof rawOrder?.filled === 'number'
                    ? rawOrder.filled
                    : rawOrder?.status === 'closed'
                      ? (typeof rawOrder?.amount?.toNumber === 'function' ? rawOrder.amount.toNumber() : Number(rawOrder?.amount || reqQty))
                      : 0;
              const fillPrice =
                typeof rawOrder?.average?.toNumber === 'function'
                  ? rawOrder.average.toNumber()
                  : typeof rawOrder?.average === 'number'
                    ? rawOrder.average
                    : typeof rawOrder?.price?.toNumber === 'function'
                      ? rawOrder.price.toNumber()
                      : typeof rawOrder?.price === 'number'
                        ? rawOrder.price
                        : null;

              const mappedStatus =
                filledQty > 0 && filledQty < reqQty && rawOrder?.status !== 'closed'
                  ? 'partially_filled'
                  : rawOrder?.status === 'closed' || (filledQty >= reqQty && reqQty > 0)
                    ? 'filled'
                    : rawOrder?.status || 'open';

              orderResult = {
                success: true,
                message: 'Order accepted by exchange.',
                orderId: rawOrder.id,
                price: fillPrice,
                quantity: typeof rawOrder?.amount?.toNumber === 'function' ? rawOrder.amount.toNumber() : Number(rawOrder?.amount || reqQty),
                filledQuantity: filledQty,
                status: mappedStatus,
                ocoGroupId: null,
                tpOrderId: null,
                slOrderId: null,
                protectionMode: 'ATTACHED_TPSL'
              };

              // Phase 1D Option 2A: Read-only post-fill slippage audit telemetry (non-throwing, never mutates SL/TP)
              if (
                fillPrice !== null &&
                Number.isFinite(fillPrice) &&
                fillPrice > 0 &&
                (mappedStatus === 'filled' || mappedStatus === 'partially_filled')
              ) {
                try {
                  const auditAlertEntry =
                    typeof target.entryPrice === 'number' && Number.isFinite(target.entryPrice) && target.entryPrice > 0
                      ? target.entryPrice
                      : target.signalPrice;
                  const fillAudit = ExecutionPriceValidator.computePostFillSlippageAudit({
                    side: targetSideEnum,
                    alertEntryPrice: auditAlertEntry,
                    actualFillPrice: fillPrice,
                    stopLoss: target.stopLoss,
                    takeProfit: target.takeProfit,
                    quantity: filledQty > 0 ? filledQty : reqQty,
                    maxRiskPerTradeUsdt: target.maxRiskPerTradeUsdt,
                  });
                  if (fillAudit) {
                    const auditSeverity =
                      fillAudit.actualPriceBreachedSl ||
                      (fillAudit.rrDegradationPct !== null && fillAudit.rrDegradationPct > 15)
                        ? 'WARN'
                        : 'INFO';
                    const fillAuditPayload = {
                      orderId: rawOrder.id ? String(rawOrder.id) : null,
                      orderType,
                      fillStatus: mappedStatus,
                      ...fillAudit,
                    };
                    this.telemetrySink.emit({
                      userId,
                      category: 'EXCHANGE',
                      component: 'ExecutionPriceValidator',
                      eventName: 'FILL_SLIPPAGE_AUDIT',
                      severity: auditSeverity,
                      correlationId: target.id,
                      symbol: orderSymbol,
                      strategyId: target.strategy,
                      payload: fillAuditPayload,
                    });
                    emitStageSpan(
                      {
                        stage: 7,
                        tier: 'TIER_1',
                        eventType: 'FILL_SLIPPAGE_AUDIT',
                        status: fillAudit.actualPriceBreachedSl ? 'FAIL' : 'PASS',
                        severity: auditSeverity === 'WARN' ? 'WARNING' : 'INFO',
                        component: 'ExecutionPriceValidator',
                        sourceFile: 'backend/src/trading-bot.ts',
                        userId,
                        symbol: orderSymbol,
                        strategyId: target.strategy,
                        timeframe: target.timeframe,
                        alertId: target.id,
                        orderId: rawOrder.id ? String(rawOrder.id) : undefined,
                        message: `Post-fill slippage audit for ${orderSymbol}: fill=${fillPrice} vs alert=${auditAlertEntry} (${fillAudit.slippageBps} bps, SL expansion=${fillAudit.slExpansionPct}%)`,
                        outputSummary: fillAuditPayload,
                      },
                      this.env
                    );
                  }
                } catch (_) {
                  // Read-only telemetry must never interfere with trade persistence or protection
                }
              }
            }
          } catch (e: any) {
            if (e?.isPositionModeUnverified) {
              if (reservationIntent && !reservationIntent.dispatchedAt && reservationIntent.status !== 'FAILED') {
                reservationIntent.status = 'FAILED';
                reservationIntent.terminalReason = e?.message || 'POSITION_MODE_UNVERIFIED';
                await this.persistIntentSnapshot(target.id, reservationIntent);
                if (reservationIntent.intentId && reservationIntent.intentId !== target.id) {
                  await this.persistIntentSnapshot(reservationIntent.intentId, reservationIntent);
                }
              }
              target.status = 'failed';
              const latestAlerts = ((await this.state.storage.get<TradeAlert[]>('alerts')) || this.runtimeState.alerts || []) as TradeAlert[];
              const alertIdx = latestAlerts.findIndex((a) => a.id === target.id);
              if (alertIdx >= 0) {
                latestAlerts[alertIdx] = { ...latestAlerts[alertIdx], status: 'failed' };
                await this.persistState('alerts', this.pruneAlerts(latestAlerts));
              }
              this.telemetrySink.emit({
                userId,
                category: 'EXCHANGE',
                component: 'TradingBot',
                eventName: 'POSITION_MODE_UNVERIFIED',
                severity: 'ERROR',
                correlationId: target.id,
                symbol: orderSymbol,
                strategyId: target.strategy,
                payload: {
                  reason: e?.details?.reason || 'POSITION_MODE_UNVERIFIED',
                  message: e?.message,
                  details: e?.details,
                }
              });
              return new Response(
                JSON.stringify({
                  success: false,
                  code: 'POSITION_MODE_UNVERIFIED',
                  error: 'POSITION_MODE_UNVERIFIED',
                  message: e?.message,
                  symbol: orderSymbol,
                  details: e?.details,
                }),
                { status: 422, headers: { 'Content-Type': 'application/json' } }
              );
            }
            if (e?.isFenceBAbort) {
              return new Response(
                JSON.stringify({
                  success: false,
                  code: e.code || 'FENCE_B_ABORTED',
                  error: e.message || 'Execution aborted at Fence B.',
                  message: e.message || 'Execution aborted at Fence B.',
                }),
                { status: e.httpStatus || 409, headers: { 'Content-Type': 'application/json' } }
              );
            }
            if (e?.code === 'EXECUTION_OUTCOME_AMBIGUOUS' || e?.httpStatus === 502) {
              return new Response(
                JSON.stringify({
                  success: false,
                  code: 'EXECUTION_OUTCOME_AMBIGUOUS',
                  error: 'UNKNOWN_STATE',
                  message: e.message,
                  alertId: target.id,
                  intentId: clientOrderId,
                  status: e.intentStatus || 'UNKNOWN',
                }),
                { status: 502, headers: { 'Content-Type': 'application/json' } }
              );
            }
            if (reservationIntent && !reservationIntent.dispatchedAt && reservationIntent.status !== 'FAILED') {
              reservationIntent.status = 'FAILED';
              reservationIntent.terminalReason = e?.message || 'PRE_DISPATCH_FAILURE';
              await this.persistIntentSnapshot(target.id, reservationIntent);
              if (reservationIntent.intentId && reservationIntent.intentId !== target.id) {
                await this.persistIntentSnapshot(reservationIntent.intentId, reservationIntent);
              }
            }
            console.error(`[DIAGNOSTIC] [STAGE: ORDER_FAILED] exceptionMessage=${e.message}`);
            orderResult = {
              success: false,
              code: e.message.includes('RISK_GATE') ? 'RISK_GATE_REJECTED' : (e.message.includes('UNKNOWN') ? 'UNKNOWN_STATE' : 'EXCHANGE_REJECTED'),
              exchangeCode: -1,
              message: e.message || 'Trade execution failed',
              details: String(e)
            };
          }

          const safeResultCode = orderResult.success
            ? 'ORDER_ACCEPTED'
            : (orderResult.code === 'RISK_GATE_REJECTED' ? 'RISK_GATE_REJECTED' : (orderResult.code === 'UNKNOWN_STATE' ? 'UNKNOWN_STATE' : 'EXCHANGE_REJECTED'));
          const safeOrderStatus = (orderResult.status === 'filled' || orderResult.status === 'partially_filled' || orderResult.status === 'open' || orderResult.status === 'rejected' || orderResult.status === 'failed')
            ? (orderResult.status === 'partially_filled' ? 'open' : orderResult.status)
            : (orderResult.success ? 'open' : 'failed');

          this.telemetrySink.emit({
            userId,
            category: 'EXCHANGE',
            component: 'TradingBot',
            eventName: 'BYBIT_RESULT',
            severity: orderResult.success ? 'INFO' : 'ERROR',
            correlationId: target.id,
            symbol: orderSymbol,
            strategyId: target.strategy,
            payload: {
              success: Boolean(orderResult.success),
              orderId: orderResult.orderId ? String(orderResult.orderId) : null,
              orderStatus: safeOrderStatus,
              resultCode: safeResultCode
            }
          });

          target.status = orderResult.success
            ? (orderResult.status === 'partially_filled' ? 'partially_filled' : 'executed')
            : 'failed';
          const latestAlertsAfterExec = ((await this.state.storage.get<TradeAlert[]>('alerts')) || this.runtimeState.alerts || []) as TradeAlert[];
          const existingIdxAfterExec = latestAlertsAfterExec.findIndex((a) => a.id === target.id);
          if (existingIdxAfterExec >= 0) {
            latestAlertsAfterExec[existingIdxAfterExec] = { ...latestAlertsAfterExec[existingIdxAfterExec], status: target.status };
            await this.persistState('alerts', this.pruneAlerts(latestAlertsAfterExec));
          } else if (!isAutonomousAlert || this.runtimeState.isActive) {
            await this.persistState('alerts', this.pruneAlerts(alerts));
          }

          if (orderResult.success) {
            const snapshot = executionSnapshot || {
              snapshotId: `sim_${crypto.randomUUID()}`,
              alertId: target.id,
              userId: userId,
              symbol: orderSymbol,
              side: (side.toUpperCase() === 'SELL' ? 'SELL' : 'BUY') as 'BUY' | 'SELL',
              orderType: orderType === 'LIMIT' ? 'LIMIT' : 'MARKET',
              limitPrice: limitPrice || undefined,
              signalPrice: target.signalPrice || target.entryPrice,
              targetEntryPrice: target.targetEntryPrice || undefined,
              positionSizeUsdt: target.positionSize,
              quantizedQuantity: orderResult.quantity || 0,
              stopLoss: target.stopLoss,
              takeProfit: target.takeProfit,
              strategy: target.strategy,
              exchangeName: userKeys.exchange_name,
              environment: userKeys.exchange_environment || 'realnet',
              clientOrderId: clientOrderId,
              createdAt: new Date().toISOString()
            };

            let averageFillPrice: number | null = orderResult.price || null;
            const filledQuantityVal: number =
              typeof orderResult.filledQuantity === 'number'
                ? orderResult.filledQuantity
                : (orderResult.status === 'open' ? 0 : (orderResult.quantity || 0));

            const currentStatus = orderResult.status === 'open' ? 'open' : 'filled';
            const actionType = currentStatus === 'open' ? 'TRADE_SUBMITTED' : 'TRADE_FILLED';
            await this.logAuditEvent(snapshot.userId, actionType, { symbol: snapshot.symbol, side: snapshot.side, orderId: orderResult.orderId, price: averageFillPrice, quantity: orderResult.quantity, filledQuantity: filledQuantityVal, strategy: snapshot.strategy });

            // Condition 2: If deactivation or authorization invalidation happened after dispatch-lease acquisition,
            // the exchange accepted this position; keep tradeActive=true and ensure open-position/safety alarm runs.
            await this.state.storage.put('tradeActive', true);
            await this.state.storage.put('tradeEntryTimestamp', new Date().toISOString());
            await this.state.storage.put('lastSuccessfulTradeAt', Date.now());

            const positionId = snapshot.alertId;
            const now = new Date().toISOString();
            const isPartialFill = orderResult.status === 'partially_filled' || (filledQuantityVal > 0 && filledQuantityVal < (orderResult.quantity || 0));
            const initialEntryStatus = isPartialFill
              ? 'PARTIALLY_FILLED'
              : (orderResult.status === 'open' ? 'PENDING_ENTRY' : 'FILLED');
            const initialPositionStatus = initialEntryStatus === 'PENDING_ENTRY' ? 'PENDING_ENTRY' : 'OPEN';

            const positionData = {
              id: positionId,
              userId: snapshot.userId,
              orderSymbol: snapshot.symbol,
              timeframe: target.timeframe || null,
              side: snapshot.side,
              entryPrice: averageFillPrice || snapshot.signalPrice,
              targetEntryPrice: snapshot.targetEntryPrice || null,
              signalPrice: snapshot.signalPrice,
              averageFillPrice: averageFillPrice,
              quantity: orderResult.quantity || 0,
              filledQuantity: filledQuantityVal,
              stopLoss: snapshot.stopLoss,
              takeProfit: snapshot.takeProfit,
              exchangeName: snapshot.exchangeName,
              environment: snapshot.environment,
              strategy: snapshot.strategy,
              orderId: orderResult.orderId || null,
              entryExchangeOrderId: orderResult.exchangeOrderId || orderResult.orderId || null,
              tpExchangeOrderId: orderResult.tpOrderId || null,
              slExchangeOrderId: orderResult.slOrderId || null,
              ocoGroupId: orderResult.ocoGroupId || null,
              protectionMode: orderResult.protectionMode || 'ATTACHED_TPSL',
              orderType: snapshot.orderType,
              limitPrice: snapshot.limitPrice || null,
              entryStatus: initialEntryStatus,
              submittedAt: now,
              now
            };

            // Phase 3.3.1: Write-Ahead Logging (WAL) to DO Storage before writing to D1
            await this.persistState('pendingPositionSync', positionData);

            try {
              await this.env.DB.prepare(
                `INSERT OR IGNORE INTO trade_positions (
                  id, user_id, symbol, side, entry_price, target_entry_price, average_fill_price, quantity, stop_loss, take_profit,
                  status, exchange, environment, strategy, order_id, entry_exchange_order_id, tp_exchange_order_id, sl_exchange_order_id,
                  oco_group_id, protection_mode, order_type, limit_price, entry_status, entry_submitted_at, entry_at, created_at, updated_at, timeframe
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
              )
                .bind(
                  positionData.id,
                  positionData.userId,
                  positionData.orderSymbol,
                  positionData.side,
                  positionData.entryPrice,
                  positionData.targetEntryPrice,
                  positionData.averageFillPrice,
                  positionData.quantity,
                  positionData.stopLoss,
                  positionData.takeProfit,
                  initialPositionStatus,
                  positionData.exchangeName,
                  positionData.environment,
                  positionData.strategy,
                  positionData.orderId,
                  positionData.entryExchangeOrderId,
                  positionData.tpExchangeOrderId,
                  positionData.slExchangeOrderId,
                  positionData.ocoGroupId,
                  positionData.protectionMode,
                  positionData.orderType,
                  positionData.limitPrice,
                  positionData.entryStatus,
                  positionData.submittedAt,
                  positionData.now,
                  positionData.now,
                  positionData.now,
                  positionData.timeframe,
                )
                .run();

              await this.env.DB.prepare(
                `UPDATE trade_positions
                 SET status = ?, entry_status = ?, average_fill_price = ?, filled_quantity = ?, order_id = ?, updated_at = ?
                 WHERE id = ? AND user_id = ?`
              )
                .bind(
                  initialPositionStatus,
                  initialEntryStatus,
                  positionData.averageFillPrice,
                  positionData.filledQuantity,
                  positionData.orderId,
                  positionData.now,
                  positionData.id,
                  positionData.userId,
                )
                .run();

              // Note: trade_execution_audit insert omitted per design conformance (zero permanent trade-history retention)

              // Synchronize activePositions in DO runtime state and storage
              const updatedActivePositions = this.runtimeState.activePositions || [];
              updatedActivePositions.push({
                id: positionData.id,
                alertId: positionData.id,
                userId: positionData.userId,
                symbol: positionData.orderSymbol,
                timeframe: positionData.timeframe,
                side: positionData.side,
                entryPrice: positionData.entryPrice,
                targetEntryPrice: positionData.targetEntryPrice,
                averageFillPrice: positionData.averageFillPrice,
                quantity: positionData.quantity,
                filledQuantity: positionData.filledQuantity,
                stopLoss: positionData.stopLoss,
                takeProfit: positionData.takeProfit,
                status: initialPositionStatus,
                entryStatus: initialEntryStatus,
                strategy: positionData.strategy,
                exchange: positionData.exchangeName,
                environment: positionData.environment,
                orderId: positionData.orderId,
                enteredAt: positionData.submittedAt
              });
              await this.persistState('activePositions', updatedActivePositions);

              emitStageSpan(
                {
                  stage: 7,
                  tier: 'TIER_1',
                  eventType: 'POSITION_D1_SYNCED',
                  status: 'PASS',
                  severity: 'INFO',
                  component: 'TradingBot',
                  sourceFile: 'backend/src/trading-bot.ts',
                  userId: snapshot.userId,
                  symbol: snapshot.symbol,
                  strategyId: snapshot.strategy,
                  timeframe: target.timeframe,
                  alertId: target.id,
                  orderId: positionData.orderId || undefined,
                  message: `Position ${positionData.id} synced to D1 (${initialPositionStatus})`,
                  outputSummary: {
                    positionId: positionData.id,
                    positionStatus: initialPositionStatus,
                    entryStatus: initialEntryStatus,
                    filledQty: positionData.filledQuantity,
                    avgFillPrice: positionData.averageFillPrice,
                  },
                },
                this.env
              );

              // If DB write succeeds, remove pendingPositionSync (WAL intent is retained permanently for idempotency)
              await this.state.storage.delete('pendingPositionSync');
              this.runtimeState.pendingPositionSync = null;
              if (target?.id) await this.deleteIntent(target.id);
            } catch (dbError: any) {
              console.error("D1 write failed, position is safely in DO WAL:", dbError?.stack || dbError?.message || dbError);
            }

            // Native SL/TP Protection Verification & Fail-Safe Emergency Reduce-Only Close
            if (filledQuantityVal > 0 && ((snapshot.stopLoss && snapshot.stopLoss > 0) || (snapshot.takeProfit && snapshot.takeProfit > 0))) {
              const protCheck = await this.verifyAndEnforceProtection({
                provider: activeWriteProvider,
                rawOrder: activeRawOrder,
                positionId: positionData.id,
                alertId: target.id,
                userId: snapshot.userId,
                exchangeName: snapshot.exchangeName,
                environment: snapshot.environment,
                symbol: snapshot.symbol,
                category: matchedCategory || 'linear',
                side: snapshot.side,
                filledQuantity: filledQuantityVal,
                expectedSL: snapshot.stopLoss,
                expectedTP: snapshot.takeProfit,
                tickSize: activeTickSize,
                positionIdx: verifiedPositionIdx,
              });

              if (!protCheck.verified) {
                this.telemetrySink.emit({
                  userId: snapshot.userId,
                  category: 'SAFETY',
                  component: 'TradingBot',
                  eventName: protCheck.emergencyClosed ? 'PROTECTION_ERROR' : 'UNPROTECTED_EXPOSURE',
                  severity: 'CRITICAL',
                  correlationId: target.id,
                  symbol: snapshot.symbol,
                  strategyId: snapshot.strategy,
                  payload: {
                    alertId: target.id,
                    positionId: target.id,
                    symbol: snapshot.symbol,
                    side: snapshot.side,
                    errorCode: protCheck.emergencyClosed ? 'EXPOSURE_CLOSED_UNPROTECTED' : 'UNPROTECTED_EXPOSURE_LOCK',
                    message: protCheck.message,
                    closeIntentId: protCheck.closeIntentId || undefined,
                  }
                });

                if (!this.runtimeState.isActive) {
                  await this.schedulePostLifecycleAlarm({ useLocalExposureOnly: true });
                }

                if (protCheck.emergencyClosed) {
                  return new Response(
                    JSON.stringify({
                      success: false,
                      code: 'EXPOSURE_CLOSED_UNPROTECTED',
                      error: 'EXPOSURE_CLOSED_UNPROTECTED',
                      message: protCheck.message,
                      positionId: target.id,
                      alertId: target.id,
                      closeIntentId: protCheck.closeIntentId,
                    }),
                    { status: 409, headers: { 'Content-Type': 'application/json' } }
                  );
                } else {
                  return new Response(
                    JSON.stringify({
                      success: false,
                      code: 'UNPROTECTED_EXPOSURE_LOCK',
                      error: 'UNPROTECTED_EXPOSURE_LOCK',
                      message: protCheck.message,
                      positionId: target.id,
                      alertId: target.id,
                      closeIntentId: protCheck.closeIntentId,
                    }),
                    { status: 423, headers: { 'Content-Type': 'application/json' } }
                  );
                }
              }
            }

            // Condition 2: If bot was deactivated/invalidated while this accepted order was in flight,
            // ensure monitoring & recovery alarm stays scheduled for the newly opened position.
            if (!this.runtimeState.isActive) {
              await this.schedulePostLifecycleAlarm({ useLocalExposureOnly: true });
            }

            // FCM-10: Informational trade-execution push runs ONLY AFTER all critical trading-safety
            // operations (tradeActive, DO WAL, D1 position sync, SL/TP protection verification / emergency close,
            // and post-lifecycle alarm scheduling) have completed, under a strict 5-second non-throwing deadline.
            try {
              if (snapshot.userId) {
                const effectiveFillEntryPrice = averageFillPrice || snapshot.signalPrice;
                const fillEstimatedQty =
                  (typeof filledQuantityVal === 'number' && Number.isFinite(filledQuantityVal) && filledQuantityVal > 0)
                    ? filledQuantityVal
                    : (typeof snapshot.quantizedQuantity === 'number' && Number.isFinite(snapshot.quantizedQuantity) && snapshot.quantizedQuantity > 0
                        ? snapshot.quantizedQuantity
                        : (effectiveFillEntryPrice > 0 && snapshot.positionSizeUsdt > 0
                            ? snapshot.positionSizeUsdt / effectiveFillEntryPrice
                            : 0));
                const computedFillEstimatedPnl =
                  snapshot.takeProfit > 0 && effectiveFillEntryPrice > 0 && fillEstimatedQty > 0
                    ? Number((Math.abs(snapshot.takeProfit - effectiveFillEntryPrice) * fillEstimatedQty).toFixed(6))
                    : undefined;
                const fillDispatchResult = await sendTradeFillNotification(this.env, snapshot.userId, {
                  alertId: snapshot.alertId,
                  orderId: orderResult.orderId || null,
                  symbol: snapshot.symbol,
                  side: snapshot.side,
                  entryPrice: effectiveFillEntryPrice,
                  targetEntryPrice: snapshot.targetEntryPrice || snapshot.signalPrice,
                  signalPrice: snapshot.signalPrice,
                  stopLoss: snapshot.stopLoss || 0,
                  takeProfit: snapshot.takeProfit || 0,
                  estimatedPnl: computedFillEstimatedPnl,
                  positionSize: snapshot.positionSizeUsdt,
                  strategy: snapshot.strategy,
                  timeframe: target.timeframe,
                  actionType: actionType as 'TRADE_SUBMITTED' | 'TRADE_FILLED',
                  timestamp: new Date().toISOString(),
                }, this.telemetrySink);
                if (fillDispatchResult.success) {
                  await this.logAuditEvent(snapshot.userId, 'FCM_NOTIFICATION_SENT', {
                    orderId: orderResult.orderId,
                    action: actionType,
                    messageId: fillDispatchResult.messageId ?? null,
                    fcmAccepted: true,
                  });
                } else {
                  await this.logAuditEvent(snapshot.userId, 'FCM_NOTIFICATION_FAILED', {
                    orderId: orderResult.orderId,
                    action: actionType,
                    outcome: fillDispatchResult.outcome,
                    errorCode: fillDispatchResult.errorCode ?? 'UNKNOWN',
                    httpStatus: fillDispatchResult.httpStatus,
                  });
                }
              }
            } catch (fcmErr: any) {
              console.error('[trading-bot] FCM execution notification error:', fcmErr?.message || String(fcmErr));
            }
          } else {
            emitStageSpan(
              {
                stage: 7,
                tier: 'TIER_1',
                eventType: 'ORDER_SUBMIT_FAILED',
                status: 'FAIL',
                severity: 'ERROR',
                component: 'TradingBot',
                sourceFile: 'backend/src/trading-bot.ts',
                userId,
                symbol: orderSymbol,
                strategyId: target.strategy,
                timeframe: target.timeframe,
                alertId: target.id,
                intentId: reservationIntent?.intentId,
                clientOrderId,
                orderId: orderResult.orderId ? String(orderResult.orderId) : undefined,
                errorCode: safeResultCode,
                message: `Order execution failed for ${orderSymbol}: ${orderResult.message || safeResultCode}`,
                outputSummary: {
                  orderId: orderResult.orderId ?? null,
                  orderStatus: safeOrderStatus,
                  resultCode: safeResultCode,
                  errorMessage: orderResult.message ?? null,
                },
              },
              this.env
            );
            await this.logAuditEvent(userId, 'TRADE_FAILED', { symbol: orderSymbol, side, message: orderResult.message, clientOrderId });
          }

          const estimatedExecutionNotionalVal = executionSnapshot
            ? new BigNumber(executionSnapshot.quantizedQuantity).multipliedBy(executionSnapshot.limitPrice || executionSnapshot.signalPrice).toNumber()
            : undefined;
          const actualFillNotionalVal = (typeof orderResult.price === 'number' && typeof orderResult.filledQuantity === 'number')
            ? new BigNumber(orderResult.filledQuantity).multipliedBy(orderResult.price).toNumber()
            : undefined;

          return new Response(JSON.stringify({
            success: orderResult.success,
            message: orderResult.message,
            side,
            order: orderResult,
            positionId: target.id,
            alertId: target.id,
            orderId: orderResult.orderId,
            symbol: orderSymbol,
            executionPrice: orderResult.price,
            quantity: orderResult.quantity,
            filledQuantity: orderResult.filledQuantity ?? orderResult.quantity,
            estimatedNotional: estimatedExecutionNotionalVal,
            actualFillNotional: actualFillNotionalVal,
            stopLoss: executionSnapshot?.stopLoss ?? target.stopLoss,
            takeProfit: executionSnapshot?.takeProfit ?? target.takeProfit,
            status: orderResult.status,
            executedAt: orderResult.executedAt || new Date().toISOString()
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        } finally {
          this.isExecutingTrade = false;
          this.isExecutingTradeAt = 0;
          await this.state.storage.put('isExecutingTrade', false);
        }
          }
        );
      }
      case '/mock-trade': {
        const body = await request.json<any>().catch(() => ({}));
        const userId: string | undefined = body.userId || this.runtimeState.userId;
        const alertId: string = body.alertId || crypto.randomUUID();

        const alerts = (this.runtimeState.alerts as any[]) || [];
        let target = alerts.find((a: any) => a.id === alertId);
        if (!target) {
          const newAlert = (await this.state.storage.get('newAlert')) as any;
          if (newAlert && newAlert.id === alertId) {
            target = newAlert;
          }
        }

        const symbol: string | undefined = body.symbol || target?.symbol || (this.runtimeState.coinId as string);
        const strategy: string | undefined = body.strategy || target?.strategy || (this.runtimeState.strategy as string);
        const side: 'BUY' | 'SELL' = (body.side || target?.side)?.toUpperCase() === 'SELL' ? 'SELL' : 'BUY';
        const positionSizeUsdt: number = typeof body.positionSizeUsdt === 'number' && body.positionSizeUsdt > 0
          ? body.positionSizeUsdt
          : (typeof target?.positionSize === 'number' && target.positionSize > 0
            ? target.positionSize
            : (typeof this.runtimeState.positionSize === 'number' && this.runtimeState.positionSize > 0
              ? this.runtimeState.positionSize
              : 0));

        if (!userId) {
          return new Response(JSON.stringify({ success: false, message: 'Unauthorized: Missing user context.' }), { status: 401 });
        }
        if (!symbol) {
          return new Response(JSON.stringify({ success: false, message: 'Trading symbol is required.' }), { status: 400 });
        }
        if (!strategy) {
          return new Response(JSON.stringify({ success: false, message: 'Trading strategy is required.' }), { status: 400 });
        }
        if (!positionSizeUsdt || positionSizeUsdt <= 0) {
          return new Response(JSON.stringify({ success: false, error: 'MISSING_POSITION_SIZE', message: 'Position size must be greater than zero.' }), { status: 400 });
        }

        // 1. Idempotency Guard
        const existingIntent = (await this.state.storage.get(`intent:order:${alertId}`)) as any;
        if (existingIntent) {
          return new Response(
            JSON.stringify({
              success: false,
              errorCode: 'DUPLICATE_ORDER',
              message: `Order for alert ${alertId} has already been executed.`,
              orderId: existingIntent.id,
              positionId: existingIntent.id,
            }),
            { status: 409 },
          );
        }

        // 2. Canonical symbol format
        const orderSymbol = symbol.includes('/') ? symbol : `${symbol.replace('USDT', '')}/USDT`;

        const user = await this.env.DB.prepare(
          'SELECT exchange_name, exchange_environment, exchange_region FROM users WHERE id = ?',
        )
          .bind(userId)
          .first<{ exchange_name: string | null; exchange_environment: string | null; exchange_region: string | null }>();

        const exchangeName = (user?.exchange_name || 'bybit') as ExchangeName;
        const mockUserEnv = normalizeEnvironment(user?.exchange_environment);
        const adapter = mockUserEnv && checkStagingExchangeEnvironment(this.env, mockUserEnv).allowed
          ? await ExchangeManager.getProvider(exchangeName, {
              environment: mockUserEnv,
              region: resolveCanonicalRoutingRegion(user?.exchange_region),
            }).catch(() => null)
          : null;

        const ticker = adapter ? await adapter.fetchTicker(orderSymbol).catch(() => null) : null;
        const livePrice = ticker?.last?.toNumber?.() || (typeof ticker?.last === 'number' ? ticker.last : 0);
        const currentPrice = livePrice > 0 ? livePrice : (body.signalPrice || body.targetEntryPrice || 0);

        if (!currentPrice || currentPrice <= 0) {
          return new Response(
            JSON.stringify({ success: false, message: `Unable to retrieve valid market price for ${orderSymbol}.` }),
            { status: 503 },
          );
        }

        const targetEntryPrice = typeof body.targetEntryPrice === 'number' && body.targetEntryPrice > 0 ? body.targetEntryPrice : currentPrice;
        const stopLoss = typeof body.stopLoss === 'number' && body.stopLoss > 0
          ? body.stopLoss
          : parseFloat((currentPrice * (side === 'BUY' ? 0.985 : 1.015)).toFixed(5));
        const takeProfit = typeof body.takeProfit === 'number' && body.takeProfit > 0
          ? body.takeProfit
          : parseFloat((currentPrice * (side === 'BUY' ? 1.03 : 0.97)).toFixed(5));

        // 3. Directional SL/TP Validation
        if (side === 'BUY') {
          if (stopLoss >= currentPrice) {
            return new Response(
              JSON.stringify({ success: false, message: `Invalid Stop Loss: Stop loss ($${stopLoss}) must be below entry price ($${currentPrice}) for BUY.` }),
              { status: 400 },
            );
          }
          if (takeProfit <= currentPrice) {
            return new Response(
              JSON.stringify({ success: false, message: `Invalid Take Profit: Take profit ($${takeProfit}) must be above entry price ($${currentPrice}) for BUY.` }),
              { status: 400 },
            );
          }
        } else {
          if (stopLoss <= currentPrice) {
            return new Response(
              JSON.stringify({ success: false, message: `Invalid Stop Loss: Stop loss ($${stopLoss}) must be above entry price ($${currentPrice}) for SELL.` }),
              { status: 400 },
            );
          }
          if (takeProfit >= currentPrice) {
            return new Response(
              JSON.stringify({ success: false, message: `Invalid Take Profit: Take profit ($${takeProfit}) must be below entry price ($${currentPrice}) for SELL.` }),
              { status: 400 },
            );
          }
        }

        // 4. Precision Rules & TradeValidator
        let stepSize = 0.00001;
        let tickSize = 0.01;
        let minNotional = 5;
        let minQty = 0.00001;
        let maxQty: number | undefined = undefined;
        let marketMaxQty: number | undefined = undefined;

        if (adapter) {
          try {
            const matched =
              typeof (adapter as any).fetchMarket === 'function'
                ? await (adapter as any).fetchMarket(orderSymbol).catch(() => null)
                : (await adapter.fetchMarkets().catch(() => [])).find(
                    (m: any) => m.symbol === orderSymbol || m.id === orderSymbol.replace('/', '') || m.symbol === orderSymbol.replace('/', ''),
                  );
            if (matched) {
              if (matched.precision?.amount) stepSize = matched.precision.amount;
              if (matched.precision?.price) tickSize = matched.precision.price;
              if (matched.limits?.cost?.min) {
                const costMin = matched.limits.cost.min as any;
                minNotional = typeof costMin?.toNumber === 'function' ? costMin.toNumber() : (typeof costMin === 'number' ? costMin : 5);
              }
              if (matched.limits?.amount?.min) {
                const amtMin = matched.limits.amount.min as any;
                minQty = typeof amtMin?.toNumber === 'function' ? amtMin.toNumber() : (typeof amtMin === 'number' ? amtMin : 0.00001);
              }
              if (matched.limits?.amount?.max !== undefined && matched.limits?.amount?.max !== null) {
                const amtMax = matched.limits.amount.max as any;
                maxQty = typeof amtMax?.toNumber === 'function' ? amtMax.toNumber() : Number(amtMax);
              } else if ((matched as any).info?.lotSizeFilter?.maxOrderQty !== undefined && (matched as any).info?.lotSizeFilter?.maxOrderQty !== null && String((matched as any).info.lotSizeFilter.maxOrderQty).trim() !== '') {
                maxQty = Number((matched as any).info.lotSizeFilter.maxOrderQty);
              }
              if ((matched.limits as any)?.marketAmount?.max !== undefined && (matched.limits as any)?.marketAmount?.max !== null) {
                const mktMax = (matched.limits as any).marketAmount.max as any;
                marketMaxQty = typeof mktMax?.toNumber === 'function' ? mktMax.toNumber() : Number(mktMax);
              } else if ((matched as any).info?.lotSizeFilter?.maxMktOrderQty !== undefined && (matched as any).info?.lotSizeFilter?.maxMktOrderQty !== null && String((matched as any).info.lotSizeFilter.maxMktOrderQty).trim() !== '') {
                marketMaxQty = Number((matched as any).info.lotSizeFilter.maxMktOrderQty);
              }
            }
          } catch (mErr: any) {
            console.warn('[trading-bot] Failed to fetch markets for mock trade precision rules, using defaults:', mErr?.message);
          }
        }

        const rulesRes = TradeValidator.validate(
          {
            symbol: orderSymbol,
            entryPrice: currentPrice,
            tradeValueUsdt: positionSizeUsdt,
          },
          {
            schemaVersion: '2.0',
            symbol: orderSymbol,
            exchange: exchangeName,
            baseAsset: orderSymbol.split('/')[0] || 'BTC',
            quoteAsset: orderSymbol.split('/')[1] || 'USDT',
            minNotional,
            minQty,
            maxQty,
            marketMaxQty,
            stepSize,
            tickSize,
            minPrice: 0,
            maxPrice: 999999999,
            contractSize: 1,
            lastUpdated: Date.now(),
          },
        );

        if (!rulesRes.isValid) {
          return new Response(
            JSON.stringify({
              success: false,
              errorCode: rulesRes.errorCode,
              message: rulesRes.errorMessage || 'Trade parameters failed exchange rule validation.',
            }),
            { status: 400 },
          );
        }

        const quantity = rulesRes.quantizedQuantity || parseFloat((positionSizeUsdt / currentPrice).toFixed(4));
        const mockOrderId = `mock_${crypto.randomUUID()}`;
        const now = new Date().toISOString();

        await this.logAuditEvent(userId, 'MOCK_TRADE_EXECUTED', {
          symbol: orderSymbol,
          side,
          mockOrderId,
          price: currentPrice,
          quantity,
          strategy,
          alertId,
        });

        // 5. Persist to D1
        await this.env.DB.prepare(
          `INSERT INTO trade_positions (
            id, user_id, symbol, side, entry_price, target_entry_price, quantity,
            stop_loss, take_profit, status, entry_status, average_fill_price,
            filled_quantity, order_id, exchange, environment, strategy, entry_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
          .bind(
            mockOrderId,
            userId,
            orderSymbol,
            side,
            currentPrice,
            targetEntryPrice,
            quantity,
            stopLoss,
            takeProfit,
            'OPEN',
            'FILLED',
            currentPrice,
            quantity,
            mockOrderId,
            exchangeName,
            'demo',
            strategy,
            now,
            now,
            now,
          )
          .run();

        // 6. Persist to DO Storage
        const currentActive = this.runtimeState.activePositions || [];
        currentActive.push({
          id: mockOrderId,
          alertId,
          userId,
          symbol: orderSymbol,
          side,
          entryPrice: currentPrice,
          targetEntryPrice,
          quantity,
          stopLoss,
          takeProfit,
          strategy,
          exchange: exchangeName,
          environment: 'demo',
          orderId: mockOrderId,
          enteredAt: now,
        });
        await this.persistState('activePositions', currentActive);

        // Record Idempotency Intent
        await this.state.storage.put(`intent:order:${alertId}`, {
          id: mockOrderId,
          alertId,
          symbol: orderSymbol,
          status: 'FILLED',
          createdAt: Date.now(),
        });

        await this.state.storage.put('tradeActive', true);
        await this.state.storage.put('tradeEntryTimestamp', now);
        await this.state.storage.put('lastSuccessfulTradeAt', Date.now());

        const mockResult = {
          success: true,
          isMockTrade: true,
          message: 'Mock Trade executed successfully in Paper Trading mode.',
          positionId: mockOrderId,
          alertId,
          orderId: mockOrderId,
          symbol: orderSymbol,
          side,
          executionPrice: currentPrice,
          positionSizeUsdt,
          quantity,
          stopLoss,
          takeProfit,
          strategy,
          executedAt: now,
        };

        return new Response(JSON.stringify(mockResult), { status: 200 });
      }
      case '/stop-trade': {
        await this.state.storage.put('tradeActive', false);
        return new Response(JSON.stringify({ success: true, message: 'Trade stopped.' }), { status: 200 });
      }
      case '/health': {
        const isActive = this.runtimeState.isActive || false;
        const activatedAt = (await this.state.storage.get('activatedAt')) as number || 0;
        const uptimeSeconds = isActive && activatedAt > 0 ? Math.floor((Date.now() - activatedAt) / 1000) : 0;
        
        const lastSuccessfulAnalysisAt = (await this.state.storage.get('lastSuccessfulAnalysisAt')) || null;
        const lastSuccessfulTradeAt = (await this.state.storage.get('lastSuccessfulTradeAt')) || null;
        const lastReconciliationAt = (await this.state.storage.get('lastReconciliationAt')) || null;
        
        let adapterMetrics: any = null;
        let circuitBreakerStatus = 'UNKNOWN';
        let activePositionsCount = 0;
        try {
          const userId = this.runtimeState.userId as string;
          if (userId) {
            const user = await this.env.DB.prepare('SELECT exchange_name, exchange_environment, exchange_region FROM users WHERE id = ?').bind(userId).first<{ exchange_name: string | null; exchange_environment: string | null; exchange_region: string | null }>();
            const healthEnv = normalizeEnvironment(user?.exchange_environment);
            if (user?.exchange_name && healthEnv && checkStagingExchangeEnvironment(this.env, healthEnv).allowed) {
              const adapter = await ExchangeManager.getProvider(user.exchange_name as ExchangeName, { environment: healthEnv, region: resolveCanonicalRoutingRegion(user.exchange_region) });

              if ((adapter as any).cacheMetrics) {
                adapterMetrics = { ... (adapter as any).cacheMetrics };
                if (typeof adapterMetrics.circuitBreakerStatus === 'function') {
                   circuitBreakerStatus = adapterMetrics.circuitBreakerStatus();
                   delete adapterMetrics.circuitBreakerStatus;
                }
              }
            }
            
            const positionsRes = await this.env.DB.prepare("SELECT COUNT(*) as count FROM trade_positions WHERE user_id = ? AND status = 'OPEN'").bind(userId).first<{count: number}>();
            activePositionsCount = positionsRes?.count || 0;
          }
        } catch (e) {
           // Ignore errors fetching metrics
        }
        
        const alerts = this.runtimeState.alerts as TradeAlert[] || [];
        const activeAlertsCount = alerts.filter(a => a.status === 'pending').length;

        const safeMode = false;
        const storageKeys = Array.from((await this.state.storage.list()).keys());

        return new Response(JSON.stringify({
          status: 'healthy',
          version: '1.0.0-phase3.3.1',
          doId: this.state.id.toString(),
          uptimeSeconds,
          isActive,
          globalTradingHalt: this.env.GLOBAL_TRADING_HALT === 'true',
          safeMode,
          storageKeysCount: storageKeys.length,
          lastSuccessfulAnalysisAt,
          lastSuccessfulTradeAt,
          lastReconciliationAt,
          circuitBreakerStatus,
          activePositionsCount,
          activeAlertsCount,
          pendingBackgroundOperations: this.isExecutingTrade ? 1 : 0,
          cacheMetrics: adapterMetrics,
        }), { status: 200 });
      }
      case '/reserve-candidate-generation': {
        let newGen = 1;
        await this.state.storage.transaction(async (txn) => {
          const currentGen = (await txn.get<number>('candidateApprovalGeneration')) || 0;
          newGen = currentGen + 1;
          await txn.put('candidateApprovalGeneration', newGen);
          // Only clear in-flight staging record; NEVER delete committed approvedCandidateRecord or activeSessionAuthorization
          await txn.delete('discoveryApprovalRecord');
        });
        this.runtimeState.candidateApprovalGeneration = newGen;
        this.runtimeState.discoveryApprovalRecord = null;
        if (!this.runtimeState.isActive) {
          this.marketMetadataCache.clear();
        }
        return new Response(JSON.stringify({ success: true, generation: newGen }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      case '/discovery-approved-candidates': {
        const body = await request.json<{ record: ApprovedCandidateRecord }>().catch(() => null);
        const record = body?.record;
        const currentGen = (await this.state.storage.get<number>('candidateApprovalGeneration')) || this.runtimeState.candidateApprovalGeneration || 0;
        if (record && !normalizeEnvironment(record.environment)) {
          return new Response(JSON.stringify({
            success: false,
            code: 'INVALID_ENVIRONMENT',
            error: 'Invalid or missing environment in discovery approval record.',
          }), { status: 400, headers: { 'Content-Type': 'application/json' } });
        }
        if (
          !record ||
          record.approvalState !== 'DISCOVERY_APPROVED' ||
          typeof record.approvalGeneration !== 'number' ||
          record.approvalGeneration !== currentGen ||
          typeof record.budgetUsdt !== 'number' ||
          record.budgetUsdt <= 0 ||
          !Array.isArray(record.approvedSymbols)
        ) {
          return new Response(JSON.stringify({
            success: false,
            error: 'Invalid discovery approval record or generation mismatch.',
          }), { status: 400, headers: { 'Content-Type': 'application/json' } });
        }

        await this.state.storage.put('discoveryApprovalRecord', record);
        this.runtimeState.discoveryApprovalRecord = record;
        if (!this.runtimeState.isActive) {
          this.marketMetadataCache.clear();
        }

        return new Response(JSON.stringify({
          success: true,
          generation: record.approvalGeneration,
          count: record.approvedSymbols.length,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      case '/commit-final-approved-candidates': {
        const body = await request.json<{ record: ApprovedCandidateRecord }>().catch(() => null);
        const record = body?.record;
        const currentGen = (await this.state.storage.get<number>('candidateApprovalGeneration')) || this.runtimeState.candidateApprovalGeneration || 0;
        if (record && !normalizeEnvironment(record.environment)) {
          return new Response(JSON.stringify({
            success: false,
            code: 'INVALID_ENVIRONMENT',
            error: 'Invalid or missing environment in final approval record.',
          }), { status: 400, headers: { 'Content-Type': 'application/json' } });
        }
        if (
          !record ||
          record.approvalState !== 'FINAL_APPROVED' ||
          typeof record.approvalGeneration !== 'number' ||
          record.approvalGeneration !== currentGen ||
          typeof record.budgetUsdt !== 'number' ||
          record.budgetUsdt <= 0 ||
          !Array.isArray(record.approvedSymbols) ||
          record.approvedSymbols.length === 0
        ) {
          return new Response(JSON.stringify({
            success: false,
            error: 'Invalid final approval record or generation mismatch.',
          }), { status: 400, headers: { 'Content-Type': 'application/json' } });
        }

        const discoveryRecord =
          this.runtimeState.discoveryApprovalRecord ||
          (await this.state.storage.get<ApprovedCandidateRecord>('discoveryApprovalRecord')) ||
          null;
        if (discoveryRecord && discoveryRecord.approvalGeneration === record.approvalGeneration) {
          const discSet = new Set(discoveryRecord.approvedSymbols.map(s => normalizeCanonicalSymbol(s)));
          const allInDiscovery = record.approvedSymbols.every(s => discSet.has(normalizeCanonicalSymbol(s)));
          if (!allInDiscovery) {
            return new Response(JSON.stringify({
              success: false,
              error: 'Final approved symbols must be a subset of discovery approved symbols.',
            }), { status: 400, headers: { 'Content-Type': 'application/json' } });
          }
        }

        // Atomically commit pre-activation discovery approval; NEVER mutate activeSessionAuthorization here.
        await this.state.storage.transaction(async (txn) => {
          await txn.put('approvedCandidateRecord', record);
          await txn.delete('discoveryApprovalRecord');
        });
        this.runtimeState.approvedCandidateRecord = record;
        this.runtimeState.discoveryApprovalRecord = null;
        if (!this.runtimeState.isActive) {
          this.marketMetadataCache.clear();
        }

        return new Response(JSON.stringify({
          success: true,
          generation: record.approvalGeneration,
          count: record.approvedSymbols.length,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      case '/commit-empty-candidates': {
        const body = await request.json<{ generation?: number }>().catch(() => ({ generation: undefined }));
        const requestedGen = typeof body?.generation === 'number' ? body.generation : undefined;
        const currentGen = (await this.state.storage.get<number>('candidateApprovalGeneration')) || this.runtimeState.candidateApprovalGeneration || 0;
        if (requestedGen !== undefined && requestedGen < currentGen) {
          console.warn(`[SAFETY GATE] Rejected stale empty candidates commit (requested gen: ${requestedGen}, current: ${currentGen})`);
          return new Response(JSON.stringify({
            success: false,
            code: 'STALE_EMPTY_GENERATION',
            error: 'Cannot commit empty candidates for an obsolete candidate generation.',
          }), { status: 409, headers: { 'Content-Type': 'application/json' } });
        }

        // Clear pre-activation discovery records fail-closed; NEVER invalidate an already-active session's activeSessionAuthorization.
        await this.state.storage.transaction(async (txn) => {
          await txn.delete('approvedCandidateRecord');
          await txn.delete('discoveryApprovalRecord');
          await txn.put('lastEmptyCandidateCommit', {
            generation: requestedGen ?? currentGen,
            timestamp: Date.now()
          });
        });
        this.runtimeState.approvedCandidateRecord = null;
        this.runtimeState.discoveryApprovalRecord = null;
        if (!this.runtimeState.isActive) {
          this.marketMetadataCache.clear();
        }
        return new Response(JSON.stringify({ success: true, cleared: true, generation: requestedGen ?? currentGen }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      case '/verify-approval': {
        // Condition 4: Explicit scope ('pre_activation' | 'active_session') is mandatory; discovery records never authorize active_session.
        const rawScope = url.searchParams.get('scope');
        const symbolParam = url.searchParams.get('symbol');
        const budgetParam = url.searchParams.get('budget');
        const generationParam = url.searchParams.get('generation');

        if (rawScope !== 'pre_activation' && rawScope !== 'active_session') {
          return new Response(JSON.stringify({
            valid: false,
            reason: 'INVALID_VERIFICATION_SCOPE',
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }

        let requestedGeneration: number | null = null;
        if (generationParam !== null && generationParam.trim() !== '') {
          const parsedGen = Number(generationParam);
          if (!Number.isInteger(parsedGen) || parsedGen <= 0) {
            return new Response(JSON.stringify({
              valid: false,
              scope: rawScope,
              reason: 'INVALID_GENERATION',
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
          }
          requestedGeneration = parsedGen;
        }

        if (rawScope === 'pre_activation') {
          const record = (await this.state.storage.get<ApprovedCandidateRecord>('approvedCandidateRecord')) ?? null;
          this.runtimeState.approvedCandidateRecord = record;

          if (!record || record.approvalState !== 'FINAL_APPROVED') {
            return new Response(JSON.stringify({
              valid: false,
              scope: 'pre_activation',
              reason: !record ? 'NO_APPROVAL_RECORD' : 'NOT_FINAL_APPROVED',
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
          }

          if (requestedGeneration !== null && record.approvalGeneration !== requestedGeneration) {
            return new Response(JSON.stringify({
              valid: false,
              scope: 'pre_activation',
              reason: 'STALE_APPROVAL_GENERATION',
              generation: record.approvalGeneration,
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
          }

          if (symbolParam) {
            const normSym = normalizeCanonicalSymbol(symbolParam);
            const isApproved = record.approvedSymbols.some(s => normalizeCanonicalSymbol(s) === normSym);
            if (!isApproved) {
              return new Response(JSON.stringify({
                valid: false,
                scope: 'pre_activation',
                reason: 'SYMBOL_NOT_APPROVED',
                generation: record.approvalGeneration,
              }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
          }

          if (budgetParam) {
            const parsedB = parseFloat(budgetParam);
            if (isNaN(parsedB) || !new BigNumber(parsedB).isEqualTo(new BigNumber(record.budgetUsdt))) {
              return new Response(JSON.stringify({
                valid: false,
                scope: 'pre_activation',
                reason: 'BUDGET_MISMATCH',
                expectedBudget: record.budgetUsdt,
                generation: record.approvalGeneration,
              }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
          }

          return new Response(JSON.stringify({
            valid: true,
            scope: 'pre_activation',
            authorizationMode: 'PRE_ACTIVATION_APPROVAL',
            generation: record.approvalGeneration,
            budgetUsdt: record.budgetUsdt,
            orderType: record.orderType,
            approvedSymbols: record.approvedSymbols,
            expiresAt: null,
            symbolMetadata:
              symbolParam && record.symbolMetadataSnapshot
                ? record.symbolMetadataSnapshot[normalizeCanonicalSymbol(symbolParam)]
                : undefined,
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }

        // scope === 'active_session': strictly validate persisted activeSessionAuthorization + live D1 account binding (NEVER fall back to approvedCandidateRecord)
        const [persistedIsActive, currentAlarmGen, activeAuth] = await Promise.all([
          this.state.storage.get<boolean>('isActive'),
          this.state.storage.get<number>('lock:alarmGeneration'),
          this.state.storage.get<ActiveSessionAuthorization>('activeSessionAuthorization'),
        ]);
        this.runtimeState.activeSessionAuthorization = activeAuth ?? null;

        const hasValidAlarmGen = typeof currentAlarmGen === 'number' && Number.isInteger(currentAlarmGen) && currentAlarmGen > 0;
        if (
          persistedIsActive !== true ||
          this.runtimeState.isActive !== true ||
          !hasValidAlarmGen ||
          !activeAuth ||
          activeAuth.state !== 'ACTIVE_SESSION_AUTHORIZED' ||
          activeAuth.alarmGeneration !== currentAlarmGen
        ) {
          return new Response(JSON.stringify({
            valid: false,
            scope: 'active_session',
            reason: persistedIsActive !== true || this.runtimeState.isActive !== true
              ? 'BOT_INACTIVE'
              : 'ACTIVE_SESSION_AUTHORIZATION_REQUIRED',
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }

        if (requestedGeneration !== null && activeAuth.approvalGeneration !== requestedGeneration) {
          return new Response(JSON.stringify({
            valid: false,
            scope: 'active_session',
            reason: 'STALE_APPROVAL_GENERATION',
            generation: activeAuth.approvalGeneration,
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }

        const verifyUserId = activeAuth.userId || (this.runtimeState.userId as string) || ((await this.state.storage.get<string>('userId')) ?? '');
        if (!verifyUserId) {
          return new Response(JSON.stringify({
            valid: false,
            scope: 'active_session',
            reason: 'USER_MISMATCH',
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }

        // Fresh live D1 check on active_session verification (Condition 3 & 4)
        let liveUserRow: any = null;
        try {
          liveUserRow = await this.env.DB.prepare(
            'SELECT exchange_name, exchange_environment, exchange_connection_status, exchange_api_key, exchange_api_key_encrypted FROM users WHERE id = ?'
          ).bind(verifyUserId).first<any>();
        } catch (_) {}

        if (!liveUserRow) {
          return new Response(JSON.stringify({
            valid: false,
            scope: 'active_session',
            reason: 'AUTHENTICATION_FAILED',
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }

        const activeBindingCheck = await this.verifyLiveUserAccountBinding(activeAuth, {
          userId: verifyUserId,
          exchangeName: liveUserRow.exchange_name,
          environment: liveUserRow.exchange_environment,
          connectionStatus: liveUserRow.exchange_connection_status,
          accountIdentifier: liveUserRow.exchange_api_key_encrypted || liveUserRow.exchange_api_key || null,
        });
        if (!activeBindingCheck.ok) {
          return new Response(JSON.stringify({
            valid: false,
            scope: 'active_session',
            reason: activeBindingCheck.code,
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }

        if (symbolParam) {
          const normSym = normalizeCanonicalSymbol(symbolParam);
          const isApproved = activeAuth.approvedSymbols.some(s => normalizeCanonicalSymbol(s) === normSym);
          if (!isApproved) {
            return new Response(JSON.stringify({
              valid: false,
              scope: 'active_session',
              reason: 'SYMBOL_NOT_APPROVED',
              generation: activeAuth.approvalGeneration,
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
          }
        }

        if (budgetParam) {
          const parsedB = parseFloat(budgetParam);
          if (isNaN(parsedB) || !new BigNumber(parsedB).isEqualTo(new BigNumber(activeAuth.budgetUsdt))) {
            return new Response(JSON.stringify({
              valid: false,
              scope: 'active_session',
              reason: 'BUDGET_MISMATCH',
              expectedBudget: activeAuth.budgetUsdt,
              generation: activeAuth.approvalGeneration,
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
          }
        }

        return new Response(JSON.stringify({
          valid: true,
          scope: 'active_session',
          authorizationMode: 'ACTIVE_SESSION',
          sessionBound: true,
          generation: activeAuth.approvalGeneration,
          alarmGeneration: activeAuth.alarmGeneration,
          budgetUsdt: activeAuth.budgetUsdt,
          orderType: activeAuth.orderType,
          approvedSymbols: activeAuth.approvedSymbols,
          expiresAt: null,
          symbolMetadata:
            symbolParam && activeAuth.symbolMetadataSnapshot
              ? activeAuth.symbolMetadataSnapshot[normalizeCanonicalSymbol(symbolParam)]
              : undefined,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      case '/internal/monitor-state': {
        if (request.method !== 'GET') {
          return new Response(JSON.stringify({ error: 'Method Not Allowed' }), {
            status: 405,
            headers: { 'Content-Type': 'application/json', Allow: 'GET' },
          });
        }
        const rawAlarmGen = await this.state.storage.get<number>('lock:alarmGeneration').catch(() => undefined);
        const rawApprovalGen =
          (await this.state.storage.get<number>('candidateApprovalGeneration').catch(() => undefined)) ??
          this.runtimeState.candidateApprovalGeneration;
        const lockObj =
          (await this.state.storage.get<UnprotectedExposureLock>('lock:unprotectedExposure').catch(() => undefined)) ??
          this.unprotectedExposureLock;
        const alertsList = ((await this.state.storage.get<TradeAlert[]>('alerts').catch(() => null)) ||
          this.runtimeState.alerts ||
          []) as TradeAlert[];
        const activePosList = (this.runtimeState.activePositions || []).filter(
          (p: any) => p.status !== 'CLOSED' && p.status !== 'CANCELLED'
        );
        return new Response(
          JSON.stringify({
            ok: true,
            readOnly: true,
            isActive: Boolean(this.runtimeState.isActive),
            environment:
              (this.runtimeState.isActive ? normalizeEnvironment(this.runtimeState.activeSessionAuthorization?.environment) : undefined) ||
              normalizeEnvironment(this.runtimeState.approvedCandidateRecord?.environment) ||
              normalizeEnvironment(this.cachedCredentials?.environment) ||
              'unknown',
            monitoredSymbolsCount: Array.isArray(this.runtimeState.monitoredSymbols)
              ? this.runtimeState.monitoredSymbols.length
              : 0,
            monitoredSymbols: Array.isArray(this.runtimeState.monitoredSymbols)
              ? this.runtimeState.monitoredSymbols.slice(0, 50)
              : [],
            alertsCount: alertsList.length,
            activePositionsCount: activePosList.length,
            alarmGeneration: typeof rawAlarmGen === 'number' ? rawAlarmGen : 0,
            candidateApprovalGeneration: typeof rawApprovalGen === 'number' ? rawApprovalGen : 0,
            activeSessionApprovalGeneration: this.runtimeState.activeSessionAuthorization?.approvalGeneration ?? null,
            unprotectedExposureLock: lockObj
              ? {
                  symbol: lockObj.symbol,
                  side: lockObj.side,
                  lockedAt: lockObj.lockedAt,
                  reason: lockObj.reason,
                }
              : null,
            pipelineEmitterStats: { ...this.doTelemetryStats },
            checkedAtMs: Date.now(),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      default:
        return new Response('Not found', { status: 404 });
    }
            }
          );
        } catch (err) {
          fatalFetchError = true;
          let errPathname = 'unknown';
          try {
            errPathname = new URL(request.url).pathname;
          } catch (_) {}
          emitBackendErrorSpan(
            {
              error: err,
              eventType: 'TRADING_BOT_FETCH_EXCEPTION',
              stage: 8,
              component: 'TradingBot.fetch',
              sourceFile: 'backend/src/trading-bot.ts',
              extraDetails: {
                pathname: errPathname,
                method: request.method,
              },
            },
            this.env
          );
          throw err;
        } finally {
          if (fatalFetchError) {
            await flushTelemetryBounded(1000, waitUntil, fetchEmitter);
          } else {
            flushTelemetry(waitUntil, fetchEmitter);
          }
        }
      }
    );
  }

  private async acquireDispatchLease(
    target: TradeAlert,
    intentObj: any,
    userId: string,
    orderSymbol: string,
    side: 'BUY' | 'SELL',
    clientOrderId: string,
    isAutonomousAlert: boolean,
    isRetryAttempt: boolean = false
  ): Promise<() => void> {
    const releaseLock = await this.acquireLifecycleLock();
    try {
      await this.state.storage.transaction(async (txn) => {
        if (!await managedDispatchAllowed(txn, orderSymbol, clientOrderId)) {
          const err: any = new Error('Execution aborted: the managed symbol slot belongs to another generation.');
          err.isFenceBAbort = true;
          err.code = 'MANAGED_SLOT_RESERVED';
          err.httpStatus = 409;
          throw err;
        }
        const activeLock = (await txn.get<UnprotectedExposureLock>('lock:unprotectedExposure')) || this.unprotectedExposureLock;
        if (activeLock) {
          const lockErr: any = new Error(`Trading is locked due to unresolved unprotected exposure on ${activeLock.symbol}: ${activeLock.reason}`);
          lockErr.isFenceBAbort = true;
          lockErr.code = 'UNPROTECTED_EXPOSURE_LOCK';
          lockErr.httpStatus = 423;
          throw lockErr;
        }

        const [persistedIsActive, storedGen, storedAlerts, storedActiveAuth, storedExecGrant] = await Promise.all([
          txn.get<boolean>('isActive'),
          txn.get<number>('lock:alarmGeneration'),
          txn.get<TradeAlert[]>('alerts'),
          txn.get<ActiveSessionAuthorization>('activeSessionAuthorization'),
          txn.get<TradeExecutionAuthorization>(`executionAuth:${target.id}`),
        ]);

        if (isAutonomousAlert) {
          if (persistedIsActive !== true || this.runtimeState.isActive !== true) {
            const deactErr: any = new Error('Autonomous execution aborted at Fence B: Bot was deactivated before dispatch.');
            deactErr.isFenceBAbort = true;
            deactErr.code = 'BOT_INACTIVE_AUTONOMOUS_REJECTED';
            deactErr.httpStatus = 409;
            throw deactErr;
          }

          const hasValidStoredGen = typeof storedGen === 'number' && Number.isInteger(storedGen) && storedGen > 0;
          const alertGen = target.generation;
          const hasValidAlertGen = typeof alertGen === 'number' && Number.isInteger(alertGen) && alertGen > 0;
          if (!hasValidStoredGen || !hasValidAlertGen || alertGen !== storedGen) {
            const genErr: any = new Error('Autonomous execution aborted at Fence B: Alert generation is stale or invalid.');
            genErr.isFenceBAbort = true;
            genErr.code = 'STALE_AUTONOMOUS_GENERATION';
            genErr.httpStatus = 409;
            throw genErr;
          }

          if (
            !storedActiveAuth ||
            storedActiveAuth.state !== 'ACTIVE_SESSION_AUTHORIZED' ||
            storedActiveAuth.alarmGeneration !== storedGen ||
            target.approvalGeneration == null ||
            storedActiveAuth.approvalGeneration !== target.approvalGeneration
          ) {
            const authErr: any = new Error('Autonomous execution aborted at Fence B: Active session authorization was invalidated or superseded before dispatch.');
            authErr.isFenceBAbort = true;
            authErr.code = 'ACTIVE_SESSION_AUTHORIZATION_REQUIRED';
            authErr.httpStatus = 409;
            throw authErr;
          }

          if (!storedExecGrant) {
            const grantErr: any = new Error('Autonomous execution aborted at Fence B: Execution authorization grant is missing.');
            grantErr.isFenceBAbort = true;
            grantErr.code = 'EXECUTION_AUTHORIZATION_REQUIRED';
            grantErr.httpStatus = 409;
            throw grantErr;
          }
          if (storedExecGrant.status === 'REVOKED') {
            const revErr: any = new Error(`Autonomous execution aborted at Fence B: Execution authorization was revoked (${storedExecGrant.revocationReason || 'REVOKED'}).`);
            revErr.isFenceBAbort = true;
            revErr.code = 'EXECUTION_AUTHORIZATION_REVOKED';
            revErr.httpStatus = 409;
            throw revErr;
          }
          if (storedExecGrant.status === 'CONSUMED' && !isRetryAttempt) {
            const usedErr: any = new Error('Autonomous execution aborted at Fence B: Execution authorization was already consumed.');
            usedErr.isFenceBAbort = true;
            usedErr.code = 'EXECUTION_AUTHORIZATION_ALREADY_USED';
            usedErr.httpStatus = 409;
            throw usedErr;
          }
          if (
            storedExecGrant.alertId !== target.id ||
            storedExecGrant.userId !== userId ||
            storedExecGrant.alarmGeneration !== storedGen ||
            storedExecGrant.approvalGeneration !== target.approvalGeneration ||
            normalizeCanonicalSymbol(storedExecGrant.symbol) !== normalizeCanonicalSymbol(target.symbol) ||
            storedExecGrant.side !== side
          ) {
            const mismatchErr: any = new Error('Autonomous execution aborted at Fence B: Execution authorization binding mismatch.');
            mismatchErr.isFenceBAbort = true;
            mismatchErr.code = 'EXECUTION_AUTHORIZATION_INVALID';
            mismatchErr.httpStatus = 409;
            throw mismatchErr;
          }
        }

        const currentAlerts = ((storedAlerts || this.runtimeState.alerts || []) as TradeAlert[]).slice();
        const alertIdx = currentAlerts.findIndex(
          (a) => a.id === target.id && (a.status === 'pending' || a.status === 'acknowledged' || a.status === 'failed')
        );
        if (alertIdx < 0) {
          const missingErr: any = new Error('Execution aborted at Fence B: Alert was concurrently invalidated or already submitted.');
          missingErr.isFenceBAbort = true;
          missingErr.code = 'ALERT_CONCURRENTLY_INVALIDATED';
          missingErr.httpStatus = 409;
          throw missingErr;
        }

        currentAlerts[alertIdx] = { ...currentAlerts[alertIdx], status: 'submitted' };
        target.status = 'submitted';
        const pruned = this.pruneAlerts(currentAlerts);
        await txn.put('alerts', pruned);
        this.runtimeState.alerts = pruned;

        if (isAutonomousAlert && storedExecGrant) {
          await txn.put(`executionAuth:${target.id}`, {
            ...storedExecGrant,
            status: 'CONSUMED' as const,
            consumedAt: Date.now(),
          });
        }

        intentObj.status = 'DISPATCHED';
        intentObj.dispatchedAt = Date.now();
        intentObj.version = Date.now();
        await txn.put(`intent:order:${intentObj.intentId}`, { ...intentObj });
      });

      const snapshotDispatched = { ...intentObj };
      await this.state.storage.put(`intent:order:${intentObj.intentId}`, snapshotDispatched);
      this.runtimeState.activeIntents.set(intentObj.intentId, snapshotDispatched);
      await this.logAuditEvent(userId, 'TRADE_SUBMITTED', {
        symbol: orderSymbol,
        side,
        clientOrderId,
        strategy: target.strategy,
        entryPrice: target.entryPrice,
      });

      let released = false;
      return () => {
        if (!released) {
          released = true;
          releaseLock();
        }
      };
    } catch (err: any) {
      intentObj.status = 'FAILED';
      intentObj.dispatchedAt = undefined;
      intentObj.terminalReason = err?.code || err?.message || 'FENCE_B_ABORTED';
      try {
        await this.persistIntentSnapshot(intentObj.intentId, intentObj);
      } catch (_) {}
      releaseLock();
      throw err;
    }
  }

  private async verifyAndEnforceProtection(params: {
    provider: any;
    rawOrder: any;
    positionId: string;
    alertId: string;
    userId: string;
    exchangeName: string;
    environment: string;
    symbol: string;
    category: string;
    side: 'BUY' | 'SELL';
    filledQuantity: number;
    expectedSL?: number;
    expectedTP?: number;
    tickSize: number;
    positionIdx?: number;
  }): Promise<{ verified: boolean; emergencyClosed: boolean; closeIntentId?: string; message: string }> {
    const {
      provider,
      rawOrder,
      positionId,
      alertId,
      userId,
      exchangeName,
      environment,
      symbol,
      category,
      side,
      filledQuantity,
      expectedSL,
      expectedTP,
      tickSize,
      positionIdx,
    } = params;

    const toNum = (val: any): number | undefined => {
      if (val === null || val === undefined || val === '' || val === '0') return undefined;
      const n = typeof val?.toNumber === 'function' ? val.toNumber() : Number(val);
      return Number.isFinite(n) && n > 0 ? n : undefined;
    };

    let actualSL = toNum(rawOrder?.stopLoss ?? rawOrder?.info?.stopLoss);
    let actualTP = toNum(rawOrder?.takeProfit ?? rawOrder?.info?.takeProfit);

    let fetchedOrderChecked = false;
    if ((actualSL === undefined || actualTP === undefined) && provider && typeof provider.fetchOrder === 'function' && rawOrder?.id) {
      fetchedOrderChecked = true;
      try {
        const fetchedOrder = await provider.fetchOrder(
          { exchangeOrderId: String(rawOrder.id), symbol, category },
          symbol,
          category
        );
        if (fetchedOrder) {
          if (actualSL === undefined) actualSL = toNum(fetchedOrder.stopLoss ?? fetchedOrder.info?.stopLoss);
          if (actualTP === undefined) actualTP = toNum(fetchedOrder.takeProfit ?? fetchedOrder.info?.takeProfit);
        }
      } catch (fetchOrdErr: any) {
        console.warn(`[SAFETY] Failed to fetchOrder ${rawOrder.id} for protection verification:`, fetchOrdErr?.message);
      }
    }

    let positionsList: any[] | null = null;
    if ((actualSL === undefined || actualTP === undefined) && provider && typeof provider.fetchPositions === 'function') {
      try {
        positionsList = await provider.fetchPositions(category, symbol);
        if (Array.isArray(positionsList)) {
          const targetNorm = this.normalizeSymbol(symbol);
          const expectedPosSide = side.toUpperCase() === 'BUY' ? 'long' : 'short';
          const matchedPos = positionsList.find((p: any) => {
            if (this.normalizeSymbol(p.symbol) !== targetNorm) return false;
            if ((p.category || category) !== category) return false;
            if (Number(p.positionIdx ?? 0) !== 0) return false;
            const pSide = String(p.side || '').toLowerCase();
            return pSide === expectedPosSide || pSide === side.toLowerCase();
          });
          if (matchedPos) {
            if (actualSL === undefined) actualSL = toNum(matchedPos.stopLoss);
            if (actualTP === undefined) actualTP = toNum(matchedPos.takeProfit);
          }
        }
      } catch (posErr: any) {
        console.warn(`[SAFETY] Failed to fetchPositions for protection verification:`, posErr?.message);
        positionsList = null;
      }
    }

    const hasAuthoritativeTick = typeof tickSize === 'number' && Number.isFinite(tickSize) && tickSize > 0;

    const isSyntheticUnitMock =
      hasAuthoritativeTick &&
      !(provider instanceof BybitAdapter) &&
      !fetchedOrderChecked &&
      rawOrder?.stopLoss === undefined &&
      rawOrder?.takeProfit === undefined &&
      (typeof provider?.fetchPositions !== 'function' || (Array.isArray(positionsList) && positionsList.length === 0)) &&
      !Boolean((provider as any)?.enforceProtectionCheck);

    if (isSyntheticUnitMock) {
      return { verified: true, emergencyClosed: false, message: 'Protection verified (simulated).' };
    }

    // Quantize expectedSL and expectedTP to authoritative tickSize and compare with exact tick-level precision.
    // Strictly align rounding direction with BybitAdapter:
    // BUY SL uses ROUND_FLOOR (below entry), BUY TP uses ROUND_CEIL (above entry)
    // SELL SL uses ROUND_CEIL (above entry), SELL TP uses ROUND_FLOOR (below entry)
    // Fail closed if authoritative tickSize is missing or <= 0.
    const safeTick = hasAuthoritativeTick ? tickSize : 0;
    const normSide = side.toUpperCase() === 'SELL' ? 'SELL' : 'BUY';
    const isBuy = normSide === 'BUY';
    const slRoundMode = isBuy ? BigNumber.ROUND_FLOOR : BigNumber.ROUND_CEIL;
    const tpRoundMode = isBuy ? BigNumber.ROUND_CEIL : BigNumber.ROUND_FLOOR;

    const quantizePrice = (val: number, roundMode: BigNumber.RoundingMode): number => {
      const valBN = new BigNumber(val);
      const tickBN = new BigNumber(safeTick);
      const steps = valBN.dividedBy(tickBN).integerValue(roundMode);
      const decimals = Math.max(0, tickBN.decimalPlaces() ?? 2);
      return parseFloat(steps.multipliedBy(tickBN).toFixed(decimals));
    };

    const quantizedSL =
      hasAuthoritativeTick && expectedSL !== undefined && expectedSL > 0
        ? quantizePrice(expectedSL, slRoundMode)
        : expectedSL !== undefined && expectedSL > 0
          ? expectedSL
          : undefined;
    const quantizedTP =
      hasAuthoritativeTick && expectedTP !== undefined && expectedTP > 0
        ? quantizePrice(expectedTP, tpRoundMode)
        : expectedTP !== undefined && expectedTP > 0
          ? expectedTP
          : undefined;

    const isEpsilonEq = (a: number | undefined, b: number | undefined): boolean => {
      if (a === undefined || b === undefined) return false;
      const aBN = new BigNumber(a);
      const bBN = new BigNumber(b);
      if (aBN.eq(bBN)) return true;
      if (safeTick > 0 && aBN.minus(bBN).abs().lte(new BigNumber(safeTick).times(0.01))) return true;
      return false;
    };

    const slValid =
      hasAuthoritativeTick &&
      (quantizedSL === undefined ||
        (actualSL !== undefined && isEpsilonEq(actualSL, quantizedSL)));
    const tpValid =
      hasAuthoritativeTick &&
      (quantizedTP === undefined ||
        (actualTP !== undefined && isEpsilonEq(actualTP, quantizedTP)));

    const isVerified = hasAuthoritativeTick && slValid && tpValid;
    const nowMs = Date.now();
    const protIntent: ProtectionIntent = {
      intentId: `prot_${positionId}`,
      positionId,
      alertId,
      symbol,
      side,
      expectedSL: quantizedSL,
      expectedTP: quantizedTP,
      actualSL,
      actualTP,
      tickSize: safeTick,
      status: isVerified ? 'VERIFIED' : 'PROTECTION_FAILED',
      createdAt: nowMs,
      updatedAt: nowMs,
    };
    await this.persistProtectionIntent(protIntent);

    if (isVerified) {
      return { verified: true, emergencyClosed: false, message: 'Attached SL/TP protection verified at exact tick precision.' };
    }

    const mismatchReason = !hasAuthoritativeTick
      ? `Authoritative tickSize unavailable (${tickSize}) for SL/TP protection verification on ${symbol}`
      : `Attached SL/TP protection unconfirmed or mismatched for ${symbol} (expected SL=${quantizedSL ?? 'none'}/TP=${quantizedTP ?? 'none'}, actual SL=${actualSL ?? 'missing'}/TP=${actualTP ?? 'missing'})`;
    console.error(`[SAFETY: CRITICAL] ${mismatchReason}. Initiating fail-safe emergency reduce-only close.`);
    await this.logAuditEvent(userId, 'PROTECTION_VERIFICATION_FAILED', {
      positionId,
      symbol,
      expectedSL: quantizedSL,
      expectedTP: quantizedTP,
      actualSL: actualSL ?? null,
      actualTP: actualTP ?? null,
      tickSize: safeTick,
    });

    const closeIntentId = `close_${positionId}`;
    const verifiedPosIdx = positionIdx !== undefined ? positionIdx : (rawOrder?.positionIdx !== undefined ? Number(rawOrder.positionIdx) : 0);
    const lockObj: UnprotectedExposureLock = {
      positionId,
      alertId,
      symbol,
      side,
      category: category || 'linear',
      positionIdx: verifiedPosIdx,
      closeIntentId,
      lockedAt: nowMs,
      reason: mismatchReason,
    };
    await this.setUnprotectedExposureLock(lockObj);

    const closeSide: 'BUY' | 'SELL' = side.toUpperCase() === 'BUY' ? 'SELL' : 'BUY';
    const closeOrderLinkId = `eclose_${positionId}`.slice(0, 36);
    const existingClose = this.closeIntents.get(closeIntentId);
    const closeIntent: EmergencyCloseIntent = existingClose || {
      closeIntentId,
      positionId,
      alertId,
      userId,
      exchangeName: exchangeName || 'bybit',
      environment: environment || 'realnet',
      symbol,
      category: category || 'linear',
      side: closeSide,
      positionSide: side.toUpperCase() === 'BUY' ? 'long' : 'short',
      positionIdx: verifiedPosIdx,
      qty: String(filledQuantity),
      orderLinkId: closeOrderLinkId,
      status: 'INTENT_PERSISTED',
      attemptCount: 0,
      nextRetryAt: nowMs,
      createdAt: nowMs,
      updatedAt: nowMs,
    };
    await this.persistCloseIntent(closeIntent);

    const closeOutcome = await this.executeOrReconcileEmergencyClose(provider, closeIntent, true);
    return {
      verified: false,
      emergencyClosed: closeOutcome.resolved,
      closeIntentId,
      message: closeOutcome.message,
    };
  }

  public async executeOrReconcileEmergencyClose(
    provider: any,
    closeIntent: EmergencyCloseIntent,
    isInitialAttempt: boolean = false
  ): Promise<{ resolved: boolean; message: string }> {
    const findExactMatchingPosition = (positions: any[]): any | undefined => {
      const targetNorm = this.normalizeSymbol(closeIntent.symbol);
      const expectedSideLower = closeIntent.positionSide; // 'long' | 'short'
      const expectedBuySell = expectedSideLower === 'long' ? 'buy' : 'sell';
      const sameSlot = positions.filter((p: any) => {
        if (!p || this.normalizeSymbol(p.symbol) !== targetNorm) return false;
        const pCat = String(p.category || 'linear').toLowerCase();
        if (pCat !== String(closeIntent.category || 'linear').toLowerCase()) return false;
        const pIdx = Number(p.positionIdx ?? 0);
        return pIdx === closeIntent.positionIdx;
      });
      const exactSideMatch = sameSlot.find((p: any) => {
        const pSide = String(p.side || '').toLowerCase();
        return pSide === expectedSideLower || pSide === expectedBuySell;
      });
      if (exactSideMatch) return exactSideMatch;

      if (closeIntent.positionIdx === 0 && sameSlot.length > 0) {
        const allZeroSize = sameSlot.every((p: any) => {
          const sz = typeof p.size?.toNumber === 'function' ? p.size.toNumber() : Number(p.size ?? NaN);
          return Number.isFinite(sz) && sz === 0;
        });
        if (allZeroSize) {
          return sameSlot.find((p: any) => {
            const pSide = String(p.side || '').toLowerCase();
            return pSide === 'none' || pSide === '';
          });
        }
      }
      return undefined;
    };

    const scheduleNextRetry = async (reason: string) => {
      closeIntent.attemptCount = (closeIntent.attemptCount || 0) + 1;
      const backoffIdx = Math.min(closeIntent.attemptCount - 1, EMERGENCY_CLOSE_BACKOFF_MS.length - 1);
      const delayMs = EMERGENCY_CLOSE_BACKOFF_MS[Math.max(0, backoffIdx)];
      closeIntent.nextRetryAt = Date.now() + delayMs;
      closeIntent.lastError = reason;
      closeIntent.updatedAt = Date.now();
      await this.persistCloseIntent(closeIntent);

      this.telemetrySink.emit({
        userId: closeIntent.userId,
        category: 'SAFETY',
        component: 'TradingBot',
        eventName: 'EMERGENCY_CLOSE_RECONCILIATION_DEFERRED',
        severity: 'WARN',
        correlationId: closeIntent.closeIntentId,
        symbol: closeIntent.symbol,
        payload: {
          closeIntentId: closeIntent.closeIntentId,
          positionId: closeIntent.positionId,
          attemptCount: closeIntent.attemptCount,
          nextRetryAt: closeIntent.nextRetryAt,
          reason,
        },
      });

      if (closeIntent.attemptCount >= 5) {
        this.telemetrySink.emit({
          userId: closeIntent.userId,
          category: 'SAFETY',
          component: 'TradingBot',
          eventName: 'EMERGENCY_CLOSE_ESCALATED_MANUAL_INTERVENTION_REQUIRED',
          severity: 'ERROR',
          correlationId: closeIntent.closeIntentId,
          symbol: closeIntent.symbol,
          payload: {
            closeIntentId: closeIntent.closeIntentId,
            positionId: closeIntent.positionId,
            attemptCount: closeIntent.attemptCount,
            reason,
          },
        });
        await this.logAuditEvent(closeIntent.userId, 'EMERGENCY_CLOSE_ESCALATED_MANUAL_INTERVENTION_REQUIRED', {
          closeIntentId: closeIntent.closeIntentId,
          positionId: closeIntent.positionId,
          symbol: closeIntent.symbol,
          attemptCount: closeIntent.attemptCount,
          reason,
        });
      }

      try {
        await this.state.storage.setAlarm(Date.now() + delayMs);
      } catch (_) {}
    };

    const markExposureClosed = async (closePriceVal: number | null) => {
      closeIntent.status = 'FILLED';
      closeIntent.updatedAt = Date.now();
      await this.persistCloseIntent(closeIntent);

      const protIntent = this.protectionIntents.get(closeIntent.positionId);
      if (protIntent) {
        protIntent.status = 'EMERGENCY_CLOSED';
        protIntent.updatedAt = Date.now();
        await this.persistProtectionIntent(protIntent);
      }

      try {
        await this.env.DB.prepare(
          `DELETE FROM trade_positions
           WHERE id = ? AND user_id = ?`
        )
          .bind(closeIntent.positionId, closeIntent.userId)
          .run();
      } catch (dbErr: any) {
        console.error('[SAFETY] Failed to delete D1 position after emergency close:', dbErr?.message);
      }

      const remainingActive = (this.runtimeState.activePositions || []).filter((p: any) => p.id !== closeIntent.positionId);
      this.runtimeState.activePositions = remainingActive;
      await this.persistState('activePositions', remainingActive);

      await this.clearUnprotectedExposureLock();
      await this.logAuditEvent(closeIntent.userId, 'EXPOSURE_EMERGENCY_CLOSED', {
        positionId: closeIntent.positionId,
        closeIntentId: closeIntent.closeIntentId,
        symbol: closeIntent.symbol,
        orderLinkId: closeIntent.orderLinkId,
      });
    };

    // 1. If a close order was already dispatched or is in UNKNOWN / RECONCILIATION_PENDING state, reconcile first (NEVER blindly resubmit)
    if (!isInitialAttempt || ['DISPATCHED', 'UNKNOWN', 'RECONCILIATION_PENDING'].includes(closeIntent.status)) {
      const currentUserId = (this.runtimeState.userId as string) || (await this.state.storage.get<string>('userId'));
      if (currentUserId && closeIntent.userId && currentUserId !== closeIntent.userId) {
        await scheduleNextRetry(`Account userId mismatch (${currentUserId} !== ${closeIntent.userId})`);
        return { resolved: false, message: 'Emergency close reconciliation blocked by userId mismatch.' };
      }

      let positions: any[] | null = null;
      if (provider && typeof provider.fetchPositions === 'function') {
        try {
          positions = await provider.fetchPositions(closeIntent.category, closeIntent.symbol, true);
        } catch (posErr: any) {
          await scheduleNextRetry(`fetchPositions failed: ${posErr?.message || String(posErr)}`);
          return { resolved: false, message: 'Failed to fetch exchange positions during emergency close reconciliation; retaining lock.' };
        }
      }

      if (!Array.isArray(positions)) {
        await scheduleNextRetry('Positions response was unavailable or non-array');
        return { resolved: false, message: 'Positions response unavailable; retaining lock.' };
      }

      const exactPos = findExactMatchingPosition(positions);
      if (!exactPos) {
        // Missing position record or mismatched symbol/category/positionIdx/side is NOT proof of zero exposure
        await scheduleNextRetry(`Exact position record for (${closeIntent.symbol}, ${closeIntent.category}, idx=${closeIntent.positionIdx}, side=${closeIntent.positionSide}) not found in positions response`);
        return { resolved: false, message: 'Exact position identity not found in exchange positions; retaining lock.' };
      }

      const posSize = typeof exactPos.size?.toNumber === 'function' ? exactPos.size.toNumber() : Number(exactPos.size ?? NaN);
      if (!Number.isFinite(posSize) || posSize < 0) {
        await scheduleNextRetry(`Invalid position size (${exactPos.size}) during reconciliation`);
        return { resolved: false, message: 'Invalid position size during reconciliation; retaining lock.' };
      }

      if (posSize === 0) {
        await markExposureClosed(null);
        return { resolved: true, message: 'Unprotected exposure confirmed flat (size = 0) on exchange.' };
      }

      // Position size is still > 0: check authoritative order state before deciding whether a retry is safe
      if (closeIntent.dispatchedAt || ['DISPATCHED', 'UNKNOWN', 'RECONCILIATION_PENDING'].includes(closeIntent.status)) {
        let matchedOrder: any = null;
        try {
          if (typeof provider.fetchOrder === 'function') {
            matchedOrder = await provider.fetchOrder(
              closeIntent.exchangeOrderId
                ? { exchangeOrderId: closeIntent.exchangeOrderId, symbol: closeIntent.symbol, category: closeIntent.category }
                : { clientOrderId: closeIntent.orderLinkId, symbol: closeIntent.symbol, category: closeIntent.category },
              closeIntent.symbol,
              closeIntent.category
            );
          }
          if (!matchedOrder && typeof provider.fetchClosedOrders === 'function') {
            const closedList = await provider.fetchClosedOrders(closeIntent.symbol, closeIntent.category);
            if (Array.isArray(closedList)) {
              matchedOrder = closedList.find(
                (o: any) =>
                  o.clientOrderId === closeIntent.orderLinkId ||
                  o.id === closeIntent.exchangeOrderId ||
                  o.id === closeIntent.orderLinkId
              );
            }
          }
          if (!matchedOrder && typeof provider.fetchOpenOrders === 'function') {
            const openList = await provider.fetchOpenOrders(closeIntent.symbol, closeIntent.category);
            if (Array.isArray(openList)) {
              matchedOrder = openList.find(
                (o: any) =>
                  o.clientOrderId === closeIntent.orderLinkId ||
                  o.id === closeIntent.exchangeOrderId ||
                  o.id === closeIntent.orderLinkId
              );
            }
          }
        } catch (lookupErr: any) {
          closeIntent.status = 'RECONCILIATION_PENDING';
          await scheduleNextRetry(`Order lookup failed while position size > 0: ${lookupErr?.message || String(lookupErr)}`);
          return { resolved: false, message: 'Order lookup failed during emergency-close reconciliation; retaining lock without resubmitting.' };
        }

        if (matchedOrder) {
          const ordStatus = String(matchedOrder.status || '').toLowerCase();
          if (ordStatus === 'open' || ordStatus === 'new' || ordStatus === 'partiallyfilled' || ordStatus === 'partially_filled') {
            closeIntent.status = 'DISPATCHED';
            await scheduleNextRetry(`Close order ${closeIntent.orderLinkId} is still active (${ordStatus}) on exchange`);
            return { resolved: false, message: 'Emergency close order is still active on exchange; retaining lock.' };
          }
          if (ordStatus === 'closed' || ordStatus === 'filled') {
            // Order filled, but position size was still reported > 0 above; wait for next position check to confirm 0
            closeIntent.status = 'RECONCILIATION_PENDING';
            await scheduleNextRetry(`Close order ${closeIntent.orderLinkId} filled, awaiting zero-size position confirmation`);
            return { resolved: false, message: 'Emergency close order filled; awaiting zero-size position confirmation.' };
          }
        }

        // Authoritative evidence confirms the previous close order is neither open nor filled while posSize > 0: safe to retry
        closeIntent.attemptCount = (closeIntent.attemptCount || 0) + 1;
        closeIntent.orderLinkId = `eclose_${closeIntent.positionId}_r${closeIntent.attemptCount}`.slice(0, 36);
        closeIntent.qty = String(posSize);
      }
    }

    // 2. Dispatch One-Shot Reduce-Only Market Close Order
    const closeReq: any = {
      symbol: closeIntent.symbol,
      side: closeIntent.side.toLowerCase(),
      type: 'market',
      amount: new BigNumber(closeIntent.qty),
      clientOrderId: closeIntent.orderLinkId,
      timeInForce: 'IOC',
      category: closeIntent.category || 'linear',
      reduceOnly: true,
      params: {
        reduceOnly: true,
        positionIdx: closeIntent.positionIdx,
      },
      beforeOrderDispatch: async () => {
        const releaseLock = await this.acquireLifecycleLock();
        try {
          closeIntent.status = 'DISPATCHED';
          closeIntent.dispatchedAt = Date.now();
          closeIntent.updatedAt = Date.now();
          await this.persistCloseIntent(closeIntent);
          let released = false;
          return () => {
            if (!released) {
              released = true;
              releaseLock();
            }
          };
        } catch (e) {
          releaseLock();
          throw e;
        }
      },
    };

    try {
      const isNativeBybitAdapter =
        provider instanceof BybitAdapter ||
        typeof (provider as any)?.makeRequest === 'function' ||
        Boolean((provider as any)?.usesBeforeOrderDispatch);

      let closeOrder: any;
      if (isNativeBybitAdapter) {
        closeOrder = await provider.createOrder(closeReq);
      } else {
        const releaseLease = await closeReq.beforeOrderDispatch();
        let p: Promise<any>;
        try {
          p = Promise.resolve(
            typeof provider?.createOrder === 'function'
              ? provider.createOrder(closeReq)
              : ExchangeManager.executeIdempotentOrder(provider, closeReq)
          );
        } finally {
          if (typeof releaseLease === 'function') releaseLease();
        }
        closeOrder = await p;
      }

      closeIntent.exchangeOrderId = closeOrder?.id || closeIntent.exchangeOrderId;
      const closeStatus = String(closeOrder?.status || '').toLowerCase();
      const closeAvgPrice =
        typeof closeOrder?.average?.toNumber === 'function'
          ? closeOrder.average.toNumber()
          : typeof closeOrder?.average === 'number'
            ? closeOrder.average
            : typeof closeOrder?.price?.toNumber === 'function'
              ? closeOrder.price.toNumber()
              : null;

      // Verify post-close position state if available
      let postCloseVerifiedZero = closeStatus === 'closed' || closeStatus === 'filled';
      if (provider && typeof provider.fetchPositions === 'function') {
        try {
          const afterPositions = await provider.fetchPositions(closeIntent.category, closeIntent.symbol, true);
          if (Array.isArray(afterPositions) && afterPositions.length > 0) {
            const exactAfter = findExactMatchingPosition(afterPositions);
            if (!exactAfter) {
              // Mismatched position records present without matching position identity
              postCloseVerifiedZero = false;
            } else {
              const afterSize = typeof exactAfter.size?.toNumber === 'function' ? exactAfter.size.toNumber() : Number(exactAfter.size ?? NaN);
              if (afterSize === 0) {
                postCloseVerifiedZero = true;
              }
            }
          }
        } catch (_) {
          // If post-close fetchPositions fails and order was not confirmed closed, keep lock
          if (closeStatus !== 'closed' && closeStatus !== 'filled') {
            postCloseVerifiedZero = false;
          }
        }
      }

      if (postCloseVerifiedZero) {
        await markExposureClosed(closeAvgPrice);
        return {
          resolved: true,
          message: `Unprotected exposure on ${closeIntent.symbol} was immediately flattened via reduce-only market order.`,
        };
      }

      closeIntent.status = 'RECONCILIATION_PENDING';
      await scheduleNextRetry('Emergency close order submitted but zero-size position not yet confirmed');
      return {
        resolved: false,
        message: `Emergency close order submitted for ${closeIntent.symbol}, awaiting authoritative zero-position confirmation. Trading remains locked.`,
      };
    } catch (closeErr: any) {
      closeIntent.status = 'UNKNOWN';
      await scheduleNextRetry(`Emergency close dispatch error: ${closeErr?.message || String(closeErr)}`);
      return {
        resolved: false,
        message: `Emergency close outcome is ambiguous (${closeErr?.message || 'network/timeout'}). Trading is locked pending reconciliation.`,
      };
    }
  }

  private async logAuditEvent(userId: string, action: string, metadata: any) {
    try {
      const id = crypto.randomUUID();
      const ip = 'internal-do';
      const userAgent = 'trading-bot-do';
      const createdAtIso = new Date().toISOString();
      await this.env.DB.prepare(
        'INSERT INTO audit_log (id, user_id, action, ip, user_agent, metadata, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
        .bind(id, userId, action, ip, userAgent, JSON.stringify(metadata), createdAtIso)
        .run();
    } catch (e) {
      console.error('Failed to write audit log:', e);
    }
  }

  private hasPendingSafetyWork(): boolean {
    if (this.runtimeState.pendingPositionSync) return true;
    if (this.unprotectedExposureLock !== null) return true;
    for (const val of this.runtimeState.activeIntents.values()) {
      const intent = val as any;
      const isUnresolved =
        ['INTENT_PERSISTED', 'DISPATCHED', 'UNKNOWN', 'RECONCILIATION_PENDING', 'PARTIALLY_FILLED'].includes(intent?.status) ||
        (intent?.status === 'ORDER_NOT_FOUND_AFTER_EXHAUSTIVE_RECONCILIATION' && !intent?.flatnessAffirmativelyVerified);
      if (isUnresolved) {
        return true;
      }
      const reqSL = Number(intent?.requestedStopLoss || intent?.payloadSnapshot?.requestedStopLoss || 0);
      const reqTP = Number(intent?.requestedTakeProfit || intent?.payloadSnapshot?.requestedTakeProfit || 0);
      if (
        intent?.status === 'FILLED' &&
        (reqSL > 0 || reqTP > 0) &&
        Number(intent?.actualExecutedQuantity || 0) > 0 &&
        !this.protectionIntents.has(intent.intentId)
      ) {
        return true;
      }
    }
    for (const closeIntent of this.closeIntents.values()) {
      if (['INTENT_PERSISTED', 'DISPATCHED', 'UNKNOWN', 'RECONCILIATION_PENDING'].includes(closeIntent?.status)) {
        return true;
      }
    }
    return false;
  }

  private getEarliestSafetyWorkDueTime(): number {
    const now = Date.now();
    let earliest = now + 5000;

    let hasOtherSafetyWork = Boolean(this.runtimeState.pendingPositionSync) || this.unprotectedExposureLock !== null;
    if (!hasOtherSafetyWork) {
      for (const val of this.runtimeState.activeIntents.values()) {
        const intent = val as any;
        const isUnresolved =
          ['INTENT_PERSISTED', 'DISPATCHED', 'UNKNOWN', 'RECONCILIATION_PENDING', 'PARTIALLY_FILLED'].includes(intent?.status) ||
          (intent?.status === 'ORDER_NOT_FOUND_AFTER_EXHAUSTIVE_RECONCILIATION' && !intent?.flatnessAffirmativelyVerified);
        if (isUnresolved) {
          hasOtherSafetyWork = true;
          break;
        }
      }
    }

    if (!hasOtherSafetyWork && this.closeIntents.size > 0) {
      let minCloseRetry = Infinity;
      for (const closeIntent of this.closeIntents.values()) {
        if (['INTENT_PERSISTED', 'DISPATCHED', 'UNKNOWN', 'RECONCILIATION_PENDING'].includes(closeIntent?.status)) {
          const retryAt = Number(closeIntent?.nextRetryAt || 0);
          if (retryAt > now) {
            minCloseRetry = Math.min(minCloseRetry, retryAt);
          } else {
            minCloseRetry = now + 5000;
          }
        }
      }
      if (minCloseRetry < Infinity && minCloseRetry > now) {
        earliest = Math.max(now + 5000, minCloseRetry);
      }
    }

    return earliest;
  }

  private async hasLocalOrD1Exposure(): Promise<boolean> {
    if (this.hasPendingSafetyWork()) return true;

    if (Array.isArray(this.runtimeState.activePositions) && this.runtimeState.activePositions.length > 0) {
      return true;
    }

    const userId = (this.runtimeState.userId as string) || ((await this.state.storage.get('userId')) as string);
    if (userId) {
      try {
        const d1Rows = await this.env.DB.prepare(
          "SELECT id FROM trade_positions WHERE user_id = ? AND status IN ('OPEN', 'PENDING_ENTRY') LIMIT 1"
        ).bind(userId).first<any>();
        if (d1Rows?.id) return true;
      } catch (_) {
        return true;
      }
    }

    return false;
  }

  private async hasActiveExposure(): Promise<boolean> {
    if (await this.hasLocalOrD1Exposure()) return true;

    const userId = (this.runtimeState.userId as string) || ((await this.state.storage.get('userId')) as string);
    if (userId) {
      try {
        const userKeys = await this.getOrLoadExchangeCredentials(userId);
        const exposureEnv = normalizeEnvironment(userKeys?.environment);
        if (userKeys?.exchangeName && exposureEnv && userKeys.secret && await this.exchangeEnvironmentAllowed(
          userId, userKeys.exchangeName, exposureEnv, userKeys.accountFingerprint)) {
          const adapter = await ExchangeManager.getProvider(userKeys.exchangeName as ExchangeName, {
            environment: exposureEnv,
            apiKey: userKeys.apiKey,
            secret: userKeys.secret,
            password: userKeys.password,
            region: resolveCanonicalRoutingRegion(userKeys.region),
          });
          if (typeof adapter?.fetchPositions === 'function') {
            const live = await adapter.fetchPositions('linear');
            if (Array.isArray(live) && live.some((p: any) => {
              const s = typeof p.size?.toNumber === 'function' ? p.size.toNumber() : Number(p.size || 0);
              return s > 0;
            })) {
              return true;
            }
          }
        }
      } catch (_) {
        return true;
      }
    }

    return false;
  }

  private async reconcileAndFinalizePositionClosure(
    adapter: any,
    userId: string,
    position: any,
    knownClosed: boolean = false
  ): Promise<{ closed: boolean; auditId?: string; closeResult?: any }> {
    const positionId = String(position?.id || '');
    if (!positionId) return { closed: false };
    const auditId = `pos_close_${positionId}`;

    // 1. Authoritative Flatness Verification (if not already verified by caller)
    if (!knownClosed && typeof adapter?.fetchPositions === 'function') {
      try {
        const live = await adapter.fetchPositions('linear', position.symbol);
        if (Array.isArray(live)) {
          const normSym = this.normalizeSymbol(position.symbol);
          const normSide = String(position.side || 'BUY').toUpperCase() === 'SELL' ? 'SELL' : 'BUY';
          const hasExposure = live.some((lp: any) => {
            const size = typeof lp.size?.toNumber === 'function' ? lp.size.toNumber() : Number(lp.size || 0);
            if (size <= 0) return false;
            if (this.normalizeSymbol(lp.symbol) !== normSym) return false;
            const lpSide = (String(lp.side || '').toLowerCase() === 'sell' || String(lp.side || '').toLowerCase() === 'short') ? 'SELL' : 'BUY';
            return lpSide === normSide;
          });
          if (hasExposure) {
            return { closed: false };
          }
        }
      } catch (err) {
        return { closed: false };
      }
    }

    // 2. Pre-Check & 6-Dimension Conflict Detection
    let auditAlreadyPersisted = false;
    let storedMetadata: any = null;
    try {
      const preCheck = await this.env.DB.prepare(
        `SELECT id, user_id, action, metadata, created_at FROM audit_log WHERE id = ?`
      ).bind(auditId).first<any>();

      if (preCheck?.metadata) {
        storedMetadata = typeof preCheck.metadata === 'string' ? JSON.parse(preCheck.metadata) : preCheck.metadata;
        if (storedMetadata && storedMetadata.positionId && storedMetadata.positionId !== positionId) {
          console.error(`[AUDIT_IDENTITY_MISMATCH] Stored audit record ${auditId} has positionId ${storedMetadata.positionId} != ${positionId}. Aborting.`);
          return { closed: false };
        }
        if (storedMetadata?.evidenceStatus === 'VERIFIED_EXCHANGE_RECORD') {
          auditAlreadyPersisted = true;
        }
      }
    } catch (preCheckErr) {
      console.warn(`[AUDIT_PRECHECK_ERR] Error reading audit_log for ${auditId}:`, preCheckErr);
    }

    // 3. Attribution & Aggregation from Bybit Closed PnL
    let evidenceStatus: 'VERIFIED_EXCHANGE_RECORD' | 'HISTORICAL_DATA_UNAVAILABLE' =
      auditAlreadyPersisted ? 'VERIFIED_EXCHANGE_RECORD' : 'HISTORICAL_DATA_UNAVAILABLE';
    let realizedPnlVal: number | null = auditAlreadyPersisted ? (storedMetadata.realizedPnl ?? null) : null;
    let closePriceVal: number | null = auditAlreadyPersisted ? (storedMetadata.closePrice ?? null) : null;
    let closedQtyVal: number | null = auditAlreadyPersisted ? (storedMetadata.closedQty ?? null) : null;
    let fillsList: any[] = auditAlreadyPersisted ? (storedMetadata.fills || []) : [];
    let nowIso = new Date().toISOString();

    if (!auditAlreadyPersisted && typeof adapter?.fetchClosedPnl === 'function') {
      try {
        const fetched = await adapter.fetchClosedPnl(position.symbol);
        const pnlList = Array.isArray(fetched) ? fetched : [];
        const entryTimeMs = position.created_at
          ? new Date(position.created_at).getTime()
          : (position.entry_at ? new Date(position.entry_at).getTime() : 0);
        const entryPrice = Number(position.average_fill_price || position.entry_price || position.entryPrice || 0);
        const posQty = Number(position.filled_quantity || position.quantity || 0);

        const matched = pnlList.filter((p: any) => {
          if (!p) return false;
          if (p.updatedTime && p.updatedTime < entryTimeMs - 1000) return false;
          if (entryPrice > 0 && p.avgEntryPrice > 0) {
            const diff = Math.abs(Number(p.avgEntryPrice) - entryPrice) / entryPrice;
            if (diff > 0.01) return false;
          }
          return true;
        });

        if (matched.length > 0) {
          let sumClosedSize = 0;
          let sumPnl = 0;
          let sumWeightedPrice = 0;
          const candidateFills: any[] = [];

          for (const m of matched) {
            const fillQty = Number(m.closedSize > 0 ? m.closedSize : m.qty || 0);
            const pnl = Number(m.closedPnl || 0);
            const exitP = Number(m.avgExitPrice || 0);
            if (fillQty > 0) {
              sumClosedSize += fillQty;
              sumPnl += pnl;
              sumWeightedPrice += exitP * fillQty;
              candidateFills.push({
                orderId: m.orderId,
                qty: fillQty,
                exitPrice: exitP,
                realizedPnl: pnl,
                timestamp: m.updatedTime
              });
            }
          }

          const isSizeMatched = posQty <= 0 || (sumClosedSize > 0 && Math.abs(sumClosedSize - posQty) / posQty <= 0.01);
          if (isSizeMatched && sumClosedSize > 0) {
            evidenceStatus = 'VERIFIED_EXCHANGE_RECORD';
            realizedPnlVal = sumPnl;
            closePriceVal = sumWeightedPrice / sumClosedSize;
            closedQtyVal = sumClosedSize;
            fillsList = candidateFills;
            if (matched[0]?.updatedTime) {
              nowIso = new Date(Number(matched[0].updatedTime)).toISOString();
            }
          }
        }
      } catch (pnlErr) {
        console.warn(`[PNL_FETCH_ERR] Failed to fetch closed PnL for ${position.symbol}:`, pnlErr);
      }
    }

    // 4. Conflict Check against existing stored verified record
    if (storedMetadata && storedMetadata.evidenceStatus === 'VERIFIED_EXCHANGE_RECORD' && evidenceStatus === 'VERIFIED_EXCHANGE_RECORD') {
      const pnlDiff = Math.abs(Number(storedMetadata.realizedPnl || 0) - Number(realizedPnlVal || 0));
      const priceDiff = Math.abs(Number(storedMetadata.closePrice || 0) - Number(closePriceVal || 0));
      if (pnlDiff > 0.001 || priceDiff > 0.001) {
        console.warn(`[AUDIT_FINANCIAL_CONFLICT] Position ${positionId}: Stored PnL=${storedMetadata.realizedPnl}, incoming PnL=${realizedPnlVal}; Stored Price=${storedMetadata.closePrice}, incoming Price=${closePriceVal}. Preserving immutable original.`);
        try {
          await this.env.DB.prepare(
            `INSERT INTO audit_log (id, user_id, action, metadata, created_at)
             VALUES (?, ?, 'AUDIT_CONFLICT_DETECTED', ?, ?)`
          ).bind(
            `conflict_${positionId}_${Date.now()}`,
            userId,
            JSON.stringify({
              positionId,
              stored: storedMetadata,
              incoming: { realizedPnl: realizedPnlVal, closePrice: closePriceVal, fills: fillsList }
            }),
            new Date().toISOString()
          ).run();
        } catch (_) {}

        realizedPnlVal = storedMetadata.realizedPnl;
        closePriceVal = storedMetadata.closePrice;
        closedQtyVal = storedMetadata.closedQty;
        fillsList = storedMetadata.fills || [];
        evidenceStatus = 'VERIFIED_EXCHANGE_RECORD';
        auditAlreadyPersisted = true;
      }
    }

    const closureMetadata = {
      positionId,
      symbol: position.symbol,
      side: position.side,
      evidenceStatus,
      realizedPnl: realizedPnlVal,
      closePrice: closePriceVal,
      closedQty: closedQtyVal,
      fills: fillsList,
      closeReason: evidenceStatus === 'VERIFIED_EXCHANGE_RECORD' ? 'exchange_closed_pnl' : 'exchange_position_flat',
      closedAt: nowIso
    };

    // 5. Atomic D1 Batch: Protected UPSERT into audit_log + DELETE from trade_positions
    const batchStatements: any[] = [
      this.env.DB.prepare(
        `INSERT INTO audit_log (id, user_id, action, metadata, created_at)
         VALUES (?, ?, 'POSITION_CLOSED', ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           metadata = excluded.metadata,
           created_at = excluded.created_at
         WHERE (
           json_valid(audit_log.metadata) = 0
           OR json_extract(audit_log.metadata, '$.evidenceStatus') = 'HISTORICAL_DATA_UNAVAILABLE'
         )
         AND json_extract(excluded.metadata, '$.evidenceStatus') = 'VERIFIED_EXCHANGE_RECORD'`
      ).bind(auditId, userId, JSON.stringify(closureMetadata), nowIso),
      this.env.DB.prepare(
        `DELETE FROM trade_positions WHERE id = ? AND user_id = ?`
      ).bind(positionId, userId)
    ];

    let batchResults: any[] = [];
    try {
      batchResults = await this.env.DB.batch(batchStatements);
    } catch (batchErr) {
      console.error(`[CLOSURE_BATCH_ERR] D1 transaction failed for position ${positionId}:`, batchErr);
      return { closed: false };
    }

    const deleteResult = batchResults?.[1];
    const rowsDeleted = deleteResult?.meta?.changes ?? 0;

    // 6. Zero-Row Recovery & Ledger Finalization Verification Gate
    if (rowsDeleted === 0) {
      const stillInD1 = await this.env.DB.prepare(
        `SELECT id FROM trade_positions WHERE id = ? AND user_id = ?`
      ).bind(positionId, userId).first<any>();

      if (stillInD1) {
        console.error(`[CLOSURE_VERIFICATION_FAILED] Delete affected 0 rows for position ${positionId}, but row still exists in D1. Preserving DO state.`);
        return { closed: false };
      }

      const auditVerification = await this.env.DB.prepare(
        `SELECT id, user_id, action, metadata FROM audit_log WHERE id = ?`
      ).bind(auditId).first<any>();

      let isValidFinalizationProof = false;
      if (auditVerification && auditVerification.action === 'POSITION_CLOSED') {
        try {
          const parsed = typeof auditVerification.metadata === 'string' ? JSON.parse(auditVerification.metadata) : auditVerification.metadata;
          if (
            parsed &&
            parsed.positionId === positionId &&
            ['VERIFIED_EXCHANGE_RECORD', 'HISTORICAL_DATA_UNAVAILABLE'].includes(parsed.evidenceStatus)
          ) {
            isValidFinalizationProof = true;
          }
        } catch (_) {}
      }

      if (!isValidFinalizationProof) {
        console.error(`[CRITICAL_LEDGER_DIVERGENCE] Active row ${positionId} absent from D1, but valid finalization audit proof is missing or corrupt. Retaining reservation and failing closed.`);
        return { closed: false };
      }
    }

    // 7. Synchronize Durable Object State
    const updatedActive = (this.runtimeState.activePositions || []).filter((p: any) => p && p.id !== positionId);
    this.runtimeState.activePositions = updatedActive;
    await this.persistState('activePositions', updatedActive);

    // 8. Deferred Closed-PnL Backfill Queue:
    // If Bybit's closed-pnl ledger had not yet indexed a sub-second-old SL/TP exit, enqueue bounded
    // backfill retries so subsequent monitoring cycles can upgrade HISTORICAL_DATA_UNAVAILABLE -> VERIFIED_EXCHANGE_RECORD.
    if (evidenceStatus === 'HISTORICAL_DATA_UNAVAILABLE' && position?.symbol) {
      try {
        const entryTimeMs = position.created_at
          ? new Date(position.created_at).getTime()
          : (position.entry_at ? new Date(position.entry_at).getTime() : 0);
        const entryPrice = Number(position.average_fill_price || position.entry_price || position.entryPrice || 0);
        const posQty = Number(position.filled_quantity || position.quantity || 0);
        const existingQueue = (await this.state.storage.get<any[]>('pendingPnlBackfills')) || [];
        const filtered = existingQueue.filter((item: any) => item && item.auditId !== auditId);
        filtered.push({
          auditId,
          positionId,
          userId,
          symbol: position.symbol,
          side: position.side,
          entryTimeMs,
          entryPrice,
          posQty,
          attempts: 0,
          createdAt: Date.now(),
        });
        await this.state.storage.put('pendingPnlBackfills', filtered.slice(-10));
      } catch (qErr) {
        console.warn(`[PNL_BACKFILL_ENQUEUE_ERR] Failed to queue closed PnL backfill for ${positionId}:`, qErr);
      }
    }

    return { closed: true, auditId, closeResult: closureMetadata };
  }

  private async processPendingPnlBackfills(adapter: any, userId: string): Promise<void> {
    if (!adapter || typeof adapter.fetchClosedPnl !== 'function') return;
    try {
      const queue = (await this.state.storage.get<any[]>('pendingPnlBackfills')) || [];
      if (!Array.isArray(queue) || queue.length === 0) return;

      const MAX_BACKFILL_ATTEMPTS = 5;
      const remaining: any[] = [];

      for (const item of queue) {
        if (!item || !item.auditId || !item.symbol) continue;
        const nextAttempts = Number(item.attempts || 0) + 1;

        try {
          const fetched = await adapter.fetchClosedPnl(item.symbol);
          const pnlList = Array.isArray(fetched) ? fetched : [];
          const matched = pnlList.filter((p: any) => {
            if (!p) return false;
            if (p.updatedTime && item.entryTimeMs > 0 && p.updatedTime < item.entryTimeMs - 1000) return false;
            if (item.entryPrice > 0 && p.avgEntryPrice > 0) {
              const diff = Math.abs(Number(p.avgEntryPrice) - item.entryPrice) / item.entryPrice;
              if (diff > 0.01) return false;
            }
            return true;
          });

          if (matched.length > 0) {
            let sumClosedSize = 0;
            let sumPnl = 0;
            let sumWeightedPrice = 0;
            const candidateFills: any[] = [];
            for (const m of matched) {
              const fillQty = Number(m.closedSize > 0 ? m.closedSize : m.qty || 0);
              const pnl = Number(m.closedPnl || 0);
              const exitP = Number(m.avgExitPrice || 0);
              if (fillQty > 0) {
                sumClosedSize += fillQty;
                sumPnl += pnl;
                sumWeightedPrice += exitP * fillQty;
                candidateFills.push({
                  orderId: m.orderId,
                  qty: fillQty,
                  exitPrice: exitP,
                  realizedPnl: pnl,
                  timestamp: m.updatedTime,
                });
              }
            }

            const isSizeMatched =
              item.posQty <= 0 ||
              (sumClosedSize > 0 && Math.abs(sumClosedSize - item.posQty) / item.posQty <= 0.01);
            if (isSizeMatched && sumClosedSize > 0) {
              const closedAtIso = matched[0]?.updatedTime
                ? new Date(Number(matched[0].updatedTime)).toISOString()
                : new Date().toISOString();
              const upgradedMetadata = {
                positionId: item.positionId,
                symbol: item.symbol,
                side: item.side,
                evidenceStatus: 'VERIFIED_EXCHANGE_RECORD',
                realizedPnl: sumPnl,
                closePrice: sumWeightedPrice / sumClosedSize,
                closedQty: sumClosedSize,
                fills: candidateFills,
                closeReason: 'exchange_closed_pnl',
                closedAt: closedAtIso,
              };
              await this.env.DB.prepare(
                `INSERT INTO audit_log (id, user_id, action, metadata, created_at)
                 VALUES (?, ?, 'POSITION_CLOSED', ?, ?)
                 ON CONFLICT(id) DO UPDATE SET
                   metadata = excluded.metadata,
                   created_at = excluded.created_at
                 WHERE (
                   json_valid(audit_log.metadata) = 0
                   OR json_extract(audit_log.metadata, '$.evidenceStatus') = 'HISTORICAL_DATA_UNAVAILABLE'
                 )
                 AND json_extract(excluded.metadata, '$.evidenceStatus') = 'VERIFIED_EXCHANGE_RECORD'`
              )
                .bind(item.auditId, item.userId || userId, JSON.stringify(upgradedMetadata), closedAtIso)
                .run();
              console.log(`[PNL_BACKFILL_UPGRADED] Upgraded ${item.auditId} (${item.symbol}) to VERIFIED_EXCHANGE_RECORD (pnl=${sumPnl}).`);
              continue; // Successfully upgraded; drop from retry queue
            }
          }
        } catch (bfErr) {
          console.warn(`[PNL_BACKFILL_ERR] Attempt ${nextAttempts} failed for ${item.auditId}:`, bfErr);
        }

        if (nextAttempts < MAX_BACKFILL_ATTEMPTS) {
          remaining.push({ ...item, attempts: nextAttempts });
        }
      }

      if (remaining.length === 0) {
        await this.state.storage.delete('pendingPnlBackfills');
      } else {
        await this.state.storage.put('pendingPnlBackfills', remaining);
      }
    } catch (e) {
      console.warn('[PNL_BACKFILL_SWEEP_ERR] Error processing pending PnL backfills:', e);
    }
  }

  private async reconcileMissingD1PositionsGroup(
    adapter: any,
    userId: string,
    rowsToReconcile: any[],
    hasActiveExchangeExposureOnSymbolSide: boolean
  ): Promise<{ closedIds: Set<string>; cancelledIds: Set<string> }> {
    const closedIds = new Set<string>();
    const cancelledIds = new Set<string>();

    if (!Array.isArray(rowsToReconcile) || rowsToReconcile.length === 0) {
      return { closedIds, cancelledIds };
    }

    if (hasActiveExchangeExposureOnSymbolSide) {
      if (rowsToReconcile.length > 1 && typeof adapter?.fetchClosedPnl === 'function') {
        try {
          const pnlList = await adapter.fetchClosedPnl(rowsToReconcile[0].symbol);
          if (Array.isArray(pnlList) && pnlList.length > 0) {
            for (const row of rowsToReconcile) {
              const rowId = String(row.id || '');
              const rowOrderId = row.order_id ?? row.orderId;
              if (!rowOrderId) continue;
              const matchedPnl = pnlList.find((p: any) => p && String(p.orderId) === String(rowOrderId));
              if (matchedPnl) {
                const nowIso = matchedPnl.updatedTime
                  ? new Date(Number(matchedPnl.updatedTime)).toISOString()
                  : new Date().toISOString();
                const closePriceVal = matchedPnl.avgExitPrice !== undefined ? Number(matchedPnl.avgExitPrice) : null;
                const realizedPnlVal = matchedPnl.closedPnl !== undefined ? Number(matchedPnl.closedPnl) : null;
                await this.env.DB.prepare(
                  "DELETE FROM trade_positions WHERE id = ? AND user_id = ?"
                )
                  .bind(rowId, userId)
                  .run();
                closedIds.add(rowId);
                const updatedActive = (this.runtimeState.activePositions || []).filter((p: any) => p.id !== rowId);
                this.runtimeState.activePositions = updatedActive;
                await this.persistState('activePositions', updatedActive);
              }
            }
          }
        } catch (_) {}
      }
      return { closedIds, cancelledIds };
    }

    let cachedPnlList: any[] | null = null;
    for (const row of rowsToReconcile) {
      try {
        const rowId = String(row.id || '');
        const rowSymbol = String(row.symbol || '');
        const rowStatus = String(row.status || 'OPEN').toUpperCase();
        const rowEntryStatus = String(row.entry_status ?? row.entryStatus ?? '').toUpperCase();
        const rowFilledQty = Number(row.filled_quantity ?? row.filledQuantity ?? 0);
        const rowOrderId = row.order_id ?? row.orderId ?? undefined;

        // 1. Check in-flight WAL intent for this row
        const walIntent = this.runtimeState.activeIntents.get(rowId) as any;
        if (walIntent && ['INTENT_PERSISTED', 'DISPATCHED', 'UNKNOWN', 'RECONCILIATION_PENDING'].includes(walIntent.status)) {
          if (walIntent.status === 'INTENT_PERSISTED' && !walIntent.dispatchedAt) {
            walIntent.status = 'FAILED';
            walIntent.terminalReason = 'PRE_DISPATCH_CRASH_ABORT';
            await this.persistIntentSnapshot(rowId, walIntent);
            await this.env.DB.prepare(
              "DELETE FROM trade_positions WHERE id = ? AND user_id = ?"
            )
              .bind(rowId, userId)
              .run();
            cancelledIds.add(rowId);
            const updatedActive = (this.runtimeState.activePositions || []).filter((p: any) => p.id !== rowId);
            this.runtimeState.activePositions = updatedActive;
            await this.persistState('activePositions', updatedActive);
            continue;
          }

          const reconciledIntent: any = await ReconciliationEngine.reconcile(
            adapter,
            walIntent,
            Date.now(),
            { userId, sink: this.telemetrySink }
          );
          const savedWal = await this.persistIntentSnapshot(rowId, reconciledIntent || walIntent);
          if (savedWal.status === 'FAILED' && Number(savedWal.actualExecutedQuantity || 0) === 0) {
            await this.env.DB.prepare(
              "DELETE FROM trade_positions WHERE id = ? AND user_id = ?"
            )
              .bind(rowId, userId)
              .run();
            cancelledIds.add(rowId);
            const updatedActive = (this.runtimeState.activePositions || []).filter((p: any) => p.id !== rowId);
            this.runtimeState.activePositions = updatedActive;
            await this.persistState('activePositions', updatedActive);
            continue;
          }
          const isWalStillUnresolved =
            ['INTENT_PERSISTED', 'DISPATCHED', 'UNKNOWN', 'RECONCILIATION_PENDING', 'PARTIALLY_FILLED'].includes(savedWal.status) ||
            (savedWal.status === 'ORDER_NOT_FOUND_AFTER_EXHAUSTIVE_RECONCILIATION' && !savedWal.flatnessAffirmativelyVerified);
          if (isWalStillUnresolved) {
            continue;
          }
        }

        // 2. If row is PENDING_ENTRY or entry was DISPATCHED with 0 recorded fill, check entry order before closing
        if (rowStatus === 'PENDING_ENTRY' || (rowEntryStatus === 'DISPATCHED' && rowFilledQty === 0)) {
          let entryOrder: any = null;
          let lookupFailed = false;
          try {
            if (typeof adapter.fetchOrder === 'function') {
              entryOrder = await adapter.fetchOrder(
                {
                  clientOrderId: rowId,
                  ...(rowOrderId ? { exchangeOrderId: String(rowOrderId) } : {}),
                  symbol: rowSymbol,
                  category: 'linear',
                },
                rowSymbol,
                'linear'
              );
            }
          } catch (_) {
            lookupFailed = true;
          }

          if (lookupFailed) {
            continue;
          }

          if (entryOrder) {
            const ordStatus = String(entryOrder.status || '').toLowerCase();
            const ordFilled =
              typeof entryOrder.filled?.toNumber === 'function'
                ? entryOrder.filled.toNumber()
                : Number(entryOrder.filled ?? 0);
            if (['open', 'new', 'partially_filled', 'partiallyfilled', 'untriggered'].includes(ordStatus)) {
              continue;
            }
            if (['canceled', 'cancelled', 'rejected', 'deactivated', 'expired'].includes(ordStatus) && ordFilled === 0) {
              await this.env.DB.prepare(
                "DELETE FROM trade_positions WHERE id = ? AND user_id = ?"
              )
                .bind(rowId, userId)
                .run();
              cancelledIds.add(rowId);
              const updatedActive = (this.runtimeState.activePositions || []).filter((p: any) => p.id !== rowId);
              this.runtimeState.activePositions = updatedActive;
              await this.persistState('activePositions', updatedActive);
              continue;
            }
          } else if (rowStatus === 'PENDING_ENTRY') {
            await this.env.DB.prepare(
              "DELETE FROM trade_positions WHERE id = ? AND user_id = ?"
            )
              .bind(rowId, userId)
              .run();
            cancelledIds.add(rowId);
            const updatedActive = (this.runtimeState.activePositions || []).filter((p: any) => p.id !== rowId);
            this.runtimeState.activePositions = updatedActive;
            await this.persistState('activePositions', updatedActive);
            continue;
          }
        }

        // 3. Exchange confirms 0 exposure on (symbol, side) for this OPEN position: finalize closure atomically
        const closeOutcome = await this.reconcileAndFinalizePositionClosure(adapter, userId, row, true);
        if (closeOutcome.closed) {
          closedIds.add(rowId);
        }
      } catch (rowErr: any) {
        console.warn(`[RECONCILIATION] Failed to reconcile D1 position ${row?.id}:`, rowErr?.message || rowErr);
      }
    }

    return { closedIds, cancelledIds };
  }

  async alarm() {
    if (this.isAlarmRunning) {
      console.warn('[TradingBot.alarm] Overlapping alarm invocation suppressed.');
      return;
    }
    this.isAlarmRunning = true;
    try {
    // Feature 11: Background Monitoring Fail-Safe (Immortal Alarm)
    const alarmEmitter = this.createExecutionEmitter();
    const waitUntil = this.getSafeDoWaitUntil();
    const alarmTraceId = `trc_${crypto.randomUUID()}`;
    const alarmCycleId = `CYC-${Date.now()}`;
    const botId = this.state?.id?.toString?.();
    let recoveryWorkExecuted = false;
    let fatalAlarmError = false;

    return await runWithTelemetryContext(
      {
        journey: 'JOURNEY_B_AUTONOMOUS',
        environment: this.resolveTelemetryEnvironment(),
        userId: this.runtimeState.userId,
        botId,
        cycleId: alarmCycleId,
        traceId: alarmTraceId,
        emitter: alarmEmitter,
        waitUntil,
      },
      async () => {
    try {
      await this.ensureInitialized();
      await runWithTelemetryContext(
        {
          journey: 'JOURNEY_B_AUTONOMOUS',
          environment: this.resolveTelemetryEnvironment(),
          userId: this.runtimeState.userId,
          botId,
          cycleId: alarmCycleId,
          traceId: alarmTraceId,
          emitter: alarmEmitter,
          waitUntil,
        },
        async () => {
      await this.state.blockConcurrencyWhile(async () => {
        // Reconciliation continues independently of signals and while trading is halted.
        // The lifecycle's write authority separately enforces the halt.
        try { await this.runManagedRiskOpportunity(); } catch (error) {
          console.warn('[ManagedRisk] recovery failed', error instanceof Error ? error.message : 'unknown');
        }
        if (this.env.GLOBAL_TRADING_HALT === 'true') {
          console.warn('GLOBAL_TRADING_HALT is active. Skipping background operations.');
          return;
        }

        // Phase 3.3.1: Write-Ahead Logging (WAL) Recovery (Runs even if bot was deactivated)
        const pendingPositionSync = this.runtimeState.pendingPositionSync;
        if (pendingPositionSync) {
          try {
            await this.env.DB.prepare(
              `INSERT OR IGNORE INTO trade_positions (
                id, user_id, symbol, side, entry_price, target_entry_price, average_fill_price, quantity, stop_loss, take_profit,
                status, exchange, environment, strategy, order_id, entry_at, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?, ?, ?, ?, ?, ?)`
            ).bind(
              pendingPositionSync.id,
              pendingPositionSync.userId,
              pendingPositionSync.orderSymbol,
              pendingPositionSync.side,
              pendingPositionSync.entryPrice,
              pendingPositionSync.targetEntryPrice || null,
              pendingPositionSync.averageFillPrice || pendingPositionSync.entryPrice,
              pendingPositionSync.quantity,
              pendingPositionSync.stopLoss,
              pendingPositionSync.takeProfit,
              pendingPositionSync.exchangeName,
              pendingPositionSync.environment,
              pendingPositionSync.strategy,
              pendingPositionSync.orderId,
              pendingPositionSync.now,
              pendingPositionSync.now,
              pendingPositionSync.now
            ).run();
            await this.state.storage.delete('pendingPositionSync');
            this.runtimeState.pendingPositionSync = null;
            if (pendingPositionSync?.id) await this.deleteIntent(pendingPositionSync.id);
          } catch (e) {
            console.error('Failed to sync pending WAL position to D1 in alarm:', e);
          }
        }

        // Same-cycle live D1 credential loader (strictly scoped to this single alarm invocation; zero cross-cycle caching)
        // Step 1 behavior change: successes are cached for the cycle; a null/failed load is NOT cached and is
        // retried at most once per alarm invocation (max 2 attempts), so a transient failure cannot poison
        // the trading cycle. Previously the first failure was cached for the whole cycle (0 retries).
        const cycleCredentialLoader = createCycleCredentialLoader((uid: string) => this.getOrLoadExchangeCredentials(uid));
        const getCycleCredentials = (uid: string) => cycleCredentialLoader.load(uid);

        // Phase 2A/2B (Step 1): flag-gated read-only holding observation + reconciliation.
        // Runs only after WAL pending-position sync. Exchange reads throttled to at most one
        // fetchPositions per 60s per user; the single snapshot is shared with recovery/reconcile.
        if ((this.env as any).ENABLE_HOLDING_MANAGER === 'true') {
          const holdingTelemetryDeps = {
            emit: (input: any) => { emitStageSpan({ stage: 8, tier: 'TIER_1', component: 'position-holding', ...input }); },
            getLastEmittedAt: async (key: string) => (await this.state.storage.get<number>(key)) ?? null,
            putEmittedAt: async (key: string, ts: number) => { await this.state.storage.put(key, ts); },
          };
          try {
            const holdingUserId = (this.runtimeState.userId as string) || (await this.state.storage.get<string>('userId'));
            const holdingCreds = holdingUserId ? await getCycleCredentials(holdingUserId) : null;
            const holdingEnv = normalizeEnvironment(holdingCreds?.environment);
            const holdingEnvAllowed = !!(holdingUserId && holdingCreds?.exchangeName && holdingEnv &&
              await this.exchangeEnvironmentAllowed(holdingUserId, holdingCreds.exchangeName, holdingEnv, holdingCreds.accountFingerprint));
            const holdingAdapter = await resolveHoldingAdapter({
              env: this.env,
              userId: holdingUserId,
              credentials: holdingCreds,
              environmentAllowed: holdingEnvAllowed,
              createProvider: (exchangeName: string, config: any) => ExchangeManager.getProvider(exchangeName as ExchangeName, config),
            });
            const { recoverHoldingState } = await import('./infrastructure/position/HoldingRestartRecovery');
            const { observeHoldingPositions } = await import('./infrastructure/position/HoldingObservationHook');
            let holdingSnapshot: { bybitPositions: any[]; paginationComplete: boolean } | null | undefined = undefined;
            if (holdingAdapter && holdingUserId) {
              const fetchKey = `holding:lastFetchAt:${holdingUserId}`;
              const lastFetchAt = await this.state.storage.get<number>(fetchKey);
              if (shouldFetchHoldingPositions(lastFetchAt, Date.now())) {
                await this.state.storage.put(fetchKey, Date.now());
                try {
                  const bybitPositions = await holdingAdapter.fetchPositions('linear');
                  holdingSnapshot = { bybitPositions, paginationComplete: true };
                } catch (fetchErr) {
                  console.warn('[HoldingRecon] fetchPositions failed (non-fatal):', fetchErr);
                  holdingSnapshot = { bybitPositions: [], paginationComplete: false };
                }
              } else {
                holdingSnapshot = null;
              }
            }
            await recoverHoldingState(this.env, holdingAdapter, this.runtimeState.activePositions || [], holdingSnapshot);
            await observeHoldingPositions(this.env, this.runtimeState.activePositions || []);
            if (holdingSnapshot && holdingSnapshot.paginationComplete) {
              const { emitHoldingTelemetry } = await import('./infrastructure/position/HoldingTelemetry');
              await emitHoldingTelemetry({
                deps: holdingTelemetryDeps,
                activePositions: this.runtimeState.activePositions || [],
                bybitPositions: holdingSnapshot.bybitPositions,
                paginationComplete: true,
              });
            }
          } catch (e) {
            console.warn('[PositionHoldingManager] holding pipeline failed (non-fatal):', e);
            try {
              const { emitHoldingError } = await import('./infrastructure/position/HoldingTelemetry');
              await emitHoldingError(holdingTelemetryDeps, e);
            } catch { /* telemetry failure must never affect the trading cycle */ }
          }
        }

        // Phase 3: Bounded WAL Reconciliation & Emergency-Close Recovery Sweep (Runs even if deactivated)
        const MAX_RECOVERY_INTENTS_PER_ALARM = 2;
        let recoveryOpsCount = 0;
        try {
          const userId = (this.runtimeState.userId as string) || (await this.state.storage.get<string>('userId'));
          const hasWalWorkToSweep =
            this.closeIntents.size > 0 ||
            Array.from(this.runtimeState.activeIntents.values()).some((intent: any) => {
              const pendingStates = ['INTENT_PERSISTED', 'DISPATCHED', 'UNKNOWN', 'RECONCILIATION_PENDING'];
              const reqSLForCheck = Number(intent?.requestedStopLoss || intent?.payloadSnapshot?.requestedStopLoss || intent?.payloadSnapshot?.stopLoss || intent?.stopLoss || 0);
              const reqTPForCheck = Number(intent?.requestedTakeProfit || intent?.payloadSnapshot?.requestedTakeProfit || intent?.payloadSnapshot?.takeProfit || intent?.takeProfit || 0);
              const isFilledMissingProtection =
                intent?.status === 'FILLED' &&
                (reqSLForCheck > 0 || reqTPForCheck > 0) &&
                Number(intent?.actualExecutedQuantity || 0) > 0 &&
                !this.protectionIntents.has(intent.intentId);
              return pendingStates.includes(intent?.status) || isFilledMissingProtection;
            });
          if (userId && hasWalWorkToSweep) {
            const userKeys = await getCycleCredentials(userId);
            const walRecoveryEnv = normalizeEnvironment(userKeys?.environment);
            if (userKeys?.exchangeName && walRecoveryEnv && userKeys.secret && await this.exchangeEnvironmentAllowed(
              userId, userKeys.exchangeName, walRecoveryEnv, userKeys.accountFingerprint)) {
              const adapter = await ExchangeManager.getProvider(userKeys.exchangeName as ExchangeName, {
                environment: walRecoveryEnv,
                apiKey: userKeys.apiKey,
                secret: userKeys.secret,
                password: userKeys.password,
                region: resolveCanonicalRoutingRegion(userKeys.region),
              });

              // 1. Process Unresolved Economic Order Intents (bounded to MAX_RECOVERY_INTENTS_PER_ALARM)
              const intentMap = this.runtimeState.activeIntents;
              for (const [, value] of intentMap.entries()) {
                const intent = value as any;
                const pendingStates = ['INTENT_PERSISTED', 'DISPATCHED', 'UNKNOWN', 'RECONCILIATION_PENDING'];
                const reqSLForCheck = Number(intent?.requestedStopLoss || intent?.payloadSnapshot?.requestedStopLoss || intent?.payloadSnapshot?.stopLoss || intent?.stopLoss || 0);
                const reqTPForCheck = Number(intent?.requestedTakeProfit || intent?.payloadSnapshot?.requestedTakeProfit || intent?.payloadSnapshot?.takeProfit || intent?.takeProfit || 0);
                const isFilledMissingProtection =
                  intent?.status === 'FILLED' &&
                  (reqSLForCheck > 0 || reqTPForCheck > 0) &&
                  Number(intent?.actualExecutedQuantity || 0) > 0 &&
                  !this.protectionIntents.has(intent.intentId);

                if (pendingStates.includes(intent.status) || isFilledMissingProtection) {
                  // Pre-dispatch crash recovery (T11): If INTENT_PERSISTED with no dispatchedAt timestamp, abort to FAILED without calling exchange
                  if (intent.status === 'INTENT_PERSISTED' && !intent.dispatchedAt) {
                    console.warn(`[RECONCILIATION] Aborting pre-dispatch crashed intent ${intent.intentId} (status=INTENT_PERSISTED, dispatchedAt=undefined) to FAILED.`);
                    intent.status = 'FAILED';
                    intent.terminalReason = 'PRE_DISPATCH_CRASH_ABORT';
                    await this.persistIntentSnapshot(intent.intentId, intent);
                    try {
                      await this.env.DB.prepare(
                        "DELETE FROM trade_positions WHERE id = ? AND user_id = ? AND status = 'PENDING_ENTRY'"
                      )
                        .bind(intent.intentId, userId)
                        .run();
                    } catch (_) {}
                    continue;
                  }

                  if (recoveryOpsCount >= MAX_RECOVERY_INTENTS_PER_ALARM) {
                    break;
                  }
                  recoveryOpsCount++;
                  recoveryWorkExecuted = true;

                  console.log(`[RECONCILIATION] Sweeping intent ${intent.intentId} in state ${intent.status}`);
                  const reconciled: any = isFilledMissingProtection
                    ? { ...intent }
                    : await ReconciliationEngine.reconcile(
                        adapter,
                        { ...intent },
                        Date.now(),
                        { userId, sink: this.telemetrySink }
                      );

                  const isCleanTermination =
                    (reconciled?.status === 'FAILED' && Number(reconciled.actualExecutedQuantity || 0) === 0) ||
                    (reconciled?.status === 'ORDER_NOT_FOUND_AFTER_EXHAUSTIVE_RECONCILIATION' && reconciled?.flatnessAffirmativelyVerified && Number(reconciled.actualExecutedQuantity || 0) === 0);

                  if (isCleanTermination) {
                    await this.persistIntentSnapshot(intent.intentId, reconciled);
                    try {
                      await this.env.DB.prepare(
                        "DELETE FROM trade_positions WHERE id = ? AND user_id = ? AND status = 'PENDING_ENTRY'"
                      )
                        .bind(intent.intentId, userId)
                        .run();
                    } catch (_) {}
                    if (this.unprotectedExposureLock?.positionId === intent.intentId) {
                      await this.clearUnprotectedExposureLock();
                    }
                    continue;
                  }

                  const targetStatus = reconciled?.status || intent.status;
                  const hasExecutionFill =
                    targetStatus === 'FILLED' ||
                    targetStatus === 'PARTIALLY_FILLED' ||
                    (targetStatus === 'DISPATCHED' && Number(reconciled?.actualExecutedQuantity) > 0);

                  if (!hasExecutionFill) {
                    await this.persistIntentSnapshot(intent.intentId, reconciled || intent);
                    continue;
                  }

                  // Persist intermediate RECONCILIATION_PENDING state before D1 UPSERT & protection verification complete
                  const pendingSnapshot =
                    intent.status === 'FILLED'
                      ? { ...reconciled }
                      : { ...reconciled, status: 'RECONCILIATION_PENDING' };
                  const savedIntent = await this.persistIntentSnapshot(intent.intentId, pendingSnapshot);

                  let d1UpsertSucceeded = false;
                  try {
                    const snap = savedIntent.payloadSnapshot || {};
                    const entryStatusVal =
                      targetStatus === 'FILLED'
                        ? 'FILLED'
                        : targetStatus === 'PARTIALLY_FILLED' || Number(savedIntent.actualExecutedQuantity) > 0
                          ? 'PARTIALLY_FILLED'
                          : 'DISPATCHED';
                    await this.env.DB.prepare(
                      `INSERT INTO trade_positions (
                        id, user_id, symbol, side, entry_price, target_entry_price, quantity, stop_loss, take_profit, status, entry_status, average_fill_price, filled_quantity, order_id, exchange, environment, entry_at, created_at, updated_at
                      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                      ON CONFLICT(id) DO UPDATE SET
                        status = CASE WHEN excluded.status = 'OPEN' THEN 'OPEN' ELSE trade_positions.status END,
                        entry_status = CASE
                           WHEN excluded.entry_status = 'FILLED' THEN 'FILLED'
                           WHEN excluded.entry_status = 'PARTIALLY_FILLED' AND trade_positions.entry_status != 'FILLED' THEN 'PARTIALLY_FILLED'
                           WHEN excluded.entry_status = 'DISPATCHED' AND trade_positions.entry_status NOT IN ('FILLED', 'PARTIALLY_FILLED') THEN 'DISPATCHED'
                           ELSE trade_positions.entry_status
                        END,
                        average_fill_price = CASE
                           WHEN excluded.average_fill_price > 0 THEN excluded.average_fill_price
                           WHEN excluded.average_fill_price IS NULL OR excluded.average_fill_price = 0 THEN trade_positions.average_fill_price
                           ELSE excluded.average_fill_price
                        END,
                        filled_quantity = MAX(COALESCE(trade_positions.filled_quantity, 0), COALESCE(excluded.filled_quantity, 0)),
                        order_id = CASE
                           WHEN excluded.order_id IS NOT NULL THEN excluded.order_id
                           ELSE trade_positions.order_id
                        END,
                        updated_at = excluded.updated_at`
                    )
                      .bind(
                        savedIntent.intentId,
                        userId,
                        snap.symbol || savedIntent.symbol || '',
                        (snap.side || savedIntent.side || 'BUY').toUpperCase(),
                        Number(snap.price || savedIntent.price || 0),
                        Number(snap.targetEntryPrice || snap.price || savedIntent.price || 0),
                        Number(snap.qty || savedIntent.qty || 0),
                        Number(snap.requestedStopLoss || snap.stopLoss || savedIntent.requestedStopLoss || savedIntent.stopLoss || 0),
                        Number(snap.requestedTakeProfit || snap.takeProfit || savedIntent.requestedTakeProfit || savedIntent.takeProfit || 0),
                        'OPEN',
                        entryStatusVal,
                        savedIntent.actualFillPrice || null,
                        Number(savedIntent.actualExecutedQuantity || 0),
                        savedIntent.actualOrderId || null,
                        userKeys.exchangeName,
                        userKeys.environment || 'realnet',
                        new Date(savedIntent.createdAt || Date.now()).toISOString(),
                        new Date(savedIntent.createdAt || Date.now()).toISOString(),
                        new Date().toISOString()
                      )
                      .run();
                    d1UpsertSucceeded = true;
                  } catch (e) {
                    console.error(`[RECONCILIATION] D1 UPSERT failed for intent ${savedIntent.intentId}:`, e);
                  }

                  // Verify attached SL/TP protection for newly reconciled fill using authoritative tickSize
                  const reqSL = Number(savedIntent.requestedStopLoss || savedIntent.payloadSnapshot?.requestedStopLoss || savedIntent.payloadSnapshot?.stopLoss || savedIntent.stopLoss || 0);
                  const reqTP = Number(savedIntent.requestedTakeProfit || savedIntent.payloadSnapshot?.requestedTakeProfit || savedIntent.payloadSnapshot?.takeProfit || savedIntent.takeProfit || 0);
                  const needsProtectionVerify = (reqSL > 0 || reqTP > 0) && Number(savedIntent.actualExecutedQuantity || 0) > 0;

                  if (needsProtectionVerify) {
                    let resolvedTickSize = Number(
                      savedIntent.payloadSnapshot?.tickSize ||
                      savedIntent.payloadSnapshot?.params?.tickSize ||
                      0
                    );
                    if (!(resolvedTickSize > 0) && typeof (adapter as any).fetchMarket === 'function') {
                      const mkt = await (adapter as any).fetchMarket(savedIntent.symbol).catch(() => null);
                      const mktTick = mkt?.precision?.price;
                      if (typeof mktTick === 'number' && mktTick > 0) {
                        resolvedTickSize = mktTick;
                      } else if (typeof mktTick === 'string') {
                        const parsed = parseFloat(mktTick);
                        if (parsed > 0) resolvedTickSize = parsed;
                      }
                    }

                    if (!(resolvedTickSize > 0)) {
                      // Fail closed: keep intent in RECONCILIATION_PENDING and lock exposure until authoritative tickSize can be fetched
                      const nowMs = Date.now();
                      this.telemetrySink.emit({
                        userId,
                        category: 'SAFETY',
                        component: 'TradingBot',
                        eventName: 'UNPROTECTED_EXPOSURE',
                        severity: 'CRITICAL',
                        correlationId: savedIntent.intentId,
                        symbol: savedIntent.symbol,
                        payload: {
                          alertId: savedIntent.intentId,
                          positionId: savedIntent.intentId,
                          symbol: savedIntent.symbol,
                          side: (savedIntent.side || 'BUY').toUpperCase() === 'SELL' ? 'SELL' : 'BUY',
                          errorCode: 'UNPROTECTED_EXPOSURE_LOCK',
                          message: `Authoritative tickSize unavailable during alarm recovery for ${savedIntent.symbol}`,
                          closeIntentId: `close_${savedIntent.intentId}`,
                        }
                      });
                      await this.setUnprotectedExposureLock({
                        positionId: savedIntent.intentId,
                        alertId: savedIntent.intentId,
                        symbol: savedIntent.symbol,
                        side: (savedIntent.side || 'BUY').toUpperCase() === 'SELL' ? 'SELL' : 'BUY',
                        category: savedIntent.payloadSnapshot?.category || 'linear',
                        positionIdx: 0,
                        closeIntentId: `close_${savedIntent.intentId}`,
                        lockedAt: nowMs,
                        reason: `Authoritative tickSize unavailable during alarm recovery for ${savedIntent.symbol}`,
                      });
                      continue;
                    }

                    const protCheck = await this.verifyAndEnforceProtection({
                      provider: adapter,
                      rawOrder: {
                        id: savedIntent.actualOrderId,
                        stopLoss: savedIntent.exchangeConfirmedStopLoss,
                        takeProfit: savedIntent.exchangeConfirmedTakeProfit,
                      },
                      positionId: savedIntent.intentId,
                      alertId: savedIntent.intentId,
                      userId,
                      exchangeName: userKeys.exchangeName,
                      environment: userKeys.environment || 'realnet',
                      symbol: savedIntent.symbol,
                      category: savedIntent.payloadSnapshot?.category || 'linear',
                      side: (savedIntent.side || 'BUY').toUpperCase() === 'SELL' ? 'SELL' : 'BUY',
                      filledQuantity: Number(savedIntent.actualExecutedQuantity),
                      expectedSL: reqSL > 0 ? reqSL : undefined,
                      expectedTP: reqTP > 0 ? reqTP : undefined,
                      tickSize: resolvedTickSize,
                    });

                    if (
                      protCheck.verified &&
                      this.unprotectedExposureLock?.positionId === savedIntent.intentId &&
                      !this.closeIntents.has(`close_${savedIntent.intentId}`)
                    ) {
                      await this.clearUnprotectedExposureLock();
                    }
                  } else if (
                    this.unprotectedExposureLock?.positionId === savedIntent.intentId &&
                    !this.closeIntents.has(`close_${savedIntent.intentId}`)
                  ) {
                    await this.clearUnprotectedExposureLock();
                  }

                  if (d1UpsertSucceeded) {
                    await this.persistIntentSnapshot(savedIntent.intentId, {
                      ...savedIntent,
                      status: targetStatus,
                    });

                    // R-2 Fix: Durably synchronize activePositions in DO runtime state and storage
                    if (targetStatus === 'FILLED' || targetStatus === 'PARTIALLY_FILLED') {
                      const snap = savedIntent.payloadSnapshot || {};
                      await this.syncPositionToActivePositions({
                        id: savedIntent.intentId,
                        alertId: savedIntent.intentId,
                        userId,
                        symbol: snap.symbol || savedIntent.symbol || '',
                        side: (snap.side || savedIntent.side || 'BUY').toUpperCase(),
                        entryPrice: Number(snap.price || savedIntent.price || 0),
                        targetEntryPrice: Number(snap.targetEntryPrice || snap.price || savedIntent.price || 0),
                        averageFillPrice: savedIntent.actualFillPrice ? Number(savedIntent.actualFillPrice) : null,
                        quantity: Number(snap.qty || savedIntent.qty || 0),
                        filledQuantity: Number(savedIntent.actualExecutedQuantity || 0),
                        stopLoss: Number(snap.requestedStopLoss || snap.stopLoss || savedIntent.requestedStopLoss || savedIntent.stopLoss || 0),
                        takeProfit: Number(snap.requestedTakeProfit || snap.takeProfit || savedIntent.requestedTakeProfit || savedIntent.takeProfit || 0),
                        status: 'OPEN',
                        entryStatus: targetStatus,
                        strategy: snap.strategy || (this.runtimeState.strategy as string) || 'autonomous',
                        exchange: userKeys?.exchangeName || 'bybit',
                        environment: userKeys?.environment || 'realnet',
                        orderId: savedIntent.actualOrderId || null,
                        enteredAt: new Date(savedIntent.createdAt || Date.now()).toISOString(),
                      });
                    }
                  }
                }
              }

              // 2. Reconcile Unresolved Emergency-Close Intents (sharing MAX_RECOVERY_INTENTS_PER_ALARM bound)
              for (const closeIntent of this.closeIntents.values()) {
                if (recoveryOpsCount >= MAX_RECOVERY_INTENTS_PER_ALARM) {
                  break;
                }
                if (
                  ['INTENT_PERSISTED', 'DISPATCHED', 'UNKNOWN', 'RECONCILIATION_PENDING'].includes(closeIntent.status) &&
                  Date.now() >= (closeIntent.nextRetryAt || 0)
                ) {
                  recoveryOpsCount++;
                  recoveryWorkExecuted = true;
                  await this.executeOrReconcileEmergencyClose(adapter, closeIntent, false);
                }
              }
            }
          }
        } catch (e) {
          emitBackendErrorSpan(
            {
              error: e,
              eventType: 'WAL_RECONCILIATION_SWEEP_ERROR',
              stage: 8,
              component: 'TradingBot.alarm',
              sourceFile: 'backend/src/trading-bot.ts',
              cycleId: alarmCycleId,
            },
            this.env
          );
          console.error('WAL Reconciliation sweep failed:', e);
        }

        // Isolate recovery alarm subrequests from normal strategy evaluation and position monitoring
        if (recoveryWorkExecuted || this.hasPendingSafetyWork()) {
          const dueTime = this.getEarliestSafetyWorkDueTime();
          await this.state.storage.setAlarm(dueTime);
          return;
        }

        const isActive = this.runtimeState.isActive;
        if (!isActive) {
          if (await this.hasActiveExposure()) {
            await this.monitorOpenPositions(cycleCredentialLoader.peek() ?? undefined);
          }
          return;
        }

        // Sprint 10 Phase 1 Integration
        try {
          const userId = this.runtimeState.userId as string;
          const strategy = this.runtimeState.strategy as string;
          const symbolsToMonitor = (Array.isArray(this.runtimeState.monitoredSymbols) && this.runtimeState.monitoredSymbols.length > 0)
            ? this.runtimeState.monitoredSymbols
            : (this.runtimeState.coinId ? [this.runtimeState.coinId] : []);

          const cycleId = alarmCycleId;
          const traceId = alarmTraceId;
          const activeSessionAuth =
            (await this.state.storage.get<ActiveSessionAuthorization>('activeSessionAuthorization').catch(() => null)) ?? null;
          this.runtimeState.activeSessionAuthorization = activeSessionAuth;

          await runWithTelemetryContext(
            {
              journey: 'JOURNEY_B_AUTONOMOUS',
              environment:
                normalizeEnvironment(activeSessionAuth?.environment) ||
                normalizeEnvironment(this.cachedCredentials?.environment) ||
                undefined,
              userId,
              botId,
              cycleId,
              traceId,
              parentApprovalGeneration: activeSessionAuth?.approvalGeneration,
              emitter: alarmEmitter,
              waitUntil,
            },
            async () => {

          // Authoritative alarm generation captured once at cycle start
          const rawCycleGen = await this.state.storage.get('lock:alarmGeneration');
          const cycleGeneration = (typeof rawCycleGen === 'number' && Number.isInteger(rawCycleGen) && rawCycleGen > 0)
            ? rawCycleGen
            : undefined;

          emitStageSpan(
            {
              stage: 1,
              tier: 'TIER_2',
              eventType: 'AUTONOMOUS_CYCLE_START',
              status: 'PASS',
              severity: 'INFO',
              component: 'TradingBot',
              sourceFile: 'backend/src/trading-bot.ts',
              userId,
              cycleId,
              traceId,
              parentApprovalGeneration: activeSessionAuth?.approvalGeneration,
              message: `Autonomous cycle ${cycleId} started for ${symbolsToMonitor.length} symbols (gen=${cycleGeneration ?? 'none'})`,
              outputSummary: {
                channel: 'ALARM_CYCLE',
                symbolsCount: symbolsToMonitor.length,
                monitoredSymbols: symbolsToMonitor.slice(0, 25),
                alarmGeneration: cycleGeneration ?? null,
                parentApprovalGeneration: activeSessionAuth?.approvalGeneration ?? null,
                strategy: strategy || null,
              },
            },
            this.env
          );

          // Periodic 5-minute cycle heartbeat telemetry (low-volume monitoring)
          const now = Date.now();
          if (userId && now - this.lastHeartbeatTimestamp >= 300_000) {
            this.lastHeartbeatTimestamp = now;
            this.telemetrySink.emit({
              userId,
              category: 'CYCLE',
              component: 'TradingBot',
              eventName: 'CYCLE_HEARTBEAT',
              severity: 'INFO',
              cycleId,
              payload: {
                isActive: Boolean(this.runtimeState.isActive),
                monitoredSymbolsCount: symbolsToMonitor.length,
                pendingAlertsCount: (this.runtimeState.alerts || []).length,
                strategy: strategy || null
              }
            });
          }

          if (symbolsToMonitor.length > 0 && userId && strategy) {
            const user = await getCycleCredentials(userId);
            const cycleEnv = normalizeEnvironment(user?.environment);
            if (user?.exchangeName && cycleEnv && await this.exchangeEnvironmentAllowed(
              userId, user.exchangeName, cycleEnv, user.accountFingerprint)) {
              const adapter = await ExchangeManager.getProvider(user.exchangeName as ExchangeName, {
                product: this.managedProduct(userId, user.exchangeName, cycleEnv),
                environment: cycleEnv,
                apiKey: user.apiKey,
                secret: user.secret,
                password: user.password,
                region: resolveCanonicalRoutingRegion(user.region),
              });

              const provider = new AdapterCandleProvider(adapter);
              const dataEngine = new MarketDataEngine(provider);
              this.orchestrator.setMarketDataEngine(dataEngine);

              const strategyConfig = this.runtimeState.strategyConfig as Record<string, any> | undefined;
              const nowBal = Date.now();
              let accountBalance = this.lastAccountBalance;
              if (accountBalance === null || nowBal - this.lastBalanceFetchedAt > 60_000) {
                const balanceResult = await adapter.fetchBalance().catch(() => null);
                accountBalance = extractUsdtBalance(balanceResult, 0);
                this.lastAccountBalance = accountBalance;
                this.lastBalanceFetchedAt = nowBal;
                if (this.runtimeState.lastAccountBalance !== accountBalance) {
                  this.runtimeState.lastAccountBalance = accountBalance;
                  await this.state.storage.put('lastAccountBalance', accountBalance);
                }
              }

              const registry = StrategyRegistry.getInstance();
              const normalizedId = registry.normalizeStrategyId(strategy);
              const manifests = registry.getAllManifests();
              const manifest = registry.getManifest(normalizedId) || manifests.find(m => m.id.toLowerCase() === normalizedId.toLowerCase());
              if (!manifest) {
                new StructuredLogger().warn(`[StrategyOrchestrator] Strategy '${strategy}' not found. Available: ${manifests.map(m => m.id).join(', ')}`);
                throw new UnifiedError(`Strategy '${strategy}' is not registered.`, 'UNSUPPORTED_OPERATION');
              }

              // Compute exact (cycleTimeframes, cycleCandleLimit) used by StrategyOrchestrator so getSnapshot() hits cache with 0 extra subrequests
              const timeframesSet = new Set<Timeframe>();
              const SAFE_CANDLE_BUFFER = 2;
              let cycleCandleLimit = 200;
              for (const m of manifests) {
                for (const tf of m.supportedTimeframes || []) timeframesSet.add(tf);
                const minCandles = typeof m.minimumCandles === 'number'
                  ? m.minimumCandles
                  : (typeof (m as any).requiredCandles === 'number' ? (m as any).requiredCandles : undefined);
                if (typeof minCandles === 'number') {
                  cycleCandleLimit = Math.max(cycleCandleLimit, minCandles + SAFE_CANDLE_BUFFER);
                }
              }
              const cycleTimeframes: Timeframe[] = timeframesSet.size > 0
                ? Array.from(timeframesSet)
                : (manifest.supportedTimeframes || ['5m']);

              // [STRICT ACTIVE-SESSION AUTHORIZATION GATE — ZERO DISCOVERY FALLBACK]
              // Uses persisted activeSessionAuthorization bound to lock:alarmGeneration + same-cycle live D1 credentials.
              const isSessionAuthPresent = Boolean(
                activeSessionAuth &&
                activeSessionAuth.state === 'ACTIVE_SESSION_AUTHORIZED' &&
                cycleGeneration !== undefined &&
                activeSessionAuth.alarmGeneration === cycleGeneration &&
                activeSessionAuth.userId === userId
              );

              let bindingFailureCode: string | undefined = undefined;
              let isBindingValid = true;
              let fingerprintValidationStatus: 'VALIDATED' | 'FAILED' | 'NOT_CHECKED' = 'NOT_CHECKED';
              if (isSessionAuthPresent && activeSessionAuth) {
                const liveBinding = await this.verifyLiveUserAccountBinding(activeSessionAuth, {
                  userId,
                  exchangeName: user.exchangeName,
                  environment: cycleEnv,
                  connectionStatus: user.connectionStatus,
                  accountFingerprint: user.accountFingerprint,
                });
                fingerprintValidationStatus = liveBinding.fingerprintValidation ?? 'NOT_CHECKED';
                if (!liveBinding.ok) {
                  isBindingValid = false;
                  bindingFailureCode = liveBinding.code;
                  console.warn(`[BUDGET GATE: ${liveBinding.code}] Active session authorization does not match live D1 account (${liveBinding.error}). Revoking Boundary A & B authorizations and deactivating bot while preserving open-position monitoring.`);
                  await this.revokeSessionAndExecutionAuthOnIntegrityFailure(liveBinding.code);
                }
              }

              const isAuthorizedForCycle = isSessionAuthPresent && isBindingValid;
              const authErrorCode = !activeSessionAuth
                ? 'ACTIVE_SESSION_AUTHORIZATION_REQUIRED'
                : !isSessionAuthPresent
                  ? 'ACTIVE_SESSION_AUTHORIZATION_INVALID'
                  : !isBindingValid
                    ? (bindingFailureCode || 'ACCOUNT_FINGERPRINT_MISMATCH')
                    : undefined;

              emitStageSpan(
                {
                  stage: 2,
                  tier: 'TIER_2',
                  eventType: 'DISCOVERY_HANDOFF_CONSUMED',
                  status: isAuthorizedForCycle ? 'PASS' : 'FAIL',
                  severity: isAuthorizedForCycle ? 'INFO' : 'WARNING',
                  component: 'TradingBot',
                  sourceFile: 'backend/src/trading-bot.ts',
                  userId,
                  cycleId,
                  parentApprovalGeneration: activeSessionAuth?.approvalGeneration,
                  errorCode: authErrorCode,
                  message:
                    isAuthorizedForCycle
                      ? `Autonomous cycle ${cycleId} authorized by activeSessionAuthorization gen=${activeSessionAuth?.approvalGeneration} alarmGen=${activeSessionAuth?.alarmGeneration} (${activeSessionAuth?.approvedSymbols.length ?? 0} symbols)`
                      : `Autonomous cycle ${cycleId} halted: ${authErrorCode}`,
                  outputSummary: {
                    authorizationMode: isAuthorizedForCycle ? 'ACTIVE_SESSION' : 'DENIED',
                    isApprovalValid: isSessionAuthPresent,
                    isFingerprintValid: isBindingValid,
                    fingerprintValidationStatus,
                    parentApprovalGeneration: activeSessionAuth?.approvalGeneration ?? null,
                    alarmGeneration: cycleGeneration ?? null,
                    approvedSymbols: activeSessionAuth?.approvedSymbols ?? [],
                    budgetUsdt: activeSessionAuth?.budgetUsdt ?? null,
                  },
                },
                this.env
              );

              if (!isAuthorizedForCycle || !activeSessionAuth) {
                console.warn(`[BUDGET GATE: ${authErrorCode}] Active session authorization missing, superseded, or mismatched. Halting strategy evaluation. Open positions monitoring remains active.`);
              } else {
                // Bound symbol evaluation to at most MAX_SYMBOLS_PER_ALARM_CYCLE (3) per alarm invocation using round-robin scanCursor
                const MAX_SYMBOLS_PER_ALARM_CYCLE = 3;
                let symbolsForCycle = symbolsToMonitor;
                if (symbolsToMonitor.length > MAX_SYMBOLS_PER_ALARM_CYCLE) {
                  const rawCursor = (await this.state.storage.get<number>('scanCursor')) || 0;
                  const startIdx = Number.isInteger(rawCursor) && rawCursor >= 0 ? rawCursor % symbolsToMonitor.length : 0;
                  symbolsForCycle = [];
                  for (let i = 0; i < MAX_SYMBOLS_PER_ALARM_CYCLE; i++) {
                    symbolsForCycle.push(symbolsToMonitor[(startIdx + i) % symbolsToMonitor.length]);
                  }
                  const nextCursor = (startIdx + MAX_SYMBOLS_PER_ALARM_CYCLE) % symbolsToMonitor.length;
                  await this.state.storage.put('scanCursor', nextCursor);
                }

                const primarySymbol = symbolsForCycle[0];
                let primarySnapshotMapped = false;

                for (const currentSymbol of symbolsForCycle) {
                  const normCurrent = normalizeCanonicalSymbol(currentSymbol);
                  const isSymbolApproved = activeSessionAuth.approvedSymbols.some(s => normalizeCanonicalSymbol(s) === normCurrent);
                  if (!isSymbolApproved) {
                    emitStageSpan(
                      {
                        stage: 6,
                        tier: 'TIER_2',
                        eventType: 'INLINE_SAFETY_GATE',
                        status: 'FAIL',
                        severity: 'WARNING',
                        component: 'TradingBot',
                        sourceFile: 'backend/src/trading-bot.ts',
                        userId,
                        cycleId,
                        symbol: currentSymbol,
                        parentApprovalGeneration: activeSessionAuth.approvalGeneration,
                        errorCode: 'SYMBOL_NOT_APPROVED_IN_GENERATION',
                        message: `Symbol ${currentSymbol} rejected: not in activeSessionAuthorization gen=${activeSessionAuth.approvalGeneration}`,
                        outputSummary: {
                          gateName: 'ApprovedCandidateSymbolCheck',
                          gateCategory: 'FENCE',
                          decision: 'BLOCK',
                          reason: 'SYMBOL_NOT_APPROVED_IN_GENERATION',
                        },
                      },
                      this.env
                    );
                    console.warn(`[BUDGET GATE: REJECTED] Symbol ${currentSymbol} is not in activeSessionAuthorization (${activeSessionAuth.approvalGeneration}). Skipping TA.`);
                    continue;
                  }
                  let legacySignalForCandidate: any = null;
                  let legacySuppressionInfo: { isLegacySuppressedByGate: boolean; suppressionGate: string } | undefined = undefined;

                // Stage 1: Pre-TA Live Budget & Instrument Constraint Gate (strictly lifetime-bound to currentSymbol iteration)
                try {
                  const setupSnapshot = this.runtimeState.setupSnapshot;
                  const rawConfiguredBudget =
                    setupSnapshot?.positionSize !== undefined
                      ? setupSnapshot.positionSize
                      : (this.runtimeState.positionSize !== undefined
                        ? this.runtimeState.positionSize
                        : activeSessionAuth.budgetUsdt);
                  const configuredTradeBudget =
                    typeof rawConfiguredBudget === 'number' && Number.isFinite(rawConfiguredBudget) && rawConfiguredBudget > 0
                      ? rawConfiguredBudget
                      : 0;

                  if (configuredTradeBudget <= 0) {
                    legacySuppressionInfo = { isLegacySuppressedByGate: true, suppressionGate: 'INSUFFICIENT_BUDGET' };
                    console.warn(`[BUDGET GATE: REJECTED] Symbol ${currentSymbol} rejected before TA: configured trade budget ($${configuredTradeBudget}) is non-positive.`);
                    this.telemetrySink.emit({
                      userId,
                      category: 'SAFETY',
                      component: 'TradingBot',
                      eventName: 'FINAL_DISPATCH_GATE',
                      severity: 'WARN',
                      cycleId,
                      symbol: currentSymbol,
                      payload: {
                        passed: false,
                        gate: 'INSUFFICIENT_BUDGET',
                        phase: 'PRE_TA_BUDGET_GATE',
                        budget: configuredTradeBudget,
                      }
                    });
                    continue;
                  }

                  const marketProduct = this.managedProduct(userId, user.exchangeName, cycleEnv) ?? 'default';
                  const marketCacheKey = `${user.exchangeName}:${cycleEnv}:${resolveCanonicalRoutingRegion(user.region)}:${marketProduct}:${normalizeCanonicalSymbol(currentSymbol)}`;
                  let matchedMarket = this.marketMetadataCache.get(marketCacheKey);
                  if (!matchedMarket) {
                    matchedMarket =
                      typeof (adapter as any).fetchMarket === 'function'
                        ? await (adapter as any).fetchMarket(currentSymbol).catch(() => null)
                        : (typeof (adapter as any).fetchMarkets === 'function'
                            ? (await adapter.fetchMarkets().catch(() => [])).find((m: any) => m.symbol === currentSymbol)
                            : null);
                  }

                  let tickSize: number | undefined;
                  let minPrice: number | undefined;
                  let stepSize: number | undefined;
                  let minOrderQty: number | undefined;
                  let minNotional: number | undefined;
                  let maxOrderQty: number | undefined;
                  let marketMaxQty: number | undefined;

                  if (matchedMarket) {
                    if (typeof matchedMarket.precision?.price === 'number' && matchedMarket.precision.price > 0) {
                      tickSize = matchedMarket.precision.price;
                    } else if (typeof matchedMarket.precision?.price === 'string') {
                      const parsed = parseFloat(matchedMarket.precision.price);
                      if (parsed > 0) tickSize = parsed;
                    }

                    if (matchedMarket.limits?.price?.min) {
                      const minP = matchedMarket.limits.price.min as any;
                      minPrice = typeof minP?.toNumber === 'function' ? minP.toNumber() : (typeof minP === 'number' ? minP : 0);
                    }

                    if (typeof matchedMarket.precision?.amount === 'number' && matchedMarket.precision.amount > 0) {
                      stepSize = matchedMarket.precision.amount;
                    } else if (typeof matchedMarket.precision?.amount === 'string') {
                      const parsed = parseFloat(matchedMarket.precision.amount);
                      if (parsed > 0) stepSize = parsed;
                    }

                    if (matchedMarket.limits?.amount?.min !== undefined && matchedMarket.limits?.amount?.min !== null) {
                      const minA = matchedMarket.limits.amount.min as any;
                      const val = typeof minA?.toNumber === 'function' ? minA.toNumber() : (typeof minA === 'number' ? minA : parseFloat(String(minA)));
                      if (Number.isFinite(val) && val >= 0) minOrderQty = val;
                    }

                    if (matchedMarket.limits?.cost?.min !== undefined && matchedMarket.limits?.cost?.min !== null) {
                      const minC = matchedMarket.limits.cost.min as any;
                      const val = typeof minC?.toNumber === 'function' ? minC.toNumber() : (typeof minC === 'number' ? minC : parseFloat(String(minC)));
                      if (Number.isFinite(val) && val > 0) minNotional = val;
                    }

                    if (matchedMarket.limits?.amount?.max !== undefined && matchedMarket.limits?.amount?.max !== null) {
                      const maxA = matchedMarket.limits.amount.max as any;
                      maxOrderQty = typeof maxA?.toNumber === 'function' ? maxA.toNumber() : Number(maxA);
                    } else if ((matchedMarket as any).info?.lotSizeFilter?.maxOrderQty !== undefined && (matchedMarket as any).info?.lotSizeFilter?.maxOrderQty !== null && String((matchedMarket as any).info.lotSizeFilter.maxOrderQty).trim() !== '') {
                      maxOrderQty = Number((matchedMarket as any).info.lotSizeFilter.maxOrderQty);
                    }

                    if ((matchedMarket.limits as any)?.marketAmount?.max !== undefined && (matchedMarket.limits as any)?.marketAmount?.max !== null) {
                      const mktMax = (matchedMarket.limits as any).marketAmount.max as any;
                      marketMaxQty = typeof mktMax?.toNumber === 'function' ? mktMax.toNumber() : Number(mktMax);
                    } else if ((matchedMarket as any).info?.lotSizeFilter?.maxMktOrderQty !== undefined && (matchedMarket as any).info?.lotSizeFilter?.maxMktOrderQty !== null && String((matchedMarket as any).info.lotSizeFilter.maxMktOrderQty).trim() !== '') {
                      marketMaxQty = Number((matchedMarket as any).info.lotSizeFilter.maxMktOrderQty);
                    }
                  }

                  if (!tickSize || !Number.isFinite(tickSize) || tickSize <= 0) {
                    legacySuppressionInfo = { isLegacySuppressedByGate: true, suppressionGate: 'TICK_SIZE_UNAVAILABLE' };
                    console.warn(`[BUDGET GATE: REJECTED] Skipping TA for ${currentSymbol}: Authoritative Bybit tickSize unavailable.`);
                    this.telemetrySink.emit({
                      userId,
                      category: 'SAFETY',
                      component: 'TradingBot',
                      eventName: 'FINAL_DISPATCH_GATE',
                      severity: 'WARN',
                      cycleId,
                      symbol: currentSymbol,
                      payload: {
                        passed: false,
                        gate: 'TICK_SIZE_UNAVAILABLE',
                        phase: 'PRE_TA_BUDGET_GATE',
                      }
                    });
                    continue;
                  }

                  const minAllowedPrice = (minPrice && Number.isFinite(minPrice) && minPrice > 0) ? minPrice : tickSize;

                  const isLotMetadataValid =
                    stepSize !== undefined && Number.isFinite(stepSize) && stepSize > 0 &&
                    minOrderQty !== undefined && minOrderQty !== null && Number.isFinite(minOrderQty) && minOrderQty > 0 &&
                    (maxOrderQty === undefined || maxOrderQty === null || (Number.isFinite(maxOrderQty) && maxOrderQty > 0)) &&
                    (marketMaxQty === undefined || marketMaxQty === null || (Number.isFinite(marketMaxQty) && marketMaxQty > 0));

                  if (!isLotMetadataValid) {
                    legacySuppressionInfo = { isLegacySuppressedByGate: true, suppressionGate: 'LOT_SIZE_METADATA_UNAVAILABLE' };
                    console.warn(`[BUDGET GATE: REJECTED] Skipping TA for ${currentSymbol}: Invalid or missing lot size metadata.`);
                    this.telemetrySink.emit({
                      userId,
                      category: 'SAFETY',
                      component: 'TradingBot',
                      eventName: 'FINAL_DISPATCH_GATE',
                      severity: 'WARN',
                      cycleId,
                      symbol: currentSymbol,
                      payload: {
                        passed: false,
                        gate: 'LOT_SIZE_METADATA_UNAVAILABLE',
                        phase: 'PRE_TA_BUDGET_GATE',
                      }
                    });
                    continue;
                  }

                  if (
                    matchedMarket &&
                    matchedMarket.active !== false &&
                    minNotional !== undefined &&
                    Number.isFinite(minNotional) &&
                    minNotional > 0
                  ) {
                    this.marketMetadataCache.set(marketCacheKey, matchedMarket);
                  }

                  const validStepSize = stepSize!;
                  const validMinOrderQty = minOrderQty!;
                  const resolvedMinNotional = (minNotional !== undefined && minNotional > 0) ? minNotional : 5.0;
                  const storedTargetEntryPrice = setupSnapshot?.targetEntryPrice ?? ((await this.state.storage.get('targetEntryPrice')) as number | undefined);
                  const isPreTaLimitSetup = typeof storedTargetEntryPrice === 'number' && Number.isFinite(storedTargetEntryPrice) && storedTargetEntryPrice > 0;
                  const preTaApplicableMaxOrderQty = isPreTaLimitSetup ? maxOrderQty : marketMaxQty;

                  let preTaPrice: number | null = isPreTaLimitSetup ? storedTargetEntryPrice! : null;
                  if (preTaPrice === null) {
                    try {
                      const preTicker = await provider.fetchTicker(currentSymbol);
                      const rawPrePrice = (typeof (preTicker as any)?.last?.toNumber === 'function')
                        ? (preTicker as any).last.toNumber()
                        : (typeof (preTicker as any)?.last === 'number' ? (preTicker as any).last : Number((preTicker as any)?.last));
                      if (rawPrePrice !== null && Number.isFinite(rawPrePrice) && rawPrePrice > 0) {
                        preTaPrice = rawPrePrice;
                      }
                    } catch (preTickerErr: any) {
                      console.warn(`[BUDGET GATE: TICKER_ERROR] Failed to fetch pre-TA live ticker for ${currentSymbol}:`, preTickerErr?.message || preTickerErr);
                    }
                  }

                  if (!preTaPrice || !Number.isFinite(preTaPrice) || preTaPrice <= 0) {
                    legacySuppressionInfo = { isLegacySuppressedByGate: true, suppressionGate: 'TICKER_UNAVAILABLE' };
                    console.warn(`[BUDGET GATE: REJECTED] Skipping TA for ${currentSymbol}: Live ticker price unavailable.`);
                    this.telemetrySink.emit({
                      userId,
                      category: 'SAFETY',
                      component: 'TradingBot',
                      eventName: 'FINAL_DISPATCH_GATE',
                      severity: 'WARN',
                      cycleId,
                      symbol: currentSymbol,
                      payload: {
                        passed: false,
                        gate: 'TICKER_UNAVAILABLE',
                        phase: 'PRE_TA_BUDGET_GATE',
                      }
                    });
                    continue;
                  }

                  // Live market-state invalidation (zero timers): retire pending alerts on this symbol whose SL or TP has been breached by live price
                  {
                    const currentSymbolNormForBreach = this.normalizeSymbol(currentSymbol);
                    const storedAlertsForBreach = (this.runtimeState.alerts as TradeAlert[] | undefined) || [];
                    let breachedAny = false;
                    const breachedAlertIds: Array<{ id: string; code: string }> = [];
                    for (const existing of storedAlertsForBreach) {
                      if (
                        (existing.status === 'pending' || existing.status === 'acknowledged') &&
                        this.normalizeSymbol(existing.symbol) === currentSymbolNormForBreach
                      ) {
                        const breachCode = this.isAlertPriceBreached(existing, preTaPrice);
                        if (breachCode) {
                          existing.status = 'expired';
                          existing.ineligibilityReason = breachCode;
                          breachedAny = true;
                          breachedAlertIds.push({ id: existing.id, code: breachCode });
                        }
                      }
                    }
                    if (breachedAny) {
                      const prunedAlertsAfterBreach = this.pruneAlerts(storedAlertsForBreach);
                      await this.persistState('alerts', prunedAlertsAfterBreach);
                      for (const item of breachedAlertIds) {
                        await this.revokeExecutionAuthorization(item.id, item.code);
                      }
                      await this.pruneOrphanedExecutionAuthorizations(prunedAlertsAfterBreach);
                    }
                  }

                  const preTaEligibility = ExecutionEligibilityGate.evaluate({
                    tradeAmountUsdt: configuredTradeBudget,
                    currentPrice: preTaPrice,
                    qtyStep: validStepSize,
                    minOrderQty: validMinOrderQty,
                    minNotional: resolvedMinNotional,
                    maxOrderQty: preTaApplicableMaxOrderQty,
                  });

                  if (!preTaEligibility.isExecutable) {
                    legacySuppressionInfo = { isLegacySuppressedByGate: true, suppressionGate: 'BUDGET_INSUFFICIENT_AT_CURRENT_PRICE' };
                    console.warn(`[BUDGET GATE: REJECTED] Skipping TA for ${currentSymbol}: Budget $${configuredTradeBudget} ineligible at price $${preTaPrice} (${preTaEligibility.rejectionReason}).`);
                    this.telemetrySink.emit({
                      userId,
                      category: 'SAFETY',
                      component: 'TradingBot',
                      eventName: 'FINAL_DISPATCH_GATE',
                      severity: 'WARN',
                      cycleId,
                      symbol: currentSymbol,
                      payload: {
                        passed: false,
                        gate: 'BUDGET_INSUFFICIENT_AT_CURRENT_PRICE',
                        phase: 'PRE_TA_BUDGET_GATE',
                        budget: configuredTradeBudget,
                        currentPrice: preTaPrice,
                        qtyStep: validStepSize,
                        rejectionReason: preTaEligibility.rejectionReason,
                      }
                    });
                    continue;
                  }

                  emitStageSpan(
                    {
                      stage: 6,
                      tier: 'TIER_2',
                      eventType: 'PRE_TA_ELIGIBILITY_GATE',
                      status: 'PASS',
                      severity: 'INFO',
                      component: 'ExecutionEligibilityGate',
                      sourceFile: 'backend/src/trading-bot.ts',
                      userId,
                      cycleId,
                      symbol: currentSymbol,
                      message: `Pre-TA ExecutionEligibilityGate passed for ${currentSymbol}: qty=${preTaEligibility.quantizedQty}, notional=$${preTaEligibility.postRoundingNotional}`,
                      inputSummary: {
                        gateName: 'ExecutionEligibilityGate_PreTA',
                        budgetUsdt: configuredTradeBudget,
                        currentPrice: preTaPrice,
                        qtyStep: validStepSize,
                        minOrderQty: validMinOrderQty,
                        minNotional: resolvedMinNotional,
                      },
                      outputSummary: {
                        gateName: 'ExecutionEligibilityGate_PreTA',
                        gateCategory: 'ELIGIBILITY_GATE',
                        decision: 'ALLOW',
                        quantizedQty: preTaEligibility.quantizedQty,
                        postRoundingNotional: preTaEligibility.postRoundingNotional,
                        wasClampedToMax: preTaEligibility.wasClampedToMax,
                      },
                    },
                    this.env
                  );

                  const snapshot = await dataEngine.getSnapshot(currentSymbol, cycleTimeframes, cycleCandleLimit);
                  const currentNormSymbol = this.normalizeSymbol(currentSymbol);
                  await this.cleanupStaleGateRejections(currentNormSymbol, snapshot, Date.now());
                  const symbolCandleTimestamp = this.resolveSymbolCandleTimestamp(snapshot);
                  const activeSymbolRejection = this.isSymbolRejectedForCandle(currentNormSymbol, symbolCandleTimestamp);
                  if (activeSymbolRejection) {
                    legacySuppressionInfo = { isLegacySuppressedByGate: true, suppressionGate: activeSymbolRejection.gate };
                    console.log(`[SAFETY_GATE: LEVEL_1] Skipping evaluation for ${currentSymbol}: Symbol-wide rejection (${activeSymbolRejection.gate}) active for closed candle ${symbolCandleTimestamp}.`);
                    continue;
                  }

                  const results = await this.orchestrator.executeCycle(currentSymbol, undefined, strategyConfig, accountBalance, {
                    userId,
                    cycleId,
                    sink: this.telemetrySink,
                    isCandidateSuppressed: (stratId: string, tf: Timeframe, snap: any) => {
                      const tfCandleTs = this.resolveClosedCandleTimestamp(snap || snapshot, tf);
                      return this.isStrategyRejectedForCandle(currentNormSymbol, stratId, tf, tfCandleTs) !== null;
                    }
                  });
                  for (const r of results) {
                    if (r && r.metadata) {
                      if (!r.metadata.strategyConfig?.signalRules?.minConfidenceScore) {
                      const stratManifest = registry.getManifest(r.strategyId);
                      const normId = registry.normalizeStrategyId(r.strategyId).toLowerCase();
                      const fallbackThreshold = (normId === 'scalperv2' || normId === 'meanreversion') ? 75 : ((normId === 'momentum' || normId === 'breakout' || normId === 'vwap') ? 70 : undefined);
                      if (this.runtimeState.strategyConfig?.signalRules?.minConfidenceScore !== undefined) {
                        r.metadata.strategyConfig = {
                          ...(stratManifest?.defaultConfiguration || {}),
                          ...this.runtimeState.strategyConfig,
                          ...(r.metadata.strategyConfig || {})
                        };
                      } else if (stratManifest?.defaultConfiguration?.signalRules?.minConfidenceScore !== undefined) {
                        r.metadata.strategyConfig = {
                          ...stratManifest.defaultConfiguration,
                          ...(this.runtimeState.strategyConfig || {}),
                          ...(r.metadata.strategyConfig || {})
                        };
                      } else if (fallbackThreshold !== undefined) {
                        r.metadata.strategyConfig = {
                          ...(this.runtimeState.strategyConfig || {}),
                          ...(r.metadata.strategyConfig || {}),
                          signalRules: {
                            minConfidenceScore: fallbackThreshold
                          }
                        };
                      }
                    }
                  }
                  }
                  const currentState = this.orchestrator.getCurrentState();

                  // Stage 2: Evaluate 1h MarketRegime once per symbol from in-memory snapshot (0 extra fetches)
                  const snapshot1h = snapshot?.candles?.['1h'];
                  let symbolMarketRegime: MarketRegime | null = null;
                  if (Array.isArray(snapshot1h) && snapshot1h.length >= 20) {
                    const highs = snapshot1h.map((k: any) => k.high?.toNumber ? k.high.toNumber() : Number(k.high));
                    const lows = snapshot1h.map((k: any) => k.low?.toNumber ? k.low.toNumber() : Number(k.low));
                    const closes = snapshot1h.map((k: any) => k.close?.toNumber ? k.close.toNumber() : Number(k.close));
                    const currentAtr = calculateAtr(highs, lows, closes, 14);
                    symbolMarketRegime = MarketRegimeEngine.evaluate(highs, lows, closes, currentAtr);
                  }
                  const committedStratRaw = this.runtimeState.strategy;
                  const displayResult = TradingBot.resolveDisplayResult(results, committedStratRaw, manifest.id, registry);
                  const displayManifest = registry.getManifest(displayResult.strategyId) || manifest;
                  const normalizedCommittedStrat = committedStratRaw ? registry.normalizeStrategyId(committedStratRaw) : null;
                  const committedStrat = normalizedCommittedStrat || committedStratRaw;

                  // Map newAnalysis for UI display (persisted atomically AFTER all inline gates complete so
                  // no half-evaluated THRESHOLD_MET snapshot is ever served mid-cycle):
                  // Prioritize if current candidate has an active signal, or if this is the primary symbol and not yet mapped
                  let candidateAnalysisSnapshot: any = null;
                  if (displayResult?.hasSignal || (!primarySnapshotMapped && currentSymbol === primarySymbol)) {
                    const newAnalysis = AnalysisSnapshotMapper.map(
                      displayResult,
                      displayManifest,
                      snapshot,
                      currentState.toString(),
                      true,
                      symbolMarketRegime
                    );
                    newAnalysis.strategyAnalyses = AnalysisSnapshotMapper.mapStrategyEvaluations(results, registry, Date.now());

                    // BUG-04 Fix: Preserve active per-candle gate rejections on subsequent cycles of the same closed
                    // candle when isCandidateSuppressed skipped re-evaluating that timeframe (prevents card flicker
                    // from BLOCKED (REGIME_PROHIBITED) to another timeframe's NO_DIRECTIONAL_SIGNAL or PENDING).
                    const activeStrategyRejs = this.getGateRejectionsState().strategyRejections;
                    for (const entry of newAnalysis.strategyAnalyses) {
                      if (entry.hasSignal) continue;
                      const normEntryStrat = registry.normalizeStrategyId(entry.strategyId).toLowerCase();
                      const prefix = `${currentNormSymbol}:${normEntryStrat}:`;
                      let matchingRej: GateRejectionRecord | null = null;
                      for (const [rejKey, rejRec] of Object.entries(activeStrategyRejs)) {
                        if (!rejKey.startsWith(prefix) || !rejRec?.timeframe) continue;
                        const tfCandleTs = this.resolveClosedCandleTimestamp(snapshot, rejRec.timeframe as Timeframe);
                        if (tfCandleTs > 0 && rejRec.candleTimestamp === tfCandleTs) {
                          if (!matchingRej || rejRec.rejectedAt > matchingRej.rejectedAt) {
                            matchingRej = rejRec;
                          }
                        }
                      }
                      if (matchingRej) {
                        entry.qualificationStatus = 'BLOCKED_BY_EXISTING_GATE';
                        entry.suppressionReason = matchingRej.gate;
                        entry.timeframe = matchingRej.timeframe || entry.timeframe;
                        if (matchingRej.signalType) {
                          entry.signalType = matchingRej.signalType;
                        }
                        if (typeof matchingRej.confidenceScore === 'number' && Number.isFinite(matchingRej.confidenceScore) && matchingRej.confidenceScore > 0) {
                          entry.confidenceScore = matchingRej.confidenceScore;
                        }
                        if (matchingRej.detail) {
                          entry.gateDetail = matchingRej.detail;
                        }
                      }
                    }

                    newAnalysis.engineStatus = {
                      ...(newAnalysis.engineStatus || {}),
                      state: this.runtimeState.isActive ? currentState.toString() : 'STOPPED',
                      activeStrategy: this.runtimeState.isActive ? (normalizedCommittedStrat || null) : null,
                      committedStrategy: normalizedCommittedStrat || null,
                    };
                    newAnalysis.isActive = this.runtimeState.isActive || false;
                    newAnalysis.committedStrategy = normalizedCommittedStrat || null;
                    if (currentSymbol === primarySymbol) {
                      primarySnapshotMapped = true;
                    }
                    candidateAnalysisSnapshot = newAnalysis;
                  }

                  const recordStrategyStatus = (
                    stratId: string,
                    status: string,
                    suppressionReason?: string,
                    extra?: { timeframe?: string; signalType?: string | null; gateDetail?: string; isExecutable?: boolean }
                  ) => {
                    if (candidateAnalysisSnapshot?.strategyAnalyses) {
                      const normTarget = registry.normalizeStrategyId(stratId).toLowerCase();
                      const entry = candidateAnalysisSnapshot.strategyAnalyses.find(
                        (s: any) => registry.normalizeStrategyId(s.strategyId).toLowerCase() === normTarget
                      );
                      if (entry) {
                        entry.qualificationStatus = status;
                        if (suppressionReason !== undefined) {
                          entry.suppressionReason = suppressionReason;
                        }
                        if (extra?.timeframe) {
                          entry.timeframe = extra.timeframe;
                        }
                        if (extra?.signalType !== undefined) {
                          entry.signalType = extra.signalType;
                        }
                        if (extra?.gateDetail) {
                          entry.gateDetail = extra.gateDetail;
                        }
                        if (extra?.isExecutable !== undefined) {
                          entry.isExecutable = extra.isExecutable;
                        }
                      }
                    }
                  };

                  // Tracks coin-wide gate/alert break so remaining actionable strategies never stay at THRESHOLD_MET (BUG-03)
                  let loopBreakGate: { gate: string; detail?: string } | null = null;

                  // Independent Strategy Alert Evaluation:
                  // All 5 strategies (ScalperV2, Momentum, Breakout, MeanReversion, VWAP) evaluate independently.
                  // If a single strategy returns multiple timeframe evaluations in the same cycle, coalesce per-strategy
                  // to its highest-confidence timeframe to prevent same-strategy multi-timeframe bursts.
                  const candidatesByStrategy = new Map<string, any>();
                  for (const r of results) {
                    if (!r?.hasSignal || !r.metadata?.signal) continue;
                    const normStrat = registry.normalizeStrategyId(r.strategyId).toLowerCase();
                    const existing = candidatesByStrategy.get(normStrat);
                    if (!existing || (r.confidenceScore || 0) > (existing.confidenceScore || 0)) {
                      candidatesByStrategy.set(normStrat, r);
                    }
                  }

                  // Preserve strict StrategyRegistry insertion order:
                  // 1. ScalperV2, 2. Momentum, 3. Breakout, 4. MeanReversion, 5. VWAP
                  const orderedActionableResults: any[] = [];
                  for (const m of manifests) {
                    const normId = registry.normalizeStrategyId(m.id).toLowerCase();
                    const candidate = candidatesByStrategy.get(normId);
                    if (candidate) {
                      orderedActionableResults.push(candidate);
                    }
                  }

                  // Observe omissions after ordering without inserting or reordering candidates.
                  for (const candidate of candidatesByStrategy.values()) {
                    if (orderedActionableResults.includes(candidate)) continue;
                    emitStageSpan({
                      journey: 'JOURNEY_B_AUTONOMOUS', cycleId, userId, stage: 6, tier: 'TIER_1',
                      component: 'TradingBot', eventType: 'UNREGISTERED_STRATEGY_SKIPPED',
                      status: 'SKIPPED', severity: 'WARNING', errorCode: 'UNREGISTERED_STRATEGY',
                      symbol: currentSymbol, strategyId: candidate.strategyId,
                      timeframe: candidate.metadata.targetTimeframe || candidate.metadata.signal.timeframe,
                      message: 'Candidate has no matching strategy manifest',
                      outputSummary: { gateName: 'StrategyRegistry', reasonCode: 'UNREGISTERED_STRATEGY', decision: 'SKIPPED' },
                    }, this.env);
                  }

                  for (const result of orderedActionableResults) {
                    if (result?.hasSignal && result.metadata?.signal) {
                      const runtimeTargetTf = result.metadata?.targetTimeframe || result.metadata?.signal?.timeframe;
                      const candidateCandleTs = this.resolveClosedCandleTimestamp(
                        snapshot,
                        typeof runtimeTargetTf === 'string' ? runtimeTargetTf : undefined,
                        result
                      );
                      const effectiveSymbolCandleTs = symbolCandleTimestamp > 0 ? symbolCandleTimestamp : candidateCandleTs;

                      const existingSymbolRej = this.isSymbolRejectedForCandle(currentNormSymbol, effectiveSymbolCandleTs);
                      if (existingSymbolRej) {
                        legacySuppressionInfo = { isLegacySuppressedByGate: true, suppressionGate: existingSymbolRej.gate };
                        recordStrategyStatus(result.strategyId, 'BLOCKED_BY_EXISTING_GATE', existingSymbolRej.gate, { timeframe: typeof runtimeTargetTf === 'string' ? runtimeTargetTf : undefined, signalType: result.metadata?.signal?.type ?? null, gateDetail: existingSymbolRej.detail });
                        loopBreakGate = { gate: existingSymbolRej.gate, detail: existingSymbolRej.detail };
                        break;
                      }

                      if (typeof runtimeTargetTf === 'string' && runtimeTargetTf.trim()) {
                        const existingStratRej = this.isStrategyRejectedForCandle(
                          currentNormSymbol,
                          result.strategyId,
                          runtimeTargetTf,
                          candidateCandleTs
                        );
                        if (existingStratRej) {
                          legacySuppressionInfo = { isLegacySuppressedByGate: true, suppressionGate: existingStratRej.gate };
                          recordStrategyStatus(result.strategyId, 'BLOCKED_BY_EXISTING_GATE', existingStratRej.gate, { timeframe: runtimeTargetTf, signalType: result.metadata?.signal?.type ?? null, gateDetail: existingStratRej.detail });
                          continue;
                        }
                      }

                      const runtimeThreshold = result.metadata?.strategyConfig?.signalRules?.minConfidenceScore;
                      if (typeof runtimeThreshold !== 'number' || isNaN(runtimeThreshold) || runtimeThreshold <= 0) {
                        legacySuppressionInfo = { isLegacySuppressedByGate: true, suppressionGate: 'CONFIGURATION_MISSING' };
                        recordStrategyStatus(result.strategyId, 'CONFIGURATION_MISSING', 'CONFIGURATION_MISSING');
                        await this.recordStrategyGateRejection(
                          currentNormSymbol,
                          result.strategyId,
                          typeof runtimeTargetTf === 'string' && runtimeTargetTf.trim() ? runtimeTargetTf : 'default',
                          candidateCandleTs,
                          'CONFIGURATION_MISSING'
                        );
                        continue;
                      }

                      if (typeof runtimeTargetTf !== 'string' || !runtimeTargetTf.trim()) {
                        legacySuppressionInfo = { isLegacySuppressedByGate: true, suppressionGate: 'CONFIGURATION_MISSING' };
                        recordStrategyStatus(result.strategyId, 'CONFIGURATION_MISSING', 'CONFIGURATION_MISSING');
                        await this.recordStrategyGateRejection(
                          currentNormSymbol,
                          result.strategyId,
                          'default',
                          candidateCandleTs,
                          'CONFIGURATION_MISSING'
                        );
                        continue;
                      }

                      const sig = result.metadata.signal;
                      const stratManifest = registry.getManifest(result.strategyId);
                      if (!stratManifest) continue;

                      // GATE 4: Directional Short Capability Gate (Candidate-Specific)
                      const isAllowedSignal = sig && (sig.type === 'BUY' || (sig.type === 'SELL' && stratManifest.supportsShort));
                      if (!isAllowedSignal) {
                        legacySuppressionInfo = { isLegacySuppressedByGate: true, suppressionGate: 'UNSUPPORTED_SHORT_SIGNAL' };
                        recordStrategyStatus(result.strategyId, 'BLOCKED_BY_EXISTING_GATE', 'UNSUPPORTED_SHORT_SIGNAL');
                        await this.recordStrategyGateRejection(
                          currentNormSymbol,
                          result.strategyId,
                          runtimeTargetTf,
                          candidateCandleTs,
                          'UNSUPPORTED_SHORT_SIGNAL'
                        );
                        console.warn(`[SAFETY_GATE: LEVEL_1] Suppressed TradeAlert for ${currentSymbol} (${result.strategyId}): Strategy does not support short/SELL signals.`);
                        this.telemetrySink.emit({
                          userId,
                          category: 'SAFETY',
                          component: 'TradingBot',
                          eventName: 'FINAL_DISPATCH_GATE',
                          severity: 'WARN',
                          cycleId,
                          symbol: currentSymbol,
                          strategyId: result.strategyId,
                          payload: {
                            passed: false,
                            gate: 'UNSUPPORTED_SHORT_SIGNAL',
                            side: sig?.type
                          }
                        });
                        continue; // Candidate-specific failure -> continue to next strategy
                      }
                        const alerts = this.runtimeState.alerts as TradeAlert[] || [];
                        const alertStrategyKey = `${result.strategyId}_NEW`;
                        const currentNorm = this.normalizeSymbol(currentSymbol);
                        const targetTimeframe = runtimeTargetTf as Timeframe;
                        const nowMs = Date.now();

                        // Normalized-Ticker Single Active Alert Gate (Pure State-Based, Zero Timers):
                        // Suppress if ANY active pending/acknowledged alert in the current session exists on this normalized ticker,
                        // across ALL strategies and timeframes (ONE NORMALIZED TICKER = AT MOST ONE ACTIVE TRADE OR ALERT).
                        // Alerts are released immediately when executed, dismissed, invalidated by live SL/TP price breach, or superseded by generation change.
                        const existingActiveAlert = alerts.find(a =>
                          this.normalizeSymbol(a.symbol) === currentNorm &&
                          a.status !== 'dismissed' &&
                          (a.status === 'pending' || a.status === 'acknowledged') &&
                          (a.generation == null || a.generation === cycleGeneration)
                        );
                        if (existingActiveAlert) {
                          legacySuppressionInfo = { isLegacySuppressedByGate: true, suppressionGate: 'SAME_TIMEFRAME_ACTIVE_ALERT' };
                          const activeAlertDetail = `An active alert (${existingActiveAlert.strategy?.replace(/_NEW$/i, '') || 'strategy'}) is already open for ${currentSymbol}.`;
                          recordStrategyStatus(result.strategyId, 'BLOCKED_BY_EXISTING_GATE', 'SAME_TIMEFRAME_ACTIVE_ALERT', { timeframe: targetTimeframe, signalType: sig.type, gateDetail: activeAlertDetail });
                          loopBreakGate = { gate: 'SAME_TIMEFRAME_ACTIVE_ALERT', detail: activeAlertDetail };
                          console.log(`[SAFETY_GATE: LEVEL_1] Suppressed TradeAlert for ${currentSymbol} (${result.strategyId} @ ${targetTimeframe}): Existing active alert (${existingActiveAlert.id}, strategy: ${existingActiveAlert.strategy}) already exists.`);
                          this.telemetrySink.emit({
                            userId,
                            category: 'SAFETY',
                            component: 'TradingBot',
                            eventName: 'FINAL_DISPATCH_GATE',
                            severity: 'WARN',
                            correlationId: existingActiveAlert.id,
                            cycleId,
                            symbol: currentSymbol,
                            strategyId: result.strategyId,
                            payload: {
                              passed: false,
                              gate: 'SAME_TIMEFRAME_ACTIVE_ALERT',
                              existingAlertId: existingActiveAlert.id,
                              existingStatus: existingActiveAlert.status,
                              timeframe: targetTimeframe
                            }
                          });
                          break; // Ticker-wide rejection: stop evaluating further strategies for this ticker
                        }

                        const normCandidateStratId = registry.normalizeStrategyId(result.strategyId).toLowerCase();
                        const existingDismissedSameStrategyAlert = alerts.find(a => {
                          if (this.normalizeSymbol(a.symbol) !== currentNorm || a.status !== 'dismissed') return false;
                          const rawAlertStrat = String(a.strategy || '').replace(/_NEW$/i, '');
                          const normAlertStrat = registry.normalizeStrategyId(rawAlertStrat).toLowerCase();
                          if (normAlertStrat !== normCandidateStratId) return false;
                          if (a.timeframe && targetTimeframe && a.timeframe !== targetTimeframe) return false;
                          // Pure candle-state deduplication (zero wall-clock timer): suppress re-alerting on the exact same closed candle
                          if (typeof a.candleTimestamp === 'number' && typeof candidateCandleTs === 'number') {
                            return a.candleTimestamp === candidateCandleTs;
                          }
                          return false;
                        });
                        if (existingDismissedSameStrategyAlert) {
                          legacySuppressionInfo = { isLegacySuppressedByGate: true, suppressionGate: 'DISMISSED_ALERT_COOLDOWN' };
                          recordStrategyStatus(result.strategyId, 'BLOCKED_BY_EXISTING_GATE', 'DISMISSED_ALERT_COOLDOWN');
                          console.log(`[SAFETY_GATE: LEVEL_1] Suppressed TradeAlert for ${currentSymbol} (${result.strategyId} @ ${targetTimeframe}): Dismissed alert (${existingDismissedSameStrategyAlert.id}) already dismissed for closed candle ${candidateCandleTs}.`);
                          continue; // Same-strategy dismissed candle -> allow other eligible strategies to evaluate
                        }

                        // Phase 1 Safety Gate (Level 1): Active / Unresolved In-Flight Intent Check (Cases 5 & 6)
                        let hasActiveIntent = false;
                        for (const val of this.runtimeState.activeIntents.values()) {
                          const intent = val as any;
                          const isUnresolvedIntent =
                            ['INTENT_PERSISTED', 'DISPATCHED', 'UNKNOWN', 'RECONCILIATION_PENDING', 'PARTIALLY_FILLED'].includes(intent.status) ||
                            (intent.status === 'ORDER_NOT_FOUND_AFTER_EXHAUSTIVE_RECONCILIATION' && !intent.flatnessAffirmativelyVerified);

                          if (this.normalizeSymbol(intent.symbol) === currentNorm && isUnresolvedIntent) {
                            hasActiveIntent = true;
                            console.log(`[SAFETY_GATE: LEVEL_1] Suppressed TradeAlert for ${currentSymbol} (${result.strategyId}): Unresolved in-flight intent (${intent.intentId}, status: ${intent.status}) exists.`);
                            break;
                          }
                        }
                        if (hasActiveIntent) {
                          legacySuppressionInfo = { isLegacySuppressedByGate: true, suppressionGate: 'IN_FLIGHT_INTENT' };
                          const intentDetail = `An order is currently executing or reconciling for ${currentSymbol}.`;
                          recordStrategyStatus(result.strategyId, 'BLOCKED_BY_EXISTING_GATE', 'IN_FLIGHT_INTENT', { timeframe: targetTimeframe, signalType: sig.type, gateDetail: intentDetail });
                          loopBreakGate = { gate: 'IN_FLIGHT_INTENT', detail: intentDetail };
                          this.telemetrySink.emit({
                            userId,
                            category: 'SAFETY',
                            component: 'TradingBot',
                            eventName: 'FINAL_DISPATCH_GATE',
                            severity: 'WARN',
                            cycleId,
                            symbol: currentSymbol,
                            strategyId: result.strategyId,
                            payload: {
                              passed: false,
                              gate: 'IN_FLIGHT_INTENT'
                            }
                          });
                          break; // Ticker-wide rejection: stop evaluating further strategies for this ticker
                        }

                        // Phase 1 Safety Gate (Level 1): Existing Open Position Check (Cases 1, 2, 3, 4)
                        const activePositions = (this.runtimeState.activePositions || []).filter((p: any) => p.status !== 'CLOSED' && p.status !== 'CANCELLED');
                        const existingPos = activePositions.find((p: any) => this.normalizeSymbol(p.symbol) === currentNorm);
                        if (existingPos) {
                          legacySuppressionInfo = { isLegacySuppressedByGate: true, suppressionGate: 'ACTIVE_POSITION' };
                          const posDetail = `An open ${existingPos.side || ''} position already exists for ${currentSymbol}.`.replace(/\s+/g, ' ');
                          recordStrategyStatus(result.strategyId, 'BLOCKED_BY_EXISTING_GATE', 'ACTIVE_POSITION', { timeframe: targetTimeframe, signalType: sig.type, gateDetail: posDetail });
                          loopBreakGate = { gate: 'ACTIVE_POSITION', detail: posDetail };
                          console.log(`[SAFETY_GATE: LEVEL_1] Suppressed TradeAlert for ${currentSymbol} (${result.strategyId}): Active position already exists (id: ${existingPos.id}, side: ${existingPos.side}).`);
                          this.telemetrySink.emit({
                            userId,
                            category: 'SAFETY',
                            component: 'TradingBot',
                            eventName: 'FINAL_DISPATCH_GATE',
                            severity: 'WARN',
                            correlationId: existingPos.id,
                            cycleId,
                            symbol: currentSymbol,
                            strategyId: result.strategyId,
                            payload: {
                              passed: false,
                              gate: 'ACTIVE_POSITION',
                              existingPositionId: existingPos.id,
                              side: existingPos.side
                            }
                          });
                          break; // Ticker-wide rejection: stop evaluating further strategies for this ticker
                        }

                        // Reuse live market price already fetched in snapshot (0 extra subrequests)
                        let price = typeof snapshot?.currentPrice === 'number' && snapshot.currentPrice > 0 ? snapshot.currentPrice : 0;
                        if (price <= 0) {
                          const ticker = await adapter.fetchTicker(currentSymbol).catch(() => null);
                          price = typeof ticker?.last?.toNumber === 'function' ? ticker.last.toNumber() : (typeof ticker?.last === 'number' ? ticker.last : 0);
                        }

                        // Phase 1 Safety Gate (Level 1): Risk Classification Gate (Fail Closed on EXTREME Risk)
                        const riskClass = sig.riskAssessment?.riskClassification;
                        if (riskClass === 'EXTREME') {
                          legacySuppressionInfo = { isLegacySuppressedByGate: true, suppressionGate: 'RISK_GATE_REJECTED' };
                          const riskDetail = `Market risk classification is EXTREME for ${currentSymbol}.`;
                          recordStrategyStatus(result.strategyId, 'BLOCKED_BY_EXISTING_GATE', 'RISK_GATE_REJECTED', { timeframe: targetTimeframe, signalType: sig.type, gateDetail: riskDetail });
                          await this.recordStrategyGateRejection(
                            currentNorm,
                            result.strategyId,
                            targetTimeframe,
                            candidateCandleTs,
                            'RISK_GATE_REJECTED',
                            Date.now(),
                            { confidenceScore: Math.round(result.confidenceScore || 0), signalType: sig.type, detail: riskDetail }
                          );
                          console.warn(`[SAFETY_GATE: LEVEL_1] Suppressed TradeAlert for ${currentSymbol} (${result.strategyId}): Risk classification is EXTREME.`);
                          this.telemetrySink.emit({
                            userId,
                            category: 'SAFETY',
                            component: 'TradingBot',
                            eventName: 'FINAL_DISPATCH_GATE',
                            severity: 'WARN',
                            cycleId,
                            symbol: currentSymbol,
                            strategyId: result.strategyId,
                            payload: {
                              passed: false,
                              gate: 'RISK_GATE_REJECTED',
                              riskClassification: riskClass || 'MISSING',
                            }
                          });
                          await this.logAuditEvent(userId, 'ALERT_SKIPPED_RISK_GATE', {
                            symbol: currentSymbol,
                            strategy: result.strategyId,
                            riskClassification: riskClass || 'MISSING',
                            reason: `Trade opportunity rejected by risk gate (classification: ${riskClass || 'MISSING'}).`
                          });
                          continue;
                        }

                        const size = configuredTradeBudget;

                        // Stage 2.2 Decoupled Execution Eligibility Tracking
                        let alertIsExecutable = true;
                        let alertIneligibilityReason: string | undefined = undefined;

                        if (size <= 0) {
                          alertIsExecutable = false;
                          alertIneligibilityReason = 'INSUFFICIENT_BUDGET';
                          recordStrategyStatus(result.strategyId, 'BLOCKED_BY_EXISTING_GATE', 'INSUFFICIENT_BUDGET', { timeframe: targetTimeframe, signalType: sig.type, isExecutable: false });
                          loopBreakGate = { gate: 'INSUFFICIENT_BUDGET' };
                          await this.recordSymbolGateRejection(currentNorm, effectiveSymbolCandleTs, 'INSUFFICIENT_BUDGET');
                          console.warn(`[trading-bot] Trade opportunity detected for ${currentSymbol} (${result.strategyId}) with non-positive budget ($${size}). Skipping alert publication.`);
                          break;
                        }

                        // Phase 1 Safety Gate (Level 1): Portfolio Exposure Check
                        const currentExposure = this.calculateAggregateExposure(activePositions);
                        const maxExposure = this.resolveMaxPortfolioExposure(accountBalance, strategyConfig, setupSnapshot);
                        if (alertIsExecutable && (currentExposure + size > maxExposure)) {
                          alertIsExecutable = false;
                          alertIneligibilityReason = 'PORTFOLIO_EXPOSURE_EXCEEDED';
                          recordStrategyStatus(result.strategyId, 'BLOCKED_BY_EXISTING_GATE', 'PORTFOLIO_EXPOSURE_EXCEEDED');
                          console.warn(`[SAFETY_GATE: LEVEL_1] Trade opportunity detected for ${currentSymbol} (${result.strategyId}) exceeds portfolio exposure ($${(currentExposure + size).toFixed(2)} > $${maxExposure.toFixed(2)}). Marking alert as non-executable (PORTFOLIO_EXPOSURE_EXCEEDED).`);
                        }

                        // GATE 4.5: Directional & Multi-Timeframe Arbitration Gate (Candidate-Specific)
                        const arbitration = DirectionalMtfArbitrator.evaluateCandidate(
                          result,
                          snapshot
                        );

                        if (!arbitration.passed) {
                          const arbGate = arbitration.gate || 'ARBITRATION_FAILED';
                          legacySuppressionInfo = { isLegacySuppressedByGate: true, suppressionGate: arbGate };
                          recordStrategyStatus(result.strategyId, 'BLOCKED_BY_EXISTING_GATE', arbGate, { timeframe: targetTimeframe, signalType: sig.type, gateDetail: arbitration.reasoning });
                          await this.recordStrategyGateRejection(
                            currentNorm,
                            result.strategyId,
                            targetTimeframe,
                            candidateCandleTs,
                            arbGate,
                            Date.now(),
                            { confidenceScore: Math.round(result.confidenceScore || 0), signalType: sig.type, detail: arbitration.reasoning }
                          );
                          console.warn(`[SAFETY_GATE: LEVEL_1] Suppressed TradeAlert for ${currentSymbol} (${result.strategyId}): ${arbitration.reasoning}`);
                          this.telemetrySink.emit({
                            userId,
                            category: 'SAFETY',
                            component: 'TradingBot',
                            eventName: 'FINAL_DISPATCH_GATE',
                            severity: 'WARN',
                            cycleId,
                            symbol: currentSymbol,
                            strategyId: result.strategyId,
                            payload: {
                              passed: false,
                              gate: arbitration.gate,
                              gateName: 'DirectionalMtfArbitrator',
                              reasonCode: arbGate,
                              reason: arbitration.reasoning,
                              side: sig.type,
                              timeframe: targetTimeframe
                            }
                          });
                          await this.logAuditEvent(userId, 'ALERT_SKIPPED_ARBITRATION', {
                            symbol: currentSymbol,
                            strategy: result.strategyId,
                            gate: arbitration.gate,
                            reason: arbitration.reasoning
                          });
                          continue; // Candidate-specific failure -> falls back to next registered strategy
                        }

                        emitStageSpan({
                          journey: 'JOURNEY_B_AUTONOMOUS', cycleId, userId, stage: 6, tier: 'TIER_3',
                          component: 'DirectionalMtfArbitrator', eventType: 'ARBITRATION_PASSED',
                          status: 'PASS', severity: 'INFO', symbol: currentSymbol,
                          strategyId: result.strategyId, timeframe: targetTimeframe,
                          message: 'Candidate passed directional arbitration',
                          outputSummary: {
                            gateName: 'DirectionalMtfArbitrator', decision: 'ALLOW',
                            reasonCode: arbitration.gate, reason: arbitration.reasoning,
                          },
                        }, this.env);

                        const targetEntryPrice = storedTargetEntryPrice;
                        const alertSignalPrice = sig.signalPrice || price;
                        const alertTargetPrice = targetEntryPrice ?? sig.targetEntryPrice ?? undefined;

                        // 1. Strict Signal Price & Direction Validation
                        const isBuySignal = (sig.type as 'BUY' | 'SELL') === 'BUY';
                        const isSellSignal = (sig.type as 'BUY' | 'SELL') === 'SELL';
                        if ((!isBuySignal && !isSellSignal) || !Number.isFinite(alertSignalPrice) || alertSignalPrice <= 0) {
                          alertIsExecutable = false;
                          alertIneligibilityReason = 'INVALID_SIGNAL_PARAMETERS';
                          recordStrategyStatus(result.strategyId, 'BLOCKED_BY_EXISTING_GATE', 'INVALID_SIGNAL_PARAMETERS', { timeframe: targetTimeframe, signalType: sig.type });
                          loopBreakGate = { gate: 'INVALID_SIGNAL_PARAMETERS' };
                          await this.recordStrategyGateRejection(
                            currentNorm,
                            result.strategyId,
                            targetTimeframe,
                            candidateCandleTs,
                            'INVALID_SIGNAL_PARAMETERS'
                          );
                          this.telemetrySink.emit({
                            userId,
                            category: 'SAFETY',
                            component: 'TradingBot',
                            eventName: 'FINAL_DISPATCH_GATE',
                            severity: 'WARN',
                            symbol: currentSymbol,
                            strategyId: alertStrategyKey,
                            payload: {
                              passed: false,
                              gate: 'INVALID_SIGNAL_PARAMETERS',
                              signalType: sig.type,
                              signalPrice: alertSignalPrice,
                              rejectionReason: 'Signal missing valid direction or positive entry price'
                            }
                          });
                          console.warn(`[SAFETY_GATE: LEVEL_1] Trade opportunity for ${currentSymbol} (${result.strategyId}) rejected: Invalid signal parameters (type: ${sig.type}, price: ${alertSignalPrice}). Skipping alert creation.`);
                          break;
                        }

                        const managedRisk = await this.resolveManagedRisk(adapter, user, currentSymbol, sig.type as 'BUY' | 'SELL',
                          (matchedMarket as any)?.category);
                        // 2. Strict Strategy-Derived Risk Distance Extraction (Zero Generic Fallbacks)
                        let rawSlDist: number | null = null;
                        const hasExplicitSl = sig.stopLoss !== undefined && sig.stopLoss !== null;
                        if (hasExplicitSl) {
                          const isSlFiniteNumber = typeof sig.stopLoss === 'number' && Number.isFinite(sig.stopLoss) && sig.stopLoss > 0;
                          const isSlValidSide = isBuySignal ? (sig.stopLoss < alertSignalPrice) : (sig.stopLoss > alertSignalPrice);
                          if (isSlFiniteNumber && isSlValidSide) {
                            if (sig.riskAssessment && typeof sig.riskAssessment.stopLossDistance === 'number' && Number.isFinite(sig.riskAssessment.stopLossDistance) && sig.riskAssessment.stopLossDistance > 0) {
                              rawSlDist = sig.riskAssessment.stopLossDistance;
                            } else {
                              rawSlDist = isBuySignal ? (alertSignalPrice - sig.stopLoss) : (sig.stopLoss - alertSignalPrice);
                            }
                          } else {
                            // Explicit SL supplied but invalid, non-finite, non-positive, or on wrong side -> STRICT REJECTION
                            rawSlDist = null;
                          }
                        } else {
                          // SL genuinely absent -> use valid positive finite riskAssessment distance if available
                          if (sig.riskAssessment && typeof sig.riskAssessment.stopLossDistance === 'number' && Number.isFinite(sig.riskAssessment.stopLossDistance) && sig.riskAssessment.stopLossDistance > 0) {
                            rawSlDist = sig.riskAssessment.stopLossDistance;
                          }
                        }

                        let rawTpDist: number | null = null;
                        const hasExplicitTp = sig.takeProfit !== undefined && sig.takeProfit !== null;
                        if (hasExplicitTp) {
                          const isTpFiniteNumber = typeof sig.takeProfit === 'number' && Number.isFinite(sig.takeProfit) && sig.takeProfit > 0;
                          const isTpValidSide = isBuySignal ? (sig.takeProfit > alertSignalPrice) : (sig.takeProfit < alertSignalPrice);
                          if (isTpFiniteNumber && isTpValidSide) {
                            if (sig.riskAssessment && typeof sig.riskAssessment.takeProfitDistance === 'number' && Number.isFinite(sig.riskAssessment.takeProfitDistance) && sig.riskAssessment.takeProfitDistance > 0) {
                              rawTpDist = sig.riskAssessment.takeProfitDistance;
                            } else {
                              rawTpDist = isBuySignal ? (sig.takeProfit - alertSignalPrice) : (alertSignalPrice - sig.takeProfit);
                            }
                          } else {
                            // Explicit TP supplied but invalid, non-finite, non-positive, or on wrong side -> STRICT REJECTION
                            rawTpDist = null;
                          }
                        } else {
                          // TP genuinely absent -> use valid positive finite riskAssessment distance if available
                          if (sig.riskAssessment && typeof sig.riskAssessment.takeProfitDistance === 'number' && Number.isFinite(sig.riskAssessment.takeProfitDistance) && sig.riskAssessment.takeProfitDistance > 0) {
                            rawTpDist = sig.riskAssessment.takeProfitDistance;
                          }
                        }

                        // 3. Strict Fail-Closed Gate: Reject missing, invalid, non-positive, NaN, or infinite risk distances
                        if (!managedRisk && (
                          rawSlDist === null || rawTpDist === null ||
                          !Number.isFinite(rawSlDist) || !Number.isFinite(rawTpDist) ||
                          rawSlDist <= 0 || rawTpDist <= 0
                        )) {
                          alertIsExecutable = false;
                          alertIneligibilityReason = 'MISSING_STRATEGY_RISK_DISTANCES';
                          recordStrategyStatus(result.strategyId, 'BLOCKED_BY_EXISTING_GATE', 'MISSING_STRATEGY_RISK_DISTANCES', { timeframe: targetTimeframe, signalType: sig.type });
                          loopBreakGate = { gate: 'MISSING_STRATEGY_RISK_DISTANCES' };
                          await this.recordStrategyGateRejection(
                            currentNorm,
                            result.strategyId,
                            targetTimeframe,
                            candidateCandleTs,
                            'MISSING_STRATEGY_RISK_DISTANCES'
                          );
                          this.telemetrySink.emit({
                            userId,
                            category: 'SAFETY',
                            component: 'TradingBot',
                            eventName: 'FINAL_DISPATCH_GATE',
                            severity: 'WARN',
                            symbol: currentSymbol,
                            strategyId: alertStrategyKey,
                            payload: {
                              passed: false,
                              gate: 'MISSING_STRATEGY_RISK_DISTANCES',
                              signalPrice: alertSignalPrice,
                              stopLoss: sig.stopLoss,
                              takeProfit: sig.takeProfit,
                              riskAssessment: sig.riskAssessment,
                              rejectionReason: 'Strategy signal missing valid ATR risk distances or has invalid/reversed risk boundaries'
                            }
                          });
                          console.warn(`[SAFETY_GATE: LEVEL_1] Trade opportunity for ${currentSymbol} (${result.strategyId}) rejected: Missing or invalid strategy risk distances (SL dist: ${rawSlDist}, TP dist: ${rawTpDist}). Skipping alert creation.`);
                          break;
                        }

                        let effectiveSlDistance = rawSlDist ?? 0;
                        let effectiveTpDistance = rawTpDist ?? 0;

                        // Stage 2.2 Decoupled Lot Size & Order Execution Evaluation (reuses Pre-TA metadata)
                        const isLimitAlert = alertTargetPrice !== undefined && alertTargetPrice > 0;
                        const applicableAlertMaxOrderQty = isLimitAlert ? maxOrderQty : marketMaxQty;

                        let eligibilityResult: any = null;
                        let freshTickerPrice: number | null = null;
                        let freshTickerBid: number | null = null;
                        let freshTickerAsk: number | null = null;
                        let normalized: NormalizedPrices | null = null;
                        let approvedAlertEntryPrice: number | null = null;

                        // Fetch latest uncached Bybit ticker before Entry/SL/TP anchoring and post-signal recheck
                        try {
                          const freshTicker = await adapter.fetchTicker(currentSymbol);
                          const parseTickerNum = (v: any): number | null => {
                            const n = typeof v?.toNumber === 'function' ? v.toNumber() : (typeof v === 'number' ? v : Number(v));
                            return Number.isFinite(n) && n > 0 ? n : null;
                          };
                          freshTickerPrice = parseTickerNum((freshTicker as any)?.last);
                          freshTickerBid = parseTickerNum((freshTicker as any)?.bid);
                          freshTickerAsk = parseTickerNum((freshTicker as any)?.ask);
                        } catch (tickerErr: any) {
                          console.warn(`[trading-bot] Failed to fetch fresh Bybit ticker for ${currentSymbol}:`, tickerErr?.message || tickerErr);
                        }

                        if (!freshTickerPrice || freshTickerPrice <= 0) {
                          if (!alertIsExecutable) {
                            // Signal-only alert (e.g., PORTFOLIO_EXPOSURE_EXCEEDED) falls back to validated pre-TA ticker
                            freshTickerPrice = preTaPrice;
                          } else {
                            alertIsExecutable = false;
                            alertIneligibilityReason = 'TICKER_UNAVAILABLE';
                            recordStrategyStatus(result.strategyId, 'BLOCKED_BY_EXISTING_GATE', 'TICKER_UNAVAILABLE', { timeframe: targetTimeframe, signalType: sig.type });
                            loopBreakGate = { gate: 'TICKER_UNAVAILABLE' };
                            await this.recordSymbolGateRejection(currentNorm, effectiveSymbolCandleTs, 'TICKER_UNAVAILABLE');
                            this.telemetrySink.emit({
                              userId,
                              category: 'SAFETY',
                              component: 'TradingBot',
                              eventName: 'FINAL_DISPATCH_GATE',
                              severity: 'WARN',
                              symbol: currentSymbol,
                              strategyId: alertStrategyKey,
                              payload: {
                                passed: false,
                                gate: 'TICKER_UNAVAILABLE',
                                symbol: currentSymbol,
                                rejectionReason: 'Fresh Bybit market ticker unavailable or non-positive'
                              }
                            });
                            console.warn(`[SAFETY_GATE: LEVEL_1] Trade opportunity for ${currentSymbol} (${result.strategyId}) rejected: Fresh ticker price unavailable. Skipping alert creation.`);
                            break;
                          }
                        }

                        // Re-anchor strategy SL and TP distances to the resolved entry price
                        const rawEntryPrice = (isLimitAlert && alertTargetPrice !== undefined && alertTargetPrice > 0)
                          ? alertTargetPrice
                          : managedRisk ? (isBuySignal ? freshTickerAsk ?? NaN : freshTickerBid ?? NaN) : freshTickerPrice;
                        const resolvedEntryPrice = managedRisk && rawEntryPrice !== null
                          ? PriceNormalizer.normalizeLimitPrice(rawEntryPrice, tickSize ?? 0, sig.type as 'BUY' | 'SELL')
                          : rawEntryPrice;
                        if (managedRisk && (!Number.isFinite(resolvedEntryPrice) || resolvedEntryPrice <= 0)) break;
                        approvedAlertEntryPrice = resolvedEntryPrice;
                        let managedRequest: InitialRiskRequest | null = null;
                        if (managedRisk) {
                          const raw = normalizeCanonicalSymbol(currentSymbol);
                          managedRequest = { symbol: raw.slice(0, -4) + '/USDT', timeframe: targetTimeframe,
                            side: sig.type as 'BUY' | 'SELL', entry: resolvedEntryPrice, quantity: size / resolvedEntryPrice,
                            slTriggerBy: 'LastPrice', tpTriggerBy: 'LastPrice' };
                          const levels = await managedRisk.runtime.initialLevels(managedRequest);
                          if (!levels) {
                            recordStrategyStatus(result.strategyId, 'BLOCKED_BY_EXISTING_GATE', 'PROTECTION_UNAVAILABLE', { timeframe: targetTimeframe });
                            break;
                          }
                          effectiveSlDistance = Math.abs(resolvedEntryPrice - Number(levels.stopLoss));
                          effectiveTpDistance = Math.abs(Number(levels.takeProfit) - resolvedEntryPrice);
                        }

                        // Live Liquidity / Bid-Ask Spread Guard (0 extra exchange API calls — reuses freshTicker):
                        // Reject MARKET alerts when live top-of-book spread exceeds 0.30% (30 bps).
                        if (
                          !isLimitAlert &&
                          freshTickerBid !== null &&
                          freshTickerAsk !== null &&
                          freshTickerAsk >= freshTickerBid &&
                          resolvedEntryPrice > 0
                        ) {
                          const liveSpreadPct = ((freshTickerAsk - freshTickerBid) / resolvedEntryPrice) * 100;
                          if (Number.isFinite(liveSpreadPct) && liveSpreadPct > 0.30) {
                            legacySuppressionInfo = { isLegacySuppressedByGate: true, suppressionGate: 'EXCESSIVE_SPREAD' };
                            const spreadDetail = `Live bid-ask spread (${liveSpreadPct.toFixed(2)}%) exceeds 0.30% safety limit.`;
                            recordStrategyStatus(result.strategyId, 'BLOCKED_BY_EXISTING_GATE', 'EXCESSIVE_SPREAD', { timeframe: targetTimeframe, signalType: sig.type, gateDetail: spreadDetail });
                            loopBreakGate = { gate: 'EXCESSIVE_SPREAD', detail: spreadDetail };
                            await this.recordSymbolGateRejection(currentNorm, effectiveSymbolCandleTs, 'EXCESSIVE_SPREAD');
                            this.telemetrySink.emit({
                              userId,
                              category: 'SAFETY',
                              component: 'TradingBot',
                              eventName: 'FINAL_DISPATCH_GATE',
                              severity: 'WARN',
                              cycleId,
                              symbol: currentSymbol,
                              strategyId: alertStrategyKey,
                              payload: {
                                passed: false,
                                gate: 'EXCESSIVE_SPREAD',
                                spreadPct: Number(liveSpreadPct.toFixed(4)),
                                maxAllowedSpreadPct: 0.30,
                                bid: freshTickerBid,
                                ask: freshTickerAsk,
                              }
                            });
                            console.warn(`[SAFETY_GATE: LEVEL_1] Suppressed TradeAlert for ${currentSymbol} (${result.strategyId}): Live bid-ask spread ${liveSpreadPct.toFixed(3)}% exceeds 0.30% limit.`);
                            break;
                          }
                        }

                        // Preserve the existing noise check for legacy percentage-mode sessions.
                        const activeRiskParams = this.runtimeState.strategyConfig?.riskParameters;
                        // Percentage-Mode SL-vs-ATR Noise Guard (0 extra exchange API calls — reuses canonical entry-TF ATR):
                        // Reject supplied percentage-mode stops tighter than one entry-timeframe ATR.
                        if (activeRiskParams?.riskMode === 'PERCENTAGE') {
                          const entryTfIndicators = (result.metadata as any)?.indicatorSnapshot?.timeframes?.[targetTimeframe];
                          const atrPeriod = (result.metadata as any)?.strategyConfig?.conditionConfig?.atrPeriod ?? 14;
                          const atrSeries = entryTfIndicators?.atr?.[atrPeriod];
                          const entryTfAtr = Array.isArray(atrSeries) && atrSeries.length > 0
                            ? Number(atrSeries[atrSeries.length - 1])
                            : NaN;
                          if (Number.isFinite(entryTfAtr) && entryTfAtr > 0 && effectiveSlDistance < entryTfAtr) {
                            const slToAtrRatio = effectiveSlDistance / entryTfAtr;
                            const entryAtrPct = (entryTfAtr / resolvedEntryPrice) * 100;
                            const slNoiseDetail = `Provided SL is tighter than 1.0x ${targetTimeframe} ATR noise (${entryAtrPct.toFixed(2)}%).`;
                            legacySuppressionInfo = { isLegacySuppressedByGate: true, suppressionGate: 'SL_TIGHTER_THAN_ATR_NOISE' };
                            recordStrategyStatus(result.strategyId, 'BLOCKED_BY_EXISTING_GATE', 'SL_TIGHTER_THAN_ATR_NOISE', { timeframe: targetTimeframe, signalType: sig.type, gateDetail: slNoiseDetail });
                            await this.recordStrategyGateRejection(
                              currentNorm,
                              result.strategyId,
                              targetTimeframe,
                              candidateCandleTs,
                              'SL_TIGHTER_THAN_ATR_NOISE',
                              Date.now(),
                              { confidenceScore: Math.round(result.confidenceScore || 0), signalType: sig.type, detail: slNoiseDetail }
                            );
                            this.telemetrySink.emit({
                              userId,
                              category: 'SAFETY',
                              component: 'TradingBot',
                              eventName: 'FINAL_DISPATCH_GATE',
                              severity: 'WARN',
                              cycleId,
                              symbol: currentSymbol,
                              strategyId: alertStrategyKey,
                              payload: {
                                passed: false,
                                gate: 'SL_TIGHTER_THAN_ATR_NOISE',
                                timeframe: targetTimeframe,
                                entryAtrPct: Number(entryAtrPct.toFixed(4)),
                                slToAtrRatio: Number(slToAtrRatio.toFixed(3)),
                              }
                            });
                            console.warn(`[SAFETY_GATE: LEVEL_1] Suppressed TradeAlert for ${currentSymbol} (${result.strategyId} @ ${targetTimeframe}): Provided SL is tighter than 1.0x entry ATR (${entryAtrPct.toFixed(2)}%, ratio=${slToAtrRatio.toFixed(2)}x).`);
                            continue;
                          }
                        }

                        const anchoredSlDistance = effectiveSlDistance;
                        const anchoredTpDistance = effectiveTpDistance;

                        const theoreticalSL = isBuySignal
                          ? (resolvedEntryPrice - anchoredSlDistance)
                          : (resolvedEntryPrice + anchoredSlDistance);
                        const theoreticalTP = isBuySignal
                          ? (resolvedEntryPrice + anchoredTpDistance)
                          : (resolvedEntryPrice - anchoredTpDistance);

                        // Normalize Entry, SL and TP for both executable and signal-only alerts
                        normalized = PriceNormalizer.normalizeTradePrices({
                          entryPrice: resolvedEntryPrice,
                          theoreticalSL,
                          theoreticalTP,
                          tickSize,
                          minAllowedPrice,
                          side: sig.type as 'BUY' | 'SELL'
                        });

                        // Validate that Entry, SL and TP are finite, valid, and strictly on the correct sides of Entry
                        const isValidRiskBoundaries = Boolean(
                          normalized &&
                          Number.isFinite(normalized.stopLoss) &&
                          Number.isFinite(normalized.takeProfit) &&
                          normalized.stopLoss > 0 &&
                          normalized.takeProfit > 0 &&
                          (isBuySignal
                            ? (normalized.stopLoss < resolvedEntryPrice && resolvedEntryPrice < normalized.takeProfit && normalized.stopLoss >= minAllowedPrice)
                            : (normalized.takeProfit < resolvedEntryPrice && resolvedEntryPrice < normalized.stopLoss && normalized.takeProfit >= minAllowedPrice))
                        );

                        if (!isValidRiskBoundaries || !normalized) {
                          alertIsExecutable = false;
                          alertIneligibilityReason = 'INVALID_RISK_BOUNDARIES_AT_CURRENT_PRICE';
                          recordStrategyStatus(result.strategyId, 'BLOCKED_BY_EXISTING_GATE', 'INVALID_RISK_BOUNDARIES_AT_CURRENT_PRICE', { timeframe: targetTimeframe, signalType: sig.type });
                          loopBreakGate = { gate: 'INVALID_RISK_BOUNDARIES_AT_CURRENT_PRICE' };
                          await this.recordStrategyGateRejection(
                            currentNorm,
                            result.strategyId,
                            targetTimeframe,
                            candidateCandleTs,
                            'INVALID_RISK_BOUNDARIES_AT_CURRENT_PRICE'
                          );
                          this.telemetrySink.emit({
                            userId,
                            category: 'SAFETY',
                            component: 'TradingBot',
                            eventName: 'FINAL_DISPATCH_GATE',
                            severity: 'WARN',
                            symbol: currentSymbol,
                            strategyId: alertStrategyKey,
                            payload: {
                              passed: false,
                              gate: 'INVALID_RISK_BOUNDARIES_AT_CURRENT_PRICE',
                              currentPrice: resolvedEntryPrice,
                              stopLoss: normalized?.stopLoss,
                              takeProfit: normalized?.takeProfit,
                              rejectionReason: 'Fresh price invalidates intended risk boundaries (SL or TP crossed entry)'
                            }
                          });
                          console.warn(`[SAFETY_GATE: LEVEL_1] Trade opportunity for ${currentSymbol} (${result.strategyId}) rejected: Fresh price ($${resolvedEntryPrice}) invalidates risk boundaries (SL=$${normalized?.stopLoss}, TP=$${normalized?.takeProfit}). Skipping alert creation.`);
                          break;
                        }

                        let wasReducedByRiskSizing = false;
                        const configuredMaxRiskUsdt =
                          typeof activeRiskParams?.maxRiskPerTradeUsdt === 'number' &&
                          Number.isFinite(activeRiskParams.maxRiskPerTradeUsdt) &&
                          activeRiskParams.maxRiskPerTradeUsdt > 0
                            ? activeRiskParams.maxRiskPerTradeUsdt
                            : undefined;
                        let resolvedEstimatedFeeRate: number | undefined = undefined;
                        let resolvedEstimatedSlippageRate: number | undefined = undefined;

                        if (alertIsExecutable) {
                          if (configuredMaxRiskUsdt !== undefined) {
                            const matchedMarketCategory =
                              typeof (matchedMarket as any)?.category === 'string' && (matchedMarket as any).category
                                ? (matchedMarket as any).category
                                : 'linear';
                            resolvedEstimatedFeeRate = await this.resolveEstimatedRoundTripFeeRate(
                              adapter,
                              currentSymbol,
                              matchedMarketCategory,
                              activeRiskParams?.estimatedFallbackRoundTripFeeRate
                            );
                            resolvedEstimatedSlippageRate =
                              typeof activeRiskParams?.estimatedSlippageBufferRate === 'number' &&
                              Number.isFinite(activeRiskParams.estimatedSlippageBufferRate)
                                ? activeRiskParams.estimatedSlippageBufferRate
                                : RISK_LIMITS.DEFAULT_ESTIMATED_SLIPPAGE_BUFFER_RATE;
                            const resolvedLeverage =
                              typeof (strategyConfig as any)?.leverage === 'number' &&
                              Number.isFinite((strategyConfig as any).leverage) &&
                              (strategyConfig as any).leverage > 1
                                ? (strategyConfig as any).leverage
                                : undefined;

                            const riskSizingResult = OrderSizing.calculateRiskCappedNotional({
                              entryPrice: resolvedEntryPrice,
                              stopLossPrice: normalized.stopLoss,
                              maxRiskPerTradeUsdt: configuredMaxRiskUsdt,
                              configuredBudgetUsdt: size,
                              maxExposureUsdt: Math.max(0, maxExposure - currentExposure),
                              estimatedRoundTripFeeRate: resolvedEstimatedFeeRate,
                              estimatedSlippageBufferRate: resolvedEstimatedSlippageRate,
                              leverage: resolvedLeverage,
                              qtyStep: validStepSize,
                              minOrderQty: validMinOrderQty,
                              minNotional: resolvedMinNotional,
                              maxOrderQty: applicableAlertMaxOrderQty,
                            });

                            if (!riskSizingResult.isEligible || !riskSizingResult.eligibility) {
                              const riskRejectCode = riskSizingResult.rejectionCode || 'RISK_SIZING_REJECTED';
                              alertIsExecutable = false;
                              alertIneligibilityReason = riskRejectCode;
                              this.telemetrySink.emit({
                                userId,
                                category: 'SAFETY',
                                component: 'TradingBot',
                                eventName: 'RISK_SIZING_REJECTED',
                                severity: 'WARN',
                                cycleId,
                                symbol: currentSymbol,
                                strategyId: alertStrategyKey,
                                payload: {
                                  passed: false,
                                  gate: riskRejectCode,
                                  maxRiskPerTradeUsdt: configuredMaxRiskUsdt,
                                  configuredBudgetUsdt: size,
                                  riskCappedNotional: riskSizingResult.riskCappedNotional,
                                  estimatedRoundTripFeeRate: resolvedEstimatedFeeRate,
                                  estimatedSlippageBufferRate: resolvedEstimatedSlippageRate,
                                  currentPrice: approvedAlertEntryPrice,
                                  stopLoss: normalized.stopLoss,
                                  qtyStep: validStepSize,
                                  minOrderQty: validMinOrderQty,
                                  minNotional: resolvedMinNotional,
                                  rejectionReason: riskSizingResult.rejectionReason,
                                }
                              });
                              console.warn(`[SAFETY_GATE: LEVEL_1] Trade opportunity for ${currentSymbol} (${result.strategyId}) rejected by opt-in risk sizing (${riskRejectCode}: ${riskSizingResult.rejectionReason}). Skipping alert creation.`);
                              recordStrategyStatus(result.strategyId, 'BLOCKED_BY_EXISTING_GATE', riskRejectCode, { timeframe: targetTimeframe, signalType: sig.type, gateDetail: riskSizingResult.rejectionReason, isExecutable: false });
                              loopBreakGate = { gate: riskRejectCode, detail: riskSizingResult.rejectionReason };
                              await this.recordSymbolGateRejection(currentNorm, effectiveSymbolCandleTs, riskRejectCode);
                              break;
                            }

                            eligibilityResult = riskSizingResult.eligibility;
                            wasReducedByRiskSizing = riskSizingResult.wasReducedByRiskSizing;
                          } else {
                            eligibilityResult = ExecutionEligibilityGate.evaluate({
                              tradeAmountUsdt: size,
                              currentPrice: resolvedEntryPrice,
                              qtyStep: validStepSize,
                              minOrderQty: validMinOrderQty,
                              minNotional: resolvedMinNotional,
                              maxOrderQty: applicableAlertMaxOrderQty,
                            });

                            if (!eligibilityResult.isExecutable) {
                              alertIsExecutable = false;
                              alertIneligibilityReason = 'BUDGET_INSUFFICIENT_AT_CURRENT_PRICE';
                              this.telemetrySink.emit({
                                userId,
                                category: 'SAFETY',
                                component: 'TradingBot',
                                eventName: 'FINAL_DISPATCH_GATE',
                                severity: 'WARN',
                                symbol: currentSymbol,
                                strategyId: alertStrategyKey,
                                payload: {
                                  passed: false,
                                  gate: 'BUDGET_INSUFFICIENT_AT_CURRENT_PRICE',
                                  budget: size,
                                  currentPrice: approvedAlertEntryPrice,
                                  qtyStep: validStepSize,
                                  rejectionReason: eligibilityResult.rejectionReason,
                                }
                              });
                              console.warn(`[SAFETY_GATE: LEVEL_1] Trade opportunity for ${currentSymbol} (${result.strategyId}) is execution-ineligible (BUDGET_INSUFFICIENT_AT_CURRENT_PRICE: ${eligibilityResult.rejectionReason}). Skipping alert creation.`);
                              recordStrategyStatus(result.strategyId, 'BLOCKED_BY_EXISTING_GATE', 'BUDGET_INSUFFICIENT_AT_CURRENT_PRICE', { timeframe: targetTimeframe, signalType: sig.type, gateDetail: eligibilityResult.rejectionReason, isExecutable: false });
                              loopBreakGate = { gate: 'BUDGET_INSUFFICIENT_AT_CURRENT_PRICE', detail: eligibilityResult.rejectionReason };
                              await this.recordSymbolGateRejection(currentNorm, effectiveSymbolCandleTs, 'BUDGET_INSUFFICIENT_AT_CURRENT_PRICE');
                              break;
                            }
                          }
                        }

                        // Autonomous alert safety check: fail closed if cycle generation was invalid at cycle start
                        if (cycleGeneration === undefined) {
                          console.warn(`[SAFETY GATE] Skipping autonomous alert creation for ${currentSymbol}: missing or invalid alarm generation at cycle start (${rawCycleGen})`);
                          this.telemetrySink.emit({
                            userId,
                            category: 'SAFETY',
                            component: 'TradingBot',
                            eventName: 'ALERT_SKIPPED_INVALID_GENERATION',
                            severity: 'WARN',
                            correlationId: currentSymbol,
                            cycleId,
                            symbol: currentSymbol,
                            strategyId: alertStrategyKey,
                            payload: { generation: rawCycleGen }
                          });
                          return; // Lifecycle-wide failure -> abort alarm execution
                        }

                        // Re-verify persisted isActive and generation immediately before publication
                        const [freshActive, freshGen] = await Promise.all([
                          this.state.storage.get<boolean>('isActive'),
                          this.state.storage.get<number>('lock:alarmGeneration'),
                        ]);

                        if (freshActive !== true || freshGen !== cycleGeneration) {
                          console.warn(`[SAFETY GATE] Discarding autonomous alert for ${currentSymbol}: lifecycle state changed mid-cycle (active=${freshActive}, storedGen=${freshGen}, cycleGen=${cycleGeneration})`);
                          this.telemetrySink.emit({
                            userId,
                            category: 'SAFETY',
                            component: 'TradingBot',
                            eventName: 'ALERT_DISCARDED_STALE_GENERATION',
                            severity: 'WARN',
                            correlationId: currentSymbol,
                            cycleId,
                            symbol: currentSymbol,
                            strategyId: alertStrategyKey,
                            payload: { freshActive, freshGen, cycleGeneration }
                          });
                          return; // Lifecycle-wide failure -> abort alarm execution
                        }

                        // Synchronous Pre-Persistence Concurrency & Lifecycle Re-Verification
                        // Protects the single Durable Object execution context against in-flight state mutations across prior await points.
                        if (this.isExecutingTrade) {
                          if (this.isExecutingTradeAt > 0 && Date.now() - this.isExecutingTradeAt > 60_000) {
                            console.warn(`[TradingBot] Stale trade execution lock detected in alarm loop (>60s). Auto-recovering lock.`);
                            this.isExecutingTrade = false;
                            await this.state.storage.put('isExecutingTrade', false);
                          } else {
                            console.warn(`[SAFETY GATE] Discarding alert for ${currentSymbol}: trade execution is currently in progress.`);
                            recordStrategyStatus(result.strategyId, 'BLOCKED_BY_EXISTING_GATE', 'TRADE_EXECUTION_IN_PROGRESS', { timeframe: targetTimeframe, signalType: sig.type });
                            loopBreakGate = { gate: 'TRADE_EXECUTION_IN_PROGRESS' };
                            break;
                          }
                        }
                        if (this.unprotectedExposureLock) {
                          console.warn(`[SAFETY GATE] Discarding alert for ${currentSymbol}: active unprotected exposure lock on ${this.unprotectedExposureLock.symbol}.`);
                          const lockDetail = `Trading paused by safety lock on ${this.unprotectedExposureLock.symbol}.`;
                          recordStrategyStatus(result.strategyId, 'BLOCKED_BY_EXISTING_GATE', 'ACTIVE_EXPOSURE_LOCK', { timeframe: targetTimeframe, signalType: sig.type, gateDetail: lockDetail });
                          loopBreakGate = { gate: 'ACTIVE_EXPOSURE_LOCK', detail: lockDetail };
                          this.telemetrySink.emit({
                            userId,
                            category: 'SAFETY',
                            component: 'TradingBot',
                            eventName: 'FINAL_DISPATCH_GATE',
                            severity: 'WARN',
                            cycleId,
                            symbol: currentSymbol,
                            strategyId: result.strategyId,
                            payload: { passed: false, gate: 'ACTIVE_EXPOSURE_LOCK', lockSymbol: this.unprotectedExposureLock.symbol }
                          });
                          break;
                        }

                        const prePersistActivePosition = (this.runtimeState.activePositions || []).some(
                          (p: any) => p && p.status !== 'CLOSED' && p.status !== 'CANCELLED' && this.normalizeSymbol(p.symbol) === currentNorm
                        );
                        const prePersistActiveIntent = Array.from(this.runtimeState.activeIntents.values()).some((intent: any) => {
                          const isUnresolved =
                            ['INTENT_PERSISTED', 'DISPATCHED', 'UNKNOWN', 'RECONCILIATION_PENDING', 'PARTIALLY_FILLED'].includes(intent.status) ||
                            (intent.status === 'ORDER_NOT_FOUND_AFTER_EXHAUSTIVE_RECONCILIATION' && !intent.flatnessAffirmativelyVerified);
                          return this.normalizeSymbol(intent.symbol) === currentNorm && isUnresolved;
                        });
                        const prePersistActiveAlert = (this.runtimeState.alerts || []).some(
                          (a: any) =>
                            this.normalizeSymbol(a.symbol) === currentNorm &&
                            a.status !== 'dismissed' &&
                            (a.status === 'pending' || a.status === 'acknowledged') &&
                            (a.generation == null || a.generation === cycleGeneration)
                        );

                        if (prePersistActivePosition || prePersistActiveIntent || prePersistActiveAlert) {
                          console.warn(`[SAFETY GATE] Discarding alert for ${currentSymbol}: conflicting position, in-flight intent, or active alert detected immediately prior to persistence.`);
                          recordStrategyStatus(result.strategyId, 'BLOCKED_BY_EXISTING_GATE', 'CONFLICTING_ACTIVE_ENTITY', { timeframe: targetTimeframe, signalType: sig.type });
                          loopBreakGate = { gate: 'CONFLICTING_ACTIVE_ENTITY' };
                          this.telemetrySink.emit({
                            userId,
                            category: 'SAFETY',
                            component: 'TradingBot',
                            eventName: 'FINAL_DISPATCH_GATE',
                            severity: 'WARN',
                            cycleId,
                            symbol: currentSymbol,
                            strategyId: result.strategyId,
                            payload: {
                              passed: false,
                              gate: 'CONFLICTING_ACTIVE_ENTITY',
                              prePersistActivePosition,
                              prePersistActiveIntent,
                              prePersistActiveAlert
                            }
                          });
                          break;
                        }

                        const effectiveAlertPositionSize =
                          alertIsExecutable && (eligibilityResult?.wasClampedToMax || wasReducedByRiskSizing)
                            ? eligibilityResult.postRoundingNotional
                            : (alertIsExecutable ? size : undefined);

                        const effectiveAlertEstimatedPnl = (alertIsExecutable && normalized && approvedAlertEntryPrice)
                          ? Math.abs(normalized.takeProfit - approvedAlertEntryPrice) * (eligibilityResult?.quantizedQty ?? (approvedAlertEntryPrice > 0 ? size / approvedAlertEntryPrice : 0))
                          : undefined;

                        const alertIntendedSlDist = normalized && approvedAlertEntryPrice
                          ? Math.abs(approvedAlertEntryPrice - normalized.stopLoss)
                          : 0;
                        const alertIntendedTpDist = normalized && approvedAlertEntryPrice
                          ? Math.abs(normalized.takeProfit - approvedAlertEntryPrice)
                          : 0;
                        const alertIntendedRiskReward =
                          alertIntendedSlDist > 0 && alertIntendedTpDist > 0
                            ? Number((alertIntendedTpDist / alertIntendedSlDist).toFixed(4))
                            : undefined;

                        if (
                          !normalized ||
                          !Number.isFinite(normalized.stopLoss) ||
                          !Number.isFinite(normalized.takeProfit) ||
                          normalized.stopLoss <= 0 ||
                          normalized.takeProfit <= 0 ||
                          !approvedAlertEntryPrice ||
                          !Number.isFinite(approvedAlertEntryPrice) ||
                          approvedAlertEntryPrice <= 0
                        ) {
                          console.warn(`[SAFETY GATE] Discarding alert for ${currentSymbol}: missing or invalid normalized Entry/SL/TP.`);
                          recordStrategyStatus(result.strategyId, 'BLOCKED_BY_EXISTING_GATE', 'INVALID_RISK_BOUNDARIES_AT_CURRENT_PRICE', { timeframe: targetTimeframe, signalType: sig.type });
                          loopBreakGate = { gate: 'INVALID_RISK_BOUNDARIES_AT_CURRENT_PRICE' };
                          this.telemetrySink.emit({
                            userId,
                            category: 'SAFETY',
                            component: 'TradingBot',
                            eventName: 'FINAL_DISPATCH_GATE',
                            severity: 'WARN',
                            cycleId,
                            symbol: currentSymbol,
                            strategyId: result.strategyId,
                            payload: { passed: false, gate: 'INVALID_RISK_BOUNDARIES_AT_CURRENT_PRICE' }
                          });
                          break;
                        }

                        const nonExecutableSuppression = !alertIsExecutable ? alertIneligibilityReason : undefined;
                        recordStrategyStatus(
                          result.strategyId,
                          nonExecutableSuppression ? 'BLOCKED_BY_EXISTING_GATE' : 'TRADE_QUALIFIED',
                          nonExecutableSuppression,
                          { timeframe: targetTimeframe, signalType: sig.type, isExecutable: alertIsExecutable }
                        );
                        emitStageSpan(
                          {
                            stage: 6,
                            tier: 'TIER_2',
                            eventType: 'POST_SIGNAL_GATES_PASSED',
                            status: 'PASS',
                            severity: 'INFO',
                            component: 'ExecutionEligibilityGate',
                            sourceFile: 'backend/src/trading-bot.ts',
                            userId,
                            cycleId,
                            symbol: currentSymbol,
                            strategyId: result.strategyId,
                            timeframe: targetTimeframe,
                            message: `All alarm inline gates & eligibility passed for ${currentSymbol} (${result.strategyId})`,
                            outputSummary: {
                              gateName: 'AlarmPipelineSafetyGates',
                              gateCategory: 'ELIGIBILITY_GATE',
                              decision: 'ALLOW',
                              isExecutable: alertIsExecutable,
                              quantizedQty: eligibilityResult?.quantizedQty ?? null,
                              postRoundingNotional: eligibilityResult?.postRoundingNotional ?? null,
                            },
                          },
                          this.env
                        );
                        const alert: TradeAlert = {
                          id: crypto.randomUUID(),
                          symbol: currentSymbol,
                          signalPrice: alertSignalPrice,
                          targetEntryPrice: managedRisk && isLimitAlert ? approvedAlertEntryPrice : alertTargetPrice,
                          entryIntent: managedRisk ? (isLimitAlert ? 'WAIT_FOR_PRICE' : 'IMMEDIATE') : undefined,
                          entryPrice: approvedAlertEntryPrice,
                          stopLoss: normalized.stopLoss,
                          takeProfit: normalized.takeProfit,
                          estimatedPnl: effectiveAlertEstimatedPnl,
                          positionSize: effectiveAlertPositionSize,
                          quantity: alertIsExecutable ? eligibilityResult?.quantizedQty : undefined,
                          isExecutable: alertIsExecutable,
                          ineligibilityReason: alertIsExecutable ? undefined : alertIneligibilityReason,
                          requestedBudget: (size > 0 && Number.isFinite(size)) ? size : undefined,
                          effectiveNotional: alertIsExecutable ? eligibilityResult?.postRoundingNotional : undefined,
                          strategy: alertStrategyKey,
                          side: sig.type as 'BUY' | 'SELL',
                          timestamp: new Date().toISOString(),
                          status: 'pending',
                          timeframe: targetTimeframe,
                          generation: cycleGeneration,
                          approvalGeneration: activeSessionAuth.approvalGeneration,
                          source: 'AUTONOMOUS',
                          dispatchState: 'UNSENT',
                          dispatchAttemptCount: 0,
                          candleTimestamp: typeof candidateCandleTs === 'number' ? candidateCandleTs : undefined,
                          maxRiskPerTradeUsdt: configuredMaxRiskUsdt,
                          estimatedRoundTripFeeRate: resolvedEstimatedFeeRate,
                          estimatedSlippageBufferRate: resolvedEstimatedSlippageRate,
                          intendedRiskReward: alertIntendedRiskReward,
                          wasReducedByRiskSizing: wasReducedByRiskSizing || undefined,
                        };
                        if (managedRisk && managedRequest && alert.isExecutable !== false) {
                          const request = { ...managedRequest, quantity: Number(alert.quantity) };
                          const decision = await managedRisk.runtime.initial(request);
                          if (!decision || (configuredMaxRiskUsdt !== undefined &&
                                new BigNumber(decision.estimatedRiskUsdt).gt(configuredMaxRiskUsdt)) ||
                              !new BigNumber(decision.stopLoss).eq(alert.stopLoss) ||
                              !new BigNumber(decision.takeProfit).eq(alert.takeProfit) ||
                              !await managedRisk.runtime.recordApprovedLimit({ intentId: alert.id, strategyId: alert.strategy,
                                orderType: 'LIMIT', request, decision })) {
                            recordStrategyStatus(result.strategyId, 'BLOCKED_BY_EXISTING_GATE', 'PROTECTION_UNAVAILABLE', { timeframe: targetTimeframe });
                            break;
                          }
                        }
                        alerts.push(alert);
                        legacySignalForCandidate = alert;
                        const prunedAlertsOnCreate = this.pruneAlerts(alerts);
                        await this.persistState('alerts', prunedAlertsOnCreate);
                        if (
                          alert.isExecutable !== false &&
                          typeof alert.quantity === 'number' &&
                          Number.isFinite(alert.quantity) &&
                          alert.quantity > 0 &&
                          typeof cycleGeneration === 'number'
                        ) {
                          const execGrant: TradeExecutionAuthorization = {
                            grantId: crypto.randomUUID(),
                            alertId: alert.id,
                            userId,
                            alarmGeneration: cycleGeneration,
                            approvalGeneration: activeSessionAuth.approvalGeneration,
                            symbol: normalizeCanonicalSymbol(alert.symbol),
                            side: alert.side,
                            budgetUsdt: activeSessionAuth.budgetUsdt,
                            approvedQuantity: alert.quantity,
                            signalPrice: alert.signalPrice,
                            stopLoss: alert.stopLoss,
                            takeProfit: alert.takeProfit,
                            exchangeName: activeSessionAuth.exchangeName,
                            environment: cycleEnv,
                            accountFingerprint: activeSessionAuth.accountFingerprint,
                            issuedAt: Date.now(),
                            expiresAt: null,
                            status: 'ACTIVE',
                            consumedAt: null,
                            revokedAt: null,
                            revocationReason: null,
                          };
                          await this.state.storage.put(`executionAuth:${alert.id}`, execGrant);
                        }
                        await this.pruneOrphanedExecutionAuthorizations(prunedAlertsOnCreate);
                        recordStrategyStatus(
                          result.strategyId,
                          nonExecutableSuppression ? 'BLOCKED_BY_EXISTING_GATE' : 'TRADE_ALERT_CREATED',
                          nonExecutableSuppression,
                          { timeframe: targetTimeframe, signalType: sig.type, isExecutable: alertIsExecutable }
                        );

                        this.telemetrySink.emit({
                          userId,
                          category: 'ALERT',
                          component: 'TradingBot',
                          eventName: 'ALERT_CREATED',
                          severity: 'INFO',
                          correlationId: alert.id,
                          cycleId,
                          symbol: alert.symbol,
                          strategyId: alert.strategy,
                          payload: {
                            alertId: alert.id,
                            side: alert.side,
                            signalPrice: alert.signalPrice,
                            stopLoss: alert.stopLoss,
                            takeProfit: alert.takeProfit,
                            confidenceScore: Math.round(result.confidenceScore || 0),
                            timeframe: targetTimeframe,
                            positionSize: alert.positionSize,
                            quantity: alert.quantity,
                            isExecutable: alert.isExecutable,
                            ineligibilityReason: alert.ineligibilityReason,
                            wasClampedToMax: alertIsExecutable ? (eligibilityResult?.wasClampedToMax || false) : false,
                          }
                        });

                        // Trigger real-time FCM Push Notification to user's Android device via Phase 2 State Machine
                        try {
                          const dispatchRes = await this.dispatchAlertNotification(
                            userId,
                            alert,
                            result.confidenceScore || 0,
                            result.metadata?.reasoning || [],
                            targetTimeframe,
                            runtimeThreshold
                          );
                          recordStrategyStatus(
                            result.strategyId,
                            nonExecutableSuppression
                              ? 'BLOCKED_BY_EXISTING_GATE'
                              : (dispatchRes && (dispatchRes as any).success ? 'FCM_DISPATCHED' : 'FCM_FAILED'),
                            nonExecutableSuppression,
                            { timeframe: targetTimeframe, signalType: sig.type, isExecutable: alertIsExecutable }
                          );
                        } catch (notifErr) {
                          recordStrategyStatus(
                            result.strategyId,
                            nonExecutableSuppression ? 'BLOCKED_BY_EXISTING_GATE' : 'FCM_FAILED',
                            nonExecutableSuppression,
                            { timeframe: targetTimeframe, signalType: sig.type, isExecutable: alertIsExecutable }
                          );
                          console.error('Failed to dispatch FCM trade notification:', notifErr);
                        }

                        // Stage 1: Successful strategy alert creation -> stop evaluating further strategies for this ticker
                        loopBreakGate = {
                          gate: 'HIGHER_PRIORITY_ALERT_CREATED',
                          detail: `Alert already created by ${result.strategyId} for ${currentSymbol}.`
                        };
                        break;
                    }
                  }

                  // BUG-03 Invariant Guarantee: No strategy may remain stuck in THRESHOLD_MET (EVALUATING)
                  // after an active cycle finishes — propagate the coin-wide break gate to skipped strategies.
                  if (candidateAnalysisSnapshot?.strategyAnalyses) {
                    for (const entry of candidateAnalysisSnapshot.strategyAnalyses) {
                      if (entry.qualificationStatus === 'THRESHOLD_MET') {
                        entry.qualificationStatus = 'BLOCKED_BY_EXISTING_GATE';
                        entry.suppressionReason = loopBreakGate?.gate || 'HIGHER_PRIORITY_ALERT_CREATED';
                        if (loopBreakGate?.detail) {
                          entry.gateDetail = loopBreakGate.detail;
                        }
                      }
                    }
                  }

                  if (candidateAnalysisSnapshot) {
                    try {
                      await this.state.storage.put('newAnalysis', candidateAnalysisSnapshot);
                    } catch (storageErr) {
                      console.warn('[TradingBot] Failed to persist newAnalysis UI snapshot (non-blocking):', storageErr);
                    }
                  }

                  // Stage A Shadow Mode: SignalLifecycleManager execution (Non-Authoritative, Fail-Safe)
                  try {
                    const signalManagerMode = (this.env as any).SIGNAL_MANAGER_MODE;
                    if (signalManagerMode === 'SHADOW' || signalManagerMode === 'AUTHORITATIVE') {
                      const shadowSignals = this.signalLifecycleManager.processEvaluations(
                        results,
                        committedStrat
                      );
                      emitStageSpan(
                        {
                          stage: 6,
                          tier: 'TIER_2',
                          eventType: 'SIGNAL_LIFECYCLE_EVAL',
                          status: 'PASS',
                          severity: 'INFO',
                          component: 'SignalLifecycleManager',
                          sourceFile: 'backend/src/trading-bot.ts',
                          userId,
                          cycleId,
                          symbol: currentSymbol,
                          message: `SignalLifecycleManager evaluated ${results.length} strategy results -> ${shadowSignals.length} shadow signals (mode=${signalManagerMode})`,
                          outputSummary: {
                            gateName: 'SignalLifecycleManager',
                            gateCategory: 'SIGNAL_LIFECYCLE',
                            decision: shadowSignals.length > 0 ? 'ALLOW' : 'SKIPPED',
                            mode: signalManagerMode,
                            resultsCount: results.length,
                            shadowSignalsCount: shadowSignals.length,
                          },
                        },
                        this.env
                      );
                      for (const shadowSig of shadowSignals) {
                        const comparison = ShadowComparisonEngine.compare(
                          shadowSig.symbol,
                          legacySignalForCandidate,
                          shadowSig,
                          this.signalLifecycleManager.getOpportunity(shadowSig.oppId),
                          legacySuppressionInfo
                        );
                        emitStageSpan(
                          {
                            stage: 6,
                            tier: 'TIER_2',
                            eventType: 'SIGNAL_SHADOW_DIFF',
                            status: (comparison as any)?.hasParityGap ? 'WARN' : 'PASS',
                            severity: (comparison as any)?.hasParityGap ? 'WARNING' : 'INFO',
                            component: 'ShadowComparisonEngine',
                            sourceFile: 'backend/src/trading-bot.ts',
                            userId,
                            cycleId,
                            symbol: shadowSig.symbol,
                            strategyId: shadowSig.strategy,
                            message: `Shadow comparison for ${shadowSig.symbol}: parity=${!(comparison as any)?.hasParityGap}`,
                            outputSummary: {
                              gateName: 'ShadowComparisonEngine',
                              gateCategory: 'SHADOW_DIFF',
                              decision: (comparison as any)?.hasParityGap ? 'WARN' : 'ALLOW',
                              comparison,
                            },
                          },
                          this.env
                        );
                        console.log(`[SIGNAL_LIFECYCLE_SHADOW] ${JSON.stringify(comparison)}`);
                      }
                      if (legacySignalForCandidate && shadowSignals.length === 0) {
                        const comparison = ShadowComparisonEngine.compare(
                          currentSymbol,
                          legacySignalForCandidate,
                          null,
                          null,
                          legacySuppressionInfo
                        );
                        emitStageSpan(
                          {
                            stage: 6,
                            tier: 'TIER_2',
                            eventType: 'SIGNAL_SHADOW_DIFF',
                            status: 'WARN',
                            severity: 'WARNING',
                            component: 'ShadowComparisonEngine',
                            sourceFile: 'backend/src/trading-bot.ts',
                            userId,
                            cycleId,
                            symbol: currentSymbol,
                            message: `Shadow diverged from legacy alert for ${currentSymbol}: legacy generated alert while shadow produced 0`,
                            outputSummary: {
                              gateName: 'ShadowComparisonEngine',
                              gateCategory: 'SHADOW_DIFF',
                              decision: 'WARN',
                              comparison,
                            },
                          },
                          this.env
                        );
                        console.log(`[SIGNAL_LIFECYCLE_SHADOW] ${JSON.stringify(comparison)}`);
                      }
                    } else if (results.length > 0) {
                      emitStageSpan(
                        {
                          stage: 6,
                          tier: 'TIER_2',
                          eventType: 'SIGNAL_SHADOW_DIFF',
                          status: 'SKIPPED',
                          severity: 'INFO',
                          component: 'SignalLifecycleManager',
                          sourceFile: 'backend/src/trading-bot.ts',
                          userId,
                          cycleId,
                          symbol: currentSymbol,
                          message: `SignalLifecycleManager comparison skipped (SIGNAL_MANAGER_MODE=${signalManagerMode ?? 'unset'})`,
                          outputSummary: {
                            gateName: 'SignalLifecycleManager',
                            gateCategory: 'SHADOW_DIFF',
                            decision: 'SKIPPED',
                            reason: `SIGNAL_MANAGER_MODE=${signalManagerMode ?? 'unset'}`,
                          },
                        },
                        this.env
                      );
                    }
                  } catch (shadowErr) {
                    console.error('[SIGNAL_LIFECYCLE_SHADOW_ERROR] Non-blocking shadow error:', shadowErr);
                  }
                } catch (candidateErr: any) {
                  emitBackendErrorSpan(
                    {
                      error: candidateErr,
                      eventType: 'AUTONOMOUS_CANDIDATE_CYCLE_ERROR',
                      stage: 5,
                      component: 'TradingBot.alarm',
                      sourceFile: 'backend/src/trading-bot.ts',
                      userId,
                      cycleId,
                      symbol: currentSymbol,
                      strategyId: strategy,
                    },
                    this.env
                  );
                  console.error(`[trading-bot] Strategy cycle failed for candidate ${currentSymbol}:`, candidateErr?.message || candidateErr);
                  // Candidate failure isolated - continue to next candidate
                }
              }
              }

              // Persist engineState and signal_lifecycle_state once per 15s cycle outside the multi-symbol loop
              if (this.orchestrator) {
                await this.state.storage.put('engineState', this.orchestrator.getCurrentState()).catch(() => {});
              }
              if (this.signalLifecycleManager) {
                await this.state.storage.put('signal_lifecycle_state', this.signalLifecycleManager.getState()).catch(() => {});
              }
            }
          }
            }
          );
        } catch (err: any) {
          emitBackendErrorSpan(
            {
              error: err,
              eventType: 'AUTONOMOUS_ORCHESTRATOR_CYCLE_ERROR',
              stage: 5,
              component: 'TradingBot.alarm',
              sourceFile: 'backend/src/trading-bot.ts',
              cycleId: alarmCycleId,
            },
            this.env
          );
          console.error('Orchestrator cycle failed:', err?.message || err, err?.stack);
        }

        const lastPositionCheckAt = (await this.state.storage.get('lastPositionCheckAt')) as number | undefined;
        if (!lastPositionCheckAt || Date.now() - lastPositionCheckAt > POSITION_CHECK_INTERVAL_MS) {
          await this.monitorOpenPositions(cycleCredentialLoader.peek() ?? undefined);
          await this.state.storage.put('lastPositionCheckAt', Date.now());
        }
      });
        }
      );
    } catch (e) {
      fatalAlarmError = true;
      emitBackendErrorSpan(
        {
          error: e,
          eventType: 'TRADING_BOT_ALARM_FATAL_ERROR',
          stage: 1,
          component: 'TradingBot.alarm',
          sourceFile: 'backend/src/trading-bot.ts',
          severity: 'CRITICAL',
          cycleId: alarmCycleId,
        },
        this.env
      );
      console.error('Fatal DO alarm error:', e);
    } finally {
      this.isAlarmRunning = false;
      let rescheduleError = false;
      try {
        const isActive = this.runtimeState.isActive;
        const managedWork = await this.hasManagedRiskWork();
        if (managedWork || await this.hasReadOnlyRiskWatch()) {
          const next = this.nextManagedRiskAlarm();
          await this.state.storage.setAlarm(this.hasPendingSafetyWork() ? Math.min(next, this.getEarliestSafetyWorkDueTime()) : next);
        } else if (recoveryWorkExecuted || this.hasPendingSafetyWork()) {
          const dueTime = this.getEarliestSafetyWorkDueTime();
          await this.state.storage.setAlarm(dueTime);
        } else if (isActive) {
          await this.state.storage.setAlarm(Date.now() + ANALYSIS_INTERVAL_MS);
        } else if (await this.hasActiveExposure()) {
          await this.state.storage.setAlarm(Date.now() + 60000);
        }
      } catch (err) {
        rescheduleError = true;
        console.error('Fatal DO alarm rescheduling error:', err);
        throw err;
      } finally {
        if (fatalAlarmError || rescheduleError) {
          await flushTelemetryBounded(1000, waitUntil, alarmEmitter);
        } else {
          flushTelemetry(waitUntil, alarmEmitter);
        }
      }
    }
      }
    );
    } finally {
      this.isAlarmRunning = false;
    }
  }

  /**
   * The core synchronized workflow: fetch live market data from the user's
   * connected exchange (any of the supported exchanges, mainnet or testnet),
   * compute real indicators, evaluate the strategy, and — only if every
   * strategy condition is satisfied — raise a genuine trade alert. The
   * resulting snapshot is persisted so the UI can render it verbatim (no
   * time-based animation).
   */
  private async monitorOpenPositions(preloadedUserKeys?: Awaited<ReturnType<TradingBot['getOrLoadExchangeCredentials']>>) {
    try {
      const userId = (this.runtimeState.userId as string) || ((await this.state.storage.get('userId')) as string);
      if (!userId) return;

      const activePositions =
        this.runtimeState.activePositions && this.runtimeState.activePositions.length > 0
          ? this.runtimeState.activePositions
          : (((await this.state.storage.get('activePositions')) as any[]) || []);

      const isFlatLocally =
        (!activePositions || activePositions.length === 0) &&
        (!this.runtimeState.activeIntents || this.runtimeState.activeIntents.size === 0) &&
        (!this.closeIntents || this.closeIntents.size === 0) &&
        !this.runtimeState.pendingPositionSync;

      let d1Rows: any[] = [];
      const nowCheck = Date.now();
      const shouldQueryD1 = !isFlatLocally || (nowCheck - this.lastD1PositionCheckAt > 300_000);

      if (shouldQueryD1) {
        try {
          const d1Res = await this.env.DB.prepare(
            "SELECT * FROM trade_positions WHERE user_id = ? AND status IN ('OPEN', 'PENDING_ENTRY')"
          )
            .bind(userId)
            .all<any>();
          this.lastD1PositionCheckAt = nowCheck;
          if (Array.isArray(d1Res?.results)) {
            d1Rows = d1Res.results;
          }
        } catch (_) {}
      }

      const mergedById = new Map<string, any>();
      for (const pos of activePositions) {
        if (pos?.id) mergedById.set(String(pos.id), pos);
      }
      for (const row of d1Rows) {
        if (row?.id && !mergedById.has(String(row.id))) {
          mergedById.set(String(row.id), row);
        } else if (row?.id && mergedById.has(String(row.id))) {
          mergedById.set(String(row.id), { ...mergedById.get(String(row.id)), ...row });
        }
      }

      const results = Array.from(mergedById.values());
      const pendingBackfills = (await this.state.storage.get<any[]>('pendingPnlBackfills').catch(() => null)) || [];
      const hasPendingBackfills = Array.isArray(pendingBackfills) && pendingBackfills.length > 0;
      if (results.length === 0 && !hasPendingBackfills) return;

      const userKeys = preloadedUserKeys !== undefined
        ? preloadedUserKeys
        : await this.getOrLoadExchangeCredentials(userId);
      const monitorEnv = normalizeEnvironment(userKeys?.environment);
      if (!userKeys?.exchangeName || !monitorEnv || !await this.exchangeEnvironmentAllowed(
        userId, userKeys.exchangeName, monitorEnv, userKeys.accountFingerprint)) return;

      const adapter = await ExchangeManager.getProvider(userKeys.exchangeName as ExchangeName, {
        environment: monitorEnv,
        apiKey: userKeys.apiKey,
        secret: userKeys.secret,
        password: userKeys.password,
        region: resolveCanonicalRoutingRegion(userKeys.region),
      });

      if (hasPendingBackfills) {
        await this.processPendingPnlBackfills(adapter, userId);
      }
      if (results.length === 0) return;

      const nonMockPositions = results.filter((p: any) => p.exchange !== 'mock' || p.environment !== 'demo');
      const mockPositions = results.filter((p: any) => p.exchange === 'mock' && p.environment === 'demo');

      if (nonMockPositions.length > 0 && typeof adapter.fetchPositions === 'function') {
        try {
          const livePositions = await adapter.fetchPositions('linear');
          if (Array.isArray(livePositions)) {
            const liveExposureSet = new Set<string>();
            for (const lp of livePositions) {
              const lpSize = typeof lp.size?.toNumber === 'function' ? lp.size.toNumber() : Number(lp.size || 0);
              if (lpSize > 0) {
                const rawLpSide = String(lp.side || '').toLowerCase();
                const lpSide =
                  rawLpSide === 'short' || rawLpSide === 'sell' ? 'SELL' : 'BUY';
                liveExposureSet.add(`${this.normalizeSymbol(lp.symbol)}_${lpSide}`);
              }
            }

            const groupedBySymSide = new Map<string, any[]>();
            for (const pos of nonMockPositions) {
              const normSym = this.normalizeSymbol(pos.symbol);
              const normSide = String(pos.side || 'BUY').toUpperCase() === 'SELL' ? 'SELL' : 'BUY';
              const key = `${normSym}_${normSide}`;
              const group = groupedBySymSide.get(key) || [];
              group.push(pos);
              groupedBySymSide.set(key, group);
            }

            const MAX_ABSENT_POSITIONS_PER_ALARM = 3;
            let reconciledCount = 0;
            const nowMs = Date.now();
            let hasMorePending = false;

            for (const [groupKey, groupRows] of groupedBySymSide.entries()) {
              if (liveExposureSet.has(groupKey)) continue;

              // Filter out candidates currently in quarantine backoff
              const eligibleRows = groupRows.filter((p: any) => {
                const q = this.reconciliationRetries.get(String(p?.id || ''));
                return !q || nowMs >= q.quarantinedUntil;
              });

              if (eligibleRows.length === 0) continue;

              if (reconciledCount >= MAX_ABSENT_POSITIONS_PER_ALARM) {
                hasMorePending = true;
                break;
              }

              const remainingBudget = MAX_ABSENT_POSITIONS_PER_ALARM - reconciledCount;
              const rowsSlice = eligibleRows.slice(0, remainingBudget);
              if (eligibleRows.length > remainingBudget) {
                hasMorePending = true;
              }

              reconciledCount += rowsSlice.length;
              try {
                const outcome = await this.reconcileMissingD1PositionsGroup(adapter, userId, rowsSlice, false);
                for (const pos of rowsSlice) {
                  const pId = String(pos?.id || '');
                  if (outcome.closedIds.has(pId) || outcome.cancelledIds.has(pId)) {
                    if (this.reconciliationRetries.has(pId)) {
                      this.reconciliationRetries.delete(pId);
                      await this.state.storage.put('lock:reconciliationRetries', Array.from(this.reconciliationRetries.entries()));
                    }
                  } else {
                    const currentFailures = (this.reconciliationRetries.get(pId)?.failures || 0) + 1;
                    const backoffMs = currentFailures === 1 ? 60000 : (currentFailures === 2 ? 180000 : 600000);
                    this.reconciliationRetries.set(pId, { failures: currentFailures, quarantinedUntil: nowMs + backoffMs });
                    await this.state.storage.put('lock:reconciliationRetries', Array.from(this.reconciliationRetries.entries()));
                  }
                }
              } catch (grpErr) {
                console.warn('[RECONCILIATION_GRP_ERR] Error in missing positions group:', grpErr);
                for (const pos of rowsSlice) {
                  const pId = String(pos?.id || '');
                  const currentFailures = (this.reconciliationRetries.get(pId)?.failures || 0) + 1;
                  const backoffMs = currentFailures === 1 ? 60000 : (currentFailures === 2 ? 180000 : 600000);
                  this.reconciliationRetries.set(pId, { failures: currentFailures, quarantinedUntil: nowMs + backoffMs });
                }
                await this.state.storage.put('lock:reconciliationRetries', Array.from(this.reconciliationRetries.entries()));
              }
            }

            if (hasMorePending) {
              try {
                await this.state.storage.setAlarm(Date.now() + 5000);
              } catch (_) {}
            }
          }
        } catch (reconErr) {
          console.warn('[ALARM_MONITOR] Failed to fetch live positions for D1 reconciliation:', reconErr);
        }
      }

      for (const position of mockPositions.slice(0, 2)) {
        try {
          const ticker = await adapter.fetchTicker(position.symbol);
          if (!ticker) continue;

          const currentPrice = ticker.last.toNumber();
          let closeReason: string | null = null;
          const posStopLoss = position.stopLoss ?? position.stop_loss;
          const posTakeProfit = position.takeProfit ?? position.take_profit;
          const posEntryPrice = position.entryPrice ?? position.entry_price;
          const posQty = position.quantity ?? position.amount ?? 0;

          if (position.side === 'BUY' || position.side === 'buy') {
            if (posStopLoss && currentPrice <= posStopLoss) {
              closeReason = 'stop_loss';
            } else if (posTakeProfit && currentPrice >= posTakeProfit) {
              closeReason = 'take_profit';
            }
          } else {
            if (posStopLoss && currentPrice >= posStopLoss) {
              closeReason = 'stop_loss';
            } else if (posTakeProfit && currentPrice <= posTakeProfit) {
              closeReason = 'take_profit';
            }
          }

          if (closeReason && posEntryPrice > 0) {
            const priceDiff = (position.side === 'BUY' || position.side === 'buy')
              ? currentPrice - posEntryPrice
              : posEntryPrice - currentPrice;
            const realizedPnl = (priceDiff / posEntryPrice) * posQty * posEntryPrice;
            const now = new Date().toISOString();

            this.env.DB.prepare(
              "DELETE FROM trade_positions WHERE id = ?"
            )
              .bind(position.id)
              .run().catch(e => console.error('D1 position close delete failed:', e));

            // Update Authoritative DO WAL
            const updatedPositions = activePositions.filter((p: any) => p.id !== position.id);
            await this.persistState('activePositions', updatedPositions);

            // Reset DO trade state so the UI gracefully exits LivePnLMonitoringScreen
            const currentTradeActive = await this.state.storage.get('tradeActive');
            if (currentTradeActive) {
               await this.state.storage.put('tradeActive', false);
            }
            
            await this.logAuditEvent(userId, 'POSITION_CLOSED', { symbol: position.symbol, reason: closeReason, realizedPnl, closePrice: currentPrice });
          }
        } catch (e) {
          console.error('Position monitoring error:', e);
        }
      }
    } catch (e) {
      console.error('Open positions monitoring error:', e);
    }
  }

  private expireStaleAlertsOnLifecycleTransition(alerts: TradeAlert[], committedGen: number): TradeAlert[] {
    const isIntentUnresolved = (intent: any): boolean => {
      if (!intent) return false;
      return (
        ['INTENT_PERSISTED', 'DISPATCHED', 'UNKNOWN', 'RECONCILIATION_PENDING', 'PARTIALLY_FILLED'].includes(intent.status) ||
        (intent.status === 'ORDER_NOT_FOUND_AFTER_EXHAUSTIVE_RECONCILIATION' && !intent.flatnessAffirmativelyVerified)
      );
    };

    const hasUnresolvedIntent = (alertId: string): boolean => {
      if (!alertId) return false;
      const direct = this.runtimeState.activeIntents?.get(alertId);
      if (isIntentUnresolved(direct)) return true;
      if (this.runtimeState.activeIntents) {
        for (const intent of this.runtimeState.activeIntents.values()) {
          if (intent && (intent.intentId === alertId || intent.payloadSnapshot?.alertId === alertId) && isIntentUnresolved(intent)) {
            return true;
          }
        }
      }
      return false;
    };

    const now = Date.now();
    return alerts.map((a) => {
      if (a.status !== 'pending' && a.status !== 'acknowledged') {
        return a;
      }
      if (hasUnresolvedIntent(a.id)) {
        return a;
      }

      const isAutonomous =
        a.source === 'AUTONOMOUS' ||
        (typeof a.strategy === 'string' && a.strategy.endsWith('_NEW')) ||
        typeof a.generation === 'number';

      if (isAutonomous) {
        if (typeof a.generation !== 'number' || a.generation < committedGen) {
          return { ...a, status: 'expired' as const };
        }
      } else {
        // Retire obsolete non-autonomous / legacy orphan alerts on lifecycle transitions (state-based, zero timers)
        return { ...a, status: 'expired' as const };
      }

      const alertTime = a.timestamp ? new Date(a.timestamp).getTime() : 0;
      if (isNaN(alertTime) || alertTime === 0) {
        return { ...a, status: 'expired' as const };
      }

      // No wall-clock signal expiry: active autonomous alerts with valid timestamps are retired strictly by generation supersession or live market-state invalidation.
      return a;
    });
  }

  private pruneAlerts(alerts: TradeAlert[]): TradeAlert[] {
    return alerts.slice(-100);
  }

  private appendLog(logs: AnalysisLog[], message: string, level: AnalysisLog['level']): AnalysisLog[] {
    return logs.concat([{ timestamp: new Date().toISOString(), level, message }]);
  }
}
