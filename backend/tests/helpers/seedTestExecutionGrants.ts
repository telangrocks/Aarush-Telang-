/**
 * Test-only fixture helper for legacy unit/integration suites that seed synthetic
 * `alerts` directly into a mock Durable Object storage Map (bypassing `TradingBot.alarm()`).
 *
 * Production code strictly requires a server-minted Boundary B `TradeExecutionAuthorization`
 * (`executionAuth:${alert.id}`) with zero fallback. This helper automatically seeds a matching
 * `ACTIVE` grant when a test manually sets `alerts` + `activeSessionAuthorization` without
 * overwriting any existing grant state (`CONSUMED` / `REVOKED`) written by `TradingBot`.
 */
export function attachAutoExecutionGrantSeeding(storage: Map<string, any>): Map<string, any> {
  const originalSet = storage.set.bind(storage);

  const syncMissingGrants = () => {
    const auth = storage.get('activeSessionAuthorization');
    const alerts = storage.get('alerts');
    if (!auth || !Array.isArray(alerts)) return;

    for (const alert of alerts) {
      if (!alert || typeof alert.id !== 'string' || !alert.id) continue;
      const grantKey = `executionAuth:${alert.id}`;
      const existing = storage.get(grantKey);
      if (existing && (!String(existing.grantId || '').startsWith('test-grant-') || existing.status !== 'ACTIVE')) {
        continue;
      }
      if (alert.isExecutable === false) continue;
      const qty = typeof alert.quantity === 'number' && Number.isFinite(alert.quantity) && alert.quantity > 0
        ? alert.quantity
        : null;
      if (qty === null) continue;

      originalSet(grantKey, {
        grantId: `test-grant-${alert.id}`,
        alertId: alert.id,
        userId: auth.userId || storage.get('userId') || 'test-user',
        alarmGeneration: typeof alert.generation === 'number' ? alert.generation : (auth.alarmGeneration ?? 1),
        approvalGeneration: typeof alert.approvalGeneration === 'number' ? alert.approvalGeneration : (auth.approvalGeneration ?? 1),
        symbol: String(alert.symbol || 'BTCUSDT').replace(/[\/_-]/g, '').toUpperCase(),
        side: String(alert.side || 'BUY').toUpperCase() === 'SELL' ? 'SELL' : 'BUY',
        budgetUsdt: auth.budgetUsdt,
        approvedQuantity: qty,
        signalPrice: Number(alert.signalPrice ?? alert.entryPrice ?? 0),
        stopLoss: Number(alert.stopLoss ?? 0),
        takeProfit: Number(alert.takeProfit ?? 0),
        exchangeName: auth.exchangeName || 'bybit',
        environment: auth.environment || 'demo',
        accountFingerprint: auth.accountFingerprint || '',
        issuedAt: Date.now(),
        expiresAt: null,
        status: 'ACTIVE',
        consumedAt: null,
        revokedAt: null,
        revocationReason: null,
      });
    }
  };

  storage.set = ((key: string, value: any) => {
    const res = originalSet(key, value);
    if (key === 'alerts' || key === 'activeSessionAuthorization') {
      syncMissingGrants();
    }
    return res;
  }) as typeof storage.set;

  return storage;
}
