import { D1PositionHoldingRepository } from "./PositionHoldingRepository";

export interface ReconcileInput {
  env: any;
  activePositions: any[];
  bybitPositions: any[]; // complete snapshot; must not be partial
  paginationComplete: boolean;
}

export function normalizeSideKey(side: unknown): string {
  const normalized = String(side ?? "").trim().toUpperCase();
  if (normalized === "BUY" || normalized === "LONG") return "long";
  if (normalized === "SELL" || normalized === "SHORT") return "short";
  return normalized.toLowerCase();
}

function holdingMatchKey(category: unknown, symbol: unknown, side: unknown, positionIdx: unknown): string {
  const idx = positionIdx === undefined || positionIdx === null || positionIdx === "" || Number(positionIdx) === 0 ? "" : String(positionIdx);
  return `${category || "linear"}|${symbol}|${normalizeSideKey(side)}|${idx}`;
}

export async function reconcileHoldingPositions(input: ReconcileInput): Promise<void> {
  const { env, activePositions, bybitPositions, paginationComplete } = input;
  if (env?.ENABLE_HOLDING_MANAGER !== "true") return;
  if (!paginationComplete) {
    console.warn("[HoldingRecon] incomplete pagination; skipping cycle");
    return;
  }
  const repo = new D1PositionHoldingRepository(env.DB);

  // Group internal by composite key
  const groups = new Map<string, any[]>();
  for (const p of activePositions || []) {
    const key = holdingMatchKey(p.category, p.symbol, p.side, p.positionIdx);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(p);
  }

  for (const [key, members] of groups) {
    const candidates = (bybitPositions || []).filter(
      (b) => holdingMatchKey(b.category, b.symbol, b.side, b.positionIdx) === key,
    );
    if (candidates.length !== 1) {
      for (const m of members) {
        await repo.upsertState({
          id: String(m.id),
          strategyId: String(m.strategy || "unknown"),
          entryTimeframe: m.timeframe ?? m.entryTimeframe ?? null,
          openedAt: typeof m.enteredAt === "number" && Number.isFinite(m.enteredAt) ? m.enteredAt : typeof m.enteredAt === "string" && m.enteredAt.trim() !== "" && !Number.isNaN(Date.parse(m.enteredAt)) ? Date.parse(m.enteredAt) : typeof m.openedAt === "number" && Number.isFinite(m.openedAt) ? m.openedAt : typeof m.openedAt === "string" && m.openedAt.trim() !== "" && !Number.isNaN(Date.parse(m.openedAt)) ? Date.parse(m.openedAt) : null,
          filledQty: Number(m.quantity || 0),
          remainingQty: Number(m.remainingQty ?? m.quantity ?? 0),
          status: "RECONCILING",
          exitPriority: null,
          exitReason: null,
          exitIntentId: null,
          clientOrderId: null,
          stale: true,
          symbol: m.symbol ?? null,
          side: m.side ?? null,
          category: m.category ?? null,
          positionIdx: m.positionIdx ?? null,
        });
      }
      console.warn(`[HoldingRecon] ambiguous/missing match for ${key} (${candidates.length} candidates)`);
      continue;
    }
    const bybit = candidates[0];
    const totalInternal = members.reduce((s, m) => s + Number(m.remainingQty ?? m.quantity ?? 0), 0);
    const exchangeQty = Number(bybit.size?.toNumber ? bybit.size.toNumber() : bybit.size || 0);
    if (totalInternal <= 0 || exchangeQty <= 0) {
      for (const m of members) {
        await repo.markStale(String(m.id), true);
      }
      continue;
    }
    const ratio = Math.min(1, exchangeQty / totalInternal);
    for (const m of members) {
      const allocated = Number(m.remainingQty ?? m.quantity ?? 0) * ratio;
      await repo.upsertState({
        id: String(m.id),
        strategyId: String(m.strategy || "unknown"),
        entryTimeframe: m.entryTimeframe ?? null,
        openedAt: typeof m.openedAt === "number" ? m.openedAt : null,
        filledQty: Number(m.quantity || 0),
        remainingQty: allocated,
        status: "HOLDING",
        exitPriority: null,
        exitReason: null,
        exitIntentId: null,
        clientOrderId: null,
        stale: ratio < 1,
        symbol: m.symbol ?? null,
        side: m.side ?? null,
        category: m.category ?? null,
        positionIdx: m.positionIdx ?? null,
      });
    }
    if (ratio < 1) {
      console.warn(`[HoldingRecon] partial closure detected for ${key} ratio=${ratio}`);
    }
  }

  // Orphan detection
  for (const b of bybitPositions || []) {
    const key = holdingMatchKey(b.category, b.symbol, b.side, b.positionIdx);
    const hasInternal = [...groups.keys()].includes(key);
    if (!hasInternal) {
      await repo.insertOrphan(String(b.symbol) + "|" + String(b.side), "unknown");
      console.warn(`[HoldingRecon] orphan detected ${key}`);
    }
  }
}
