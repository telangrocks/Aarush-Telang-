import { D1PositionHoldingRepository } from "./PositionHoldingRepository";
import { reconcileHoldingPositions } from "./PositionReconciliationService";

export async function recoverHoldingState(env: any, adapter?: any, activePositions: any[] = []): Promise<void> {
  if (env?.ENABLE_HOLDING_MANAGER !== "true") return;
  const repo = new D1PositionHoldingRepository(env.DB);
  // Mark persisted rows stale until reconciliation confirms
  try {
    const rows = await repo.listOpen();
    for (const r of rows) await repo.markStale(r.id, true);
  } catch (e) {
    console.warn("[HoldingRecovery] listOpen failed (non-fatal):", e);
  }

  // Fetch complete Bybit snapshot
  let bybitPositions: any[] = [];
  let paginationComplete = false;
  if (adapter && typeof adapter.fetchPositions === "function") {
    try {
      bybitPositions = await adapter.fetchPositions("linear");
      paginationComplete = true;
    } catch (e) {
      console.warn("[HoldingRecovery] fetchPositions failed (non-fatal):", e);
      paginationComplete = false;
    }
  }
  if (paginationComplete) {
    try {
      await reconcileHoldingPositions({ env, activePositions, bybitPositions, paginationComplete });
    } catch (e) {
      console.warn("[HoldingRecovery] reconcile failed (non-fatal):", e);
    }
  }
}
