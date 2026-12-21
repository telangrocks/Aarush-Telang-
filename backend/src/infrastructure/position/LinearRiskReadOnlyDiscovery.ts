export const LINEAR_OBSERVATION_SCANNER = 'linear-risk-observation-scanner:v1';
const SCAN_STATE = 'linear-risk-observation-scan:v1';
const BATCH_SIZE = 32;
const CONCURRENCY = 4;
const LEASE_MS = 120_000;

export interface LinearObservationEnvironment {
  DB: D1Database;
  TRADING_BOTS: DurableObjectNamespace;
  RISK_ACCOUNT_COORDINATOR: DurableObjectNamespace;
  ADAPTIVE_LINEAR_RISK_SETTINGS?: string;
}
interface ScanState { cursor: string; lease?: string; leaseUntil?: number }

/** A separate coordinator instance serializes bounded discovery sweeps across users. */
export async function scanLinearRiskObservations(
  env: LinearObservationEnvironment, storage: DurableObjectStorage, now = Date.now, newId: () => string = () => crypto.randomUUID(),
): Promise<{ visited: number; failed: number; busy: boolean }> {
  if (!env.ADAPTIVE_LINEAR_RISK_SETTINGS) return { visited: 0, failed: 0, busy: false };
  const token = newId();
  const claim = await storage.transaction(async tx => {
    const state = await tx.get<ScanState>(SCAN_STATE) ?? { cursor: '' };
    if (state.lease && (state.leaseUntil ?? 0) > now()) return null;
    await tx.put(SCAN_STATE, { ...state, lease: token, leaseUntil: now() + LEASE_MS });
    return state.cursor;
  });
  if (claim === null) return { visited: 0, failed: 0, busy: true };
  let cursor = claim;
  let visited = 0, failed = 0, completed = false;
  try {
    const result = await env.DB.prepare(
      "SELECT id FROM users WHERE lower(trim(exchange_name)) = 'bybit' AND upper(trim(exchange_connection_status)) = 'CONNECTED' AND id > ? ORDER BY id LIMIT ?"
    ).bind(cursor, BATCH_SIZE).all<{ id: string }>();
    if (!Array.isArray(result.results)) throw new Error('Incomplete user discovery');
    const users = result.results;
    let index = 0;
    const worker = async () => {
      while (index < users.length) {
        const user = users[index++];
        visited++;
        try {
          if (typeof user.id !== 'string' || !user.id) throw new Error('Invalid user');
          const bot = env.TRADING_BOTS.get(env.TRADING_BOTS.idFromName(user.id));
          const response = await bot.fetch('https://trading-bot.internal/internal/linear-risk-observe', {
            method: 'POST', body: JSON.stringify({ userId: user.id }), signal: AbortSignal.timeout(10_000),
          });
          if (!response.ok) throw new Error('Observation unavailable');
        } catch { failed++; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, users.length) }, worker));
    cursor = users.length === BATCH_SIZE ? users[users.length - 1].id : '';
    completed = true;
    return { visited, failed, busy: false };
  } finally {
    await storage.transaction(async tx => {
      const state = await tx.get<ScanState>(SCAN_STATE);
      if (state?.lease === token) await tx.put(SCAN_STATE, { cursor: completed ? cursor : claim });
    });
  }
}
