import { D1PositionHoldingRepository } from "./PositionHoldingRepository";
import { emitEodLimitReached, emitTimeLimitReached, normalizeSide } from "./HoldingTelemetry";

export const STRATEGY_MAX_HOLD_MS: Record<string, number> = {
  ScalperV2: 15 * 60_000,
  MeanReversion: 2 * 3_600_000,
  VWAP: 2 * 3_600_000,
  Breakout: 3 * 3_600_000,
  Momentum: 3 * 3_600_000,
};

const IST_OFFSET_MS = (5 * 60 + 30) * 60_000;
const DEFAULT_EOD_TIME_IST = "23:30";

export function normalizeHoldingStrategyId(id: unknown): string {
  const stripped = String(id ?? "").trim().replace(/_NEW$/i, "");
  const canonical = Object.keys(STRATEGY_MAX_HOLD_MS).find((c) => c.toLowerCase() === stripped.toLowerCase());
  return canonical ?? stripped;
}

export function getStrategyMaxHoldMs(strategyId: unknown): number | null {
  return STRATEGY_MAX_HOLD_MS[normalizeHoldingStrategyId(strategyId)] ?? null;
}

export function parseTimeToMs(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : null;
  if (value instanceof Date) {
    const ts = value.getTime();
    return Number.isFinite(ts) && ts > 0 ? ts : null;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 0 && /^\d+(\.\d+)?$/.test(value.trim())) return numeric;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function parseEodTimeIst(value: unknown): string {
  const raw = String(value ?? "").trim();
  const match = raw.match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  return match ? `${match[1]}:${match[2]}` : DEFAULT_EOD_TIME_IST;
}

export function getEodTimeIst(env: any): string {
  return parseEodTimeIst(env?.HOLDING_EOD_TIME_IST);
}

export function getIstEodBoundaryMs(nowMs: number, eodIst: string = DEFAULT_EOD_TIME_IST): number {
  const safe = parseEodTimeIst(eodIst);
  const [hh, mm] = safe.split(":").map((part) => parseInt(part, 10));
  const istNow = new Date(nowMs + IST_OFFSET_MS);
  return Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate(), hh, mm) - IST_OFFSET_MS;
}

export function isHoldingTimeLimitModeEnabled(env: any): boolean {
  const mode = String(env?.HOLDING_TIME_LIMIT_MODE ?? "off").trim().toLowerCase();
  return mode === "warn" || mode === "close" || mode === "enforce";
}

export interface EodEntryBlock {
  blocked: boolean;
  scope: "AFTER_EOD" | "MAX_HOLD_PAST_EOD" | null;
  maxHoldMs: number | null;
  eodBoundaryMs: number;
}

export function getEodEntryBlock(env: any, strategyId: unknown, nowMs: number): EodEntryBlock {
  const eodBoundaryMs = getIstEodBoundaryMs(nowMs, getEodTimeIst(env));
  const maxHoldMs = getStrategyMaxHoldMs(strategyId);
  if (!isHoldingTimeLimitModeEnabled(env)) return { blocked: false, scope: null, maxHoldMs, eodBoundaryMs };
  if (nowMs >= eodBoundaryMs) return { blocked: true, scope: "AFTER_EOD", maxHoldMs, eodBoundaryMs };
  if (maxHoldMs !== null && nowMs + maxHoldMs > eodBoundaryMs) {
    return { blocked: true, scope: "MAX_HOLD_PAST_EOD", maxHoldMs, eodBoundaryMs };
  }
  return { blocked: false, scope: null, maxHoldMs, eodBoundaryMs };
}

export type CloseReason = "STOP_LOSS" | "TAKE_PROFIT" | "MANUAL";

function classifyFillReason(fill: any, position: any): CloseReason {
  const stopOrderType = String(fill?.stopOrderType ?? "").trim().toUpperCase();
  if (stopOrderType) {
    if (stopOrderType.includes("TAKE")) return "TAKE_PROFIT";
    if (stopOrderType.includes("STOP")) return "STOP_LOSS";
  }
  const execType = String(fill?.execType ?? "").trim().toUpperCase();
  if (execType) {
    if (execType.includes("TAKE")) return "TAKE_PROFIT";
    if (execType.includes("STOP")) return "STOP_LOSS";
  }
  const orderId = String(fill?.orderId ?? "").trim();
  if (orderId) {
    if (position?.sl_exchange_order_id && orderId === String(position.sl_exchange_order_id)) return "STOP_LOSS";
    if (position?.tp_exchange_order_id && orderId === String(position.tp_exchange_order_id)) return "TAKE_PROFIT";
  }
  return "MANUAL";
}

export function deriveCloseReason(fills: any[], position: any): CloseReason {
  const totals = new Map<CloseReason, number>();
  for (const fill of fills || []) {
    const reason = classifyFillReason(fill, position);
    const qty = Number(fill?.qty ?? fill?.closedSize ?? fill?.closedQty ?? 0) || 0;
    totals.set(reason, (totals.get(reason) ?? 0) + qty);
  }
  let best: CloseReason = "MANUAL";
  let bestQty = -1;
  for (const [reason, qty] of totals.entries()) {
    if (qty > bestQty) {
      bestQty = qty;
      best = reason;
    }
  }
  return best;
}

export async function markHoldingPositionClosed(
  db: any,
  args: {
    positionId: string;
    closeReason: CloseReason;
    realizedPnl: number | null;
    filledCount: number;
    closedAtIso: string;
  }
): Promise<boolean> {
  const row = await db
    .prepare(`SELECT strategy_id, entry_timeframe, opened_at FROM position_holding_state WHERE position_id = ?`)
    .bind(args.positionId)
    .first();
  const upd = await db
    .prepare(
      `UPDATE position_holding_state
       SET status = 'CLOSED', closed_at = ?, exit_intent_reason = ?,
           realized_pnl = COALESCE(?, realized_pnl), remaining_qty = 0, stale = 0, last_checked_at = ?
       WHERE position_id = ? AND status != 'CLOSED'`
    )
    .bind(args.closedAtIso, args.closeReason, args.realizedPnl, args.closedAtIso, args.positionId)
    .run();
  if ((upd?.meta?.changes ?? 0) !== 1) return false;
  const openedMs = parseTimeToMs(row?.opened_at);
  const closeMs = parseTimeToMs(args.closedAtIso);
  if (openedMs !== null && closeMs !== null) {
    const repo = new D1PositionHoldingRepository(db);
    await repo.recordStats({
      positionId: args.positionId,
      strategyId: String(row?.strategy_id ?? "unknown"),
      entryTimeframe: row?.entry_timeframe ?? null,
      holdingDurationMs: Math.max(0, closeMs - openedMs),
      exitReason: args.closeReason,
      realizedPnl: args.realizedPnl ?? 0,
      fees: 0,
      feesUnknown: true,
      partialFillCount: Math.max(0, args.filledCount - 1),
      entryTs: openedMs,
      exitTs: closeMs,
    });
  }
  return true;
}

export async function evaluateHoldingTimeLimits(args: {
  env: any;
  deps: any;
  activePositions: any[];
  nowMs?: number;
}): Promise<void> {
  if (!isHoldingTimeLimitModeEnabled(args.env)) return;
  const mode = String(args.env?.HOLDING_TIME_LIMIT_MODE ?? "warn").trim().toLowerCase();
  const enforce = mode === "close" || mode === "enforce";
  const nowMs = args.nowMs ?? Date.now();
  const eodBoundaryMs = getIstEodBoundaryMs(nowMs, getEodTimeIst(args.env));
  const eodReached = nowMs >= eodBoundaryMs;
  
  for (const pos of args.activePositions || []) {
    if (!pos?.id) continue;
    const openedMs = parseTimeToMs(pos.enteredAt ?? pos.openedAt ?? pos.entry_at ?? pos.entryAt);
    const base = {
      positionId: String(pos.id),
      symbol: pos.symbol ?? null,
      side: normalizeSide(pos.side),
      strategyId: normalizeHoldingStrategyId(pos.strategy),
      timeframe: pos.timeframe ?? pos.entryTimeframe ?? null,
      nowMs,
    };
    const maxHoldMs = getStrategyMaxHoldMs(pos.strategy);
    
    // Check max hold time limit
    if (openedMs !== null && maxHoldMs !== null && nowMs - openedMs > maxHoldMs) {
      await emitTimeLimitReached(args.deps, {
        ...base,
        heldMinutes: Math.round((nowMs - openedMs) / 60_000),
        maxHoldMinutes: Math.round(maxHoldMs / 60_000),
      });
      
      // Enforce: request position close at market
      if (enforce && args.deps?.closePosition) {
        await args.deps.closePosition({
          positionId: String(pos.id),
          reason: "TIME_LIMIT",
          symbol: pos.symbol,
          side: normalizeSide(pos.side),
        });
      }
    }
    
    // Check EOD limit
    if (eodReached) {
      await emitEodLimitReached(args.deps, {
        ...base,
        heldMinutes: openedMs !== null ? Math.round((nowMs - openedMs) / 60_000) : null,
        eodTimeIst: getEodTimeIst(args.env),
      });
      
      // Enforce: request position close at market
      if (enforce && args.deps?.closePosition) {
        await args.deps.closePosition({
          positionId: String(pos.id),
          reason: "EOD",
          symbol: pos.symbol,
          side: normalizeSide(pos.side),
        });
      }
    }
  }
}
