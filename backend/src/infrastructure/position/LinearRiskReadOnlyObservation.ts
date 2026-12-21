import BigNumber from 'bignumber.js';

export interface ObservedLinearPosition {
  symbol: string;
  side: unknown;
  size: unknown;
  positionIdx?: number;
  stopLoss?: unknown;
  takeProfit?: unknown;
}
export interface LinearObservationReader {
  fetchPositions(category: string): Promise<readonly ObservedLinearPosition[]>;
  fetchLinearRiskProtectionTriggers(symbol: string, positionIdx: number, side: 'BUY' | 'SELL',
    stopLoss: string, takeProfit: string): Promise<unknown | null>;
}
export interface ObservationStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
}
type ProtectionStatus = 'PROTECTION_PRESENT' | 'PROTECTION_UNVERIFIED' | 'UNKNOWN';
interface ObservedSlot {
  symbol: string;
  positionIdx: number;
  side: 'BUY' | 'SELL';
  stopLoss: string;
  takeProfit: string;
  status: ProtectionStatus;
  checkedAt: number | null;
}
export interface LinearObservation {
  userId: string;
  account: string;
  watch: boolean;
  complete: boolean;
  observedAt: number;
  cursor: number;
  slots: ObservedSlot[];
}
export const LINEAR_OBSERVATION_KEY = 'linear-risk-readonly-observation:v1';
const CHECKS_PER_OPPORTUNITY = 2;
const positive = (value: unknown): string | null => {
  const n = new BigNumber(String(value ?? ''));
  return n.isFinite() && n.gt(0) ? n.toFixed() : null;
};

/** Observe exchange protection only. This never adopts a position or writes to Bybit. */
export async function observeLinearProtection(input: {
  storage: ObservationStorage; reader: LinearObservationReader; userId: string; account: string; now: () => number;
  isManaged?: (symbol: string, positionIdx: number) => Promise<boolean>;
}): Promise<LinearObservation> {
  const { storage, reader, userId, account, now } = input;
  const previous = await storage.get<LinearObservation>(LINEAR_OBSERVATION_KEY);
  const prior = previous?.account === account && previous.userId === userId ? previous : undefined;
  let positions: readonly ObservedLinearPosition[];
  try {
    positions = await reader.fetchPositions('linear');
    if (!Array.isArray(positions)) throw new Error('Incomplete position snapshot');
  } catch {
    const unknown: LinearObservation = { userId, account, watch: true, complete: false, observedAt: now(),
      cursor: prior?.cursor ?? 0, slots: prior?.slots ?? [] };
    await storage.put(LINEAR_OBSERVATION_KEY, unknown);
    return unknown;
  }
  let complete = true;
  const slots: ObservedSlot[] = [];
  const seen = new Set<string>();
  for (const p of positions) {
    const size = new BigNumber(String(p?.size ?? ''));
    const symbol = typeof p?.symbol === 'string' ? p.symbol.toUpperCase().replace('/', '') : '';
    const side = p?.side === 'long' || p?.side === 'Buy' ? 'BUY' :
      p?.side === 'short' || p?.side === 'Sell' ? 'SELL' : null;
    if (!size.isFinite() || size.lt(0) || !/^[A-Z0-9]+USDT$/.test(symbol) ||
        ![0, 1, 2].includes(p?.positionIdx as number)) { complete = false; continue; }
    if (size.isZero()) continue;
    const idx = p.positionIdx as number;
    const key = symbol + ':' + idx;
    if (!side || (idx === 1 && side !== 'BUY') || (idx === 2 && side !== 'SELL') || seen.has(key)) {
      complete = false; continue;
    }
    seen.add(key);
    // Registered generations have their own stricter reconciliation and write fencing.
    if (input.isManaged && await input.isManaged(symbol, idx)) continue;
    const stopLoss = positive(p.stopLoss) ?? '';
    const takeProfit = positive(p.takeProfit) ?? '';
    const old = prior?.slots.find(s => s.symbol === symbol && s.positionIdx === idx && s.side === side &&
      s.stopLoss === stopLoss && s.takeProfit === takeProfit);
    slots.push({ symbol, positionIdx: idx, side, stopLoss, takeProfit,
      status: old?.status ?? 'PROTECTION_UNVERIFIED', checkedAt: old?.checkedAt ?? null });
  }
  slots.sort((a, b) => a.symbol.localeCompare(b.symbol) || a.positionIdx - b.positionIdx);
  const start = slots.length ? (prior?.cursor ?? 0) % slots.length : 0;
  const checks = Math.min(CHECKS_PER_OPPORTUNITY, slots.length);
  for (let n = 0; n < checks; n++) {
    const slot = slots[(start + n) % slots.length];
    let verified = false;
    if (slot.stopLoss && slot.takeProfit) {
      try {
        verified = Boolean(await reader.fetchLinearRiskProtectionTriggers(slot.symbol, slot.positionIdx,
          slot.side, slot.stopLoss, slot.takeProfit));
      } catch { /* An unavailable exchange read cannot establish protection. */ }
    }
    slot.status = verified ? 'PROTECTION_PRESENT' : 'PROTECTION_UNVERIFIED';
    slot.checkedAt = now();
  }
  const result: LinearObservation = { userId, account, watch: !complete || slots.length > 0, complete,
    observedAt: now(), cursor: slots.length ? (start + checks) % slots.length : 0, slots };
  await storage.put(LINEAR_OBSERVATION_KEY, result);
  return result;
}
