import type { RiskSide } from '../../engine/regime/AdaptiveRiskMath';
import type { Timeframe } from '../../engine/market-data/Timeframe';

export interface RiskGeneration {
  readonly key: string;
  readonly generation: string;
  readonly account: string;
  readonly symbol: string;
  readonly positionIdx: 0 | 1 | 2;
  readonly side: RiskSide;
  readonly timeframe: Timeframe;
  readonly strategyId: string;
  readonly openingOrderId: string;
  readonly openingClientOrderId?: string;
  readonly openingExecutionId: string;
  /** Exchange-assigned IDs of the confirmed paired protection orders. */
  readonly protectionOrderIds?: readonly string[];
  readonly approvedRiskUsdt: string;
  readonly approvedQuantity: string;
  readonly policyVersion: string;
}
export interface PendingProtection {
  readonly id: string;
  readonly stopLoss: string;
  readonly takeProfit: string;
  readonly createdAt: number;
  readonly phase: 'SUBMITTING' | 'AWAITING_READBACK' | 'UNCERTAIN';
}
export interface RiskGenerationState {
  readonly identity: RiskGeneration;
  readonly version: number;
  readonly confirmedStop: string;
  readonly confirmedTarget: string;
  readonly remainingQuantity: string;
  readonly entryPrice: string;
  readonly realizedLossUsdt: string;
  readonly reductionEvidence?: string;
  readonly dueAt: number;
  readonly status: 'MONITORING' | 'QUARANTINED' | 'CLOSED';
  readonly pending?: PendingProtection;
  readonly lastReason?: string;
}
export interface RiskStorageTransaction {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
}
export interface RiskStorage {
  transaction<T>(work: (tx: RiskStorageTransaction) => Promise<T>): Promise<T>;
  list<T>(options: { prefix: string; limit: number; startAfter?: string }): Promise<Map<string, T>>;
}

/** Adapter for the existing per-bot Durable Object storage. */
export function durableRiskStorage(storage: DurableObjectStorage): RiskStorage {
  return {
    transaction: work => storage.transaction(tx => work({
      get: key => tx.get(key),
      put: (key, value) => tx.put(key, value),
    })),
    list: options => storage.list(options),
  };
}

/** All changes use a transaction and compare the generation version. */
export class AdaptiveProtectionRepository {
  constructor(private readonly storage: RiskStorage) {}
  private storageKey(key: string): string { return 'adaptive-protection:v1:' + key; }
  async get(key: string): Promise<RiskGenerationState | undefined> {
    return this.storage.transaction(tx => tx.get<RiskGenerationState>(this.storageKey(key)));
  }
  async getScanCursor(): Promise<string | undefined> {
    return (await this.storage.transaction(tx => tx.get<string>('adaptive-risk-scan:v1:cursor'))) || undefined;
  }
  async setScanCursor(cursor: string | undefined): Promise<void> {
    await this.storage.transaction(tx => tx.put('adaptive-risk-scan:v1:cursor', cursor ?? ''));
  }
  async scanDue(now: number, cursor: string | undefined, pageSize: number):
    Promise<{ due: RiskGenerationState[]; nextCursor?: string }> {
    if (!Number.isSafeInteger(pageSize) || pageSize < 1) throw new Error('Invalid scan page size');
    const rows = await this.storage.list<RiskGenerationState>({
      prefix: 'adaptive-protection:v1:', limit: pageSize, startAfter: cursor,
    });
    const entries = [...rows.entries()];
    return {
      due: entries.map(([, s]) => s).filter(s => s.status !== 'CLOSED' && s.dueAt <= now)
        .sort((a, b) => a.dueAt - b.dueAt),
      nextCursor: entries.length === pageSize ? entries[entries.length - 1][0] : undefined,
    };
  }
  async create(state: RiskGenerationState): Promise<boolean> {
    return this.storage.transaction(async tx => {
      const key = this.storageKey(state.identity.key);
      const old = await tx.get<RiskGenerationState>(key);
      // A slot cannot be reused while an older generation is unresolved.
      if (old && (old.status !== 'CLOSED' || old.pending)) return false;
      if (old?.identity.generation === state.identity.generation) return false;
      await tx.put(key, state);
      return true;
    });
  }
  async update(key: string, generation: string, version: number,
    change: (state: RiskGenerationState) => RiskGenerationState): Promise<RiskGenerationState | null> {
    return this.storage.transaction(async tx => {
      const k = this.storageKey(key), old = await tx.get<RiskGenerationState>(k);
      if (!old || old.identity.generation !== generation || old.version !== version) return null;
      const next = change(old);
      // Only a confirmed paired readback can replace the pinned protection IDs.
      // The generation and its approved monetary envelope remain immutable.
      const identity = old.pending && !next.pending && next.lastReason === 'READBACK_CONFIRMED'
        ? { ...old.identity, protectionOrderIds: next.identity.protectionOrderIds } : old.identity;
      const saved = { ...next, identity, version: old.version + 1 };
      await tx.put(k, saved);
      return saved;
    });
  }
}
