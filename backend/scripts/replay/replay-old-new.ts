/**
 * Option A — Offline replay: OLD (live) vs NEW (target primary timeframe) strategy timeframes.
 *
 * READ-ONLY / OFFLINE ONLY:
 * - Public Bybit v5 market klines only (no API keys, nothing printed).
 * - Reuses the real strategy classes from src/engine/strategies via evaluate().
 * - No orders, no config changes, no deployment. Results are written to ./results/.
 *
 * Method (see results/REPORT.md for full assumptions):
 * - Fetch 1m candles for the last 42 days, aggregate 3m/5m/15m/1h/4h offline (UTC buckets).
 * - Replay window = last 7 days. Signals evaluated at each primary-TF candle close.
 * - Snapshot = last 203 closed candles per TF (mirrors live cycleCandleLimit in trading-bot.ts).
 * - accountBalance = 1000 (signal-generation context only; PnL is in % so balance-independent).
 * - Entry at signal candle close (signalPrice). One open position per strategy+symbol stream.
 * - Exits scanned on 1m candles: SL, TP (both-in-one-candle => SL first, conservative),
 *   max-hold time exit, 23:30 IST force close. Entries blocked at/after 23:30 IST.
 * - Fees: 0.11% round trip deducted from every trade's PnL %.
 *
 * Run:  npx tsx scripts/replay/replay-old-new.ts     (from backend/)
 */

import * as fs from 'fs';
import * as path from 'path';
import { StrategyContext } from '../../src/engine/context/StrategyContext';
import { MarketSnapshot, NormalizedCandle } from '../../src/engine/market-data/MarketSnapshot';
import { Timeframe } from '../../src/engine/market-data/Timeframe';
import { ScalperV2Strategy } from '../../src/engine/strategies/scalper-v2/ScalperV2Strategy';
import { MomentumStrategy } from '../../src/engine/strategies/momentum/MomentumStrategy';
import { BreakoutStrategy } from '../../src/engine/strategies/breakout/BreakoutStrategy';
import { MeanReversionStrategy } from '../../src/engine/strategies/mean-reversion/MeanReversionStrategy';
import { VWAPStrategy } from '../../src/engine/strategies/vwap/VWAPStrategy';

const MIN_MS = 60_000;
const TF_MS: Record<string, number> = {
  '1m': 1 * MIN_MS,
  '3m': 3 * MIN_MS,
  '5m': 5 * MIN_MS,
  '15m': 15 * MIN_MS,
  '1h': 60 * MIN_MS,
  '4h': 240 * MIN_MS,
};
const ALL_TFS = Object.keys(TF_MS) as Timeframe[];

const SYMBOLS: Record<string, string> = {
  'BTC/USDT': 'BTCUSDT',
  'ETH/USDT': 'ETHUSDT',
  'SOL/USDT': 'SOLUSDT',
  'XRP/USDT': 'XRPUSDT',
  'NEAR/USDT': 'NEARUSDT',
  'ZEC/USDT': 'ZECUSDT',
  'HYPE/USDT': 'HYPEUSDT',
  'STRK/USDT': 'STRKUSDT',
};

const FEE_ROUND_TRIP_PCT = 0.11;
const REPLAY_DAYS = 7;
const FETCH_DAYS = 42; // 35d warmup (203x4h = 33.8d) + 7d replay
const WINDOW_CANDLES = 203; // live cycleCandleLimit (max(200, Momentum min 201 + 2))
const ACCOUNT_BALANCE = 1000;
const IST_OFFSET_MS = (5 * 60 + 30) * MIN_MS;
const EOD_IST = '23:30';

/** Next 23:30 IST boundary strictly after t (ms epoch). */
function nextEodBoundaryMs(t: number): number {
  const [hh, mm] = EOD_IST.split(':').map(Number);
  const ist = new Date(t + IST_OFFSET_MS);
  let boundary = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate(), hh, mm) - IST_OFFSET_MS;
  while (boundary <= t) boundary += 24 * 60 * MIN_MS;
  return boundary;
}

/** True when t is at/after today's 23:30 IST boundary and before IST midnight (prod AFTER_EOD block). */
function isAfterEodBlock(t: number): boolean {
  const [hh, mm] = EOD_IST.split(':').map(Number);
  const ist = new Date(t + IST_OFFSET_MS);
  const boundaryToday = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate(), hh, mm) - IST_OFFSET_MS;
  return t >= boundaryToday;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchJsonWithRetry(url: string, tries = 4): Promise<any> {
  let lastErr: any = null;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'cp-offline-replay/1.0' } });
      const body: any = await res.json().catch(() => null);
      if (res.ok && body && body.retCode === 0) return body;
      lastErr = new Error(`HTTP ${res.status} retCode=${body?.retCode} retMsg=${body?.retMsg ?? ''}`);
      if (res.status === 429 || body?.retCode === 10006) await sleep(1500 * (i + 1));
      else await sleep(400 * (i + 1));
    } catch (e: any) {
      lastErr = e instanceof Error ? e : new Error(String(e));
      await sleep(400 * (i + 1));
    }
  }
  throw lastErr ?? new Error('fetch failed');
}

async function fetch1mCandles(bybitSymbol: string, fetchStartMs: number, nowMs: number): Promise<NormalizedCandle[]> {
  const byOpen = new Map<number, NormalizedCandle>();
  let endTime: number | undefined = undefined;
  let page = 0;
  for (;;) {
    const qs = new URLSearchParams({
      category: 'linear',
      symbol: bybitSymbol,
      interval: '1',
      limit: '1000',
    });
    // Page backwards from "now": omit endTime on page 0 (latest 1000), then endTime = oldest-1.
    // (Do NOT pass startTime: Bybit then returns the first 1000 candles AFTER startTime.)
    if (endTime !== undefined) qs.set('endTime', String(endTime));
    const body = await fetchJsonWithRetry(`https://api.bybit.com/v5/market/kline?${qs.toString()}`);
    const list: any[][] = body?.result?.list ?? [];
    if (!Array.isArray(list) || list.length === 0) break;
    let oldest = Number.POSITIVE_INFINITY;
    for (const row of list) {
      const openTime = Number(row[0]);
      const candle: NormalizedCandle = {
        openTime,
        timestamp: openTime,
        open: Number(row[1]),
        high: Number(row[2]),
        low: Number(row[3]),
        close: Number(row[4]),
        volume: Number(row[5]),
      };
      if (Number.isFinite(openTime) && openTime >= fetchStartMs) byOpen.set(openTime, candle);
      if (openTime < oldest) oldest = openTime;
    }
    page++;
    if (page % 10 === 0) console.log(`  [${bybitSymbol}] page ${page}: ${byOpen.size} 1m candles so far`);
    if (list.length < 1000 || oldest <= fetchStartMs || !Number.isFinite(oldest)) break;
    endTime = oldest - 1;
    await sleep(120);
  }
  return [...byOpen.values()].sort((a, b) => (a.openTime ?? 0) - (b.openTime ?? 0));
}

function aggregate(candles1m: NormalizedCandle[], tfMs: number): NormalizedCandle[] {
  if (tfMs === MIN_MS) return candles1m;
  const buckets = new Map<number, NormalizedCandle>();
  for (const c of candles1m) {
    const openTime = Math.floor((c.openTime ?? 0) / tfMs) * tfMs;
    const b = buckets.get(openTime);
    if (!b) {
      buckets.set(openTime, {
        openTime,
        timestamp: openTime,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume,
      });
    } else {
      b.high = Math.max(b.high, c.high);
      b.low = Math.min(b.low, c.low);
      b.close = c.close;
      b.volume += c.volume;
    }
  }
  return [...buckets.values()].sort((a, b) => (a.openTime ?? 0) - (b.openTime ?? 0));
}

interface Series {
  byTf: Record<Timeframe, NormalizedCandle[]>;
  closeTimes: Record<Timeframe, number[]>;
  closes1m: number[]; // parallel to byTf['1m'] openTimes for currentPrice lookup
}

function buildSeries(candles1m: NormalizedCandle[]): Series {
  const byTf = {} as Record<Timeframe, NormalizedCandle[]>;
  const closeTimes = {} as Record<Timeframe, number[]>;
  for (const tf of ALL_TFS) {
    byTf[tf] = aggregate(candles1m, TF_MS[tf]);
    closeTimes[tf] = byTf[tf].map((c) => (c.openTime ?? 0) + TF_MS[tf]);
  }
  return { byTf, closeTimes, closes1m: byTf['1m'].map((c) => c.close) };
}

/** Index of first closeTime > t (binary search). */
function upperBound(arr: number[], t: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function snapshotAt(series: Series, symbol: string, t: number): MarketSnapshot {
  const candles = {} as Record<Timeframe, NormalizedCandle[]>;
  for (const tf of ALL_TFS) {
    const idx = upperBound(series.closeTimes[tf], t);
    candles[tf] = series.byTf[tf].slice(Math.max(0, idx - WINDOW_CANDLES), idx);
  }
  const idx1m = upperBound(series.closeTimes['1m'], t);
  const currentPrice = idx1m > 0 ? series.closes1m[idx1m - 1] : 0;
  let high24 = 0;
  let low24 = Number.POSITIVE_INFINITY;
  for (let i = Math.max(0, idx1m - 1440); i < idx1m; i++) {
    const c = series.byTf['1m'][i];
    high24 = Math.max(high24, c.high);
    low24 = Math.min(low24, c.low);
  }
  return {
    symbol,
    timestamp: t,
    currentPrice,
    volume24h: 0,
    quoteVolume24h: 0,
    candles,
    metadata: {
      priceChange24h: 0,
      priceChangePercent24h: 0,
      highPrice24h: high24,
      lowPrice24h: Number.isFinite(low24) ? low24 : 0,
    },
  } as MarketSnapshot;
}

interface StrategySpec {
  id: string;
  ctor: new () => any;
  newPrimary: Timeframe;
  maxHoldMin: number;
  /**
   * Target TFs proven (by code inspection) to be incapable of emitting signals for this
   * strategy; evaluate() is skipped for them. ScalperV2 restricts entries to 5m/15m
   * (ScalperV2Strategy.ts:227) and carries no instance state, so skipping 1m/1h/4h
   * evaluates is exactly equivalent. Verified empirically for 1m in verifyScalper1m().
   */
  skipEvaluateTfs: Set<string>;
}

const STRATEGIES: StrategySpec[] = [
  { id: 'ScalperV2', ctor: ScalperV2Strategy, newPrimary: '1m', maxHoldMin: 15, skipEvaluateTfs: new Set(['1m', '1h', '4h']) },
  { id: 'MeanReversion', ctor: MeanReversionStrategy, newPrimary: '5m', maxHoldMin: 120, skipEvaluateTfs: new Set() },
  { id: 'VWAP', ctor: VWAPStrategy, newPrimary: '5m', maxHoldMin: 120, skipEvaluateTfs: new Set() },
  { id: 'Breakout', ctor: BreakoutStrategy, newPrimary: '15m', maxHoldMin: 180, skipEvaluateTfs: new Set() },
  { id: 'Momentum', ctor: MomentumStrategy, newPrimary: '5m', maxHoldMin: 180, skipEvaluateTfs: new Set() },
];

type ExitReason = 'TP' | 'SL' | 'TIME' | 'EOD';

interface Trade {
  strategy: string;
  mode: 'OLD' | 'NEW';
  symbol: string;
  side: string;
  timeframe: string;
  entryTime: number;
  entryPrice: number;
  stopLoss: number | null;
  takeProfit: number | null;
  exitTime: number;
  exitPrice: number;
  exitReason: ExitReason;
  holdMin: number;
  pnlPct: number; // after 0.11% round-trip fees
}

interface StreamResult {
  trades: Trade[];
  rawSignals: number;
  ignoredWhileInPosition: number;
  blockedEodEntries: number;
  evalErrors: number;
  evaluatedSteps: number;
}

/** Scan 1m candles after entryTime for SL/TP/max-hold/EOD exit. */
function scanExit(
  series: Series,
  side: string,
  entryTime: number,
  entryPrice: number,
  stopLoss: number | null,
  takeProfit: number | null,
  maxHoldMin: number
): { exitTime: number; exitPrice: number; exitReason: ExitReason } {
  const candles = series.byTf['1m'];
  const startIdx = upperBound(series.closeTimes['1m'], entryTime); // first candle opening at/after entryTime
  const maxHoldAt = entryTime + maxHoldMin * MIN_MS;
  const eodAt = nextEodBoundaryMs(entryTime);
  for (let i = startIdx; i < candles.length; i++) {
    const c = candles[i];
    const closeTime = (c.openTime ?? 0) + MIN_MS;
    const isLong = side === 'BUY';
    const slHit = stopLoss !== null && (isLong ? c.low <= stopLoss : c.high >= stopLoss);
    const tpHit = takeProfit !== null && (isLong ? c.high >= takeProfit : c.low <= takeProfit);
    if (slHit) return { exitTime: closeTime, exitPrice: stopLoss as number, exitReason: 'SL' };
    if (tpHit) return { exitTime: closeTime, exitPrice: takeProfit as number, exitReason: 'TP' };
    if (closeTime >= eodAt) return { exitTime: closeTime, exitPrice: c.close, exitReason: 'EOD' };
    if (closeTime >= maxHoldAt) return { exitTime: closeTime, exitPrice: c.close, exitReason: 'TIME' };
  }
  const last = candles[candles.length - 1];
  return {
    exitTime: (last?.openTime ?? entryTime) + MIN_MS,
    exitPrice: last?.close ?? entryPrice,
    exitReason: 'TIME',
  };
}

function runStream(
  spec: StrategySpec,
  mode: 'OLD' | 'NEW',
  symbol: string,
  series: Series,
  replayStart: number,
  replayEnd: number
): StreamResult {
  const strategy: any = new (spec.ctor as any)();
  const manifestTfs: string[] = strategy.manifest?.entryTimeframes || strategy.manifest?.supportedTimeframes || [];
  const targetTfs: Timeframe[] = mode === 'OLD' ? (manifestTfs as Timeframe[]) : [spec.newPrimary];

  interface Step {
    t: number;
    tf: Timeframe;
  }
  const steps: Step[] = [];
  for (const tf of targetTfs) {
    if (spec.skipEvaluateTfs.has(tf)) continue;
    const closes = series.closeTimes[tf];
    const from = upperBound(closes, replayStart);
    const to = upperBound(closes, replayEnd);
    for (let i = from; i < to; i++) steps.push({ t: closes[i], tf });
  }
  steps.sort((a, b) => a.t - b.t || TF_MS[b.tf] - TF_MS[a.tf]); // chronological; coarser TF first on ties

  const trades: Trade[] = [];
  let rawSignals = 0;
  let ignoredWhileInPosition = 0;
  let blockedEodEntries = 0;
  let evalErrors = 0;
  let busyUntil = -1;

  for (const step of steps) {
    const snapshot = snapshotAt(series, symbol, step.t);
    let result: any;
    try {
      const ctx = new StrategyContext(snapshot, ACCOUNT_BALANCE).freeze();
      result = strategy.evaluate(ctx, step.tf);
    } catch {
      evalErrors++;
      continue;
    }
    const sig = result?.metadata?.signal;
    if (!result?.hasSignal || !sig || (sig.type !== 'BUY' && sig.type !== 'SELL')) continue;
    rawSignals++;
    if (step.t < busyUntil) {
      ignoredWhileInPosition++;
      continue;
    }
    if (isAfterEodBlock(step.t)) {
      blockedEodEntries++;
      continue;
    }
    const entryPrice = Number(sig.signalPrice ?? sig.entryPrice);
    if (!Number.isFinite(entryPrice) || entryPrice <= 0) continue;
    const stopLoss = sig.stopLoss === null || sig.stopLoss === undefined ? null : Number(sig.stopLoss);
    const takeProfit = sig.takeProfit === null || sig.takeProfit === undefined ? null : Number(sig.takeProfit);
    const exit = scanExit(series, sig.type, step.t, entryPrice, stopLoss, takeProfit, spec.maxHoldMin);
    const grossPct = sig.type === 'BUY' ? ((exit.exitPrice - entryPrice) / entryPrice) * 100 : ((entryPrice - exit.exitPrice) / entryPrice) * 100;
    trades.push({
      strategy: spec.id,
      mode,
      symbol,
      side: sig.type,
      timeframe: step.tf,
      entryTime: step.t,
      entryPrice,
      stopLoss,
      takeProfit,
      exitTime: exit.exitTime,
      exitPrice: exit.exitPrice,
      exitReason: exit.exitReason,
      holdMin: (exit.exitTime - step.t) / MIN_MS,
      pnlPct: grossPct - FEE_ROUND_TRIP_PCT,
    });
    busyUntil = exit.exitTime;
  }

  return { trades, rawSignals, ignoredWhileInPosition, blockedEodEntries, evalErrors, evaluatedSteps: steps.length };
}

/** Empirical check that ScalperV2 at 1m never emits (supports the documented skip). */
function verifyScalper1mZero(series: Series, symbol: string, replayStart: number, replayEnd: number): { steps: number; signals: number } {
  const strategy: any = new ScalperV2Strategy();
  const closes = series.closeTimes['1m'];
  const from = upperBound(closes, replayStart);
  const to = Math.min(upperBound(closes, replayEnd), from + 1000);
  let signals = 0;
  for (let i = from; i < to; i++) {
    try {
      const ctx = new StrategyContext(snapshotAt(series, symbol, closes[i]), ACCOUNT_BALANCE).freeze();
      const r: any = strategy.evaluate(ctx, '1m');
      if (r?.hasSignal) signals++;
    } catch {
      /* ignore */
    }
  }
  return { steps: to - from, signals };
}

interface ModeStats {
  signals: number;
  wins: number;
  losses: number;
  breakeven: number;
  tpExits: number;
  slExits: number;
  timeExits: number;
  eodExits: number;
  winPct: number | null;
  totalPnlPct: number;
  avgHoldMin: number | null;
  worstTradePct: number | null;
  rawSignals: number;
  ignoredWhileInPosition: number;
  blockedEodEntries: number;
  evaluatedSteps: number;
  evalErrors: number;
}

function summarize(trades: Trade[], extra: Omit<ModeStats, 'signals' | 'wins' | 'losses' | 'breakeven' | 'tpExits' | 'slExits' | 'timeExits' | 'eodExits' | 'winPct' | 'totalPnlPct' | 'avgHoldMin' | 'worstTradePct'>): ModeStats {
  const wins = trades.filter((t) => t.pnlPct > 0).length;
  const losses = trades.filter((t) => t.pnlPct < 0).length;
  return {
    signals: trades.length,
    wins,
    losses,
    breakeven: trades.length - wins - losses,
    tpExits: trades.filter((t) => t.exitReason === 'TP').length,
    slExits: trades.filter((t) => t.exitReason === 'SL').length,
    timeExits: trades.filter((t) => t.exitReason === 'TIME').length,
    eodExits: trades.filter((t) => t.exitReason === 'EOD').length,
    winPct: trades.length > 0 ? (wins / trades.length) * 100 : null,
    totalPnlPct: trades.reduce((s, t) => s + t.pnlPct, 0),
    avgHoldMin: trades.length > 0 ? trades.reduce((s, t) => s + t.holdMin, 0) / trades.length : null,
    worstTradePct: trades.length > 0 ? Math.min(...trades.map((t) => t.pnlPct)) : null,
    ...extra,
  };
}

function verdict(oldS: ModeStats, newS: ModeStats): string {
  if (oldS.signals === 0 && newS.signals === 0) return 'No clear difference';
  if (newS.signals === 0) return 'OLD is better';
  if (oldS.signals === 0) return 'NEW is better';
  const diff = newS.totalPnlPct - oldS.totalPnlPct;
  if (diff >= 1.0) return 'NEW is better';
  if (diff <= -1.0) return 'OLD is better';
  return 'No clear difference';
}

const fmt = (v: number | null, digits = 2) => (v === null || v === undefined ? 'n/a' : v.toFixed(digits));

async function main() {
  const startedAt = Date.now();
  const nowMs = Date.now();
  const replayEnd = Math.floor(nowMs / MIN_MS) * MIN_MS;
  const replayStart = replayEnd - REPLAY_DAYS * 24 * 60 * MIN_MS;
  const fetchStart = replayEnd - FETCH_DAYS * 24 * 60 * MIN_MS;

  console.log(`Replay window: ${new Date(replayStart).toISOString()} .. ${new Date(replayEnd).toISOString()} (7d); warmup fetch from ${new Date(fetchStart).toISOString()}`);

  const seriesBySymbol = new Map<string, Series>();
  const candleCounts: Record<string, number> = {};
  for (const [display, bybitSymbol] of Object.entries(SYMBOLS)) {
    console.log(`Fetching 1m klines ${bybitSymbol} ...`);
    const candles = await fetch1mCandles(bybitSymbol, fetchStart, nowMs);
    candleCounts[display] = candles.length;
    seriesBySymbol.set(display, buildSeries(candles));
    console.log(`  ${display}: ${candles.length} 1m candles`);
  }

  const btcSeries = seriesBySymbol.get('BTC/USDT')!;
  const scalper1mCheck = verifyScalper1mZero(btcSeries, 'BTC/USDT', replayStart, replayEnd);
  console.log(`ScalperV2 1m verification (BTC, first ${scalper1mCheck.steps} 1m steps): signals=${scalper1mCheck.signals}`);

  const allTrades: Trade[] = [];
  const perStrategy: Record<string, { OLD: ModeStats; NEW: ModeStats; oldTfs: string[]; newPrimary: string; maxHoldMin: number; perSymbol: Record<string, { OLD: ModeStats; NEW: ModeStats }> }> = {};

  for (const spec of STRATEGIES) {
    const probe: any = new (spec.ctor as any)();
    const oldTfs: string[] = probe.manifest?.entryTimeframes || probe.manifest?.supportedTimeframes || [];
    const byMode: Record<string, { trades: Trade[]; raw: number; ignored: number; blocked: number; errors: number; steps: number }> = {
      OLD: { trades: [], raw: 0, ignored: 0, blocked: 0, errors: 0, steps: 0 },
      NEW: { trades: [], raw: 0, ignored: 0, blocked: 0, errors: 0, steps: 0 },
    };
    const perSymbol: Record<string, { OLD: ModeStats; NEW: ModeStats }> = {};

    for (const display of Object.keys(SYMBOLS)) {
      const series = seriesBySymbol.get(display)!;
      const symResult: Partial<Record<'OLD' | 'NEW', ModeStats>> = {};
      for (const mode of ['OLD', 'NEW'] as const) {
        const t0 = Date.now();
        const r = runStream(spec, mode, display, series, replayStart, replayEnd);
        byMode[mode].trades.push(...r.trades);
        byMode[mode].raw += r.rawSignals;
        byMode[mode].ignored += r.ignoredWhileInPosition;
        byMode[mode].blocked += r.blockedEodEntries;
        byMode[mode].errors += r.evalErrors;
        byMode[mode].steps += r.evaluatedSteps;
        symResult[mode] = summarize(r.trades, {
          rawSignals: r.rawSignals,
          ignoredWhileInPosition: r.ignoredWhileInPosition,
          blockedEodEntries: r.blockedEodEntries,
          evaluatedSteps: r.evaluatedSteps,
          evalErrors: r.evalErrors,
        });
        console.log(`  ${spec.id} ${mode} ${display}: signals=${r.trades.length} raw=${r.rawSignals} steps=${r.evaluatedSteps} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
      }
      perSymbol[display] = { OLD: symResult.OLD!, NEW: symResult.NEW! };
      allTrades.push(...byMode.OLD.trades.filter((t) => t.symbol === display), ...byMode.NEW.trades.filter((t) => t.symbol === display));
    }

    const oldStats = summarize(byMode.OLD.trades, {
      rawSignals: byMode.OLD.raw,
      ignoredWhileInPosition: byMode.OLD.ignored,
      blockedEodEntries: byMode.OLD.blocked,
      evaluatedSteps: byMode.OLD.steps,
      evalErrors: byMode.OLD.errors,
    });
    const newStats = summarize(byMode.NEW.trades, {
      rawSignals: byMode.NEW.raw,
      ignoredWhileInPosition: byMode.NEW.ignored,
      blockedEodEntries: byMode.NEW.blocked,
      evaluatedSteps: byMode.NEW.steps,
      evalErrors: byMode.NEW.errors,
    });
    perStrategy[spec.id] = { OLD: oldStats, NEW: newStats, oldTfs, newPrimary: spec.newPrimary, maxHoldMin: spec.maxHoldMin, perSymbol };
  }

  const verdicts: Record<string, string> = {};
  for (const spec of STRATEGIES) verdicts[spec.id] = verdict(perStrategy[spec.id].OLD, perStrategy[spec.id].NEW);

  const outDir = path.join(__dirname, 'results');
  fs.mkdirSync(outDir, { recursive: true });
  const payload = {
    generatedAt: new Date(startedAt).toISOString(),
    replayWindow: { start: new Date(replayStart).toISOString(), end: new Date(replayEnd).toISOString() },
    assumptions: {
      data: 'Public Bybit v5 linear kline, 1m fetched (42d), aggregated offline to 3m/5m/15m/1h/4h UTC buckets',
      replayWindowDays: REPLAY_DAYS,
      warmupDays: FETCH_DAYS - REPLAY_DAYS,
      snapshotWindowCandles: WINDOW_CANDLES,
      accountBalanceForSignalGeneration: ACCOUNT_BALANCE,
      entry: 'signal candle close (signalPrice); evaluated at primary-TF candle close',
      exits: 'SL/TP on 1m range (both in one 1m candle => SL first), max-hold time exit at 1m close, 23:30 IST force close; entries blocked at/after 23:30 IST (prod AFTER_EOD semantics); max-hold-crossing entries NOT blocked in replay (prod warn-mode would block under MAX_HOLD_PAST_EOD when limit mode enabled)',
      feesRoundTripPct: FEE_ROUND_TRIP_PCT,
      overlapping: 'one open position per strategy+symbol+mode stream; signals while in position evaluated (state) but not entered',
      totalPnlPct: 'sum of per-trade net PnL % (no compounding)',
      maxHoldMin: Object.fromEntries(STRATEGIES.map((s) => [s.id, s.maxHoldMin])),
      oldTimeframes: Object.fromEntries(STRATEGIES.map((s) => [s.id, perStrategy[s.id].oldTfs])),
      newPrimaryTimeframes: Object.fromEntries(STRATEGIES.map((s) => [s.id, s.newPrimary])),
      scalperV2SkipNote: 'ScalperV2 evaluate() only emits on 5m/15m (ScalperV2Strategy.ts:227) and is stateless, so 1m/1h/4h evaluates are skipped as provably no-signal; NEW ScalperV2 (1m) therefore has 0 evaluated steps by construction. Empirical 1m check below.',
      scalperV2_1mVerification: scalper1mCheck,
      candleCounts1m: candleCounts,
      verdictRule: 'NEW better if NEW totalPnLPct - OLD >= +1.0pp (or OLD has 0 signals and NEW >0); OLD better if <= -1.0pp (or NEW has 0 signals and OLD >0); else No clear difference',
    },
    strategies: perStrategy,
    verdicts,
    trades: allTrades,
  };
  fs.writeFileSync(path.join(outDir, 'replay-results.json'), JSON.stringify(payload, null, 2));

  // Markdown report
  const lines: string[] = [];
  lines.push('# Option A — Offline Replay: OLD (live TFs) vs NEW (target primary TF)');
  lines.push('');
  lines.push(`- Replay window (UTC): ${payload.replayWindow.start} .. ${payload.replayWindow.end} (last 7 days)`);
  lines.push(`- Symbols: ${Object.keys(SYMBOLS).join(', ')} (USDT perpetuals, public Bybit 1m klines aggregated offline)`);
  lines.push(`- Fees: ${FEE_ROUND_TRIP_PCT}% round trip per trade. Intraday: force close 23:30 IST; entries blocked at/after 23:30 IST.`);
  lines.push(`- Full per-trade data: \`replay-results.json\` (same folder).`);
  lines.push('');
  lines.push('## Per-strategy results (all symbols combined)');
  lines.push('');
  lines.push('| Strategy | Mode | TFs | Signals | Wins | Losses | TP exits | SL exits | Time exits | EOD exits | Win % | Total PnL % (after fees) | Avg hold (min) | Worst trade % |');
  lines.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|--|');
  for (const spec of STRATEGIES) {
    const s = perStrategy[spec.id];
    for (const mode of ['OLD', 'NEW'] as const) {
      const st = s[mode];
      const tfs = mode === 'OLD' ? s.oldTfs.join('/') : s.newPrimary;
      lines.push(`| ${spec.id} | ${mode} | ${tfs} | ${st.signals} | ${st.wins} | ${st.losses} | ${st.tpExits} | ${st.slExits} | ${st.timeExits} | ${st.eodExits} | ${fmt(st.winPct, 1)} | ${fmt(st.totalPnlPct)} | ${fmt(st.avgHoldMin, 1)} | ${fmt(st.worstTradePct)} |`);
    }
  }
  lines.push('');
  lines.push('## Verdicts');
  lines.push('');
  for (const spec of STRATEGIES) {
    const s = perStrategy[spec.id];
    lines.push(`- **${spec.id}**: ${verdicts[spec.id]} (OLD total ${fmt(s.OLD.totalPnlPct)}% on ${s.OLD.signals} signals vs NEW total ${fmt(s.NEW.totalPnlPct)}% on ${s.NEW.signals} signals; max hold ${spec.maxHoldMin}m both modes)`);
  }
  lines.push('');
  lines.push('## Notes / assumptions');
  lines.push('');
  lines.push('- Strategies are the real production classes (`evaluate()` reused offline); snapshot = last 203 closed candles/TF (live window), signal-generation balance 1000 (PnL % is balance-independent).');
  lines.push('- Entry at signal-candle close; SL/TP scanned on 1m candles (both hit in same 1m candle => SL assumed first). SL/TP levels are each strategy\'s own signal levels.');
  lines.push('- Max-hold ceilings applied in BOTH modes (ScalperV2 15m, MeanReversion 2h, VWAP 2h, Breakout 3h, Momentum 3h) — the only OLD/NEW difference is the evaluated timeframe(s).');
  lines.push('- One open position per strategy+symbol; raw signals arriving while in position are counted in JSON (`rawSignals`, `ignoredWhileInPosition`), not traded.');
  lines.push(`- ScalperV2 code only emits entries on 5m/15m (` + '`ScalperV2Strategy.ts:227`' + `); its 1m evaluate is skipped as provably no-signal (stateless strategy). Empirical check on BTC 1m: ${scalper1mCheck.steps} steps evaluated, ${scalper1mCheck.signals} signals.`);
  lines.push('- Regime/arbitration/budget/safety gates are NOT replayed (offline signal replay only) — live results will differ where those gates filter signals.');
  lines.push('- Total PnL % = sum of per-trade net % (no compounding, equal weight per trade).');
  lines.push('');
  lines.push('## Per-symbol detail');
  lines.push('');
  for (const spec of STRATEGIES) {
    const s = perStrategy[spec.id];
    lines.push(`### ${spec.id} — verdict: ${verdicts[spec.id]}`);
    lines.push('');
    lines.push('| Symbol | OLD signals | OLD PnL % | OLD win % | NEW signals | NEW PnL % | NEW win % |');
    lines.push('|---|---|---|---|---|---|---|');
    for (const display of Object.keys(SYMBOLS)) {
      const ps = s.perSymbol[display];
      lines.push(`| ${display} | ${ps.OLD.signals} | ${fmt(ps.OLD.totalPnlPct)} | ${fmt(ps.OLD.winPct, 1)} | ${ps.NEW.signals} | ${fmt(ps.NEW.totalPnlPct)} | ${fmt(ps.NEW.winPct, 1)} |`);
    }
    lines.push('');
  }
  lines.push(`Generated ${new Date(startedAt).toISOString()} by replay-old-new.ts (offline, public klines only, no keys, no deployment).`);
  fs.writeFileSync(path.join(outDir, 'REPORT.md'), lines.join('\n') + '\n');

  console.log('\n=== SUMMARY ===');
  for (const spec of STRATEGIES) {
    const s = perStrategy[spec.id];
    console.log(`${spec.id}: OLD ${s.OLD.signals} sig, PnL ${fmt(s.OLD.totalPnlPct)}%, win ${fmt(s.OLD.winPct, 1)}% | NEW ${s.NEW.signals} sig, PnL ${fmt(s.NEW.totalPnlPct)}%, win ${fmt(s.NEW.winPct, 1)}% => ${verdicts[spec.id]}`);
  }
  console.log(`Wrote ${path.join(outDir, 'replay-results.json')}`);
  console.log(`Wrote ${path.join(outDir, 'REPORT.md')}`);
  console.log(`Total elapsed: ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
}

main().catch((e) => {
  console.error('Replay failed:', e instanceof Error ? e.stack ?? e.message : String(e));
  process.exit(1);
});
