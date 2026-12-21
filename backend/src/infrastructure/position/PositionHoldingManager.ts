/**
 * PositionHoldingManager — centralized, feature-flagged position holding
 * coordination. Policies are DISABLED by default (ENABLE_HOLDING_MANAGER=false).
 *
 * This module does NOT alter strategy evaluation, SL/TP, sizing, leverage or
 * order execution. It only observes positions and may request exits through the
 * existing order-closure pipeline, subject to an atomic position-level claim.
 */

export type PositionStatus =
  | "OPEN"
  | "HOLDING"
  | "EXIT_REQUESTED"
  | "CLOSING"
  | "CLOSED"
  | "PARTIALLY_CLOSED"
  | "EXIT_FAILED"
  | "STALE"
  | "RECONCILING"

export type ExitReason =
  | "EMERGENCY"
  | "STOP_LOSS"
  | "TAKE_PROFIT"
  | "TRAILING_STOP"
  | "SIGNAL_REVERSAL"
  | "SESSION_CLOSE"
  | "TIME_HOLD";

export const EXIT_PRIORITY: Record<ExitReason, number> = {
  EMERGENCY: 1,
  STOP_LOSS: 2,
  TAKE_PROFIT: 2,
  TRAILING_STOP: 3,
  SIGNAL_REVERSAL: 4,
  SESSION_CLOSE: 5,
  TIME_HOLD: 6,
};

export interface HoldingPolicy {
  minHoldMs: number | null;
  maxHoldMs: number | null;
  sessionAware: boolean;
  exitOnSignalReversal: boolean;
}

export interface PositionRecord {
  id: string;
  strategyId: string;
  entryTimeframe: string | null;
  openedAt: number | null;
  filledQty: number;
  remainingQty: number;
  status: PositionStatus;
  exitPriority: number | null;
  exitReason: ExitReason | null;
  exitIntentId: string | null;
  clientOrderId: string | null;
  stale: boolean;
  symbol?: string | null;
  side?: string | null;
  category?: string | null;
  positionIdx?: number | null;
  compositeIdentity?: string | null;
}

export function buildCompositeIdentity(input: {
  category?: string | null;
  symbol?: string | null;
  side?: string | null;
  positionIdx?: number | null;
}): string {
  return `${input.category || "linear"}|${input.symbol}|${input.side}|${input.positionIdx ?? ""}`;
}

export interface ExitClaimResult {
  claimed: boolean;
  escalated: boolean;
  reason: string | null;
}

/**
 * Atomic claim gate. In production this maps to:
 *   UPDATE positions SET status='EXIT_REQUESTED', exit_priority=?, exit_intent_id=?
 *   WHERE id=? AND (status='OPEN' OR status='HOLDING' OR status='PARTIALLY_CLOSED')
 *     AND (exit_priority IS NULL OR exit_priority > ?)
 * Returns claimed=true if this call won the claim or escalated.
 */
export function claimExit(
  position: PositionRecord,
  reason: ExitReason,
  nowMs: number,
): ExitClaimResult {
  const newPriority = EXIT_PRIORITY[reason];
  const currentPriority = position.exitPriority;

  // Emergency/risk-reducing exits always allowed to escalate.
  const isEmergency = reason === "EMERGENCY";

  if (position.status === "CLOSED" || position.status === "CLOSING") {
    return { claimed: false, escalated: false, reason: "already_closed" };
  }

  if (position.exitPriority === null) {
    return { claimed: true, escalated: false, reason: null };
  }

  if (newPriority < (currentPriority as number)) {
    // Higher priority (lower number) escalates.
    return { claimed: true, escalated: true, reason: null };
  }

  if (newPriority === currentPriority && reason !== position.exitReason) {
    // Same priority tier, different reason: allow if emergency.
    if (isEmergency) return { claimed: true, escalated: true, reason: null };
    return { claimed: false, escalated: false, reason: "same_priority" };
  }

  return { claimed: false, escalated: false, reason: "lower_priority" };
}

export function isMinHoldSatisfied(position: PositionRecord, policy: HoldingPolicy, nowMs: number): boolean {
  if (position.openedAt === null) return true;
  if (policy.minHoldMs === null) return true;
  return nowMs - position.openedAt >= policy.minHoldMs;
}

export function isMaxHoldExceeded(position: PositionRecord, policy: HoldingPolicy, nowMs: number): boolean {
  if (position.openedAt === null) return false;
  if (policy.maxHoldMs === null) return false;
  return nowMs - position.openedAt >= policy.maxHoldMs;
}

export function buildExitIntentId(positionId: string, reason: ExitReason): string {
  // Stable, deterministic-ish idempotency key (UUID v5-like via simple hash).
  return `exit-${positionId}-${reason}`;
}

export function buildClientOrderId(positionId: string, exitIntentId: string): string {
  return `EXIT-${positionId}-${exitIntentId}`;
}

export const DEFAULT_HOLDING_POLICY: HoldingPolicy = {
  minHoldMs: null,
  maxHoldMs: null,
  sessionAware: false,
  exitOnSignalReversal: false,
};

export function isEnabled(env: { ENABLE_HOLDING_MANAGER?: string } | undefined): boolean {
  return env?.ENABLE_HOLDING_MANAGER === "true";
}
