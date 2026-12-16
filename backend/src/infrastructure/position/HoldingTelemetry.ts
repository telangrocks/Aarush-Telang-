export type HoldingTelemetrySeverity = "INFO" | "WARNING" | "ERROR";

export interface HoldingTelemetryEmitInput {
  eventType: string;
  severity: HoldingTelemetrySeverity;
  status: "PASS" | "WARN" | "FAIL";
  symbol?: string;
  message: string;
  outputSummary: Record<string, unknown>;
}

export interface HoldingTelemetryDeps {
    emit(input: HoldingTelemetryEmitInput): void | Promise<void>;
    getLastEmittedAt(key: string): Promise<number | null>;
    putEmittedAt(key: string, ts: number): Promise<void>;
    closePosition?(params: { positionId: string; reason: string; symbol: string; side: 'long' | 'short' }): Promise<void>;
  }

export const HOLDING_TELEMETRY_THROTTLE_MS = 60_000;

function toNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const candidate: any = value as any;
  const raw = typeof candidate?.toNumber === "function" ? candidate.toNumber() : candidate;
  const parsed = typeof raw === "string" ? parseFloat(raw) : Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function positiveNumberOrNull(...values: unknown[]): number | null {
  let firstFinite: number | null = null;
  for (const value of values) {
    const parsed = toNumberOrNull(value);
    if (parsed === null) continue;
    if (firstFinite === null) firstFinite = parsed;
    if (parsed > 0) return parsed;
  }
  return firstFinite;
}

export function normalizeSide(side: unknown): string {
  const normalized = String(side ?? "").trim().toUpperCase();
  if (normalized === "BUY" || normalized === "LONG") return "long";
  if (normalized === "SELL" || normalized === "SHORT") return "short";
  return normalized.toLowerCase();
}

function matchKey(symbol: unknown, side: unknown): string {
  return `${String(symbol ?? "")}|${normalizeSide(side)}`;
}

async function shouldEmit(deps: HoldingTelemetryDeps, key: string, nowMs: number): Promise<boolean> {
  const last = await deps.getLastEmittedAt(key);
  if (typeof last === "number" && nowMs - last < HOLDING_TELEMETRY_THROTTLE_MS) return false;
  await deps.putEmittedAt(key, nowMs);
  return true;
}

export async function emitHoldingTelemetry(input: {
  deps: HoldingTelemetryDeps;
  activePositions: any[];
  bybitPositions: any[];
  paginationComplete: boolean;
  nowMs?: number;
  forceTick?: boolean;
}): Promise<void> {
  const { deps, paginationComplete } = input;
  const nowMs = input.nowMs ?? Date.now();
  const activePositions = Array.isArray(input.activePositions) ? input.activePositions : [];
  const bybitByKey = new Map<string, any>();
  for (const bp of Array.isArray(input.bybitPositions) ? input.bybitPositions : []) {
    if (!bp?.symbol) continue;
    bybitByKey.set(matchKey(bp.symbol, bp.side), bp);
  }

  let missingSlTpCount = 0;
  let unmatchedCount = 0;
  let exchangeConfirmedCount = 0;

  const distinctById = new Map<string, any>();
  let entriesWithId = 0;
  for (const pos of activePositions) {
    if (!pos?.id) continue;
    entriesWithId += 1;
    distinctById.set(String(pos.id), pos);
  }
  const distinctPositions = [...distinctById.values()];
  const duplicateEntries = entriesWithId - distinctPositions.length;

  for (const pos of distinctPositions) {
    const symbol = String(pos.symbol ?? "");
    const side = normalizeSide(pos.side);
    const exchangePos = bybitByKey.get(matchKey(symbol, pos.side));
    if (!exchangePos) unmatchedCount += 1;
    else exchangeConfirmedCount += 1;

    const exchangeStopLoss = exchangePos ? toNumberOrNull(exchangePos.stopLoss ?? exchangePos.stop_loss) : null;
    const exchangeTakeProfit = exchangePos ? toNumberOrNull(exchangePos.takeProfit ?? exchangePos.take_profit) : null;
    const missingStopLoss = !!exchangePos && !(exchangeStopLoss !== null && exchangeStopLoss > 0);
    const missingTakeProfit = !!exchangePos && !(exchangeTakeProfit !== null && exchangeTakeProfit > 0);
    const missingProtection = missingStopLoss || missingTakeProfit;
    if (missingProtection) missingSlTpCount += 1;

    const qty = toNumberOrNull(pos.remainingQty ?? pos.quantity) ?? toNumberOrNull(pos.filledQty);
    const entryPrice = positiveNumberOrNull(
      pos.entryPrice,
      pos.avgEntryPrice,
      pos.averageFillPrice,
      pos.price,
      exchangePos?.entryPrice,
      exchangePos?.avgPrice,
    );

    if (await shouldEmit(deps, `holding:observed:${pos.id}`, nowMs)) {
      await deps.emit({
        eventType: "HOLDING_OBSERVED",
        severity: "INFO",
        status: "PASS",
        symbol,
        message: "Position holding observed",
        outputSummary: {
          positionId: String(pos.id),
          symbol,
          side,
          quantity: qty,
          entryPrice,
          exchangeStopLoss,
          exchangeTakeProfit,
          exchangeMatched: !!exchangePos,
          snapshotComplete: paginationComplete,
        },
      });
    }

    if (paginationComplete && missingProtection) {
      if (await shouldEmit(deps, `holding:missing:${pos.id}`, nowMs)) {
        await deps.emit({
          eventType: "PROTECTION_MISSING",
          severity: "ERROR",
          status: "FAIL",
          symbol,
          message: "Open position has no SL or TP on the exchange",
          outputSummary: {
            positionId: String(pos.id),
            symbol,
            side,
            missingStopLoss,
            missingTakeProfit,
            exchangeStopLoss,
            exchangeTakeProfit,
          },
        });
      }
    }
  }

  const tickAllowed = input.forceTick ? (await deps.putEmittedAt("holding:tick", nowMs), true) : await shouldEmit(deps, "holding:tick", nowMs);
  if (tickAllowed) {
    await deps.emit({
      eventType: "POSITION_MONITOR_TICK",
      severity: "INFO",
      status: missingSlTpCount > 0 ? "WARN" : "PASS",
      message: "Position monitor tick",
      outputSummary: {
        openCount: distinctPositions.length,
        duplicateEntries,
        exchangeConfirmedCount,
        missingSlTpCount,
        unmatchedCount,
        snapshotComplete: paginationComplete,
      },
    });
  }
}

export async function emitHoldingError(deps: HoldingTelemetryDeps, error: unknown, nowMs?: number): Promise<void> {
  const ts = nowMs ?? Date.now();
  if (!(await shouldEmit(deps, "holding:error", ts))) return;
  const message = error instanceof Error ? error.message : String(error ?? "unknown error");
  await deps.emit({
    eventType: "HOLDING_ERROR",
    severity: "ERROR",
    status: "FAIL",
    message: "Holding pipeline failure (non-fatal)",
    outputSummary: { error: message.slice(0, 500) },
  });
}

export interface TimeLimitEventFields {
  positionId: string;
  symbol: string | null;
  side: string;
  strategyId: string;
  timeframe: string | null;
  heldMinutes: number | null;
  nowMs: number;
}

export async function emitTimeLimitReached(
  deps: HoldingTelemetryDeps,
  fields: TimeLimitEventFields & { maxHoldMinutes: number }
): Promise<void> {
  if (!(await shouldEmit(deps, `holding:timelimit:${fields.positionId}`, fields.nowMs))) return;
  await deps.emit({
    eventType: "TIME_LIMIT_REACHED",
    severity: "WARNING",
    status: "WARN",
    symbol: fields.symbol ?? undefined,
    message: "Position held beyond its max hold time (warn-only)",
    outputSummary: {
      positionId: fields.positionId,
      symbol: fields.symbol,
      side: fields.side,
      strategyId: fields.strategyId,
      timeframe: fields.timeframe,
      heldMinutes: fields.heldMinutes,
      maxHoldMinutes: fields.maxHoldMinutes,
    },
  });
}

export async function emitEodLimitReached(
  deps: HoldingTelemetryDeps,
  fields: TimeLimitEventFields & { eodTimeIst: string }
): Promise<void> {
  if (!(await shouldEmit(deps, `holding:eod:${fields.positionId}`, fields.nowMs))) return;
  await deps.emit({
    eventType: "EOD_LIMIT_REACHED",
    severity: "WARNING",
    status: "WARN",
    symbol: fields.symbol ?? undefined,
    message: "End-of-day time reached with position still open (warn-only)",
    outputSummary: {
      positionId: fields.positionId,
      symbol: fields.symbol,
      side: fields.side,
      strategyId: fields.strategyId,
      timeframe: fields.timeframe,
      heldMinutes: fields.heldMinutes,
      eodTimeIst: fields.eodTimeIst,
    },
  });
}
