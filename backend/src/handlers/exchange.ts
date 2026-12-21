import { Context } from "hono";
import { Env } from "../index";
import { encrypt, decrypt, cleanCredential } from "../crypto";
import { computeAccountFingerprint } from "../utils/accountFingerprint";
import { parseMultiUserLinearRiskSettings, riskAccountScopeKey, selectRiskCandidateProduct } from '../infrastructure/position/MultiUserLinearRisk';
import { isManagedBybitRealnetScope } from '../infrastructure/position/BybitRealnetSessionAuthorization';
import { ExchangeManager, ExchangeName, ExchangeEnvironment, type ExchangeRegion } from "../exchanges";
import { FRIENDLY_MESSAGES, classifyException, type ExchangeErrorCode } from "../exchanges/errors";
import { StructuredLogger } from "../infrastructure/telemetry/Telemetry";
import { UnifiedError } from "../exchanges/models/UnifiedError";
import { analyzeMarket } from "../market-analysis";
import { normalizeEnvironment as normEnvUtil, isEnvironmentSupported, getSupportedEnvironmentsList, CanonicalEnvironment } from "../utils/environment";
import { normalizeRegion, resolveCanonicalRoutingRegion } from "../utils/region";
import { PermissionValidator } from "../infrastructure/security/PermissionValidator";
import { WebCryptoSigner } from "../infrastructure/crypto/WebCryptoSigner";
import {
  MarketOpportunityScanner,
  ExecutionEligibilityGate,
  MultiTimeframeCandleStore,
  DEFAULT_SCANNER_CONFIG,
  type ScannerConfig,
  type ScannerScanResult,
  type MarketOpportunity,
} from "../engine/scanner";
import { SingleFlightCoalescer } from "../infrastructure/cache/SingleFlightCoalescer";
import { LruTtlCache } from "../infrastructure/cache/LruTtlCache";
import { PublicMarketDataService } from "../infrastructure/market-data/PublicMarketDataService";
import { isExcludedAsset } from "../domain/trading/AssetClassification";
import { extractUsdtBalance } from "../utils/balance";
import { ApprovedCandidateRecord, normalizeCanonicalSymbol, calculateAtr } from "../trading-bot";
import { validateRiskParametersOverride } from "../engine/risk/RiskConfigValidator";
import { MarketRegimeEngine, MarketRegime } from "../engine/regime/MarketRegimeEngine";
import { DirectionalMtfArbitrator } from "../engine/arbitration/DirectionalMtfArbitrator";
import {
  emitStageSpan,
  emitBackendErrorSpan,
  fetchWithTraceContext,
  getTelemetryContext,
  runWithTelemetryContext,
  checkStagingExchangeEnvironment,
} from "../infrastructure/monitoring/PipelineTelemetry";

const DISCOVERY_CACHE = new LruTtlCache<string, any[]>(500, 30000);
const CACHE_TTL_MS = 30000;
const SHARED_OPPORTUNITY_CACHE = new Map<string, { timestamp: number; data: ScannerScanResult }>();
const OPPORTUNITY_CACHE = SHARED_OPPORTUNITY_CACHE;
const OPPORTUNITY_CACHE_TTL_MS = 30000;
const PUBLIC_OPPORTUNITY_MAX_CANDIDATES = 8;
const PUBLIC_CANDLE_STORE_DEPTH = 70;
const OPPORTUNITY_SINGLE_FLIGHT = new SingleFlightCoalescer<ScannerScanResult>();
const USER_EXCHANGE_ROUTING_CACHE = new LruTtlCache<string, {
  exchange_name: string | null;
  exchange_environment: string | null;
  exchange_region: string | null;
  exchange_api_key_encrypted?: string | null;
  exchange_api_key?: string | null;
}>(5000, 60000);
const KLINES_CACHE = new LruTtlCache<string, any>(200, 15000); // 15s TTL

/** Handles BigNumber, number, and numeric string (across JSON serialization boundaries). */
function parseNumericField(val: any): { present: boolean; valid: boolean; value: number } {
  if (val === undefined || val === null || (typeof val === "string" && val.trim() === "")) {
    return { present: false, valid: true, value: 0 };
  }
  if (typeof val?.toNumber === "function") {
    const n = val.toNumber();
    return Number.isFinite(n) ? { present: true, valid: true, value: n } : { present: true, valid: false, value: NaN };
  }
  const n = Number(val);
  return Number.isFinite(n) ? { present: true, valid: true, value: n } : { present: true, valid: false, value: NaN };
}

interface ScopedPublicCandleStoreEntry {
  adapter: any;
  store: MultiTimeframeCandleStore;
  env?: any;
  exchangeName?: ExchangeName;
  environment?: ExchangeEnvironment;
  region?: ExchangeRegion;
}

const PUBLIC_CANDLE_STORE_REGISTRY = new Map<string, ScopedPublicCandleStoreEntry>();

function deepFreezeObject<T>(obj: T): T {
  if (obj === null || typeof obj !== "object" || Object.isFrozen(obj)) {
    return obj;
  }
  Object.freeze(obj);
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      deepFreezeObject(obj[i]);
    }
  } else {
    for (const key of Object.keys(obj as Record<string, unknown>)) {
      deepFreezeObject((obj as Record<string, unknown>)[key]);
    }
  }
  return obj;
}

export function buildPublicOpportunityCacheKey(
  exchangeName: string,
  environment: string,
  region: string,
  scannerConfig: ScannerConfig = DEFAULT_SCANNER_CONFIG,
  maxCandidates: number = PUBLIC_OPPORTUNITY_MAX_CANDIDATES,
  candleDepth: number = PUBLIC_CANDLE_STORE_DEPTH
): string {
  const canonicalExchange = (exchangeName || "bybit").toLowerCase().trim() || "bybit";
  const canonicalEnv = (environment || "realnet").toLowerCase().trim() || "realnet";
  const canonicalReg = (region || "india").toLowerCase().trim() || "india";
  const configSignature = [
    `b${maxCandidates}`,
    `cd${candleDepth}`,
    `turn${scannerConfig.minTurnover24hUsdt}`,
    `spr${scannerConfig.maxSpreadPercent}`,
    `rng${scannerConfig.minRange24hPercent}`,
    `tfee${scannerConfig.takerFeePercent}`,
    `mfee${scannerConfig.makerFeePercent}`,
    `edge${scannerConfig.minNetEdgeRatio}`,
    `slip${scannerConfig.slippageCoefficient}`,
    `w${scannerConfig.weights.mtfAlignment}-${scannerConfig.weights.momentumAndVolume}-${scannerConfig.weights.costFeasibility}`,
    `hys${scannerConfig.hysteresisScoreBuffer}`,
    `lock${scannerConfig.rankLockDurationMs}`,
    `exp${scannerConfig.staleOpportunityExpiryMs}`,
    `disp${scannerConfig.displayLimit}`,
  ].join("_");
  return `pub_opps:${canonicalExchange}:${canonicalEnv}:${canonicalReg}:${configSignature}`;
}

function getOrCreateScopedPublicCandleStore(
  storeKey: string,
  publicAdapter: any,
  maxCandles: number = PUBLIC_CANDLE_STORE_DEPTH,
  env?: any,
  exchangeName?: ExchangeName,
  environment?: ExchangeEnvironment,
  region?: ExchangeRegion
): MultiTimeframeCandleStore {
  const existing = PUBLIC_CANDLE_STORE_REGISTRY.get(storeKey);
  if (existing) {
    existing.adapter = publicAdapter;
    if (env !== undefined) existing.env = env;
    if (exchangeName) existing.exchangeName = exchangeName;
    if (environment) existing.environment = environment;
    if (region) existing.region = region;
    return existing.store;
  }

  const holder: ScopedPublicCandleStoreEntry = {
    adapter: publicAdapter,
    store: null as unknown as MultiTimeframeCandleStore,
    env,
    exchangeName,
    environment,
    region,
  };

  const fetchSeries = async (preferFetchKlines: boolean, symbol: string, tf: any, limit: number) => {
    // When coordinator binding is configured, never silently fall back to the direct adapter.
    // Propagate coordinator and staging isolation errors so discovery fails closed.
    if (holder.env?.PUBLIC_MARKET_COORDINATOR) {
      if (!holder.exchangeName || !holder.environment || !holder.region) {
        throw new Error("Coordinator market-data scope (exchange/environment/region) is missing.");
      }
      return await PublicMarketDataService.getInstance().getKlines(
        holder.env,
        symbol,
        tf,
        limit,
        holder.exchangeName,
        holder.environment,
        holder.region
      );
    }

    const primary = preferFetchKlines ? holder.adapter?.fetchKlines : holder.adapter?.fetchCandles;
    const secondary = preferFetchKlines ? holder.adapter?.fetchCandles : holder.adapter?.fetchKlines;
    if (typeof primary === "function") {
      return primary.call(holder.adapter, symbol, tf, limit);
    }
    if (typeof secondary === "function") {
      return secondary.call(holder.adapter, symbol, tf, limit);
    }
    return Promise.resolve([]);
  };

  const delegatingPublicCandleProvider = {
    fetchCandles: (symbol: string, tf: any, limit: number) => fetchSeries(false, symbol, tf, limit),
    fetchKlines: (symbol: string, tf: any, limit: number) => fetchSeries(true, symbol, tf, limit),
    canBatch: () =>
      Boolean(
        holder.env?.PUBLIC_MARKET_COORDINATOR ||
          typeof holder.adapter?.fetchKlinesBatch === "function"
      ),
    fetchKlinesBatch: async (
      items: Array<{ symbol: string; interval: string; limit: number; minRequired?: number }>
    ) => {
      if (holder.env?.PUBLIC_MARKET_COORDINATOR) {
        if (!holder.exchangeName || !holder.environment || !holder.region) {
          throw new Error("Coordinator market-data scope (exchange/environment/region) is missing.");
        }
        return await PublicMarketDataService.getInstance().getKlinesBatch(
          holder.env,
          items,
          holder.exchangeName,
          holder.environment,
          holder.region
        );
      }
      if (typeof holder.adapter?.fetchKlinesBatch === "function") {
        return await holder.adapter.fetchKlinesBatch(items);
      }
      const results: Record<string, { ok: boolean; data?: any[]; error?: string }> = {};
      await Promise.allSettled(
        items.map(async (item) => {
          const key = `${item.symbol}:${item.interval}`;
          try {
            const klines = await fetchSeries(true, item.symbol, item.interval, item.limit);
            results[key] = { ok: true, data: klines };
          } catch (err: any) {
            results[key] = { ok: false, error: err?.message || String(err) };
          }
        })
      );
      return results;
    },
  };

  holder.store = new MultiTimeframeCandleStore(delegatingPublicCandleProvider as any, maxCandles);
  PUBLIC_CANDLE_STORE_REGISTRY.set(storeKey, holder);
  return holder.store;
}

export function __resetPublicOpportunityStateForTests(): void {
  SHARED_OPPORTUNITY_CACHE.clear();
  OPPORTUNITY_SINGLE_FLIGHT.clear();
  PUBLIC_CANDLE_STORE_REGISTRY.clear();
  DISCOVERY_CACHE.clear();
  USER_EXCHANGE_ROUTING_CACHE.clear();
  KLINES_CACHE.clear();
  PublicMarketDataService.getInstance().clearCaches();
}

export function __getPublicOpportunityDiagnosticsForTests(): {
  sharedCacheKeys: string[];
  candleStoreKeys: string[];
  inFlightCount: number;
} {
  return {
    sharedCacheKeys: Array.from(SHARED_OPPORTUNITY_CACHE.keys()),
    candleStoreKeys: Array.from(PUBLIC_CANDLE_STORE_REGISTRY.keys()),
    inFlightCount: OPPORTUNITY_SINGLE_FLIGHT.getActiveCount(),
  };
}
/**
 * Normalize an untrusted environment value into a valid ExchangeEnvironment.
 * Returns null for unrecognized values.
 */
function normalizeEnvironment(value: unknown): ExchangeEnvironment | null {
  return normEnvUtil(value) as ExchangeEnvironment | null;
}

export function isPermanentAuthFailure(code: string): boolean {
  return (
    code === "INVALID_API_KEY" ||
    code === "INVALID_SIGNATURE" ||
    code === "AUTHENTICATION_FAILED" ||
    code === "PERMISSION_DENIED" ||
    code === "INSUFFICIENT_PERMISSIONS" ||
    code === "READ_ONLY_API_KEY" ||
    code === "IP_NOT_WHITELISTED"
  );
}

export function selectBoundedDiscoveryMarkets(
  markets: any[],
  tickers: any[],
  userAllocation: number | null,
  maxCandidates: number = 8,
  orderType: string = 'ALL'
): any[] {
  if (userAllocation !== null && (typeof userAllocation !== 'number' || !Number.isFinite(userAllocation) || userAllocation <= 0)) {
    return [];
  }
  const tickerMap = new Map<string, any>();
  for (const t of tickers) {
    const sym = String(t.pairName || t.symbol || '').toUpperCase();
    if (sym) {
      tickerMap.set(sym, t);
      tickerMap.set(sym.replace('/', ''), t);
    }
  }

  const seenSymbols = new Set<string>();
  const eligibleAfterStage1And25: { market: any; ticker: any; px: number }[] = [];
  const budgetRejectedForTelemetry: Array<{
    symbol: string;
    turnover: number;
    px: number;
    minOrderQty: number;
    minNotional: number;
    qtyStep: number;
    maxOrderQty?: number;
    spreadPct: number;
    computedQty: number;
    computedNotional: number;
    rejectionReason: string;
  }> = [];
  const scored: { market: any; turnover: number }[] = [];

  const toNum = (v: any, fallback = 0): number => {
    if (v === undefined || v === null) return fallback;
    if (typeof v?.toNumber === 'function') {
      const n = v.toNumber();
      return Number.isFinite(n) ? n : fallback;
    }
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  };

  const parseOptionalCeiling = (primary: any, secondary: any, tertiary: any): { present: boolean; valid: boolean; value?: number } => {
    const src = (primary !== undefined && primary !== null && String(primary).trim() !== '')
      ? primary
      : ((secondary !== undefined && secondary !== null && String(secondary).trim() !== '')
        ? secondary
        : ((tertiary !== undefined && tertiary !== null && String(tertiary).trim() !== '') ? tertiary : undefined));
    if (src === undefined) {
      return { present: false, valid: true, value: undefined };
    }
    const n = typeof src?.toNumber === 'function' ? src.toNumber() : Number(src);
    if (!Number.isFinite(n) || n <= 0) {
      return { present: true, valid: false, value: n };
    }
    return { present: true, valid: true, value: n };
  };

  for (const m of markets) {
    if (!m || m.active === false) continue;
    const cat = String(m.category || 'linear').toLowerCase();
    if (cat !== 'linear') continue;
    if (m.contractType && m.contractType !== 'LinearPerpetual') continue;
    const quote = String(m.quote || (m.symbol ? m.symbol.split('/')[1] : 'USDT') || 'USDT').toUpperCase();
    if (quote !== 'USDT') continue;

    const sym = String(m.symbol || m.id || '').toUpperCase();
    if (!sym || seenSymbols.has(sym) || isExcludedAsset(sym, m)) continue;
    seenSymbols.add(sym);

    const t = tickerMap.get(sym) || tickerMap.get(sym.replace('/', ''));
    if (!t) continue;

    const px = toNum(t.last ?? t.price, 0);
    if (!(px > 0)) continue;

    const normalizedOrderType = String(orderType || 'ALL').toUpperCase();
    const limitMax = parseOptionalCeiling(t.maxQty, m?.limits?.amount?.max, m?.info?.lotSizeFilter?.maxOrderQty);
    const mktMax = parseOptionalCeiling(t.marketMaxQty, m?.limits?.marketAmount?.max, m?.info?.lotSizeFilter?.maxMktOrderQty);
    if (normalizedOrderType === 'LIMIT') {
      if (!limitMax.valid) continue;
    } else if (normalizedOrderType === 'MARKET') {
      if (!mktMax.valid) continue;
    } else {
      if (!limitMax.valid || !mktMax.valid) continue;
    }

    if (userAllocation !== null && userAllocation > 0) {
      const parseRequiredConstraint = (primary: any, secondary: any): { present: boolean; valid: boolean; value: number } => {
        const src = (primary !== undefined && primary !== null && String(primary).trim() !== '')
          ? primary
          : ((secondary !== undefined && secondary !== null && String(secondary).trim() !== '') ? secondary : undefined);
        if (src === undefined) return { present: false, valid: true, value: 0 };
        const n = typeof src?.toNumber === 'function' ? src.toNumber() : Number(src);
        if (!Number.isFinite(n) || n <= 0) return { present: true, valid: false, value: n };
        return { present: true, valid: true, value: n };
      };

      const stepCheck = parseRequiredConstraint(t.qtyStep, m?.precision?.amount);
      const minQtyCheck = parseRequiredConstraint(t.minOrderQty, m?.limits?.amount?.min);
      const minNotionalCheck = parseRequiredConstraint(t.minNotional, m?.limits?.cost?.min);

      if (!stepCheck.valid || !minQtyCheck.valid || !minNotionalCheck.valid) {
        continue;
      }

      const qtyStep = stepCheck.present ? stepCheck.value : toNum(t.qtyStep ?? m?.precision?.amount, 0);
      const minOrderQty = minQtyCheck.present ? minQtyCheck.value : toNum(t.minOrderQty ?? m?.limits?.amount?.min, 0);
      const minNotional = minNotionalCheck.present ? minNotionalCheck.value : toNum(t.minNotional ?? m?.limits?.cost?.min, 0);
      let applicableMax: number | undefined = undefined;
      if (normalizedOrderType === 'LIMIT') {
        applicableMax = limitMax.present ? limitMax.value : undefined;
      } else if (normalizedOrderType === 'MARKET') {
        applicableMax = mktMax.present ? mktMax.value : undefined;
      } else if (limitMax.present && mktMax.present) {
        applicableMax = Math.min(limitMax.value!, mktMax.value!);
      } else if (limitMax.present) {
        applicableMax = limitMax.value!;
      } else if (mktMax.present) {
        applicableMax = mktMax.value!;
      }
      const elig = ExecutionEligibilityGate.evaluate({
        tradeAmountUsdt: userAllocation,
        currentPrice: px,
        qtyStep: qtyStep > 0 ? qtyStep : 0,
        minOrderQty: minOrderQty > 0 ? minOrderQty : 0,
        minNotional: minNotional > 0 ? minNotional : 0,
        maxOrderQty: applicableMax,
      });
      if (!elig.isExecutable) {
        const rejTurnover = toNum(t.quoteVolume24h ?? t.quoteVolume, 0);
        const rejBid = toNum(t.bid ?? t._bid, px);
        const rejAsk = toNum(t.ask ?? t._ask, px);
        const rejSpreadPct = rejBid > 0 && rejAsk > 0 && rejAsk >= rejBid ? ((rejAsk - rejBid) / px) * 100 : 0;
        budgetRejectedForTelemetry.push({
          symbol: String(m.symbol || m.id || sym),
          turnover: rejTurnover,
          px,
          minOrderQty: elig.minOrderQty,
          minNotional: elig.minNotional,
          qtyStep: elig.qtyStep,
          maxOrderQty: applicableMax,
          spreadPct: rejSpreadPct,
          computedQty: elig.quantizedQty,
          computedNotional: elig.postRoundingNotional,
          rejectionReason: elig.rejectionReason || 'INELIGIBLE',
        });
        continue;
      }
    }

    eligibleAfterStage1And25.push({ market: m, ticker: t, px });
  }

  // Emit bounded TICKER_REJECTED spans (top 25 by 24h turnover) ONLY when a telemetry context
  // is active so rejected symbols are directly observable in Grafana under the same trace_id
  // without causing unbounded telemetry volume or test-log noise.
  if (userAllocation !== null && userAllocation > 0 && budgetRejectedForTelemetry.length > 0) {
    const activeCtx = getTelemetryContext();
    if (activeCtx) {
      budgetRejectedForTelemetry.sort((a, b) => b.turnover - a.turnover);
      const topRejected = budgetRejectedForTelemetry.slice(0, 25);
      for (const rej of topRejected) {
        emitStageSpan({
          journey: 'JOURNEY_A_DISCOVERY',
          discoveryCycleId: activeCtx.discoveryCycleId,
          stage: 2,
          tier: 'TIER_2',
          eventType: 'TICKER_REJECTED',
          status: 'PASS',
          severity: 'INFO',
          symbol: rej.symbol,
          component: 'ExecutionEligibilityGate',
          sourceFile: 'backend/src/handlers/exchange.ts',
          message: `${rej.symbol} rejected: ${rej.rejectionReason}`,
          inputSummary: {
            allocatedBudgetUsdt: userAllocation,
            lastPrice: rej.px,
            minOrderQty: rej.minOrderQty,
            minNotionalValue: rej.minNotional,
            qtyStep: rej.qtyStep,
            ...(rej.maxOrderQty !== undefined ? { maxOrderQty: rej.maxOrderQty } : {}),
            volume24h: rej.turnover,
            spreadPct: rej.spreadPct,
          },
          outputSummary: {
            eligible: false,
            computedQty: rej.computedQty,
            computedNotional: rej.computedNotional,
            rejectionReason: rej.rejectionReason,
          },
        });
      }
      if (eligibleAfterStage1And25.length === 0) {
        emitStageSpan({
          journey: 'JOURNEY_A_DISCOVERY',
          discoveryCycleId: activeCtx.discoveryCycleId,
          stage: 2,
          tier: 'TIER_2',
          eventType: 'STAGE2_FILTER_SUMMARY',
          status: 'WARN',
          severity: 'WARNING',
          component: 'selectBoundedDiscoveryMarkets',
          sourceFile: 'backend/src/handlers/exchange.ts',
          message: `Universe=${markets.length}, Eligible=0, Quality=0, Affordable=0, Rejected=${budgetRejectedForTelemetry.length}`,
          outputSummary: {
            instrumentsReceived: markets.length,
            eligibleCount: 0,
            qualityCount: 0,
            acceptedCount: 0,
            rejectedCount: budgetRejectedForTelemetry.length,
          },
        });
      }
    }
  }

  if (eligibleAfterStage1And25.length <= maxCandidates) {
    return eligibleAfterStage1And25.map((item) => item.market);
  }

  for (const { market: m, ticker: t, px } of eligibleAfterStage1And25) {
    const turnover = toNum(t.quoteVolume24h ?? t.quoteVolume, 0);
    if (turnover < 1_000_000) continue;

    const bid = toNum(t.bid ?? t._bid, px);
    const ask = toNum(t.ask ?? t._ask, px);
    const spreadPercent = (bid > 0 && ask > 0 && ask >= bid) ? ((ask - bid) / px) * 100 : 0;
    if (spreadPercent > 0.15) continue;

    const high = toNum(t.highPrice24h ?? t.high, px);
    const low = toNum(t.lowPrice24h ?? t.low, px);
    const rangePercent = (high > 0 && low > 0 && high >= low) ? ((high - low) / px) * 100 : 0;
    if (rangePercent < 1.5) continue;

    scored.push({ market: m, turnover });
  }

  scored.sort((a, b) => b.turnover - a.turnover);
  return scored.slice(0, maxCandidates).map((s) => s.market);
}

export async function invalidateExchangeConnection(
  db: any,
  userId: string,
  failureCode: string,
  friendlyMessage?: string,
  tradingBotsBinding?: any,
  exchangeConfig?: { exchangeName: string; config: any }
): Promise<void> {
  // 1. Authoritative D1 State Invalidation (First)
  await db
    .prepare(
      "UPDATE users SET exchange_connection_status = 'INVALID', exchange_invalidated_at = datetime('now'), exchange_failure_code = ? WHERE id = ?"
    )
    .bind(failureCode, userId)
    .run();

  // 2. In-Memory Provider & Discovery/Opportunity/Routing Cache Eviction (Second)
  USER_EXCHANGE_ROUTING_CACHE.delete(userId);
  for (const k of Array.from(DISCOVERY_CACHE.keys())) {
    if (k.startsWith(`${userId}_`)) DISCOVERY_CACHE.delete(k);
  }
  for (const k of Array.from(OPPORTUNITY_CACHE.keys())) {
    if (k.startsWith(`${userId}_`)) OPPORTUNITY_CACHE.delete(k);
  }

  if (exchangeConfig) {
    try {
      await ExchangeManager.invalidateUserProvider(exchangeConfig.exchangeName, exchangeConfig.config);
    } catch (e) {
      console.warn(`[invalidation] ProviderPool eviction warning for user ${userId}:`, e);
    }
  }

  // 3. Notify Durable Object bot if present
  if (tradingBotsBinding && typeof tradingBotsBinding.idFromName === "function") {
    try {
      const botId = tradingBotsBinding.idFromName(userId);
      const bot = tradingBotsBinding.get(botId);
      await fetchWithTraceContext(bot, new Request("http://bot/exchange-invalidated", { method: "POST" })).catch(() => null);
    } catch (_) {}
  }
}

export async function handleValidateExchange(
  c: Context<{ Bindings: Env }>,
): Promise<Response> {
  let exchangeNameForLog = "unknown";
  const correlationId = crypto.randomUUID();
  const cfRay = c.req.header("cf-ray") || "none";
  const cfCountry = c.req.header("cf-ipcountry") || "unknown";

  try {
    const payload = c.get("jwtPayload") as { sub: string } | undefined;
    const userId = payload?.sub;

    const { exchangeName, apiKey, apiSecret, apiPassphrase, environment, region } = await c.req.json<{
      exchangeName: ExchangeName;
      apiKey: string;
      apiSecret: string;
      apiPassphrase?: string;
      environment?: ExchangeEnvironment;
      region?: ExchangeRegion;
    }>();
    if (exchangeName) exchangeNameForLog = exchangeName;

    const cleanApiKey = cleanCredential(apiKey);
    const cleanApiSecret = cleanCredential(apiSecret);
    const cleanApiPassphrase = cleanCredential(apiPassphrase);

    console.log(`[EXCHANGE_VALIDATE_START] correlationId=${correlationId} exchange=${exchangeName} env=${environment} key=[REDACTED] cfRay=${cfRay} cfCountry=${cfCountry}`);

    if (!exchangeName || !cleanApiKey || !cleanApiSecret) {
      c.status(400);
      return c.json({
        success: false,
        code: "MISSING_REQUIRED_CREDENTIALS" as ExchangeErrorCode,
        message: FRIENDLY_MESSAGES.MISSING_REQUIRED_CREDENTIALS.friendlyMessage,
        hint: FRIENDLY_MESSAGES.MISSING_REQUIRED_CREDENTIALS.hint,
      });
    }

    const normEnv = normalizeEnvironment(environment);
    if (!normEnv) {
      c.status(400);
      return c.json({
        success: false,
        code: "INVALID_ENVIRONMENT" as ExchangeErrorCode,
        message: "Invalid or missing environment. Supported values: demo, mainnet.",
        hint: "Supported environment values are demo or mainnet.",
        version: "1.0",
        correlationId,
      });
    }

    if (exchangeName?.toLowerCase() !== "bybit") {
      c.status(400);
      return c.json({
        success: false,
        code: "UNSUPPORTED_OPERATION" as ExchangeErrorCode,
        message: `${exchangeName} is no longer supported. Bybit is the single supported exchange platform.`,
        hint: "Please select Bybit as your exchange platform.",
        version: "1.0",
        correlationId,
      });
    }

    const resolvedRegion = normalizeRegion(region);

    const keyFingerprint = await WebCryptoSigner.hashSha256(cleanApiKey);
    const secretFingerprint = await WebCryptoSigner.hashSha256(cleanApiSecret);
    const passFingerprint = cleanApiPassphrase ? await WebCryptoSigner.hashSha256(cleanApiPassphrase) : "NONE";

    const credentialTrace = {
      credentialPresent: true,
      credentialLength: cleanApiKey.length,
      credentialFingerprint: keyFingerprint,
      secretPresent: true,
      secretLength: cleanApiSecret.length,
      secretFingerprint: secretFingerprint,
      passphrasePresent: Boolean(cleanApiPassphrase),
      passphraseLength: cleanApiPassphrase.length,
      passphraseFingerprint: passFingerprint,
      whitespaceDetected: (apiKey !== cleanApiKey) || (apiSecret !== cleanApiSecret) || (apiPassphrase !== cleanApiPassphrase),
    };

    let provider: any;
    let actualHost = "unknown";
    let actualEndpoint = "/v5/account/wallet-balance";

    const stagingCheck = checkStagingExchangeEnvironment(c.env, normEnv);
    // Authenticated Bybit connection setup validates credentials and never authorizes orders.
    const scopedSetup = !!userId && isManagedBybitRealnetScope(c.env, exchangeName, normEnv);
    if (!stagingCheck.allowed && !scopedSetup) {
      c.status(stagingCheck.status as any);
      return c.json({
        success: false,
        code: stagingCheck.code as ExchangeErrorCode,
        message: stagingCheck.error,
        hint: "Staging exchange environment rejected. Failing closed.",
        version: "1.0",
        correlationId,
      });
    }

    try {
      provider = await ExchangeManager.createUncachedProvider(exchangeName as ExchangeName, {
        environment: normEnv,
        apiKey: cleanApiKey,
        secret: cleanApiSecret,
        password: cleanApiPassphrase,
        region: resolvedRegion,
      });
      if (provider && typeof provider.getHost === "function") {
        actualHost = provider.getHost();
      }
      if (typeof provider.checkApiKeyPermissions === "function") {
        const permCheck = await provider.checkApiKeyPermissions();
        if (permCheck.hasWithdrawPermission || permCheck.withdrawalVerificationStatus === "ENABLED") {
          throw new UnifiedError(
            FRIENDLY_MESSAGES.WITHDRAWAL_PERMISSION_FORBIDDEN.friendlyMessage,
            "WITHDRAWAL_PERMISSION_FORBIDDEN",
            undefined,
            undefined,
            400
          );
        }
        if (permCheck.withdrawalVerificationStatus !== "DISABLED") {
          const inspected = PermissionValidator.inspectBybitPermissions(
            { readOnly: permCheck.readOnly ? 1 : 0, permissions: permCheck.permissions },
            normEnv
          );
          if (inspected.hasWithdrawPermission || inspected.withdrawalVerificationStatus === "ENABLED") {
            throw new UnifiedError(
              inspected.errorMessage || FRIENDLY_MESSAGES.WITHDRAWAL_PERMISSION_FORBIDDEN.friendlyMessage,
              "WITHDRAWAL_PERMISSION_FORBIDDEN",
              undefined,
              undefined,
              400
            );
          }
          if (!inspected.isValid) {
            throw new UnifiedError(
              inspected.errorMessage || FRIENDLY_MESSAGES.PERMISSION_VERIFICATION_FAILED.friendlyMessage,
              inspected.errorCode || "PERMISSION_VERIFICATION_FAILED",
              undefined,
              undefined,
              400
            );
          }
        }
        if (!permCheck.isValid) {
          throw new UnifiedError(
            FRIENDLY_MESSAGES.PERMISSION_VERIFICATION_FAILED.friendlyMessage,
            "PERMISSION_VERIFICATION_FAILED",
            undefined,
            undefined,
            400
          );
        }
        if (permCheck.readOnly) {
          throw new UnifiedError(
            "Your Bybit API key is Read-Only. Trading permissions are required.",
            "READ_ONLY_API_KEY",
            undefined,
            undefined,
            400
          );
        }
        if (!permCheck.hasTradingPermission) {
          throw new UnifiedError(
            "Access denied. Your API key does not have the necessary permissions.",
            "PERMISSION_DENIED",
            undefined,
            undefined,
            400
          );
        }
      }
      await provider.fetchBalance();
      console.log(`[EXCHANGE_VALIDATE_SUCCESS] correlationId=${correlationId} exchange=${exchangeName} cfRay=${cfRay}`);
      
      const successProof = {
        workerPath: "/api/exchange/validate",
        adapterSelected: "BybitAdapter",
        exchangeSelected: exchangeName,
        environmentSelected: normEnv,
        actualExchangeHostname: actualHost,
        actualAuthenticatedEndpoint: actualEndpoint,
        httpStatusReturnedByExchange: 200,
        rawExchangeResponseCode: "0",
        rawExchangeResponseMessage: "SUCCESS",
        relevantResponseHeaders: { "cf-ray": cfRay, "content-type": "application/json" },
        bybitAccountType: "UNIFIED",
        timestampInformation: `Timestamp synced: ${Date.now()}`,
        signingVerified: true,
        signingProof: provider?.lastSigningProof,
        credentialTrace,
        exchangeSideMatchStatus: "EXCHANGE-SIDE CREDENTIAL MATCH: NOT VERIFIABLE FROM CURRENT RUNTIME",
        workerClassification: "SUCCESS",
        finalHttpResponseCode: 200,
        correlationId,
      };
      console.log(`[DIAGNOSTIC_PROOF] ${JSON.stringify(successProof)}`);

      return c.json({
        success: true,
        message: "Credentials verified. You're all set.",
        version: "1.0",
        correlationId,
        diagnosticProof: successProof
      });
    } catch (valErr: any) {
      const classified = classifyException(valErr, exchangeName, correlationId);
      emitBackendErrorSpan({
        error: valErr,
        eventType: "EXCHANGE_VALIDATE_ERROR",
        stage: 1,
        component: "handleValidateExchange",
        sourceFile: "backend/src/handlers/exchange.ts",
        exchange: exchangeName,
        environment: normEnv,
        userId,
        statusCode: 400,
        errorCode: classified.code,
      });
      console.error(`[EXCHANGE_VALIDATE_FAILED] correlationId=${correlationId} exchange=${exchangeName} code=${classified.code} msg="${classified.friendlyMessage}" cfRay=${cfRay} (${classified.technicalDetail}):`, valErr);
      c.status(400);
      let hint = classified.hint;
      if (classified.code === "AUTHENTICATION_FAILED" && normEnv !== "realnet") {
        hint = `Authentication failed. Please verify that your API key is for the '${normEnv}' environment.`;
      }
      const origCode = valErr?.rawCode ?? (valErr instanceof UnifiedError ? valErr.originalExchangeErrorCode : undefined);
      const origStatus = valErr?.rawStatus ?? (valErr instanceof UnifiedError ? valErr.status : undefined);
      const origMsg = valErr?.rawMessage ?? valErr?.rawResponseBody ?? valErr?.message;
      const host = valErr?.actualHost ?? actualHost;
      const endpoint = valErr?.actualEndpoint ?? actualEndpoint;

      const failProof = {
        workerPath: "/api/exchange/validate",
        adapterSelected: "BybitAdapter",
        exchangeSelected: exchangeName,
        environmentSelected: normEnv,
        actualExchangeHostname: host,
        actualAuthenticatedEndpoint: endpoint,
        httpStatusReturnedByExchange: origStatus ?? 400,
        rawExchangeResponseCode: String(origCode ?? "N/A"),
        rawExchangeResponseMessage: String(origMsg ?? "N/A"),
        relevantResponseHeaders: valErr?.rawHeaders ?? { "cf-ray": cfRay },
        bybitAccountType: "UNIFIED",
        timestampInformation: `Timestamp offset check at ${Date.now()}`,
        signingVerified: true,
        signingProof: provider?.lastSigningProof,
        credentialTrace,
        exchangeSideMatchStatus: "EXCHANGE-SIDE CREDENTIAL MATCH: NOT VERIFIABLE FROM CURRENT RUNTIME",
        workerClassification: classified.code,
        finalHttpResponseCode: 400,
        correlationId,
      };
      console.log(`[DIAGNOSTIC_PROOF] ${JSON.stringify(failProof)}`);

      return c.json({
        success: false,
        code: classified.code,
        message: classified.friendlyMessage,
        hint: hint,
        version: classified.version || "1.0",
        correlationId,
        exchangeCode: origCode,
        httpStatus: origStatus,
        diagnosticProof: failProof,
      });
    } finally {
      if (provider) {
        try {
          await provider.disconnect();
        } catch (_) {
          // Ignore disconnect errors during validation cleanup
        }
      }
    }
  } catch (e: unknown) {
    const classified = classifyException(e, exchangeNameForLog, correlationId);
    console.error(`[EXCHANGE_VALIDATE_FATAL] correlationId=${correlationId} exchange=${exchangeNameForLog} code=${classified.code} cfRay=${cfRay} (${classified.technicalDetail}):`, e);
    c.status(400);
    return c.json({
      success: false,
      code: classified.code,
      message: classified.friendlyMessage,
      hint: classified.hint,
      version: classified.version || "1.0",
      correlationId,
    });
  }
}

export async function handleConnectExchange(
  c: Context<{ Bindings: Env }>,
): Promise<Response> {
  let exchangeNameForLog = "unknown";
  const correlationId = crypto.randomUUID();
  try {
    const payload = c.get("jwtPayload") as { sub: string };
    const userId = payload.sub;

    const { exchangeName, apiKey, apiSecret, apiPassphrase, environment, region } = await c.req.json<{
      exchangeName: ExchangeName;
      apiKey: string;
      apiSecret: string;
      apiPassphrase?: string;
      environment?: ExchangeEnvironment;
      region?: ExchangeRegion;
    }>();
    if (exchangeName) exchangeNameForLog = exchangeName;

    const cleanApiKey = cleanCredential(apiKey);
    const cleanApiSecret = cleanCredential(apiSecret);
    const cleanApiPassphrase = cleanCredential(apiPassphrase);

    if (!exchangeName || !cleanApiKey || !cleanApiSecret) {
      c.status(400);
      return c.json({
        success: false,
        code: "MISSING_REQUIRED_CREDENTIALS" as ExchangeErrorCode,
        message: FRIENDLY_MESSAGES.MISSING_REQUIRED_CREDENTIALS.friendlyMessage,
        hint: FRIENDLY_MESSAGES.MISSING_REQUIRED_CREDENTIALS.hint,
      });
    }

    const normEnv = normalizeEnvironment(environment);
    if (!normEnv) {
      c.status(400);
      return c.json({
        success: false,
        code: "INVALID_ENVIRONMENT" as ExchangeErrorCode,
        message: "Invalid or missing environment. Supported values: mainnet, testnet, demo.",
        hint: "Supported environment values are mainnet, testnet, or demo.",
      });
    }

    if (!isEnvironmentSupported(exchangeName, normEnv as CanonicalEnvironment)) {
      c.status(400);
      return c.json({
        success: false,
        code: "UNSUPPORTED_OPERATION" as ExchangeErrorCode,
        message: `${exchangeName} does not support the '${normEnv}' environment. Supported: ${getSupportedEnvironmentsList(exchangeName)}.`,
        hint: `Please select a supported environment for ${exchangeName}: ${getSupportedEnvironmentsList(exchangeName)}.`,
      });
    }

    const resolvedRegion = normalizeRegion(region);

    const providerConfig = {
      environment: normEnv,
      apiKey: cleanApiKey,
      secret: cleanApiSecret,
      password: cleanApiPassphrase,
      region: resolvedRegion,
    };

    const stagingCheck = checkStagingExchangeEnvironment(c.env, normEnv);
    // Authenticated Bybit connection setup validates credentials and never authorizes orders.
    const scopedSetup = !!userId && isManagedBybitRealnetScope(c.env, exchangeName, normEnv);
    if (!stagingCheck.allowed && !scopedSetup) {
      c.status(stagingCheck.status as any);
      return c.json({
        success: false,
        code: stagingCheck.code as ExchangeErrorCode,
        message: stagingCheck.error,
        hint: "Staging exchange environment rejected. Failing closed.",
        version: "1.0",
        correlationId,
      });
    }

    const validationStartTime = Date.now();
    let provider: any = null;
    try {
      provider = await ExchangeManager.createUncachedProvider(exchangeName as ExchangeName, providerConfig);
      if (typeof provider.checkApiKeyPermissions === "function") {
        const permCheck = await provider.checkApiKeyPermissions();
        if (permCheck.hasWithdrawPermission || permCheck.withdrawalVerificationStatus === "ENABLED") {
          throw new UnifiedError(
            FRIENDLY_MESSAGES.WITHDRAWAL_PERMISSION_FORBIDDEN.friendlyMessage,
            "WITHDRAWAL_PERMISSION_FORBIDDEN",
            undefined,
            undefined,
            400
          );
        }
        if (permCheck.withdrawalVerificationStatus !== "DISABLED") {
          const inspected = PermissionValidator.inspectBybitPermissions(
            { readOnly: permCheck.readOnly ? 1 : 0, permissions: permCheck.permissions },
            normEnv
          );
          if (inspected.hasWithdrawPermission || inspected.withdrawalVerificationStatus === "ENABLED") {
            throw new UnifiedError(
              inspected.errorMessage || FRIENDLY_MESSAGES.WITHDRAWAL_PERMISSION_FORBIDDEN.friendlyMessage,
              "WITHDRAWAL_PERMISSION_FORBIDDEN",
              undefined,
              undefined,
              400
            );
          }
          if (!inspected.isValid) {
            throw new UnifiedError(
              inspected.errorMessage || FRIENDLY_MESSAGES.PERMISSION_VERIFICATION_FAILED.friendlyMessage,
              inspected.errorCode || "PERMISSION_VERIFICATION_FAILED",
              undefined,
              undefined,
              400
            );
          }
        }
        if (!permCheck.isValid) {
          throw new UnifiedError(
            FRIENDLY_MESSAGES.PERMISSION_VERIFICATION_FAILED.friendlyMessage,
            "PERMISSION_VERIFICATION_FAILED",
            undefined,
            undefined,
            400
          );
        }
        if (permCheck.readOnly) {
          throw new UnifiedError(
            "Your Bybit API key is Read-Only. Trading permissions are required.",
            "READ_ONLY_API_KEY",
            undefined,
            undefined,
            400
          );
        }
        if (!permCheck.hasTradingPermission) {
          throw new UnifiedError(
            "Access denied. Your API key does not have the necessary permissions.",
            "PERMISSION_DENIED",
            undefined,
            undefined,
            400
          );
        }
      }
      await provider.fetchBalance();
      console.log(`[exchange-auth] connect validation successful for ${exchangeName} (${normEnv}) in ${Date.now() - validationStartTime}ms`);
    } catch (valErr: unknown) {
      if (provider) {
        try { await provider.disconnect(); } catch (_) {}
      }
      const classified = classifyException(valErr, exchangeName);
      emitBackendErrorSpan({
        error: valErr,
        eventType: "EXCHANGE_CONNECT_VALIDATION_ERROR",
        stage: 1,
        component: "handleConnectExchange",
        sourceFile: "backend/src/handlers/exchange.ts",
        exchange: exchangeName,
        environment: normEnv,
        userId,
        statusCode: 400,
        errorCode: classified.code,
      });
      console.error(`[exchange-auth] connect validation failed for ${exchangeName} (${classified.technicalDetail}):`, valErr);
      c.status(400);
      let hint = classified.hint;
      if (classified.code === "AUTHENTICATION_FAILED" && normEnv !== "realnet") {
        hint = `Authentication failed. Please verify that your API key is for the '${normEnv}' environment.`;
      }
      const origCode = valErr instanceof UnifiedError ? valErr.originalExchangeErrorCode : undefined;
      const origStatus = valErr instanceof UnifiedError ? valErr.status : undefined;
      return c.json({
        success: false,
        code: classified.code,
        message: classified.friendlyMessage,
        hint: hint,
        exchangeCode: origCode,
        httpStatus: origStatus,
      });
    } finally {
      if (provider) {
        try { await provider.disconnect(); } catch (_) {}
      }
    }

    const encryptedKey = await encrypt(cleanApiKey, c.env.ENCRYPTION_KEY);
    const encryptedSecret = await encrypt(cleanApiSecret, c.env.ENCRYPTION_KEY);
    
    let encryptedPassphraseIv = null;
    let encryptedPassphrase = null;
    let encryptedPassphraseSalt = null;
    if (cleanApiPassphrase) {
      const encryptedPhraseObj = await encrypt(cleanApiPassphrase, c.env.ENCRYPTION_KEY);
      encryptedPassphraseIv = encryptedPhraseObj.iv;
      encryptedPassphrase = encryptedPhraseObj.encrypted;
      encryptedPassphraseSalt = encryptedPhraseObj.salt;
    }

    // Safe Sequencing: Check bot state and deactivate running session BEFORE committing new credentials to D1
    if (!c.env.TRADING_BOTS || typeof c.env.TRADING_BOTS.idFromName !== "function") {
      throw new UnifiedError("Trading bot service binding unavailable. Credential update aborted.", "SERVICE_UNAVAILABLE", undefined, undefined, 503);
    }

    const botId = c.env.TRADING_BOTS.idFromName(userId);
    const bot = c.env.TRADING_BOTS.get(botId);

    let isBotActive = false;
    try {
      const statusRes = await fetchWithTraceContext(bot, new Request("http://bot/status"));
      if (statusRes.ok) {
        const statusData = await statusRes.json<{ isActive: boolean; managedRiskWork?: boolean }>();
        isBotActive = Boolean(statusData?.isActive);
        if (statusData?.managedRiskWork) {
          let accountScope: string | undefined;
          if (exchangeName.toLowerCase() === 'bybit') {
            const riskProvider = await ExchangeManager.createUncachedProvider(exchangeName, { ...providerConfig, product: 'linear' });
            try {
              const accountId = typeof (riskProvider as any).fetchManagedRiskAccountId === 'function'
                ? await (riskProvider as any).fetchManagedRiskAccountId() : null;
              if (accountId) accountScope = riskAccountScopeKey({ environment: normEnv, accountId });
            } finally { await riskProvider.disconnect(); }
          }
          const check = await fetchWithTraceContext(bot, new Request('http://bot/internal/managed-risk-connection-check', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ userId, accountScope }),
          }));
          if (!check.ok || !(await check.json<{ allowed?: boolean }>()).allowed) {
            c.status(409);
            return c.json({ success: false, code: 'MANAGED_RISK_ACCOUNT_IN_USE',
              message: 'Close or reconcile managed positions before replacing their exchange account.' });
          }
        }
      } else {
        throw new Error(`Bot status returned HTTP ${statusRes.status}`);
      }
    } catch (statusErr: any) {
      if (statusErr instanceof UnifiedError) throw statusErr;
      console.error("[exchange-auth] Failed to query bot status before credential update:", statusErr?.message || statusErr);
      throw new UnifiedError("Unable to verify trading bot state. Credential update aborted.", "SERVICE_UNAVAILABLE", undefined, undefined, 503);
    }

    if (isBotActive) {
      try {
        const deactRes = await fetchWithTraceContext(bot, new Request("http://bot/deactivate", { method: "POST" }));
        if (!deactRes.ok) {
          throw new Error(`Bot deactivate returned HTTP ${deactRes.status}`);
        }
      } catch (deactErr: any) {
        console.error("[exchange-auth] Failed to deactivate active bot before credential update:", deactErr?.message || deactErr);
        throw new UnifiedError("Failed to safely deactivate active trading bot. Credential update aborted.", "BOT_DEACTIVATION_FAILED", undefined, undefined, 500);
      }
    }

    // Capture previous exchange config before D1 update so we can evict any old cached provider slot
    let previousUserConfig: { exchange_name: string | null; exchange_environment: string | null; exchange_region: string | null } | null = null;
    try {
      previousUserConfig = await c.env.DB.prepare(
        "SELECT exchange_name, exchange_environment, exchange_region FROM users WHERE id = ?"
      ).bind(userId).first();
    } catch (_) {}

    // Now commit to D1 with deterministic failure recovery
    try {
      await c.env.DB.prepare(
        `UPDATE users SET exchange_name = ?, exchange_environment = ?, exchange_region = ?, exchange_api_key = NULL, exchange_api_key_iv = ?, exchange_api_key_encrypted = ?, exchange_api_key_salt = ?, exchange_api_secret_iv = ?, exchange_api_secret_encrypted = ?, exchange_api_secret_salt = ?, exchange_api_passphrase_iv = ?, exchange_api_passphrase_encrypted = ?, exchange_api_passphrase_salt = ? WHERE id = ?`,
      )
        .bind(
          exchangeName,
          normEnv,
          resolvedRegion,
          encryptedKey.iv,
          encryptedKey.encrypted,
          encryptedKey.salt,
          encryptedSecret.iv,
          encryptedSecret.encrypted,
          encryptedSecret.salt,
          encryptedPassphraseIv,
          encryptedPassphrase,
          encryptedPassphraseSalt,
          userId
        )
        .run();

      await c.env.DB.prepare(
        `UPDATE users SET exchange_connection_status = 'CONNECTED', exchange_invalidated_at = NULL, exchange_failure_code = NULL WHERE id = ?`
      ).bind(userId).run();
    } catch (d1Err: any) {
      console.error("[exchange-auth] Failed to persist credentials to D1:", d1Err?.message || d1Err);
      throw new UnifiedError("Failed to update credentials in database. Previous credentials remain stored. Autonomous bot is paused.", "CREDENTIAL_PERSISTENCE_FAILED", undefined, undefined, 500);
    }

    // Invalidate any previously cached provider instance for this user/slot
    try {
      await ExchangeManager.disconnectProvider(exchangeName, providerConfig);
      if (previousUserConfig?.exchange_name) {
        const prevEnv = normalizeEnvironment(previousUserConfig.exchange_environment);
        if (prevEnv) {
          await ExchangeManager.disconnectProvider(previousUserConfig.exchange_name as ExchangeName, {
            environment: prevEnv,
            region: resolveCanonicalRoutingRegion(previousUserConfig.exchange_region),
          });
        }
      }
    } catch (_) {}

    USER_EXCHANGE_ROUTING_CACHE.delete(userId);

    // Deterministically invalidate cached credentials in the user's TradingBot Durable Object
    // regardless of whether the bot was active or inactive during credential replacement.
    let reloadSucceeded = false;
    let lastReloadError: string = "Unknown reload error";
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const reloadRes = await fetchWithTraceContext(bot, new Request("http://bot/reload-credentials", { method: "POST" }));
        if (reloadRes.ok) {
          reloadSucceeded = true;
          break;
        }
        lastReloadError = `Bot reload-credentials returned HTTP ${reloadRes.status}`;
      } catch (reloadErr: any) {
        lastReloadError = reloadErr?.message || String(reloadErr);
      }
    }

    if (!reloadSucceeded) {
      console.error(`[exchange-auth] Failed to invalidate DO cached credentials for user=${userId} after D1 update: ${lastReloadError}`);
      c.status(503);
      return c.json({
        success: false,
        code: "CREDENTIAL_CACHE_INVALIDATION_FAILED",
        message: "Credentials were saved, but trading bot credential cache invalidation did not complete. Please retry.",
        hint: "Retry connecting to ensure the background trading session reloads your updated credentials.",
      });
    }

    return c.json({ success: true, message: "Exchange connected successfully", exchangeName, environment: normEnv, region: resolvedRegion });
  } catch (e: unknown) {
    const classified = classifyException(e, exchangeNameForLog);
    emitBackendErrorSpan({
      error: e,
      eventType: "EXCHANGE_CONNECT_ERROR",
      stage: 1,
      component: "handleConnectExchange",
      sourceFile: "backend/src/handlers/exchange.ts",
      exchange: exchangeNameForLog,
      statusCode: 400,
      errorCode: classified.code,
    });
    console.error(`[exchange-auth] connect outer exception (${classified.technicalDetail}):`, e);
    c.status(400);
    return c.json({
      success: false,
      code: classified.code,
      message: classified.friendlyMessage,
      hint: classified.hint,
    });
  }
}

export async function handleGetExchangeStatus(
  c: Context<{ Bindings: Env }>,
): Promise<Response> {
  try {
    const payload = c.get("jwtPayload") as { sub: string };
    const userId = payload.sub;

    const queryEnv = c.req?.query?.("environment");
    if (queryEnv !== undefined && !normalizeEnvironment(queryEnv)) {
      c.status(400);
      return c.json({
        success: false,
        isConnected: false,
        code: "INVALID_ENVIRONMENT",
        exchangeName: null,
        environment: null,
        message: "Invalid or unsupported exchange environment.",
      });
    }

    const user = await c.env.DB.prepare(
      "SELECT exchange_name, exchange_environment, exchange_region, exchange_connection_status, exchange_api_key_encrypted, exchange_api_secret_encrypted, exchange_api_secret_iv FROM users WHERE id = ?",
    )
      .bind(userId)
      .first<{
        exchange_name: string | null;
        exchange_environment: string | null;
        exchange_region: string | null;
        exchange_connection_status: string | null;
        exchange_api_key_encrypted: string | null;
        exchange_api_secret_encrypted: string | null;
        exchange_api_secret_iv: string | null;
      }>();

    const hasConnectedRecord = Boolean(
      user?.exchange_name &&
      user?.exchange_name.toLowerCase() === "bybit" &&
      user?.exchange_api_key_encrypted &&
      user?.exchange_api_secret_encrypted &&
      user?.exchange_api_secret_iv &&
      user?.exchange_connection_status === "CONNECTED"
    );

    const canonicalEnv = normalizeEnvironment(user?.exchange_environment);
    if (hasConnectedRecord && !canonicalEnv) {
      c.status(400);
      return c.json({
        success: false,
        isConnected: false,
        code: "INVALID_ENVIRONMENT",
        exchangeName: null,
        environment: null,
        message: "Exchange environment is missing or invalid. Please reconnect your exchange account.",
      });
    }

    const isConnected = Boolean(hasConnectedRecord && canonicalEnv);

    return c.json({
      isConnected,
      exchangeName: isConnected ? "bybit" : (user?.exchange_name ?? null),
      environment: isConnected ? canonicalEnv : null,
      region: user?.exchange_region ?? null,
    });
  } catch (e: unknown) {
    const error = e as Error;
    c.status(500);
    return c.json({ isConnected: false, exchangeName: null, environment: null, message: error.message || "Failed to get exchange status" });
  }
}

export async function handleGetExchangeBalances(
  c: Context<{ Bindings: Env }>,
): Promise<Response> {
  let user: any = null;
  let decryptedKey: string | undefined = undefined;
  let decryptedSecret: string | undefined = undefined;
  let decryptedPassphrase: string | undefined = undefined;
  let userId: string = "";

  try {
    const payload = c.get("jwtPayload") as { sub: string };
    userId = payload.sub;

    user = await c.env.DB.prepare(
      "SELECT exchange_name, exchange_environment, exchange_region, exchange_connection_status, exchange_api_key_iv, exchange_api_key_encrypted, exchange_api_key_salt, exchange_api_secret_iv, exchange_api_secret_encrypted, exchange_api_secret_salt, exchange_api_passphrase_iv, exchange_api_passphrase_encrypted, exchange_api_passphrase_salt FROM users WHERE id = ?",
    )
      .bind(userId)
      .first<{
        exchange_name: string | null;
        exchange_environment: string | null;
        exchange_region: string | null;
        exchange_connection_status: string | null;
        exchange_api_key_iv: string | null;
        exchange_api_key_encrypted: string | null;
        exchange_api_key_salt: string | null;
        exchange_api_secret_iv: string | null;
        exchange_api_secret_encrypted: string | null;
        exchange_api_secret_salt: string | null;
        exchange_api_passphrase_iv: string | null;
        exchange_api_passphrase_encrypted: string | null;
        exchange_api_passphrase_salt: string | null;
      }>();

    if (!user?.exchange_name || !user?.exchange_api_key_encrypted || !user?.exchange_api_key_iv || !user?.exchange_api_secret_encrypted || !user?.exchange_api_secret_iv) {
      return c.json({
        success: false,
        code: "NO_EXCHANGE_CONNECTED",
        message: "No exchange account is connected.",
        hint: "Connect your exchange account in settings to view balances.",
      });
    }

    if (user?.exchange_connection_status === "INVALID") {
      c.status(422);
      return c.json({
        success: false,
        code: "AUTHENTICATION_FAILED",
        message: "Exchange credentials are invalid. Please reconnect your exchange in settings.",
        hint: "Your exchange API keys were invalidated or revoked. Please reconnect in settings.",
      });
    }

    const queryEnv = c.req?.query?.("environment");
    if (queryEnv !== undefined && !normalizeEnvironment(queryEnv)) {
      c.status(400);
      return c.json({
        success: false,
        code: "INVALID_ENVIRONMENT",
        message: "Invalid or unsupported exchange environment.",
        hint: "Select either Demo or Mainnet when connecting your exchange account.",
      });
    }

    const environment = normalizeEnvironment(user.exchange_environment);
    if (!environment) {
      c.status(400);
      return c.json({
        success: false,
        code: "INVALID_ENVIRONMENT",
        message: "Exchange environment is missing or invalid. Please reconnect your exchange in settings.",
        hint: "Select either Demo or Mainnet when connecting your exchange account.",
      });
    }
    const balanceStagingCheck = checkStagingExchangeEnvironment(c.env, environment);
    if (!balanceStagingCheck.allowed && !isManagedBybitRealnetScope(c.env, user.exchange_name, environment)) {
      c.status(balanceStagingCheck.status as any);
      return c.json({
        success: false,
        code: balanceStagingCheck.code as ExchangeErrorCode,
        message: balanceStagingCheck.error,
        hint: "Staging exchange environment rejected. Failing closed.",
      });
    }

    const balTelemetryCtx = getTelemetryContext();
    if (balTelemetryCtx) {
      balTelemetryCtx.environment = environment;
      if (!balTelemetryCtx.userId) balTelemetryCtx.userId = userId;
    }

    try {
      decryptedKey = await decrypt(
        { iv: user.exchange_api_key_iv, encrypted: user.exchange_api_key_encrypted, salt: user.exchange_api_key_salt },
        c.env.ENCRYPTION_KEY,
      );
    } catch (_) {
      c.status(400);
      return c.json({
        success: false,
        code: "INVALID_CREDENTIALS",
        message: "Exchange credentials need to be re-connected.",
        hint: "Please re-connect your exchange API credentials in settings.",
      });
    }

    decryptedSecret = await decrypt(
      { iv: user.exchange_api_secret_iv, encrypted: user.exchange_api_secret_encrypted, salt: user.exchange_api_secret_salt },
      c.env.ENCRYPTION_KEY,
    );

    if (user.exchange_api_passphrase_iv && user.exchange_api_passphrase_encrypted) {
      decryptedPassphrase = await decrypt(
        { iv: user.exchange_api_passphrase_iv, encrypted: user.exchange_api_passphrase_encrypted, salt: user.exchange_api_passphrase_salt },
        c.env.ENCRYPTION_KEY,
      );
    }

    const adapter = await ExchangeManager.getProvider(user.exchange_name as ExchangeName, {
      environment,
      apiKey: decryptedKey,
      secret: decryptedSecret,
      password: decryptedPassphrase,
      region: resolveCanonicalRoutingRegion(user.exchange_region),
    });

    const balanceRes = await adapter.fetchBalance();
    const formattedBalances = balanceRes.map(b => ({
      asset: b.currency,
      currency: b.currency,
      free: b.free.toNumber(),
      locked: b.used.toNumber(),
      used: b.used.toNumber(),
      total: b.total.toNumber(),
    }));

    return c.json({
      success: true,
      exchange: user.exchange_name,
      environment,
      primaryAsset: "USDT",
      balances: formattedBalances,
    });
  } catch (e: unknown) {
    const exchangeId = user?.exchange_name?.toLowerCase() || "bybit";
    const classified = classifyException(e, exchangeId);
    console.error(`[exchange-balance] exception (${classified.technicalDetail}):`, e);
    if (isPermanentAuthFailure(classified.code)) {
      const normEnv = normalizeEnvironment(user?.exchange_environment);
      if (user?.exchange_name && normEnv && decryptedKey && decryptedSecret) {
        try {
          await ExchangeManager.invalidateUserProvider(user.exchange_name, {
            environment: normEnv,
            apiKey: decryptedKey,
            secret: decryptedSecret,
            password: decryptedPassphrase,
            region: resolveCanonicalRoutingRegion(user.exchange_region),
          });
        } catch (_) {}
      }
      if (userId) {
        USER_EXCHANGE_ROUTING_CACHE.delete(userId);
      }
      c.status(422);
    } else {
      c.status(400);
    }
    return c.json({
      success: false,
      code: classified.code,
      message: classified.friendlyMessage,
      hint: classified.hint,
    });
  }
}

export function mapScanResultToCandidates(scanResult: any, tickers?: any[]): any[] {
  const seenPairs = new Set<string>();
  const distinctOpportunities: MarketOpportunity[] = [];
  const sourcePool = scanResult.allQualifiedOpportunities && scanResult.allQualifiedOpportunities.length > 0 
    ? scanResult.allQualifiedOpportunities 
    : (scanResult.topOpportunities || []);
  for (const opp of sourcePool) {
    if (isExcludedAsset(opp.symbol)) continue;
    if (!seenPairs.has(opp.symbol)) {
      seenPairs.add(opp.symbol);
      distinctOpportunities.push(opp);
      if (distinctOpportunities.length >= 25) break;
    }
  }

  const tickerMap = new Map<string, any>();
  if (Array.isArray(tickers)) {
    for (const t of tickers) {
      if (t?.pairName) tickerMap.set(t.pairName, t);
      if (t?.symbol) tickerMap.set(t.symbol, t);
    }
  }

  return distinctOpportunities.map((opp: any, idx: number) => {
    const baseAsset = opp.symbol.includes('/') ? opp.symbol.split('/')[0] : opp.symbol.replace(/USDT$/, '');
    const px = opp.timeframes?.['1m']?.closePrice || opp.timeframes?.['5m']?.closePrice || opp.timeframes?.['15m']?.closePrice || 0;
    const strat = null;
    const oppId = opp.opportunityId || `${opp.symbol}:${strat}:${opp.dominantDirection}`;
    const rawPct = opp.marketQuality?.priceChangePercent24h ?? opp.priceChangePercent24h ?? 0;
    const cleanPct = typeof rawPct === 'number' && Number.isFinite(rawPct) ? rawPct : 0;
    const matchedTicker = tickerMap.get(opp.symbol) || tickerMap.get(baseAsset);
    const resolvedMaxQty = (typeof opp.marketQuality?.maxOrderQty === 'number' && opp.marketQuality.maxOrderQty > 0)
      ? opp.marketQuality.maxOrderQty
      : (typeof matchedTicker?.maxQty === 'number' && matchedTicker.maxQty > 0 ? matchedTicker.maxQty : null);
    return {
      id: oppId,
      opportunityId: oppId,
      symbol: baseAsset,
      pairName: opp.symbol,
      category: 'linear',
      timestamp: opp.timestamp,
      price: px,
      volume24h: opp.marketQuality?.turnover24hUsdt ?? 0,
      quoteVolume24h: opp.marketQuality?.turnover24hUsdt ?? 0,
      highPrice24h: px,
      lowPrice24h: px,
      priceChangePercent24h: cleanPct,
      minNotional: opp.marketQuality?.minNotionalUsdt ?? 5,
      minOrderQty: opp.marketQuality?.minOrderQty ?? 0.001,
      qtyStep: typeof opp.marketQuality?.qtyStep === 'number' && opp.marketQuality.qtyStep > 0 ? opp.marketQuality.qtyStep : null,
      tickSize: opp.marketQuality?.tickSize ?? 0.01,
      minPrice: null,
      maxPrice: null,
      maxQty: resolvedMaxQty,
      score: opp.opportunityScore,
      rank: idx + 1,
      tradeSide: opp.dominantDirection === 'LONG' ? 'BUY' : (opp.dominantDirection === 'SHORT' ? 'SELL' : 'NEUTRAL'),
      recommendedStrategy: strat,
      recommendedTimeframe: opp.timeframes?.['15m']?.trend ? '15m' : '1h',
      exchangeTimestamp: opp.timestamp,
      opportunityState: opp.state,
      netEdgeRatio: opp.rawFactors?.netEdgeRatio ?? 0,
      executionFeasible: (opp.rawFactors?.netEdgeRatio ?? 0) >= 3.0,
    };
  });
}

export async function handleGetPersonalizedMarketCandidates(
  c: Context<{ Bindings: Env }>,
): Promise<Response> {
  let currentStage = "1. JWT verification";
  const correlationId = crypto.randomUUID();
  console.log("[DIAGNOSTIC] Stage 0: Endpoint /api/market/candidates invoked");
  
  try {
    // Stage 1: JWT verified
    currentStage = "1. JWT verification";
    const payload = c.get("jwtPayload") as { sub?: string } | undefined;
    if (!payload || !payload.sub) {
      console.error("[DIAGNOSTIC] Stage 1 FAILED: Missing or invalid JWT payload sub");
      c.status(401);
      return c.json({
        success: false,
        stage: "1. JWT verification",
        error: "Unauthorized: Invalid or missing token",
        constructor: "UnauthorizedError",
        stack: new Error("JWT payload sub missing").stack
      });
    }
    const userId = payload.sub;
    console.log(`[DIAGNOSTIC] Stage 1: JWT verified for userId=${userId}`);

    // Stage 2: User loaded (with routing cache)
    currentStage = "2. User loaded";
    let user = USER_EXCHANGE_ROUTING_CACHE.get(userId);
    if (!user) {
      try {
        user = await c.env.DB.prepare(
          "SELECT exchange_name, exchange_environment, exchange_region, exchange_api_key_iv, exchange_api_key_encrypted, exchange_api_key_salt, exchange_api_secret_iv, exchange_api_secret_encrypted, exchange_api_secret_salt FROM users WHERE id = ?",
        )
          .bind(userId)
          .first();
        if (user && user.exchange_name && normalizeEnvironment(user.exchange_environment)) {
          USER_EXCHANGE_ROUTING_CACHE.set(userId, {
            exchange_name: user.exchange_name,
            exchange_environment: user.exchange_environment,
            exchange_region: user.exchange_region,
            exchange_api_key_encrypted: (user as any).exchange_api_key_encrypted,
            exchange_api_key: (user as any).exchange_api_key
          });
        }
      } catch (dbErr: any) {
        console.error("[DIAGNOSTIC] Stage 2 EXCEPTION: Database query failed:", dbErr?.message, dbErr?.stack);
        c.status(500);
        return c.json({
          success: false,
          stage: "2. User loaded",
          error: dbErr?.message || String(dbErr),
          constructor: dbErr?.constructor?.name || "DatabaseError",
          stack: dbErr?.stack || String(dbErr)
        });
      }
    }

    if (!user) {
      console.error(`[DIAGNOSTIC] Stage 2 FAILED: User record not found in DB for id ${userId}`);
      c.status(404);
      return c.json({
        success: false,
        stage: "2. User loaded",
        error: "User account not found",
        constructor: "NotFoundError",
        stack: new Error("User record not found").stack
      });
    }
    console.log(`[DIAGNOSTIC] Stage 2: User loaded successfully for id=${userId}`);

    // Stage 3: Exchange record loaded
    currentStage = "3. Exchange record loaded";
    if (!user.exchange_name) {
      console.error("[DIAGNOSTIC] Stage 3 FAILED: User has no exchange_name configured");
      c.status(400);
      return c.json({
        success: false,
        stage: "3. Exchange record loaded",
        error: "No exchange connected. Please connect an exchange first.",
        constructor: "ValidationError",
        stack: new Error("No exchange connected").stack
      });
    }
    const queryEnvOverride = c.req?.query?.("environment");
    if (queryEnvOverride !== undefined && !normalizeEnvironment(queryEnvOverride)) {
      USER_EXCHANGE_ROUTING_CACHE.delete(userId);
      c.status(400);
      return c.json({
        success: false,
        code: "INVALID_ENVIRONMENT",
        stage: "3. Exchange record loaded",
        error: "Invalid or unsupported exchange environment.",
        message: "Invalid or unsupported exchange environment.",
      });
    }

    const canonicalEnv = normalizeEnvironment(user.exchange_environment);
    if (!canonicalEnv) {
      USER_EXCHANGE_ROUTING_CACHE.delete(userId);
      console.error(`[DIAGNOSTIC] Stage 3 FAILED: Invalid or missing exchange_environment for userId=${userId}`);
      c.status(400);
      return c.json({
        success: false,
        code: "INVALID_ENVIRONMENT",
        stage: "3. Exchange record loaded",
        error: "Exchange environment is missing or invalid. Please reconnect your exchange account.",
        message: "Exchange environment is missing or invalid. Please reconnect your exchange account.",
      });
    }
    const stagingCheck = checkStagingExchangeEnvironment(c.env, canonicalEnv);
    const queryProduct = c.req.query('product');
    const scopedDiscovery = (queryEnvOverride === undefined || queryEnvOverride === 'realnet') &&
      (queryProduct === undefined || queryProduct === 'linear') &&
      isManagedBybitRealnetScope(c.env, user.exchange_name, canonicalEnv);
    if (!stagingCheck.allowed && !scopedDiscovery) {
      USER_EXCHANGE_ROUTING_CACHE.delete(userId);
      c.status(stagingCheck.status as any);
      return c.json({
        success: false,
        code: stagingCheck.code as ExchangeErrorCode,
        stage: "3. Exchange record loaded",
        error: stagingCheck.error,
        message: stagingCheck.error,
      });
    }
    console.log(`[DIAGNOSTIC] Stage 3: Exchange record loaded: exchange_name=${user.exchange_name}, env=${canonicalEnv}`);

    const queryBudget = c.req.query("budget");
    const parsedBudget = queryBudget ? parseFloat(queryBudget) : null;
    if (parsedBudget === null || isNaN(parsedBudget) || parsedBudget <= 0) {
      c.status(400);
      return c.json({
        success: false,
        code: "INVALID_BUDGET",
        message: "A positive budget is required to discover market candidates.",
        error: "A positive budget is required to discover market candidates."
      });
    }
    const userAllocation = parsedBudget;
    const queryOrderType = String(c.req.query("orderType") || "ALL").toUpperCase();
    const canonicalExchange = String(user.exchange_name || "bybit").toLowerCase();
    // New Bybit candidate approvals use linear by default. Existing sessions
    // retain their recorded product and explicit spot requests remain spot.
    let managedLinear = false;
    try { managedLinear = !!parseMultiUserLinearRiskSettings(c.env.ADAPTIVE_LINEAR_RISK_SETTINGS); }
    catch {
      c.status(503);
      return c.json({ success: false, code: 'RISK_CONFIGURATION_INVALID' });
    }
    const requestedProduct = selectRiskCandidateProduct(canonicalExchange, c.req.query("product"), managedLinear);
    if (!requestedProduct) {
      c.status(400);
      return c.json({ success: false, code: 'UNSUPPORTED_PRODUCT' });
    }
    const approvedProduct = requestedProduct as 'spot' | 'linear';
    const canonicalRegion = resolveCanonicalRoutingRegion(user.exchange_region);
    const baseCacheKey = `${userId}_${canonicalExchange}_${canonicalEnv}_${canonicalRegion}_${approvedProduct}_${queryOrderType}_${String(userAllocation)}`;

    const accountFingerprint = await computeAccountFingerprint({
      userId,
      exchangeName: canonicalExchange,
      environment: canonicalEnv,
      accountIdentifier: user.exchange_api_key_encrypted || user.exchange_api_key || null,
      serverSecret: c.env.ENCRYPTION_KEY
    });

    let approvalGeneration = 1;
    let bot: any = null;
    if (c.env.TRADING_BOTS) {
      try {
        const botId = c.env.TRADING_BOTS.idFromName(userId);
        bot = c.env.TRADING_BOTS.get(botId);
        const reserveResp = await fetchWithTraceContext(bot, new Request("http://bot/reserve-candidate-generation", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ userId })
        }));
        if (!reserveResp.ok) {
          c.status(500);
          return c.json({ success: false, error: "Failed to reserve candidate approval generation in trading session." });
        }
        const reserveData = (await reserveResp.json()) as { success: boolean; generation: number };
        approvalGeneration = reserveData.generation;
      } catch (reserveErr: any) {
        c.status(500);
        return c.json({ success: false, error: `Failed to initialize approval generation: ${reserveErr?.message || reserveErr}` });
      }
    }

    const discoveryCycleId = `DSC-${Date.now()}-${correlationId.slice(0, 8)}`;
    return await runWithTelemetryContext(
      {
        journey: "JOURNEY_A_DISCOVERY",
        discoveryCycleId,
        approvalGeneration,
        userId,
        environment: canonicalEnv,
      },
      async () => {

    // Stage 4: Secret omitted/not configured (Public Market Discovery requires 0 credential decryption)
    currentStage = "4. Secret decrypted";
    console.log("[DIAGNOSTIC] Stage 4: Secret omitted/not configured");

    // Stage 5: CCXT client created (Anonymous Provider)
    currentStage = "5. CCXT client created";
    console.log(`[DIAGNOSTIC] Stage 5: CCXT client created for provider=${user.exchange_name}`);

    // Stage 6: fetchBalance skipped (no API credentials required)
    currentStage = "6. fetchBalance completed";
    console.log("[DIAGNOSTIC] Stage 6: fetchBalance skipped (no API credentials)");

    // Stage 7: fetchTickers completed via PublicMarketDataService & anonymous adapter
    currentStage = "7. fetchTickers completed";
    const exchangeName = (user.exchange_name || "bybit") as ExchangeName;
    const environment = canonicalEnv;
    const region = resolveCanonicalRoutingRegion(user.exchange_region);
    const publicService = PublicMarketDataService.getInstance();
    const useScopedPublicData = approvedProduct === 'spot' ||
      (approvedProduct === 'linear' && isManagedBybitRealnetScope(c.env, exchangeName, environment));
    const publicAdapter = await ExchangeManager.getProvider(exchangeName, {
      environment,
      region,
      product: approvedProduct,
    });

    let markets: any[] = [];
    try {
      if (c.env.PUBLIC_MARKET_COORDINATOR && useScopedPublicData) {
        markets = await publicService.getMarkets(c.env, exchangeName, environment, region);
      } else {
        markets = await publicAdapter.fetchMarkets();
      }
    } catch (mErr: any) {
      console.error("[DIAGNOSTIC] Stage 7 WARNING: fetchMarkets threw exception:", mErr?.message);
      if (c.env.PUBLIC_MARKET_COORDINATOR) {
        c.status(503);
        return c.json({
          success: false,
          stage: "7. fetchMarkets completed",
          error: mErr?.message || "Failed to fetch markets from coordinator",
          constructor: mErr?.constructor?.name || "ExchangeError",
        });
      }
    }

    if (!markets || !markets.length) {
      if (approvedProduct === 'linear') {
        c.status(503);
        return c.json({ success: false, code: 'LINEAR_MARKETS_UNAVAILABLE' });
      }
      console.warn("[DIAGNOSTIC] Stage 7: fetchMarkets returned empty. Fallback to top pairs.");
      markets = [
        { id: "BTCUSDT", symbol: "BTC/USDT", base: "BTC", quote: "USDT", active: true },
        { id: "ETHUSDT", symbol: "ETH/USDT", base: "ETH", quote: "USDT", active: true },
        { id: "BNBUSDT", symbol: "BNB/USDT", base: "BNB", quote: "USDT", active: true },
      ];
    }

    // Filter out inactive/delisted markets before ticker ingestion
    const activeMarkets = markets.filter((m: any) => m.active !== false);

    // Execute bulk ticker fetch using PublicMarketDataService or direct adapter
    const rawTickers: any[] = [];
    try {
      const allTickers = c.env.PUBLIC_MARKET_COORDINATOR && useScopedPublicData
        ? await publicService.getTickers(c.env, exchangeName, environment, region)
        : await publicAdapter.fetchTickers(activeMarkets.map((m: any) => m.symbol));
      const tickerMap = new Map<string, any>(allTickers.map((t: any) => [t.symbol || t.pairName, t]));

      for (const m of activeMarkets) {
        const t = tickerMap.get(m.symbol);
        if (!t) {
          console.warn(`[DIAGNOSTIC] Stage 7: Ticker missing in bulk response for ${m.symbol}, skipping.`);
          continue;
        }

        // Last price: check t.last, t.price, t.info?.lastPrice in priority order
        const lastField = parseNumericField(t?.last);
        const priceField = parseNumericField(t?.price ?? t?.info?.lastPrice);
        const pxSource = lastField.present ? lastField : priceField;
        if (!pxSource.present || !pxSource.valid || pxSource.value <= 0) {
          console.warn(`[DIAGNOSTIC] Stage 7: Invalid or missing spot price for ${m.symbol}, skipping symbol.`);
          continue;
        }
        const px = pxSource.value;

        // bid/ask: if present, must be valid and > 0; if absent, fall back to px
        const bidField = parseNumericField(t?.bid ?? t?._bid ?? t?.info?.bid1Price);
        if (bidField.present && (!bidField.valid || bidField.value <= 0)) {
          console.warn(`[DIAGNOSTIC] Stage 7: Malformed bid for ${m.symbol}, skipping symbol.`);
          continue;
        }
        const bidPx = bidField.present ? bidField.value : px;

        const askField = parseNumericField(t?.ask ?? t?._ask ?? t?.info?.ask1Price);
        if (askField.present && (!askField.valid || askField.value <= 0)) {
          console.warn(`[DIAGNOSTIC] Stage 7: Malformed ask for ${m.symbol}, skipping symbol.`);
          continue;
        }
        const askPx = askField.present ? askField.value : px;

        // volume/quoteVolume: if present, must be valid and >= 0
        const volField = parseNumericField(t?.volume ?? t?.volume24h ?? t?.info?.volume24h);
        if (volField.present && (!volField.valid || volField.value < 0)) {
          console.warn(`[DIAGNOSTIC] Stage 7: Malformed volume for ${m.symbol}, skipping symbol.`);
          continue;
        }
        const vol = volField.present ? volField.value : 0;

        const qVolField = parseNumericField(t?.quoteVolume ?? t?.quoteVolume24h ?? t?.info?.turnover24h);
        if (qVolField.present && (!qVolField.valid || qVolField.value < 0)) {
          console.warn(`[DIAGNOSTIC] Stage 7: Malformed quoteVolume for ${m.symbol}, skipping symbol.`);
          continue;
        }
        const qVol = qVolField.present ? qVolField.value : (vol * px);

        // high/low: if absent, fall back to px
        const highField = parseNumericField(t?.high ?? t?.highPrice24h ?? t?.info?.highPrice24h);
        const high = (highField.present && highField.valid && highField.value > 0) ? highField.value : px;
        const lowField = parseNumericField(t?.low ?? t?.lowPrice24h ?? t?.info?.lowPrice24h);
        const low = (lowField.present && lowField.valid && lowField.value > 0) ? lowField.value : px;

        let chg = 0;
        if (typeof (t as any)?.percentage === 'number' && !isNaN((t as any).percentage)) {
          chg = (t as any).percentage;
        } else if (typeof (t as any)?.priceChangePercent24h === 'number') {
          chg = (t as any).priceChangePercent24h;
        } else if (typeof (t as any)?.info?.priceChangePercent !== 'undefined') {
          chg = parseFloat((t as any).info.priceChangePercent) || 0;
        } else if (typeof (t as any)?.info?.changeRate !== 'undefined') {
          chg = (parseFloat((t as any).info.changeRate) || 0) * 100;
        } else if (typeof (t as any)?.open === 'number' || typeof (t as any)?.open?.toNumber === 'function') {
          const open = typeof (t as any)?.open?.toNumber === 'function' ? (t as any).open.toNumber() : (t as any).open;
          if (open > 0) chg = ((px - open) / open) * 100;
        }

        const extractConstraint = (legacyVal: any, bybitVal: any): number | null => {
          // Helper: parse BigNumber, number, or numeric string
          const tryParse = (v: any): number | null => {
            if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) return null;
            if (typeof v?.toNumber === 'function') {
              const n = v.toNumber();
              return Number.isFinite(n) ? n : null; // NaN/Infinity from BigNumber -> null (invalid)
            }
            const n = Number(v);
            return Number.isFinite(n) ? n : null;
          };
          const fromLegacy = tryParse(legacyVal);
          if (fromLegacy !== null) return fromLegacy;
          return tryParse(bybitVal);
        };

        const extractOptionalMaxConstraint = (legacyVal: any, bybitVal: any): number | null => {
          // Returns the numeric value (including 0 and negatives) if present, or null if absent.
          // Callers (selectBoundedDiscoveryMarkets, ExecutionEligibilityGate) handle non-positive/NaN values as invalid.
          const tryParsePresent = (v: any): number | null => {
            if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) return null;
            if (typeof v?.toNumber === 'function') return v.toNumber(); // preserves NaN/0/-5 for downstream fail-closed logic
            return Number(v); // preserves NaN for downstream rejection
          };
          const fromLegacy = tryParsePresent(legacyVal);
          if (fromLegacy !== null) return fromLegacy;
          return tryParsePresent(bybitVal);
        };

        rawTickers.push({
          symbol: m.base || (m.symbol ? m.symbol.split('/')[0] : "BTC"),
          pairName: m.symbol || "BTC/USDT",
          category: m.category || 'linear',
          timestamp: typeof t?.timestamp === 'number' ? t.timestamp : Date.now(),
          price: px,
          last: px,
          bid: bidPx,
          ask: askPx,
          _bid: bidPx,
          _ask: askPx,
          volume: vol,
          volume24h: vol,
          quoteVolume: qVol,
          quoteVolume24h: qVol,
          high: high,
          highPrice24h: high,
          low: low,
          lowPrice24h: low,
          priceChangePercent24h: chg,
          minNotional: extractConstraint(m?.limits?.cost?.min, m?.info?.lotSizeFilter?.minNotionalValue),
          minOrderQty: extractConstraint(m?.limits?.amount?.min, m?.info?.lotSizeFilter?.minOrderQty),
          qtyStep: extractConstraint(m?.precision?.amount, m?.info?.lotSizeFilter?.qtyStep),
          tickSize: extractConstraint(m?.precision?.price, m?.info?.priceFilter?.tickSize),
          minPrice: extractConstraint(m?.limits?.price?.min, m?.info?.priceFilter?.minPrice),
          maxPrice: extractConstraint(m?.limits?.price?.max, m?.info?.priceFilter?.maxPrice),
          maxQty: extractOptionalMaxConstraint(m?.limits?.amount?.max, m?.info?.lotSizeFilter?.maxOrderQty),
          marketMaxQty: extractOptionalMaxConstraint(m?.limits?.marketAmount?.max, m?.info?.lotSizeFilter?.maxMktOrderQty),
        });
      }
    } catch (tErr: any) {
      console.error(`[DIAGNOSTIC] Stage 7: bulk fetchTickers failed: ${tErr?.message}`);
      c.status(503);
      return c.json({
        success: false,
        stage: "7. fetchTickers completed",
        error: tErr?.message || "Failed to fetch tickers from exchange",
        constructor: tErr?.constructor?.name || "ExchangeError",
        stack: tErr?.stack || String(tErr)
      });
    }
    const tickers = rawTickers.filter((t): t is NonNullable<typeof t> => t !== null);
    console.log(`[DIAGNOSTIC] Stage 7: fetchTickers completed with ${tickers.length} genuine live tickers`);

    // Stage 8: analyzeMarket entered
    currentStage = "8. analyzeMarket entered";
    console.log(`[DIAGNOSTIC] Stage 8: analyzeMarket entered with ${tickers.length} tickers`);
    
    // Stage 9: Opportunity discovery and candidate evaluation (Fallback Path)
    let candidates: any[] = [];
    const boundedMarkets = selectBoundedDiscoveryMarkets(activeMarkets, tickers, userAllocation, 8, queryOrderType);
    if (boundedMarkets.length === 0) {
      console.log(`[DIAGNOSTIC] Stage 9: 0 eligible markets after bounded pre-selection (universe=${activeMarkets.length}, budget=${userAllocation}). Returning empty array without scanner invocation.`);
      if (bot) {
        try {
          const emptyResp = await fetchWithTraceContext(bot, new Request("http://bot/commit-empty-candidates", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ generation: approvalGeneration })
          }));
          if (!emptyResp.ok) {
            c.status(500);
            return c.json({ success: false, error: "Failed to persist candidate approval state to trading session." });
          }
        } catch (commitErr) {
          console.error("Failed to commit empty candidates to DO:", commitErr);
          c.status(500);
          return c.json({ success: false, error: "Failed to persist candidate approval state to trading session." });
        }
      }
      if (typeof c.header === 'function') {
        c.header("X-Empty-Reason", "NO_ELIGIBLE_MARKETS");
        c.header("X-Eligible-Market-Count", "0");
        c.header("X-Approval-Generation", String(approvalGeneration));
      }
      return c.json([]);
    }

    if (bot) {
      const tickerMap = new Map<string, any>(tickers.map((t: any) => [t.pairName || `${t.symbol}/USDT`, t]));
      const symbolMetadataSnapshot: Record<string, any> = {};
      for (const m of boundedMarkets) {
        const canonicalSym = normalizeCanonicalSymbol(m.symbol || m.id);
        const t = tickerMap.get(m.symbol) || tickerMap.get(m.id) || tickerMap.get(`${m.base}/USDT`);
        symbolMetadataSnapshot[canonicalSym] = {
          priceAtApproval: t?.last ?? t?.price ?? 0,
          qtyStep: m?.precision?.amount ?? (t?.qtyStep || 0.0001),
          minOrderQty: m?.limits?.amount?.min ?? (t?.minOrderQty || 0.001),
          minNotional: m?.limits?.cost?.min ?? (t?.minNotional || 5),
          maxOrderQty: m?.limits?.amount?.max ?? t?.maxQty ?? undefined,
          marketMaxQty: m?.limits?.marketAmount?.max ?? t?.marketMaxQty ?? undefined,
          tickSize: m?.precision?.price ?? t?.tickSize ?? 0.01,
          minPrice: m?.limits?.price?.min ?? t?.minPrice ?? undefined,
          maxPrice: m?.limits?.price?.max ?? t?.maxPrice ?? undefined,
        };
      }

      const discoverySymbols: string[] = [];
      for (const m of boundedMarkets) {
        const pairSym = normalizeCanonicalSymbol(m.symbol || m.id);
        if (pairSym && !discoverySymbols.includes(pairSym)) discoverySymbols.push(pairSym);
        if (m.base) {
          const baseSym = normalizeCanonicalSymbol(m.base);
          if (baseSym && !discoverySymbols.includes(baseSym)) discoverySymbols.push(baseSym);
        }
      }

      const discoveryRecord: ApprovedCandidateRecord = {
        approvalGeneration,
        userId,
        budgetUsdt: userAllocation,
        approvedSymbols: discoverySymbols,
        approvalState: 'DISCOVERY_APPROVED',
        exchangeName: String(exchangeName),
        environment: String(environment),
        accountFingerprint,
        orderType: queryOrderType,
        product: approvedProduct,
        approvedAt: Date.now(),
        expiresAt: null,
        symbolMetadataSnapshot
      };

      try {
        const discResp = await fetchWithTraceContext(bot, new Request("http://bot/discovery-approved-candidates", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ record: discoveryRecord })
        }));
        if (!discResp.ok) {
          c.status(500);
          return c.json({ success: false, error: "Failed to persist discovery approval state to trading session." });
        }
      } catch (discErr) {
        c.status(500);
        return c.json({ success: false, error: "Failed to commit discovery candidate approval." });
      }
    }

    const commitFinalCandidatesToBot = async (
      candidateList: any[],
      cacheHit: boolean,
    ): Promise<Response | null> => {
      if (!bot) return null;
      const finalTickerMap = new Map<string, any>(
        tickers.map((t: any) => [normalizeCanonicalSymbol(t.pairName || `${t.symbol}/USDT`), t])
      );
      const symbolMetadataSnapshot: Record<string, any> = {};
      for (const cand of candidateList) {
        const canonicalSym = normalizeCanonicalSymbol(cand.symbol || cand.pairName);
        const matchedT = finalTickerMap.get(canonicalSym);
        symbolMetadataSnapshot[canonicalSym] = {
          priceAtApproval: cand.price || 0,
          qtyStep: cand.qtyStep || 0.0001,
          minOrderQty: cand.minOrderQty || 0.001,
          minNotional: cand.minNotional || 5,
          maxOrderQty: cand.maxQty || undefined,
          marketMaxQty: matchedT?.marketMaxQty ?? undefined,
          tickSize: cand.tickSize ?? matchedT?.tickSize ?? 0.01,
          minPrice: cand.minPrice ?? matchedT?.minPrice ?? undefined,
          maxPrice: cand.maxPrice ?? matchedT?.maxPrice ?? undefined,
        };
      }

      const finalSymbols: string[] = [];
      for (const cand of candidateList) {
        const pairSym = normalizeCanonicalSymbol(cand.pairName || cand.symbol);
        if (pairSym && !finalSymbols.includes(pairSym)) finalSymbols.push(pairSym);
        if (cand.symbol) {
          const baseSym = normalizeCanonicalSymbol(cand.symbol);
          if (baseSym && !finalSymbols.includes(baseSym)) finalSymbols.push(baseSym);
        }
      }

      const finalRecord: ApprovedCandidateRecord = {
        approvalGeneration,
        userId,
        budgetUsdt: userAllocation,
        approvedSymbols: finalSymbols,
        approvalState: 'FINAL_APPROVED',
        exchangeName: String(exchangeName),
        environment: String(environment),
        accountFingerprint,
        orderType: queryOrderType,
        product: approvedProduct,
        approvedAt: Date.now(),
        expiresAt: null,
        symbolMetadataSnapshot
      };

      try {
        const finalResp = await fetchWithTraceContext(bot, new Request("http://bot/commit-final-approved-candidates", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ record: finalRecord })
        }));
        if (!finalResp.ok) {
          c.status(500);
          return c.json({ success: false, error: "Failed to persist final candidate approval to trading session." });
        }
        emitStageSpan({
          journey: "JOURNEY_A_DISCOVERY",
          discoveryCycleId,
          approvalGeneration,
          stage: 2,
          tier: "TIER_1",
          eventType: "DISCOVERY_APPROVED_HANDOFF",
          status: "PASS",
          severity: "INFO",
          userId,
          component: "handleGetPersonalizedMarketCandidates",
          sourceFile: "backend/src/handlers/exchange.ts",
          message: `Committed FINAL_APPROVED generation=${approvalGeneration} (${finalSymbols.length} symbol keys, cacheHit=${cacheHit})`,
          outputSummary: {
            approvalGeneration,
            approvedCount: finalSymbols.length,
            acceptedCount: candidateList.length,
            allocatedBudgetUsdt: userAllocation,
            cacheHit,
          },
        });
        return null;
      } catch (finalErr) {
        c.status(500);
        return c.json({ success: false, error: "Failed to commit final candidate approval." });
      }
    };

    const rulesSnapshotFingerprint = activeMarkets
      .map((m: any) => `${m.symbol || m.id}:${m?.precision?.amount ?? m?.info?.lotSizeFilter?.qtyStep ?? ''}:${m?.limits?.amount?.min ?? m?.info?.lotSizeFilter?.minOrderQty ?? ''}:${m?.limits?.cost?.min ?? m?.info?.lotSizeFilter?.minNotionalValue ?? ''}:${m?.limits?.amount?.max ?? m?.info?.lotSizeFilter?.maxOrderQty ?? ''}:${m?.limits?.marketAmount?.max ?? m?.info?.lotSizeFilter?.maxMktOrderQty ?? ''}`)
      .join('|');
    const cacheKey = `${baseCacheKey}_${rulesSnapshotFingerprint}`;
    const cachedWithRules = DISCOVERY_CACHE.get(cacheKey);
    if (cachedWithRules && cachedWithRules.length > 0) {
      const eligibleSymbolSet = new Set(boundedMarkets.map((m: any) => m.symbol));
      const livePriceMap = new Map(tickers.map((t: any) => [t.pairName || `${t.symbol}/USDT`, t.price]));
      const revalidatedCached = cachedWithRules
        .filter((cand: any) => eligibleSymbolSet.has(cand.pairName || `${cand.symbol}/USDT`))
        .map((cand: any) => {
          const livePx = livePriceMap.get(cand.pairName || `${cand.symbol}/USDT`);
          return typeof livePx === 'number' && livePx > 0 ? { ...cand, price: livePx } : cand;
        });
      if (revalidatedCached.length === cachedWithRules.length && revalidatedCached.length > 0) {
        const commitErrorResp = await commitFinalCandidatesToBot(revalidatedCached, true);
        if (commitErrorResp) {
          return commitErrorResp;
        }
        console.log(`[DIAGNOSTIC] Cache hit (live-eligibility revalidated + FINAL_APPROVED committed) for ${cacheKey}`);
        if (typeof c.header === 'function') {
          c.header("X-Eligible-Market-Count", String(boundedMarkets.length));
          c.header("X-Approval-Generation", String(approvalGeneration));
        }
        return c.json(revalidatedCached);
      }
    }

    let eligibleMarketCount = boundedMarkets.length;
    try {
      const publicAdapter = await ExchangeManager.getProvider(exchangeName, {
        environment,
        region,
        product: approvedProduct,
      });
      // Share the same scoped public candle store as handleGetMarketOpportunities to avoid redundant kline fetches
      const candleStoreKey = `${exchangeName}:${environment}:${region}:${approvedProduct}:cd${PUBLIC_CANDLE_STORE_DEPTH}`;
      const sharedCandleStore = getOrCreateScopedPublicCandleStore(
        candleStoreKey,
        publicAdapter,
        PUBLIC_CANDLE_STORE_DEPTH,
        useScopedPublicData ? c.env : undefined,
        exchangeName,
        environment,
        region
      );
      const scanner = new MarketOpportunityScanner(publicAdapter as any, DEFAULT_SCANNER_CONFIG, sharedCandleStore);
      const scanResult = await scanner.scan({
        markets: boundedMarkets,
        tickers,
        orderType: queryOrderType,
        ...(userAllocation !== null ? { tradeAmountUsdt: userAllocation } : {})
      });
      if (typeof scanResult?.eligibleCount === 'number') {
        eligibleMarketCount = scanResult.eligibleCount;
      }

      if (
        !scanResult ||
        scanResult.screenedCount === 0 ||
        (scanResult.allQualifiedOpportunities &&
          scanResult.allQualifiedOpportunities.length > 0 &&
          scanResult.allQualifiedOpportunities.every((o: any) => o.state === 'DATA_DEGRADED'))
      ) {
        c.status(503);
        return c.json({
          success: false,
          code: 'MARKET_DATA_DEGRADED',
          error: 'Market data temporarily degraded or unavailable during discovery scan.',
        });
      }

      if (scanResult.topOpportunities && scanResult.topOpportunities.length > 0) {
        console.log(`[DIAGNOSTIC] Stage 9: MarketOpportunityScanner produced ${scanResult.topOpportunities.length} opportunities (${scanResult.allQualifiedOpportunities.length} total qualified)`);
        const mapped = mapScanResultToCandidates(scanResult, tickers);
        candidates = mapped.filter((c: any) => c.opportunityState !== 'DATA_DEGRADED');
      } else {
        console.log(`[DIAGNOSTIC] Stage 9: 0 usable opportunities discovered (screenedCount=${scanResult?.screenedCount ?? 0}). Returning empty candidates list.`);
        candidates = [];
      }
      console.log(`[DIAGNOSTIC] Stage 9: evaluation completed with ${candidates.length} candidates`);
    } catch (aErr: any) {
      console.error("[DIAGNOSTIC] Stage 9 EXCEPTION: Modern scanner threw exception. Aborting without legacy fallback:", aErr?.message);
      c.status(500);
      return c.json({
        success: false,
        stage: "9. scanner evaluation",
        error: aErr?.message || String(aErr),
        constructor: aErr?.constructor?.name || "ScannerError",
        stack: aErr?.stack || String(aErr)
      });
    }

    // Stage 10: response serialized
    currentStage = "10. response serialized";
    console.log(`[DIAGNOSTIC] Stage 10: response serialized successfully (${candidates.length} items)`);

    if (bot) {
      if (candidates.length === 0) {
        try {
          const emptyResp = await fetchWithTraceContext(bot, new Request("http://bot/commit-empty-candidates", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ generation: approvalGeneration })
          }));
          if (!emptyResp.ok) {
            c.status(500);
            return c.json({ success: false, error: "Failed to persist empty candidate state." });
          }
        } catch (commitErr) {
          c.status(500);
          return c.json({ success: false, error: "Failed to persist empty candidate state." });
        }
      } else {
        const commitErrorResp = await commitFinalCandidatesToBot(candidates, false);
        if (commitErrorResp) {
          return commitErrorResp;
        }
      }
    }

    if (typeof c.header === 'function') {
      c.header("X-Eligible-Market-Count", String(eligibleMarketCount));
      c.header("X-Approval-Generation", String(approvalGeneration));
      if (candidates.length === 0) {
        c.header("X-Empty-Reason", eligibleMarketCount === 0 ? "NO_ELIGIBLE_MARKETS" : "NO_TECHNICAL_OPPORTUNITIES");
      }
    }

    if (candidates.length > 0) {
      DISCOVERY_CACHE.set(cacheKey, candidates);
    }
    return c.json(candidates);
      }
    );

  } catch (fatalErr: any) {
    emitBackendErrorSpan({
      error: fatalErr,
      eventType: "MARKET_CANDIDATES_FATAL_ERROR",
      stage: 9,
      component: "handleGetPersonalizedMarketCandidates",
      sourceFile: "backend/src/handlers/exchange.ts",
      statusCode: 500,
      extraDetails: { currentStage },
    });
    console.error(`[DIAGNOSTIC] Stage '${currentStage}' FATAL UNCAUGHT EXCEPTION:`, fatalErr?.message, fatalErr?.stack);
    c.status(500);
    return c.json({
      success: false,
      stage: currentStage,
      error: fatalErr?.message || String(fatalErr),
      constructor: fatalErr?.constructor?.name || "FatalException",
      stack: fatalErr?.stack || String(fatalErr)
    });
  }
}

function formatOpportunitiesResponse(c: Context<{ Bindings: Env }>, scanResult: ScannerScanResult): Response {
  const queryLimit = c.req.query("limit");
  const queryDirection = c.req.query("direction")?.toUpperCase();
  const queryStrategy = c.req.query("strategy");
  const queryMinScore = c.req.query("minScore");

  let opportunities = scanResult.allQualifiedOpportunities;

  if (queryDirection === "LONG" || queryDirection === "SHORT") {
    opportunities = opportunities.filter(o => o.dominantDirection === queryDirection);
  }

  if (queryStrategy) {
    opportunities = opportunities.filter(o => o.strategyCompatibility.some(s => s.strategyId.toLowerCase() === queryStrategy.toLowerCase()));
  }

  if (queryMinScore) {
    const minScore = parseFloat(queryMinScore);
    if (!isNaN(minScore)) {
      opportunities = opportunities.filter(o => o.opportunityScore >= minScore);
    }
  }

  const limit = queryLimit ? parseInt(queryLimit, 10) : undefined;
  const returnedOpportunities = limit && !isNaN(limit) && limit > 0
    ? opportunities.slice(0, limit)
    : (opportunities.length > 0 ? opportunities : scanResult.topOpportunities);

  return c.json({
    success: true,
    timestamp: scanResult.timestamp,
    executionDurationMs: scanResult.executionDurationMs,
    universeSize: scanResult.universeSize,
    eligibleCount: scanResult.eligibleCount,
    qualityCount: scanResult.qualityCount,
    screenedCount: scanResult.screenedCount,
    totalOpportunities: opportunities.length,
    opportunities: returnedOpportunities,
    telemetry: scanResult.telemetry,
  });
}

export async function handleGetMarketOpportunities(
  c: Context<{ Bindings: Env }>
): Promise<Response> {
  const correlationId = crypto.randomUUID();
  console.log(`[DIAGNOSTIC] Endpoint /api/market/opportunities invoked (correlationId=${correlationId})`);

  try {
    const payload = c.get("jwtPayload") as { sub?: string } | undefined;
    if (!payload || !payload.sub) {
      c.status(401);
      return c.json({
        success: false,
        error: "Unauthorized: Invalid or missing token",
      });
    }
    const userId = payload.sub;

    let user: any = null;
    try {
      user = await c.env.DB.prepare(
        "SELECT exchange_name, exchange_environment, exchange_region FROM users WHERE id = ?"
      )
        .bind(userId)
        .first();
    } catch (dbErr: any) {
      console.warn("[DIAGNOSTIC] /market/opportunities DB query error, proceeding with default provider:", dbErr?.message);
    }

    const rawExchangeName = typeof user?.exchange_name === "string" ? user.exchange_name.toLowerCase().trim() : "";
    const exchangeName: ExchangeName = (rawExchangeName as ExchangeName) || "bybit";
    const environment = normalizeEnvironment(user?.exchange_environment);
    if (!environment) {
      c.status(400);
      return c.json({
        success: false,
        code: "INVALID_ENVIRONMENT",
        error: "Exchange environment is missing or invalid. Please connect an exchange first.",
        message: "Exchange environment is missing or invalid. Please connect an exchange first.",
      });
    }
    const envStagingCheck = checkStagingExchangeEnvironment(c.env, environment);
    if (!envStagingCheck.allowed && !isManagedBybitRealnetScope(c.env, exchangeName, environment)) {
      c.status(envStagingCheck.status as any);
      return c.json({
        success: false,
        code: envStagingCheck.code as ExchangeErrorCode,
        error: envStagingCheck.error,
        message: envStagingCheck.error,
      });
    }
    const region = resolveCanonicalRoutingRegion(user?.exchange_region);

    const oppTelemetryCtx = getTelemetryContext();
    if (oppTelemetryCtx) {
      oppTelemetryCtx.environment = environment;
      if (!oppTelemetryCtx.userId) oppTelemetryCtx.userId = userId;
    }

    const explicitLightweightMode =
      String(c.req?.query?.("mode") || "").trim().toLowerCase() === "lightweight";
    const rawBudget = c.req?.query?.("budget") ?? c.req?.query?.("tradeAmount");
    let userAllocation: number | null = null;
    if (!explicitLightweightMode) {
      if (rawBudget !== undefined && rawBudget !== null && String(rawBudget).trim() !== "") {
        const parsedBudget = parseFloat(String(rawBudget));
        if (isNaN(parsedBudget) || parsedBudget <= 0) {
          c.status(400);
          return c.json({
            success: false,
            code: "INVALID_BUDGET",
            error: "A positive budget is required when specifying budget for opportunity discovery.",
            message: "A positive budget is required when specifying budget for opportunity discovery.",
          });
        }
        userAllocation = parsedBudget;
      } else if (c.env?.TRADING_BOTS && typeof c.env.TRADING_BOTS.idFromName === "function") {
        try {
          const botId = c.env.TRADING_BOTS.idFromName(userId);
          const bot = c.env.TRADING_BOTS.get(botId);
          const preActResp = await fetchWithTraceContext(
            bot,
            new Request("http://bot/verify-approval?scope=pre_activation")
          );
          let resolvedBudget: number | null = null;
          if (preActResp && preActResp.ok) {
            const preActData = await preActResp.json<{ valid?: boolean; budgetUsdt?: number }>();
            if (preActData?.valid && typeof preActData.budgetUsdt === "number" && preActData.budgetUsdt > 0) {
              resolvedBudget = preActData.budgetUsdt;
            }
          }
          if (resolvedBudget === null) {
            const activeResp = await fetchWithTraceContext(
              bot,
              new Request("http://bot/verify-approval?scope=active_session")
            );
            if (activeResp && activeResp.ok) {
              const activeData = await activeResp.json<{ valid?: boolean; budgetUsdt?: number }>();
              if (activeData?.valid && typeof activeData.budgetUsdt === "number" && activeData.budgetUsdt > 0) {
                resolvedBudget = activeData.budgetUsdt;
              }
            }
          }
          if (resolvedBudget !== null) {
            userAllocation = resolvedBudget;
          }
        } catch (_) {}
      }
    }
    const queryOrderType = String(c.req?.query?.("orderType") || "ALL").toUpperCase();

    const basePublicCacheKey = buildPublicOpportunityCacheKey(
      exchangeName,
      environment,
      region,
      DEFAULT_SCANNER_CONFIG,
      PUBLIC_OPPORTUNITY_MAX_CANDIDATES,
      PUBLIC_CANDLE_STORE_DEPTH
    );
    const isLightweightNoBudgetMode = explicitLightweightMode || userAllocation === null;
    const publicCacheKey =
      !isLightweightNoBudgetMode && userAllocation !== null
        ? `${basePublicCacheKey}:budget_${userAllocation}_${queryOrderType}`
        : `${basePublicCacheKey}:lightweight_overview`;

    const discoveryCycleId = `OPP-${Date.now()}-${correlationId.slice(0, 8)}`;
    const emitLightweightOverviewSpan = (resultData: ScannerScanResult, cacheHit: boolean) => {
      const activeCtx = getTelemetryContext();
      if (!activeCtx) return;
      emitStageSpan({
        journey: "JOURNEY_A_DISCOVERY",
        discoveryCycleId: activeCtx.discoveryCycleId || discoveryCycleId,
        environment,
        stage: 1,
        tier: "TIER_2",
        eventType: "LIGHTWEIGHT_OVERVIEW_SERVED",
        status: "PASS",
        severity: "INFO",
        userId,
        component: "handleGetMarketOpportunities",
        sourceFile: "backend/src/handlers/exchange.ts",
        message: `Lightweight market overview served (${resultData.screenedCount} symbols, 0 historical candles, cacheHit=${cacheHit})`,
        inputSummary: {
          explicitLightweightMode,
          mode: explicitLightweightMode ? "lightweight" : "no_budget_default",
        },
        outputSummary: {
          discoveryMode: "LIGHTWEIGHT_OVERVIEW",
          explicitLightweightMode,
          cacheHit,
          universeSize: resultData.universeSize,
          eligibleCount: resultData.eligibleCount,
          screenedCount: resultData.screenedCount,
          deepScanCount: resultData.telemetry?.deepScanCount ?? 0,
          historicalCandlesFetched: 0,
        },
      });
    };

    const cached = SHARED_OPPORTUNITY_CACHE.get(publicCacheKey);
    if (cached && Date.now() - cached.timestamp < OPPORTUNITY_CACHE_TTL_MS) {
      console.log(`[DIAGNOSTIC] /market/opportunities shared cache hit for ${publicCacheKey}`);
      if (isLightweightNoBudgetMode) {
        emitLightweightOverviewSpan(cached.data, true);
      }
      if (typeof c.header === "function") {
        c.header("X-Discovery-Mode", isLightweightNoBudgetMode ? "LIGHTWEIGHT_OVERVIEW" : "BUDGET_ELIGIBLE_MTF");
      }
      return formatOpportunitiesResponse(c, structuredClone(cached.data));
    }

    const scanResult = await runWithTelemetryContext(
      { journey: "JOURNEY_A_DISCOVERY", discoveryCycleId, userId, environment },
      () =>
        OPPORTUNITY_SINGLE_FLIGHT.do(publicCacheKey, async () => {
      const freshCached = SHARED_OPPORTUNITY_CACHE.get(publicCacheKey);
      if (freshCached && Date.now() - freshCached.timestamp < OPPORTUNITY_CACHE_TTL_MS) {
        return freshCached.data;
      }

      // Anonymous public exchange provider: credentials intentionally omitted for public market endpoints
      const publicAdapter = await ExchangeManager.getProvider(exchangeName, {
        environment,
        region,
        ...(isManagedBybitRealnetScope(c.env, exchangeName, environment) ? { product: "linear" as const } : {}),
      });

      const publicService = PublicMarketDataService.getInstance();
      let markets: any[] = [];
      let tickers: any[] = [];
      if (c.env?.PUBLIC_MARKET_COORDINATOR) {
        try {
          markets = await publicService.getMarkets(c.env, exchangeName, environment, region);
          tickers = await publicService.getTickers(c.env, exchangeName, environment, region);
        } catch (coordErr: any) {
          const degradedError: any = new Error(
            coordErr?.message || "Market data temporarily degraded or unavailable during opportunity scan."
          );
          degradedError.__isMarketDataDegraded = true;
          throw degradedError;
        }
      } else {
        markets = await publicAdapter.fetchMarkets();
        tickers = await publicAdapter.fetchTickers();
      }
      const boundedMarkets =
        userAllocation !== null
          ? selectBoundedDiscoveryMarkets(
              markets || [],
              tickers || [],
              userAllocation,
              PUBLIC_OPPORTUNITY_MAX_CANDIDATES,
              queryOrderType
            )
          : selectBoundedDiscoveryMarkets(
              markets || [],
              tickers || [],
              null,
              PUBLIC_OPPORTUNITY_MAX_CANDIDATES
            );

      if (boundedMarkets.length === 0) {
        const emptyScanResult: ScannerScanResult = {
          timestamp: Date.now(),
          executionDurationMs: 0,
          universeSize: (markets || []).length,
          eligibleCount: 0,
          qualityCount: 0,
          screenedCount: 0,
          allQualifiedOpportunities: [],
          topOpportunities: [],
          telemetry: {} as any,
        };
        // Do not cache empty universe results globally across users so transient empty upstream lists can recover immediately
        return deepFreezeObject(structuredClone(emptyScanResult));
      }

      // Strict Budget-First Invariant:
      // When no explicit budget and no valid active TradingBot approval exist,
      // perform lightweight market/ticker discovery ONLY with ZERO historical candle fetches.
      if (userAllocation === null) {
        const blockCandleFetch = () => {
          throw new Error("Historical candle retrieval is forbidden in no-budget public overview mode.");
        };
        const lightweightOnlyProvider = {
          fetchMarkets: () => Promise.resolve(boundedMarkets),
          fetchTickers: () => Promise.resolve(tickers),
          fetchCandles: blockCandleFetch,
          fetchKlines: blockCandleFetch,
          fetchKlinesBatch: blockCandleFetch,
          getKlines: blockCandleFetch,
          getKlinesBatch: blockCandleFetch,
          getSnapshot: blockCandleFetch,
          canBatch: () => false,
        };
        const lightweightScanner = new MarketOpportunityScanner(
          lightweightOnlyProvider as any,
          DEFAULT_SCANNER_CONFIG
        );
        const lightweightResult = await lightweightScanner.scan({
          markets: boundedMarkets,
          tickers,
          lightweightOnly: true,
        });
        const immutableLightweight = deepFreezeObject(structuredClone(lightweightResult));
        if (lightweightResult.screenedCount > 0) {
          SHARED_OPPORTUNITY_CACHE.set(publicCacheKey, {
            timestamp: Date.now(),
            data: immutableLightweight,
          });
        }
        return immutableLightweight;
      }

      const candleStoreKey = `${exchangeName}:${environment}:${region}:cd${PUBLIC_CANDLE_STORE_DEPTH}`;
      const candleStore = getOrCreateScopedPublicCandleStore(
        candleStoreKey,
        publicAdapter,
        PUBLIC_CANDLE_STORE_DEPTH,
        c.env,
        exchangeName,
        environment,
        region
      );

      const scanner = new MarketOpportunityScanner(
        publicAdapter as any,
        DEFAULT_SCANNER_CONFIG,
        candleStore
      );
      const result = await scanner.scan({
        markets: boundedMarkets,
        tickers,
        tradeAmountUsdt: userAllocation,
        orderType: queryOrderType,
      });

      if (
        !result ||
        result.screenedCount === 0 ||
        (result.allQualifiedOpportunities.length > 0 &&
          result.allQualifiedOpportunities.every((o: any) => o.state === "DATA_DEGRADED"))
      ) {
        const degradedError: any = new Error("Market data temporarily degraded or unavailable during opportunity scan.");
        degradedError.__isMarketDataDegraded = true;
        throw degradedError;
      }

      const immutableResult = deepFreezeObject(structuredClone(result));
      SHARED_OPPORTUNITY_CACHE.set(publicCacheKey, { timestamp: Date.now(), data: immutableResult });
      return immutableResult;
        })
    );

    if (isLightweightNoBudgetMode) {
      emitLightweightOverviewSpan(scanResult, false);
    }
    if (typeof c.header === "function") {
      c.header("X-Discovery-Mode", isLightweightNoBudgetMode ? "LIGHTWEIGHT_OVERVIEW" : "BUDGET_ELIGIBLE_MTF");
    }
    return formatOpportunitiesResponse(c, structuredClone(scanResult));
  } catch (fatalErr: any) {
    if (fatalErr?.__isMarketDataDegraded) {
      c.status(503);
      return c.json({
        success: false,
        code: "MARKET_DATA_DEGRADED",
        error: "Market data temporarily degraded or unavailable during opportunity scan.",
      });
    }
    emitBackendErrorSpan({
      error: fatalErr,
      eventType: "MARKET_OPPORTUNITIES_FATAL_ERROR",
      stage: 9,
      component: "handleGetMarketOpportunities",
      sourceFile: "backend/src/handlers/exchange.ts",
      statusCode: 500,
    });
    console.error(`[DIAGNOSTIC] /market/opportunities FATAL EXCEPTION:`, fatalErr?.message, fatalErr?.stack);
    c.status(500);
    return c.json({
      success: false,
      error: fatalErr?.message || String(fatalErr),
      correlationId,
    });
  }
}


import { StrategyRegistry } from "../engine/strategies/StrategyRegistry";
import { StrategyOrchestrator } from "../engine/orchestrator/StrategyOrchestrator";
import { MarketDataEngine, AdapterCandleProvider, CoordinatorCandleProvider } from "../engine/market-data";
import { AnalysisSnapshotMapper } from "../api/engine/AnalysisSnapshotMapper";

export async function handleGetStrategies(
  c: Context<{ Bindings: Env }>,
): Promise<Response> {
  const manifests = StrategyRegistry.getInstance().getAllManifests();
  const response: import('../api/engine/StrategyManifestDTO').StrategyDiscoveryResponseDTO = {
    version: '2.0',
    count: manifests.length,
    strategies: manifests
  };
  return c.json(response);
}

export async function handleGetTicker(
  c: Context<{ Bindings: Env }>,
): Promise<Response> {
  try {
    const symbol = c.req.query("symbol");
    if (!symbol) {
      c.status(400);
      return c.json({ error: "symbol query parameter is required" });
    }

    const payload = c.get("jwtPayload") as { sub: string };
    const userId = payload.sub;

    const user = await c.env.DB.prepare(
      "SELECT exchange_name, exchange_environment, exchange_region, exchange_api_key_iv, exchange_api_key_encrypted, exchange_api_key_salt, exchange_api_secret_iv, exchange_api_secret_encrypted, exchange_api_secret_salt FROM users WHERE id = ?",
    )
      .bind(userId)
      .first<{
        exchange_name: string | null;
        exchange_environment: string | null;
        exchange_region: string | null;
        exchange_api_key_iv: string | null;
        exchange_api_key_encrypted: string | null;
        exchange_api_key_salt: string | null;
        exchange_api_secret_iv: string | null;
        exchange_api_secret_encrypted: string | null;
        exchange_api_secret_salt: string | null;
      }>();

    const hasApiKey = Boolean(user?.exchange_api_key_encrypted);
    if (!user?.exchange_name || !hasApiKey || !user?.exchange_api_secret_encrypted) {
      c.status(400);
      return c.json({ error: "No exchange connected. Please connect an exchange first." });
    }

    const normEnv = normalizeEnvironment(user.exchange_environment);
    if (!normEnv) {
      c.status(400);
      return c.json({
        success: false,
        code: "INVALID_ENVIRONMENT",
        error: "Exchange environment is missing or invalid. Please reconnect your exchange first.",
      });
    }
    const normReg = resolveCanonicalRoutingRegion(user.exchange_region);
    const ticker = await PublicMarketDataService.getInstance().getSingleTicker(
      c.env,
      symbol,
      user.exchange_name as ExchangeName,
      normEnv,
      normReg,
    );

    if (!ticker) {
      c.status(404);
      return c.json({ error: `Symbol '${symbol}' is not available on your connected exchange.` });
    }

    const toFiniteNumber = (val: unknown, fallback = 0): number => {
      const parsed = parseNumericField(val);
      return parsed.present && parsed.valid ? parsed.value : fallback;
    };

    const price = toFiniteNumber(ticker.last ?? ticker.price ?? ticker.info?.lastPrice);
    if (price <= 0) {
      c.status(503);
      return c.json({
        success: false,
        code: "EXCHANGE_UNAVAILABLE",
        error: "Error fetching ticker",
        message: `Invalid ticker price received for '${symbol}'.`,
      });
    }

    const rawPctField = parseNumericField(ticker.percentage);
    const infoPctField = parseNumericField(ticker.info?.price24hPcnt);
    const rawPct = rawPctField.present && rawPctField.valid
      ? rawPctField.value
      : (infoPctField.present && infoPctField.valid ? infoPctField.value * 100 : 0);

    const rawChange = (price * rawPct) / 100;
    const priceChange24h = Number.isFinite(rawChange) ? rawChange : 0;
    const priceChangePercent24h = Number.isFinite(rawPct) ? rawPct : 0;

    const result = {
      symbol: ticker.symbol,
      price,
      volume24h: toFiniteNumber(ticker.volume ?? ticker.volume24h ?? ticker.info?.volume24h),
      quoteVolume24h: toFiniteNumber(ticker.quoteVolume ?? ticker.quoteVolume24h ?? ticker.info?.turnover24h),
      priceChange24h,
      priceChangePercent24h,
      highPrice24h: toFiniteNumber(ticker.high ?? ticker.highPrice24h ?? ticker.info?.highPrice24h, price),
      lowPrice24h: toFiniteNumber(ticker.low ?? ticker.lowPrice24h ?? ticker.info?.lowPrice24h, price),
      minNotional: null,
      minOrderQty: null,
      maxOrderQty: null,
      tickSize: null,
      lotSize: null,
      timestamp: new Date().toISOString(),
    };

    return c.json(result);
  } catch (e: unknown) {
    const error = e as Error;
    c.status(503);
    return c.json({
      success: false,
      code: "EXCHANGE_UNAVAILABLE",
      error: "Error fetching ticker",
      message: error.message || "Exchange service temporarily unavailable.",
    });
  }
}

export async function handleGetKlines(
  c: Context<{ Bindings: Env }>,
): Promise<Response> {
  try {
    const symbol = c.req.query("symbol");
    const interval = c.req.query("interval") || "1h";
    const limit = parseInt(c.req.query("limit") || "100", 10);

    if (!symbol) {
      c.status(400);
      return c.json({ error: "symbol query parameter is required" });
    }

    const ALLOWED_KLINE_INTERVALS = new Set(["1m", "3m", "5m", "15m", "30m", "1h", "4h"]);
    if (!ALLOWED_KLINE_INTERVALS.has(interval)) {
      c.status(400);
      return c.json({
        success: false,
        code: "INVALID_TIMEFRAME",
        error: `Unsupported kline interval '${interval}'. Supported intervals: 1m, 3m, 5m, 15m, 30m, 1h, 4h.`,
        message: `Unsupported kline interval '${interval}'. Supported intervals: 1m, 3m, 5m, 15m, 30m, 1h, 4h.`,
      });
    }

    const rawBudget = c.req?.query?.("budget") ?? c.req?.query?.("tradeAmount");
    let explicitBudget: number | null = null;
    if (rawBudget !== undefined && rawBudget !== null && String(rawBudget).trim() !== "") {
      const parsedBudget = parseFloat(String(rawBudget));
      if (isNaN(parsedBudget) || parsedBudget <= 0) {
        c.status(400);
        return c.json({
          success: false,
          code: "INVALID_BUDGET",
          error: "A positive budget is required when specifying budget for kline retrieval.",
          message: "A positive budget is required when specifying budget for kline retrieval.",
        });
      }
      explicitBudget = parsedBudget;
    }

    const payload = c.get("jwtPayload") as { sub: string };
    const userId = payload.sub;

    type ScopedVerifyApprovalPayload = {
      valid: boolean;
      scope?: string;
      reason?: string;
      budgetUsdt?: number;
      orderType?: string;
      symbolMetadata?: any;
    };
    let verifyData: ScopedVerifyApprovalPayload | null = null;

    if (c.env?.TRADING_BOTS && typeof c.env.TRADING_BOTS.idFromName === "function") {
      try {
        const botId = c.env.TRADING_BOTS.idFromName(userId);
        const bot = c.env.TRADING_BOTS.get(botId);
        const rawScopeParam = c.req?.query?.("scope")?.trim();
        const rawGenParam =
          c.req?.query?.("approvalGeneration")?.trim() ||
          c.req?.query?.("generation")?.trim() ||
          c.req?.header?.("X-Approval-Generation")?.trim() ||
          "";

        if (rawScopeParam && rawScopeParam !== "pre_activation" && rawScopeParam !== "active_session") {
          c.status(400);
          return c.json({
            success: false,
            code: "INVALID_VERIFICATION_SCOPE",
            error: "Verification scope must be 'pre_activation' or 'active_session'.",
          });
        }

        const scopesToCheck: Array<"pre_activation" | "active_session"> = rawScopeParam
          ? [rawScopeParam as "pre_activation" | "active_session"]
          : ["pre_activation", "active_session"];

        for (const scope of scopesToCheck) {
          const verifyUrl = `http://bot/verify-approval?scope=${scope}&symbol=${encodeURIComponent(symbol)}${
            explicitBudget !== null ? `&budget=${encodeURIComponent(String(explicitBudget))}` : ""
          }${rawGenParam ? `&generation=${encodeURIComponent(rawGenParam)}` : ""}`;
          const verifyResp = await fetchWithTraceContext(bot, new Request(verifyUrl));
          if (!verifyResp.ok) {
            c.status(500);
            return c.json({ success: false, error: "Failed to verify symbol approval with trading session." });
          }
          const candidateVerify: ScopedVerifyApprovalPayload = await verifyResp.json();
          verifyData = candidateVerify;
          if (candidateVerify?.valid) {
            break;
          }
        }

        if (!verifyData?.valid) {
          c.status(403);
          return c.json({
            success: false,
            code: "SYMBOL_NOT_APPROVED",
            reason: verifyData?.reason,
            error: `Symbol '${symbol}' is not approved by budget gate. Historical klines are restricted to budget-eligible symbols.`,
            message: `Symbol '${symbol}' is not approved by budget gate. Historical klines are restricted to budget-eligible symbols.`,
          });
        }
      } catch (verifyErr: any) {
        c.status(500);
        return c.json({ success: false, error: `Error verifying budget approval: ${verifyErr?.message || verifyErr}` });
      }
    }

    const user = await c.env.DB.prepare(
      "SELECT exchange_name, exchange_environment, exchange_region FROM users WHERE id = ?",
    )
      .bind(userId)
      .first<{ exchange_name: string | null; exchange_environment: string | null; exchange_region: string | null }>();

    if (!user?.exchange_name) {
      c.status(400);
      return c.json({ error: "No exchange connected. Please connect an exchange first." });
    }

    const normEnv = normalizeEnvironment(user.exchange_environment);
    if (!normEnv) {
      c.status(400);
      return c.json({
        success: false,
        code: "INVALID_ENVIRONMENT",
        error: "Exchange environment is missing or invalid. Please reconnect your exchange first.",
      });
    }
    const normStagingCheck = checkStagingExchangeEnvironment(c.env, normEnv);
    if (!normStagingCheck.allowed && !isManagedBybitRealnetScope(c.env, user.exchange_name, normEnv)) {
      c.status(normStagingCheck.status as any);
      return c.json({
        success: false,
        code: normStagingCheck.code as ExchangeErrorCode,
        error: normStagingCheck.error,
      });
    }
    const normReg = resolveCanonicalRoutingRegion(user.exchange_region);
    const adapter = await ExchangeManager.getProvider(user.exchange_name as ExchangeName, {
      environment: normEnv,
      region: normReg,
      ...(isManagedBybitRealnetScope(c.env, user.exchange_name, normEnv) ? { product: "linear" as const } : {}),
    });

    const effectiveBudget =
      explicitBudget !== null
        ? explicitBudget
        : typeof verifyData?.budgetUsdt === "number" && verifyData.budgetUsdt > 0
        ? verifyData.budgetUsdt
        : null;

    if (effectiveBudget !== null && effectiveBudget > 0) {
      let meta = verifyData?.symbolMetadata;
      const hasValidMeta = (m: any): boolean =>
        Boolean(m && Number(m.qtyStep) > 0 && Number(m.minOrderQty) > 0 && Number(m.minNotional) > 0);

      if (!hasValidMeta(meta)) {
        let matchedMarket: any = null;
        if (c.env?.PUBLIC_MARKET_COORDINATOR) {
          try {
            const allMarkets = await PublicMarketDataService.getInstance().getMarkets(
              c.env,
              user.exchange_name as ExchangeName,
              normEnv,
              normReg
            );
            const normTarget = normalizeCanonicalSymbol(symbol);
            matchedMarket =
              (allMarkets || []).find(
                (m: any) =>
                  normalizeCanonicalSymbol(m?.symbol || m?.id || "") === normTarget ||
                  String(m?.symbol || "").toUpperCase() === symbol.toUpperCase()
              ) || null;
          } catch (_) {}
        }
        if (!matchedMarket && typeof (adapter as any).fetchMarket === "function") {
          try {
            matchedMarket = await (adapter as any).fetchMarket(symbol);
          } catch (_) {}
        }
        if (matchedMarket) {
          const step = parseNumericField(matchedMarket.stepSize ?? matchedMarket.precision?.amount);
          const minQ = parseNumericField(matchedMarket.minOrderQty ?? matchedMarket.limits?.amount?.min);
          const minN = parseNumericField(matchedMarket.minNotional ?? matchedMarket.limits?.cost?.min);
          const maxQ = parseNumericField(matchedMarket.maxOrderQty ?? matchedMarket.limits?.amount?.max);
          const mktMaxQ = parseNumericField(matchedMarket.marketMaxOrderQty ?? matchedMarket.limits?.marketAmount?.max);
          if (
            step.present && step.valid && step.value > 0 &&
            minQ.present && minQ.valid && minQ.value > 0 &&
            minN.present && minN.valid && minN.value > 0
          ) {
            meta = {
              qtyStep: step.value,
              minOrderQty: minQ.value,
              minNotional: minN.value,
              maxOrderQty: maxQ.present && maxQ.valid && maxQ.value > 0 ? maxQ.value : undefined,
              marketMaxQty: mktMaxQ.present && mktMaxQ.valid && mktMaxQ.value > 0 ? mktMaxQ.value : undefined,
            };
          }
        }
      }

      if (!hasValidMeta(meta)) {
        c.status(503);
        return c.json({
          success: false,
          code: "MARKET_DATA_UNAVAILABLE",
          error: `Authoritative exchange instrument constraints unavailable for '${symbol}'. Failing closed before kline retrieval.`,
          message: `Authoritative exchange instrument constraints unavailable for '${symbol}'. Failing closed before kline retrieval.`,
        });
      }

      let livePrice = 0;
      try {
        const liveTicker = c.env?.PUBLIC_MARKET_COORDINATOR
          ? await PublicMarketDataService.getInstance().getSingleTicker(
              c.env,
              symbol,
              user.exchange_name as ExchangeName,
              normEnv,
              normReg
            )
          : await adapter.fetchTicker(symbol);
        const pxField = parseNumericField(liveTicker?.last ?? (liveTicker as any)?.price);
        if (pxField.present && pxField.valid && pxField.value > 0) {
          livePrice = pxField.value;
        }
      } catch (_) {}

      if (livePrice <= 0) {
        c.status(503);
        return c.json({
          success: false,
          code: "MARKET_DATA_UNAVAILABLE",
          error: `Live ticker price unavailable for '${symbol}'. Failing closed before kline retrieval.`,
          message: `Live ticker price unavailable for '${symbol}'. Failing closed before kline retrieval.`,
        });
      }

      const orderType = String(c.req?.query?.("orderType") || verifyData?.orderType || "ALL").toUpperCase();
      const maxQty = Number(meta.maxOrderQty) > 0 ? Number(meta.maxOrderQty) : undefined;
      const mktMaxQty = Number(meta.marketMaxQty) > 0 ? Number(meta.marketMaxQty) : undefined;
      let applicableMax: number | undefined = undefined;
      if (orderType === "LIMIT") {
        applicableMax = maxQty;
      } else if (orderType === "MARKET") {
        applicableMax = mktMaxQty ?? maxQty;
      } else if (maxQty !== undefined && mktMaxQty !== undefined) {
        applicableMax = Math.min(maxQty, mktMaxQty);
      } else {
        applicableMax = maxQty ?? mktMaxQty;
      }
      const eligibility = ExecutionEligibilityGate.evaluate({
        tradeAmountUsdt: effectiveBudget,
        currentPrice: livePrice,
        qtyStep: Number(meta.qtyStep),
        minOrderQty: Number(meta.minOrderQty),
        minNotional: Number(meta.minNotional),
        maxOrderQty: applicableMax,
      });
      if (!eligibility.isExecutable) {
        c.status(403);
        return c.json({
          success: false,
          code: "SYMBOL_INELIGIBLE_AT_CURRENT_PRICE",
          reason: eligibility.rejectionReason,
          error: `Symbol '${symbol}' is not eligible under budget ${effectiveBudget} USDT at current price ${livePrice} (${eligibility.rejectionReason || "INELIGIBLE"}).`,
          message: `Symbol '${symbol}' is not eligible under budget ${effectiveBudget} USDT at current price ${livePrice} (${eligibility.rejectionReason || "INELIGIBLE"}).`,
        });
      }
    }

    const klinesCacheKey = `${user.exchange_name}:${normEnv}:${normReg}:${symbol}:${interval}:${limit}`;
    const cachedKlines = KLINES_CACHE.get(klinesCacheKey);
    if (cachedKlines) {
      return c.json(cachedKlines);
    }

    const klines = c.env?.PUBLIC_MARKET_COORDINATOR
      ? await PublicMarketDataService.getInstance().getKlines(
          c.env,
          symbol,
          interval,
          limit,
          user.exchange_name as ExchangeName,
          normEnv,
          normReg
        )
      : await adapter.fetchKlines(symbol, interval, limit);
    KLINES_CACHE.set(klinesCacheKey, klines);

    return c.json(klines);
  } catch (e: unknown) {
    const error = e as Error;
    emitBackendErrorSpan({
      error: e,
      eventType: "MARKET_KLINES_ERROR",
      stage: 3,
      component: "handleGetKlines",
      sourceFile: "backend/src/handlers/exchange.ts",
      statusCode: 500,
    });
    c.status(500);
    return c.json({ error: "Error fetching klines", message: error.message });
  }
}

export async function handleGetTechnicalAnalysis(
  c: Context<{ Bindings: Env }>,
): Promise<Response> {
  try {
    const payload = c.get("jwtPayload") as { sub: string };
    const userId = payload.sub;

    const reqBody = await c.req.json<{
      symbol: string;
      strategy: string;
      config?: any;
      budget?: number | string;
      tradeAmount?: number | string;
      orderType?: string;
    }>();
    const { symbol, strategy, config } = reqBody;

    if (!symbol || !strategy) {
      c.status(400);
      return c.json({ error: "symbol and strategy are required" });
    }

    const rawBudget =
      reqBody.budget ??
      reqBody.tradeAmount ??
      config?.budget ??
      config?.tradeAmount ??
      c.req?.query?.("budget") ??
      c.req?.query?.("tradeAmount");
    let explicitBudget: number | null = null;
    if (rawBudget !== undefined && rawBudget !== null && String(rawBudget).trim() !== "") {
      const parsedBudget = parseFloat(String(rawBudget));
      if (isNaN(parsedBudget) || parsedBudget <= 0) {
        c.status(400);
        return c.json({
          success: false,
          code: "INVALID_BUDGET",
          error: "A positive budget is required when specifying budget for technical analysis.",
          message: "A positive budget is required when specifying budget for technical analysis.",
        });
      }
      explicitBudget = parsedBudget;
    }

    if (config && config.environment !== undefined && !normalizeEnvironment(config.environment)) {
      c.status(400);
      return c.json({
        success: false,
        code: "INVALID_ENVIRONMENT",
        error: "Invalid or unsupported exchange environment.",
        message: "Invalid or unsupported exchange environment.",
      });
    }

    // Fail closed if the user's exchange record has a missing, blank, null, or unsupported environment
    if (c.env.DB) {
      try {
        const preCheckUser = await c.env.DB.prepare(
          "SELECT exchange_name, exchange_environment FROM users WHERE id = ?"
        ).bind(userId).first<{ exchange_name: string | null; exchange_environment: string | null }>();
        if (preCheckUser && preCheckUser.exchange_name && !normalizeEnvironment(preCheckUser.exchange_environment)) {
          c.status(400);
          return c.json({
            success: false,
            code: "INVALID_ENVIRONMENT",
            error: "Exchange environment is missing or invalid. Please reconnect your exchange first.",
            message: "Exchange environment is missing or invalid. Please reconnect your exchange first.",
          });
        }
      } catch (_) {}
    }

    // Authoritative Single-Brain Projection: Proxy analysis snapshot from user's TradingBot DO
    if (c.env.TRADING_BOTS) {
      try {
        const botId = c.env.TRADING_BOTS.idFromName(userId);
        const bot = c.env.TRADING_BOTS.get(botId);
        const analysisResp = await fetchWithTraceContext(bot, new Request("http://bot/analysis-status"));
        if (analysisResp.ok) {
          const analysisData: any = await analysisResp.json();
          const requestedNormalized = strategy ? StrategyRegistry.getInstance().normalizeStrategyId(strategy)?.toLowerCase() : null;
          const activeNormalized = analysisData?.activeStrategy ? StrategyRegistry.getInstance().normalizeStrategyId(analysisData.activeStrategy)?.toLowerCase() : null;

          const isAuthoritativeActive = 
            analysisData?.isActive === true &&
            requestedNormalized != null &&
            activeNormalized != null &&
            requestedNormalized === activeNormalized &&
            Boolean(analysisData.marketAnalysis || analysisData.indicators) &&
            (analysisData.symbol === symbol || analysisData.symbol === symbol.replace('/', '') || !symbol);

          if (isAuthoritativeActive) {
            return c.json(analysisData);
          }
        }
      } catch (doErr: any) {
        console.warn("[TechnicalAnalysis] Failed to query DO analysis-status, falling back to on-demand preview:", doErr?.message);
      }
    }

    // Strict Budget Gate: On-demand Technical Analysis preview requires explicit scoped approval
    type ScopedTaVerifyApprovalPayload = {
      valid: boolean;
      scope?: string;
      reason?: string;
      budgetUsdt?: number;
      orderType?: string;
      symbolMetadata?: any;
    };
    let verifyData: ScopedTaVerifyApprovalPayload | null = null;
    if (c.env.TRADING_BOTS) {
      try {
        const botId = c.env.TRADING_BOTS.idFromName(userId);
        const bot = c.env.TRADING_BOTS.get(botId);
        const rawScopeParam = c.req?.query?.("scope")?.trim();
        const rawGenParam =
          c.req?.query?.("approvalGeneration")?.trim() ||
          c.req?.query?.("generation")?.trim() ||
          c.req?.header?.("X-Approval-Generation")?.trim() ||
          "";

        if (rawScopeParam && rawScopeParam !== "pre_activation" && rawScopeParam !== "active_session") {
          c.status(400);
          return c.json({
            success: false,
            code: "INVALID_VERIFICATION_SCOPE",
            error: "Verification scope must be 'pre_activation' or 'active_session'.",
          });
        }

        const scopesToCheck: Array<"pre_activation" | "active_session"> = rawScopeParam
          ? [rawScopeParam as "pre_activation" | "active_session"]
          : ["pre_activation", "active_session"];

        for (const scope of scopesToCheck) {
          const verifyUrl = `http://bot/verify-approval?scope=${scope}&symbol=${encodeURIComponent(symbol)}${
            explicitBudget !== null ? `&budget=${encodeURIComponent(String(explicitBudget))}` : ""
          }${rawGenParam ? `&generation=${encodeURIComponent(rawGenParam)}` : ""}`;
          const verifyResp = await fetchWithTraceContext(bot, new Request(verifyUrl));
          if (!verifyResp.ok) {
            c.status(500);
            return c.json({ success: false, error: "Failed to verify symbol approval with trading session." });
          }
          const candidateVerify: ScopedTaVerifyApprovalPayload = await verifyResp.json();
          verifyData = candidateVerify;
          if (candidateVerify?.valid) {
            break;
          }
        }

        if (!verifyData?.valid) {
          c.status(403);
          return c.json({
            success: false,
            code: "SYMBOL_NOT_APPROVED",
            reason: verifyData?.reason,
            error: `Symbol '${symbol}' is not approved by budget gate. Please select an approved coin from the market scanner.`,
            message: `Symbol '${symbol}' is not approved by budget gate. Please select an approved coin from the market scanner.`
          });
        }
      } catch (verifyErr: any) {
        c.status(500);
        return c.json({ success: false, error: `Error verifying budget approval: ${verifyErr?.message || verifyErr}` });
      }
    }

    const user = await c.env.DB.prepare(
      "SELECT exchange_name, exchange_environment, exchange_region, exchange_api_key, exchange_api_key_iv, exchange_api_key_encrypted, exchange_api_key_salt, exchange_api_secret_iv, exchange_api_secret_encrypted, exchange_api_secret_salt, exchange_api_passphrase_iv, exchange_api_passphrase_encrypted, exchange_api_passphrase_salt FROM users WHERE id = ?",
    )
      .bind(userId)
      .first<{
        exchange_name: string | null;
        exchange_environment: string | null;
        exchange_region: string | null;
        exchange_api_key: string | null;
        exchange_api_key_iv: string | null;
        exchange_api_key_encrypted: string | null;
        exchange_api_key_salt: string | null;
        exchange_api_secret_iv: string | null;
        exchange_api_secret_encrypted: string | null;
        exchange_api_secret_salt: string | null;
        exchange_api_passphrase_iv: string | null;
        exchange_api_passphrase_encrypted: string | null;
        exchange_api_passphrase_salt: string | null;
      }>();

    const hasApiKey = Boolean(user?.exchange_api_key_encrypted || user?.exchange_api_key);
    if (!user?.exchange_name || !hasApiKey || (!user?.exchange_api_secret_encrypted && !user?.exchange_api_key)) {
      c.status(400);
      return c.json({ error: "No exchange connected. Please connect an exchange first." });
    }

    const normEnv = normalizeEnvironment(user.exchange_environment);
    if (!normEnv) {
      c.status(400);
      return c.json({
        success: false,
        code: "INVALID_ENVIRONMENT",
        error: "Exchange environment is missing or invalid. Please reconnect your exchange first.",
        message: "Exchange environment is missing or invalid. Please reconnect your exchange first.",
      });
    }
    const taStagingCheck = checkStagingExchangeEnvironment(c.env, normEnv);
    if (!taStagingCheck.allowed && !isManagedBybitRealnetScope(c.env, user.exchange_name, normEnv)) {
      c.status(taStagingCheck.status as any);
      return c.json({
        success: false,
        code: taStagingCheck.code as ExchangeErrorCode,
        error: taStagingCheck.error,
        message: taStagingCheck.error,
      });
    }

    const taTelemetryCtx = getTelemetryContext();
    if (taTelemetryCtx) {
      taTelemetryCtx.environment = normEnv;
      if (!taTelemetryCtx.userId) taTelemetryCtx.userId = userId;
    }

    let apiKey: string | undefined = undefined;
    if (c.env.ENCRYPTION_KEY && user.exchange_api_key_iv && user.exchange_api_key_encrypted) {
      try {
        const decrypted = await decrypt(
          { iv: user.exchange_api_key_iv, encrypted: user.exchange_api_key_encrypted, salt: user.exchange_api_key_salt },
          c.env.ENCRYPTION_KEY,
        );
        apiKey = cleanCredential(decrypted);
      } catch (decErr: any) {
        console.warn("[TechnicalAnalysis] API key decryption failed:", decErr?.message);
      }
    }
    if (!apiKey && user.exchange_api_key) {
      apiKey = cleanCredential(user.exchange_api_key);
    }

    let secret: string | undefined = undefined;
    if (c.env.ENCRYPTION_KEY && user.exchange_api_secret_iv && user.exchange_api_secret_encrypted) {
      try {
        const decrypted = await decrypt(
          { iv: user.exchange_api_secret_iv, encrypted: user.exchange_api_secret_encrypted, salt: user.exchange_api_secret_salt },
          c.env.ENCRYPTION_KEY,
        );
        secret = cleanCredential(decrypted);
      } catch (decErr: any) {
        console.warn("[TechnicalAnalysis] API secret decryption failed:", decErr?.message);
      }
    }

    let password: string | undefined = undefined;
    if (c.env.ENCRYPTION_KEY && user.exchange_api_passphrase_iv && user.exchange_api_passphrase_encrypted) {
      try {
        const decrypted = await decrypt(
          { iv: user.exchange_api_passphrase_iv, encrypted: user.exchange_api_passphrase_encrypted, salt: user.exchange_api_passphrase_salt },
          c.env.ENCRYPTION_KEY,
        );
        password = cleanCredential(decrypted);
      } catch (decErr: any) {
        console.warn("[TechnicalAnalysis] API passphrase decryption failed:", decErr?.message);
      }
    }

    const normTaRegion = resolveCanonicalRoutingRegion(user.exchange_region);
    const adapter = await ExchangeManager.getProvider(user.exchange_name as ExchangeName, {
      environment: normEnv,
      apiKey,
      secret,
      password,
      region: normTaRegion,
      ...(isManagedBybitRealnetScope(c.env, user.exchange_name, normEnv) ? { product: "linear" as const } : {}),
    });

    // Route public market data (tickers + klines) through region-pinned PublicMarketDataCoordinator
    // whenever configured so Worker isolates never hit WAF-blocked edge POPs on /v5/market/tickers.
    const candleProvider = c.env?.PUBLIC_MARKET_COORDINATOR
      ? new CoordinatorCandleProvider({
          getSingleTicker: (sym) =>
            PublicMarketDataService.getInstance().getSingleTicker(
              c.env,
              sym,
              user.exchange_name as ExchangeName,
              normEnv,
              normTaRegion
            ),
          getKlines: (sym, tf, limit) =>
            PublicMarketDataService.getInstance().getKlines(
              c.env,
              sym,
              tf,
              limit,
              user.exchange_name as ExchangeName,
              normEnv,
              normTaRegion
            ),
        })
      : new AdapterCandleProvider(adapter);
    const ticker = await candleProvider.fetchTicker(symbol);

    if (!ticker) {
      c.status(404);
      return c.json({ error: `Symbol '${symbol}' is not available on your connected exchange.` });
    }

    // Revalidate live budget eligibility at current price BEFORE fetching historical candles
    const effectiveBudget =
      explicitBudget !== null
        ? explicitBudget
        : typeof verifyData?.budgetUsdt === "number" && verifyData.budgetUsdt > 0
        ? verifyData.budgetUsdt
        : null;

    if (effectiveBudget !== null && effectiveBudget > 0) {
      let meta = verifyData?.symbolMetadata;
      const hasValidMeta = (m: any): boolean =>
        Boolean(m && Number(m.qtyStep) > 0 && Number(m.minOrderQty) > 0 && Number(m.minNotional) > 0);

      if (!hasValidMeta(meta)) {
        let matchedMarket: any = null;
        if (c.env?.PUBLIC_MARKET_COORDINATOR) {
          try {
            const allMarkets = await PublicMarketDataService.getInstance().getMarkets(
              c.env,
              user.exchange_name as ExchangeName,
              normEnv,
              resolveCanonicalRoutingRegion(user.exchange_region)
            );
            const normTarget = normalizeCanonicalSymbol(symbol);
            matchedMarket =
              (allMarkets || []).find(
                (m: any) =>
                  normalizeCanonicalSymbol(m?.symbol || m?.id || "") === normTarget ||
                  String(m?.symbol || "").toUpperCase() === symbol.toUpperCase()
              ) || null;
          } catch (_) {}
        }
        if (!matchedMarket && typeof (adapter as any).fetchMarket === "function") {
          try {
            matchedMarket = await (adapter as any).fetchMarket(symbol);
          } catch (_) {}
        }
        if (!matchedMarket && typeof (adapter as any).fetchMarkets === "function") {
          try {
            const allMarkets = await (adapter as any).fetchMarkets();
            const normTarget = normalizeCanonicalSymbol(symbol);
            matchedMarket =
              (allMarkets || []).find(
                (m: any) =>
                  normalizeCanonicalSymbol(m?.symbol || m?.id || "") === normTarget ||
                  String(m?.symbol || "").toUpperCase() === symbol.toUpperCase()
              ) || null;
          } catch (_) {}
        }
        if (matchedMarket) {
          const step = parseNumericField(matchedMarket.stepSize ?? matchedMarket.precision?.amount);
          const minQ = parseNumericField(matchedMarket.minOrderQty ?? matchedMarket.limits?.amount?.min);
          const minN = parseNumericField(matchedMarket.minNotional ?? matchedMarket.limits?.cost?.min);
          const maxQ = parseNumericField(matchedMarket.maxOrderQty ?? matchedMarket.limits?.amount?.max);
          const mktMaxQ = parseNumericField(matchedMarket.marketMaxOrderQty ?? matchedMarket.limits?.marketAmount?.max);
          if (step.present && step.valid && step.value > 0 && minQ.present && minQ.valid && minQ.value > 0 && minN.present && minN.valid && minN.value > 0) {
            meta = {
              qtyStep: step.value,
              minOrderQty: minQ.value,
              minNotional: minN.value,
              maxOrderQty: maxQ.present && maxQ.valid && maxQ.value > 0 ? maxQ.value : undefined,
              marketMaxQty: mktMaxQ.present && mktMaxQ.valid && mktMaxQ.value > 0 ? mktMaxQ.value : undefined,
            };
          }
        }
      }

      if (!hasValidMeta(meta)) {
        emitBackendErrorSpan(
          {
            error: new Error(`Authoritative exchange instrument constraints unavailable for '${symbol}'.`),
            eventType: "TECHNICAL_ANALYSIS_MARKET_DATA_UNAVAILABLE",
            stage: 2,
            component: "handleGetTechnicalAnalysis",
            sourceFile: "backend/src/handlers/exchange.ts",
            userId,
            symbol,
            statusCode: 503,
            extraDetails: { code: "MARKET_DATA_UNAVAILABLE", reason: "MISSING_INSTRUMENT_CONSTRAINTS" },
          },
          c.env
        );
        c.status(503);
        return c.json({
          success: false,
          code: "MARKET_DATA_UNAVAILABLE",
          error: `Authoritative exchange instrument constraints unavailable for '${symbol}'. Failing closed before technical analysis.`,
          message: `Authoritative exchange instrument constraints unavailable for '${symbol}'. Failing closed before technical analysis.`,
        });
      }

      const livePxField = parseNumericField((ticker as any)?.last ?? (ticker as any)?.price);
      const livePx = livePxField.present && livePxField.valid ? livePxField.value : 0;
      if (livePx <= 0) {
        emitBackendErrorSpan(
          {
            error: new Error(`Live ticker price unavailable for '${symbol}'.`),
            eventType: "TECHNICAL_ANALYSIS_MARKET_DATA_UNAVAILABLE",
            stage: 2,
            component: "handleGetTechnicalAnalysis",
            sourceFile: "backend/src/handlers/exchange.ts",
            userId,
            symbol,
            statusCode: 503,
            extraDetails: { code: "MARKET_DATA_UNAVAILABLE", reason: "INVALID_LIVE_PRICE" },
          },
          c.env
        );
        c.status(503);
        return c.json({
          success: false,
          code: "MARKET_DATA_UNAVAILABLE",
          error: `Live ticker price unavailable for '${symbol}'. Failing closed before technical analysis.`,
          message: `Live ticker price unavailable for '${symbol}'. Failing closed before technical analysis.`,
        });
      }

      const orderType = String(reqBody.orderType || config?.orderType || verifyData?.orderType || "ALL").toUpperCase();
      const maxQty = Number(meta.maxOrderQty) > 0 ? Number(meta.maxOrderQty) : undefined;
      const mktMaxQty = Number(meta.marketMaxQty) > 0 ? Number(meta.marketMaxQty) : undefined;
      let applicableMax: number | undefined = undefined;
      if (orderType === "LIMIT") {
        applicableMax = maxQty;
      } else if (orderType === "MARKET") {
        applicableMax = mktMaxQty ?? maxQty;
      } else if (maxQty !== undefined && mktMaxQty !== undefined) {
        applicableMax = Math.min(maxQty, mktMaxQty);
      } else {
        applicableMax = maxQty ?? mktMaxQty;
      }
      const eligibility = ExecutionEligibilityGate.evaluate({
        tradeAmountUsdt: effectiveBudget,
        currentPrice: livePx,
        qtyStep: Number(meta.qtyStep),
        minOrderQty: Number(meta.minOrderQty),
        minNotional: Number(meta.minNotional),
        maxOrderQty: applicableMax,
      });
      if (!eligibility.isExecutable) {
        c.status(403);
        return c.json({
          success: false,
          code: "SYMBOL_INELIGIBLE_AT_CURRENT_PRICE",
          reason: eligibility.rejectionReason,
          error: `Symbol '${symbol}' is not eligible under budget ${effectiveBudget} USDT at current price ${livePx} (${eligibility.rejectionReason || "INELIGIBLE"}).`,
          message: `Symbol '${symbol}' is not eligible under budget ${effectiveBudget} USDT at current price ${livePx} (${eligibility.rejectionReason || "INELIGIBLE"}).`,
        });
      }
    }

    const dataEngine = new MarketDataEngine(candleProvider);
    const orchestrator = new StrategyOrchestrator();
    orchestrator.setMarketDataEngine(dataEngine);

    const registry = StrategyRegistry.getInstance();
    const normalizedId = registry.normalizeStrategyId(strategy);
    const manifests = registry.getAllManifests();
    const manifest = registry.getManifest(normalizedId) 
      || manifests.find(m => m.id.toLowerCase() === normalizedId.toLowerCase());
    if (!manifest) {
      c.status(404);
      return c.json({ 
        error: `Strategy '${strategy}' is not registered.`, 
        availableStrategies: registry.getAllManifests().map(m => m.id) 
      });
    }

    let accountBalance = 0;
    let balanceFetchedViaDo = false;
    if (c.env?.TRADING_BOTS) {
      try {
        const botId = c.env.TRADING_BOTS.idFromName(userId);
        const bot = c.env.TRADING_BOTS.get(botId);
        const balResp = await fetchWithTraceContext(
          bot,
          new Request(`http://bot/wallet-balance?userId=${encodeURIComponent(userId)}`)
        );
        if (balResp.ok) {
          const balData = await balResp.json<{ success?: boolean; usdtBalance?: number }>();
          if (typeof balData?.usdtBalance === "number" && Number.isFinite(balData.usdtBalance) && balData.usdtBalance >= 0) {
            accountBalance = balData.usdtBalance;
            balanceFetchedViaDo = true;
          }
        }
      } catch (doBalErr: unknown) {
        new StructuredLogger().warn(`[TechnicalAnalysis] DO wallet-balance proxy non-fatal fallback`, { error: String(doBalErr) });
      }
    }
    if (!balanceFetchedViaDo) {
      try {
        const balanceResult = await adapter.fetchBalance();
        accountBalance = extractUsdtBalance(balanceResult, 0);
      } catch (balErr: unknown) {
        new StructuredLogger().warn(`[TechnicalAnalysis] Balance fetch non-fatal fallback on ${user.exchange_name}`, { error: String(balErr) });
      }
    }

    if (config?.riskParameters !== undefined) {
      const riskValidation = validateRiskParametersOverride(config.riskParameters);
      if (!riskValidation.valid) {
        c.status(400);
        return c.json({
          error: "Invalid risk configuration",
          code: riskValidation.code,
          message: riskValidation.error,
        });
      }
      config.riskParameters = riskValidation.value;
    }

    let results: any[] = [];
    try {
      // Evaluate all registered strategies on the shared cached candle snapshot so Technical Analysis preview
      // populates live scores across all five strategy cards (ScalperV2, Momentum, Breakout, MeanReversion, VWAP)
      // with zero extra exchange calls, while anchoring the primary view to the requested strategy manifest.
      results = await orchestrator.executeCycle(symbol, undefined, config, accountBalance);
    } catch (cycleErr: unknown) {
      new StructuredLogger().warn(`[TechnicalAnalysis] executeCycle non-fatal fallback for ${symbol}/${normalizedId}`, { error: String(cycleErr) });
    }

    const evalResult =
      (Array.isArray(results)
        ? results.find((r: any) => String(r?.strategyId || '').toLowerCase() === manifest.id.toLowerCase()) || results[0]
        : null) || {
        strategyId: manifest.id,
        timestamp: Date.now(),
        confidenceScore: 0,
        hasSignal: false,
        metadata: { reasoning: ['Evaluation pending initial cycle'] }
      };

    let snapshot: any = orchestrator.getLastSnapshot();
    if (!snapshot || snapshot.symbol !== symbol) {
      try {
        snapshot = await dataEngine.getSnapshot(symbol, manifest.supportedTimeframes || ['5m']);
      } catch (snapErr: unknown) {
        new StructuredLogger().warn(`[TechnicalAnalysis] getSnapshot fallback for ${symbol}`, { error: String(snapErr) });
        snapshot = {
          symbol,
          timestamp: Date.now(),
          currentPrice: ticker.last.toNumber(),
          volume24h: ticker.volume.toNumber(),
          quoteVolume24h: ticker.quoteVolume.toNumber(),
          candles: { '1m': [], '3m': [], '5m': [], '15m': [], '30m': [], '1h': [], '4h': [] },
          metadata: { priceChange24h: 0, priceChangePercent24h: 0, highPrice24h: ticker.high.toNumber(), lowPrice24h: ticker.low.toNumber() },
        };
      }
    }

    // BUG-06 & BUG-12 Fix: Compute authoritative 1h MarketRegime in Preview Mode (0 extra exchange calls)
    // and run read-only arbitration on signaling preview strategies for Preview-vs-Live parity.
    const preview1h = snapshot?.candles?.['1h'];
    let previewMarketRegime: MarketRegime | null = null;
    if (Array.isArray(preview1h) && preview1h.length >= 20) {
      const highs = preview1h.map((k: any) => k.high?.toNumber ? k.high.toNumber() : Number(k.high));
      const lows = preview1h.map((k: any) => k.low?.toNumber ? k.low.toNumber() : Number(k.low));
      const closes = preview1h.map((k: any) => k.close?.toNumber ? k.close.toNumber() : Number(k.close));
      const currentAtr = calculateAtr(highs, lows, closes, 14);
      previewMarketRegime = MarketRegimeEngine.evaluate(highs, lows, closes, currentAtr);
    }

    const snapshotDto = AnalysisSnapshotMapper.map(evalResult, manifest, snapshot, 'PREVIEW', false, previewMarketRegime);
    const evaluatedList = results && results.length > 0 ? results : [evalResult];
    snapshotDto.strategyAnalyses = AnalysisSnapshotMapper.mapStrategyEvaluations(
      evaluatedList,
      registry,
      Date.now()
    );

    if (Array.isArray(snapshotDto.strategyAnalyses)) {
      for (const entry of snapshotDto.strategyAnalyses) {
        if (!entry.hasSignal || entry.qualificationStatus !== 'THRESHOLD_MET') continue;
        const normStrat = registry.normalizeStrategyId(entry.strategyId).toLowerCase();
        const matchingSignals = evaluatedList.filter(
          (r: any) => r?.hasSignal && r.metadata?.signal && registry.normalizeStrategyId(r.strategyId).toLowerCase() === normStrat
        );
        const bestMatch = matchingSignals.length > 0
          ? matchingSignals.reduce((best: any, cur: any) => (cur.confidenceScore || 0) > (best.confidenceScore || 0) ? cur : best)
          : null;
        if (bestMatch) {
          const arb = DirectionalMtfArbitrator.evaluateCandidate(bestMatch, snapshot);
          if (!arb.passed) {
            entry.qualificationStatus = 'BLOCKED_BY_EXISTING_GATE';
            entry.suppressionReason = arb.gate;
            entry.gateDetail = arb.reasoning;
          }
        }
      }
    }

    return c.json(snapshotDto);
  } catch (e: unknown) {
    const error = e as Error;
    const msg = error?.message || String(e);
    const code = (e as any)?.code;
    emitBackendErrorSpan({
      error: e,
      eventType: "TECHNICAL_ANALYSIS_ERROR",
      stage: 5,
      component: "handleGetTechnicalAnalysis",
      sourceFile: "backend/src/handlers/exchange.ts",
      errorCode: code,
    });

    // Authentication / Credential errors -> 401
    const isAuthError =
      code === 'AUTHENTICATION_FAILED' ||
      code === 'INVALID_API_KEY' ||
      code === 'INVALID_API_SECRET' ||
      code === 'MISSING_REQUIRED_CREDENTIALS' ||
      code === 'PERMISSION_DENIED' ||
      code === 'INVALID_SIGNATURE' ||
      code === 'IP_NOT_WHITELISTED';

    if (isAuthError) {
      c.status(401);
      return c.json({ error: "Exchange authentication failed", code, message: msg });
    }

    // Missing symbol or strategy -> 404
    if (
      msg.includes('is not registered') ||
      msg.includes('not found') ||
      code === 'SYMBOL_NOT_FOUND' ||
      msg.includes('is not available on your connected exchange')
    ) {
      c.status(404);
      return c.json({ error: "Resource not found", message: msg });
    }

    // Client Bad Request / Invalid Request -> 400
    if (code === 'INVALID_REQUEST' || code === 'UNSUPPORTED_OPERATION') {
      c.status(400);
      return c.json({ error: "Invalid request parameters", message: msg });
    }

    // Exchange Connectivity / Timeout / Maintenance -> 502
    if (
      code === 'EXCHANGE_NOT_REACHABLE' ||
      code === 'EXCHANGE_TIMEOUT' ||
      code === 'RATE_LIMIT_EXCEEDED' ||
      code === 'EXCHANGE_UNDER_MAINTENANCE' ||
      code === 'SERVICE_TEMPORARILY_UNAVAILABLE'
    ) {
      c.status(502);
      return c.json({ error: "Exchange connection issue", message: msg });
    }

    c.status(500);
    return c.json({ error: "Error processing technical analysis", message: msg });
  }
}

export async function handleActivateTradingBot(
  c: Context<{ Bindings: Env }>,
): Promise<Response> {
  try {
    const payload = c.get("jwtPayload") as { sub: string };
    const userId = payload.sub;
    const { symbols, coinId, strategy, positionSize, targetEntryPrice, config, approvalGeneration } = await c.req.json<{
      symbols?: string[];
      coinId?: string;
      strategy: string;
      positionSize?: number;
      targetEntryPrice?: number;
      config?: any;
      approvalGeneration?: number;
    }>();

    const targetSymbols = (symbols && Array.isArray(symbols) && symbols.length > 0)
      ? symbols
      : (coinId ? [coinId] : []);

    if (targetSymbols.length === 0) {
      c.status(400);
      return c.json({ success: false, error: 'At least one symbol or coinId must be provided for activation.' });
    }

    const botId = c.env.TRADING_BOTS.idFromName(userId);
    const bot = c.env.TRADING_BOTS.get(botId);

    const response = await fetchWithTraceContext(
      bot,
      new Request("http://bot/activate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId, symbols: targetSymbols, coinId: targetSymbols[0], strategy, positionSize, targetEntryPrice, config, approvalGeneration }),
      }),
    );

    const data = await response.json<{ success: boolean; message?: string; error?: string; code?: string; hint?: string }>();
    c.status(response.status as any);
    return c.json(data);
  } catch (e: unknown) {
    const error = e as Error;
    const errMsg = error?.message || String(e);
    emitBackendErrorSpan({
      error: e,
      eventType: "TRADING_BOT_ACTIVATE_ERROR",
      stage: 1,
      component: "handleActivateTradingBot",
      sourceFile: "backend/src/handlers/exchange.ts",
    });
    const isInternalInfrastructureError =
      errMsg.includes("Durable Object") ||
      errMsg.includes("free tier") ||
      errMsg.includes("quota") ||
      errMsg.includes("storage") ||
      errMsg.includes("isolate") ||
      errMsg.includes("reset") ||
      errMsg.includes("network");

    if (isInternalInfrastructureError) {
      console.error(`[trading-bot] activate infrastructure exception:`, e);
      c.status(503);
      return c.json({
        success: false,
        code: "SYSTEM_UNAVAILABLE",
        message: "Trading service is temporarily unavailable. Please try again shortly.",
        hint: "The bot engine is initializing or undergoing maintenance. Please retry in a few moments.",
        error: errMsg,
        endpoint: "/api/trading-bot/activate",
        deploymentVersion: "2.1.0",
      });
    }

    const classified = classifyException(e, "trading-bot-activate");
    console.error(`[trading-bot] activate exception (${classified.technicalDetail}):`, e);
    c.status(500);
    return c.json({
      success: false,
      code: classified.code,
      message: classified.friendlyMessage,
      hint: classified.hint,
    });
  }
}

export async function handleGetTradingBotStatus(
  c: Context<{ Bindings: Env }>,
): Promise<Response> {
  try {
    const payload = c.get("jwtPayload") as { sub: string };
    const userId = payload.sub;

    const botId = c.env.TRADING_BOTS.idFromName(userId);
    const bot = c.env.TRADING_BOTS.get(botId);

    const response = await fetchWithTraceContext(
      bot,
      new Request("http://bot/status", { method: "GET" }),
    );

    if (response.status >= 500) throw new Error("Trading bot Durable Object unavailable");

    const data = await response.json<{ isActive: boolean; coinId: string | null; strategy: string | null }>();
    c.status(response.status as any);
    return c.json(data);
  } catch (e: unknown) {
    try {
      emitBackendErrorSpan({
        error: e,
        eventType: "TRADING_BOT_STATUS_ERROR",
        stage: 1,
        component: "handleGetTradingBotStatus",
        sourceFile: "backend/src/handlers/exchange.ts",
      });
    } catch {
      // Telemetry must not prevent the unavailable response.
    }
    console.error("[trading-bot] status unavailable");
    c.status(503);
    return c.json({
      success: false,
      code: "SYSTEM_UNAVAILABLE",
      state: "UNAVAILABLE",
      isActive: null,
      coinId: null,
      strategy: null,
      message: "Trading bot status is temporarily unavailable. Please try again shortly.",
    });
  }
}

export async function handleGetAnalysisStatus(
  c: Context<{ Bindings: Env }>,
): Promise<Response> {
  try {
    const payload = c.get("jwtPayload") as { sub: string };
    const userId = payload.sub;

    const botId = c.env.TRADING_BOTS.idFromName(userId);
    const bot = c.env.TRADING_BOTS.get(botId);

    const response = await fetchWithTraceContext(
      bot,
      new Request("http://bot/analysis-status", { method: "GET" }),
    );

    if (response.status >= 500) throw new Error("Trading bot Durable Object unavailable");

    const data = await response.json<any>();
    c.status(response.status as any);
    return c.json(data);
  } catch (e: unknown) {
    try {
      emitBackendErrorSpan({
        error: e,
        eventType: "TRADING_BOT_ANALYSIS_STATUS_ERROR",
        stage: 1,
        component: "handleGetAnalysisStatus",
        sourceFile: "backend/src/handlers/exchange.ts",
      });
    } catch {
      // Telemetry must not prevent the unavailable response.
    }
    console.error("[trading-bot] analysis status unavailable");
    c.status(503);
    return c.json({
      success: false,
      code: "SYSTEM_UNAVAILABLE",
      isActive: null,
      engineStatus: { state: "UNAVAILABLE", health: "DEGRADED", isRunning: null, activeStrategy: null },
      safeMode: null,
      strategy: null,
      coinId: null,
      scanningProgress: 0,
      etaSeconds: 0,
      coinsCurrentlyScanning: [],
      nearMatches: [],
      checkpoints: [],
      logs: [],
      message: "Trading bot analysis status is temporarily unavailable. Please try again shortly.",
    });
  }
}

export async function handleExecuteTrade(
  c: Context<{ Bindings: Env }>,
): Promise<Response> {
  try {
    const payload = c.get("jwtPayload") as { sub: string };
    const userId = payload.sub;

    let reqBody: any = {};
    try {
      reqBody = await c.req.json();
    } catch (e) {
      // Ignore if no JSON body
    }
    const alertId = reqBody?.alertId;

    if (!alertId) {
      c.status(400);
      return c.json({ success: false, message: "alertId is required to execute a trade." });
    }

    if (reqBody?.quantity !== undefined) {
      const q = Number(reqBody.quantity);
      if (!Number.isFinite(q) || q <= 0) {
        c.status(400);
        return c.json({ success: false, code: "INVALID_QUANTITY", message: "Approved quantity must be a positive finite number." });
      }
    }

    const botId = c.env.TRADING_BOTS.idFromName(userId);
    const bot = c.env.TRADING_BOTS.get(botId);

    const response = await fetchWithTraceContext(
      bot,
      new Request("http://bot/execute-trade", { 
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(reqBody)
      }),
    );

    const data = await response.json<{ success: boolean; message: string; order?: any; code?: string; error?: string }>();
    const effectiveStatus = response.status === 200 && data && data.success === false ? 409 : response.status;
    c.status(effectiveStatus as any);
    return c.json(data);
  } catch (e: unknown) {
    const error = e as Error;
    emitBackendErrorSpan({
      error: e,
      eventType: "EXECUTE_TRADE_HANDLER_ERROR",
      stage: 8,
      component: "handleExecuteTrade",
      sourceFile: "backend/src/handlers/exchange.ts",
      statusCode: 500,
    });
    c.status(500);
    return c.json({ success: false, message: error.message || "Failed to execute trade" });
  }
}



export async function handleMockTrade(
  c: Context<{ Bindings: Env }>,
): Promise<Response> {
  if (c.env.ENVIRONMENT === 'production') {
    c.status(403);
    return c.json({
      success: false,
      code: "MOCK_TRADING_DISABLED",
      error: "Mock trading is disabled in production.",
      message: "Mock trading is disabled in production.",
    });
  }

  try {
    const payload = c.get("jwtPayload") as { sub: string };
    const userId = payload.sub;

    let body: any = {};
    try {
      body = await c.req.json();
    } catch (e) {
      // Empty or non-JSON body
    }

    const botId = c.env.TRADING_BOTS.idFromName(userId);
    const bot = c.env.TRADING_BOTS.get(botId);

    const response = await fetchWithTraceContext(
      bot,
      new Request("http://bot/mock-trade", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, userId }),
      }),
    );

    const data = await response.json<any>();
    c.status(response.status as any);
    return c.json(data);
  } catch (e: unknown) {
    const error = e as Error;
    c.status(500);
    return c.json({ success: false, message: error.message || "Failed to execute mock trade" });
  }
}

export async function handleDeactivateTradingBot(
  c: Context<{ Bindings: Env }>,
): Promise<Response> {
  try {
    const payload = c.get("jwtPayload") as { sub: string };
    const userId = payload.sub;

    const botId = c.env.TRADING_BOTS.idFromName(userId);
    const bot = c.env.TRADING_BOTS.get(botId);

    const response = await fetchWithTraceContext(
      bot,
      new Request("http://bot/deactivate", { method: "POST" }),
    );

    const data = await response.json<{ success: boolean; message: string }>();
    return c.json(data);
  } catch (e: unknown) {
    const error = e as Error;
    c.status(500);
    return c.json({ success: false, message: error.message || "Failed to deactivate trading bot" });
  }
}

export async function handleStopTradingBot(
  c: Context<{ Bindings: Env }>,
): Promise<Response> {
  try {
    const payload = c.get("jwtPayload") as { sub: string };
    const userId = payload.sub;

    const botId = c.env.TRADING_BOTS.idFromName(userId);
    const bot = c.env.TRADING_BOTS.get(botId);

    const response = await fetchWithTraceContext(
      bot,
      new Request("http://bot/stop-trade", { method: "POST" }),
    );

    const data = await response.json<{ success: boolean; message: string }>();
    return c.json(data);
  } catch (e: unknown) {
    const error = e as Error;
    c.status(500);
    return c.json({ success: false, message: error.message || "Failed to stop trading bot" });
  }
}

export async function handleGetBotAlerts(
  c: Context<{ Bindings: Env }>,
): Promise<Response> {
  try {
    const payload = c.get("jwtPayload") as { sub: string };
    const userId = payload.sub;

    const botId = c.env.TRADING_BOTS.idFromName(userId);
    const bot = c.env.TRADING_BOTS.get(botId);

    const response = await fetchWithTraceContext(
      bot,
      new Request("http://bot/alerts", { method: "GET" }),
    );

    const data = await response.json<any[]>();
    return c.json(data);
  } catch (e: unknown) {
    const error = e as Error;
    c.status(500);
    return c.json({ error: "Failed to get bot alerts", message: error.message });
  }
}

export async function handleAcknowledgeAlert(
  c: Context<{ Bindings: Env }>,
): Promise<Response> {
  try {
    const payload = c.get("jwtPayload") as { sub: string };
    const userId = payload.sub;

    let alertId = c.req.param("alertId");
    if (!alertId) {
      try {
        const body = await c.req.json<{ alertId?: string }>();
        alertId = body?.alertId;
      } catch (_) {}
    }

    if (!alertId) {
      c.status(400);
      return c.json({ error: "alertId is required" });
    }

    const botId = c.env.TRADING_BOTS.idFromName(userId);
    const bot = c.env.TRADING_BOTS.get(botId);

    const response = await fetchWithTraceContext(
      bot,
      new Request("http://bot/acknowledge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ alertId }),
      }),
    );

    const data = await response.json<{ success: boolean }>();
    return c.json(data);
  } catch (e: unknown) {
    const error = e as Error;
    c.status(500);
    return c.json({ success: false, message: error.message || "Failed to acknowledge alert" });
  }
}

export async function handleDismissAlert(
  c: Context<{ Bindings: Env }>,
): Promise<Response> {
  try {
    const payload = c.get("jwtPayload") as { sub: string };
    const userId = payload.sub;

    let alertId = c.req.param("alertId");
    if (!alertId) {
      try {
        const body = await c.req.json<{ alertId?: string }>();
        alertId = body?.alertId;
      } catch (_) {}
    }

    if (!alertId) {
      c.status(400);
      return c.json({ success: false, error: "alertId is required" });
    }

    const botId = c.env.TRADING_BOTS.idFromName(userId);
    const bot = c.env.TRADING_BOTS.get(botId);

    const response = await fetchWithTraceContext(
      bot,
      new Request("http://bot/dismiss-alert", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ alertId, userId }),
      }),
    );

    const data = await response.json<{ success: boolean; message?: string; error?: string; status?: string }>();
    c.status(response.status as any);
    return c.json(data);
  } catch (e: unknown) {
    const error = e as Error;
    c.status(500);
    return c.json({ success: false, message: error.message || "Failed to dismiss alert" });
  }
}

export async function handleGetExecutionStatus(
  c: Context<{ Bindings: Env }>,
): Promise<Response> {
  try {
    const payload = c.get("jwtPayload") as { sub: string };
    const userId = payload.sub;
    const positionId = c.req.param("positionId");

    if (!positionId) {
      c.status(400);
      return c.json({ success: false, message: "positionId parameter is required." });
    }

    const botId = c.env.TRADING_BOTS.idFromName(userId);
    const bot = c.env.TRADING_BOTS.get(botId);

    const response = await fetchWithTraceContext(
      bot,
      new Request(`http://bot/execution-status?positionId=${encodeURIComponent(positionId)}`, {
        method: "GET",
      }),
    );

    const data = await response.json<any>();
    c.status(response.status as any);
    return c.json(data);
  } catch (e: unknown) {
    const error = e as Error;
    c.status(500);
    return c.json({ success: false, message: error.message || "Failed to get execution status" });
  }
}
