import { D1PositionHoldingRepository } from "./PositionHoldingRepository";
import { DEFAULT_HOLDING_POLICY } from "./PositionHoldingManager";

/**
 * Read-only observation hook. Does NOT place exit orders, modify positions,
 * or change trading behavior. Only persists holding observations when
 * ENABLE_HOLDING_MANAGER=true. All policies remain disabled.
 */
export async function observeHoldingPositions(env: any, activePositions: any[]): Promise<void> {
  if (!env?.ENABLE_HOLDING_MANAGER || env.ENABLE_HOLDING_MANAGER !== "true") return;
  const repo = new D1PositionHoldingRepository(env.DB);
  for (const pos of activePositions || []) {
    if (!pos || !pos.id) continue;
    const openedRaw = (pos as any).enteredAt ?? (pos as any).openedAt ?? (pos as any).entry_at ?? (pos as any).entryAt;
    const openedAt =
      typeof openedRaw === "number" && Number.isFinite(openedRaw)
        ? openedRaw
        : typeof openedRaw === "string" && openedRaw.trim() !== "" && !Number.isNaN(Date.parse(openedRaw))
          ? Date.parse(openedRaw)
          : null;
    await repo.upsertState({
      id: String(pos.id),
      strategyId: String(pos.strategy || "unknown"),
      entryTimeframe: (pos as any).timeframe ?? (pos as any).entryTimeframe ?? null,
      openedAt: openedAt as any,
      filledQty: Number(pos.quantity || 0),
      remainingQty: Number(pos.remainingQty ?? pos.quantity ?? 0),
      status: "HOLDING",
      exitPriority: null,
      exitReason: null,
      exitIntentId: null,
      clientOrderId: null,
      stale: false,
      symbol: pos.symbol ?? null,
      side: pos.side ?? null,
      category: pos.category ?? null,
      positionIdx: pos.positionIdx ?? null,
    });
  }
}