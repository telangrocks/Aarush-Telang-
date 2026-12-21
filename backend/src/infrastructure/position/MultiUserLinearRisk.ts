import type { LinearRiskRuntimeConfig } from './LinearAdaptiveRiskRuntime';
import { LINEAR_OBSERVATION_SCANNER, scanLinearRiskObservations, type LinearObservationEnvironment } from './LinearRiskReadOnlyDiscovery';

export type BybitEnvironment = 'demo' | 'realnet';
export type PositionIndex = 0 | 1 | 2;

/** Bind new candidate approvals to linear when the shared Bybit policy is installed.
 * Explicit spot requests are rejected in that mode, never converted.
 */
export function selectRiskCandidateProduct(exchange: string, requested: string | undefined, managed: boolean):
  'spot' | 'linear' | null {
  if (exchange === 'bybit' && managed) return requested === undefined || requested === 'linear' ? 'linear' : null;
  if (requested === undefined || requested === 'spot') return 'spot';
  return requested === 'linear' && exchange === 'bybit' ? 'linear' : null;
}

/** Identity comes from an authenticated Bybit response, never from a credential hash. */
export interface BybitRiskAccount {
  readonly environment: BybitEnvironment;
  readonly accountId: string;
}

export interface RiskPositionSlot {
  readonly symbol: string;
  readonly positionIdx: PositionIndex;
}

export interface RiskAccountScope extends BybitRiskAccount {
  readonly userId: string;
  readonly product: 'linear';
}

/**
 * An exchange account may be connected to more than one application user.
 * A user-scoped credential fingerprint cannot detect that conflict.
 */
export function riskAccountScopeKey(account: BybitRiskAccount): string {
  return ['bybit', account.environment, 'linear', account.accountId].join(':');
}

/** Reject unsafe JSON numbers rather than silently rounding a Bybit UID. */
export function parseBybitRiskAccountId(value: unknown): string | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  }
  if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value)) return null;
  return value;
}

/**
 * Resolve the same position mode used by the dispatch gate. Empty, mixed,
 * duplicate or malformed exchange responses cannot authorize a slot.
 */
export function resolveLinearRiskSlot(
  symbol: string,
  side: 'BUY' | 'SELL',
  positions: readonly { symbol?: unknown; positionIdx?: unknown }[],
): RiskPositionSlot | null {
  const raw = symbol.toUpperCase().replace('/', '');
  if (!/^[A-Z0-9]+USDT$/.test(raw) || !Array.isArray(positions) || !positions.length) return null;
  const indexes = new Set<number>();
  for (const position of positions) {
    if (!position || typeof position.symbol !== 'string' ||
        position.symbol.toUpperCase().replace('/', '') !== raw ||
        typeof position.positionIdx !== 'number' || ![0, 1, 2].includes(position.positionIdx) ||
        indexes.has(position.positionIdx)) return null;
    indexes.add(position.positionIdx);
  }
  if (indexes.has(0) && indexes.size !== 1) return null;
  if (!indexes.has(0) && !(indexes.has(1) && indexes.has(2))) return null;
  return { symbol: raw, positionIdx: indexes.has(0) ? 0 : side === 'BUY' ? 1 : 2 };
}

/**
 * Account association is checked separately from per-generation execution
 * evidence. Neither can fence independent exchange writers.
 */
export interface RiskAccountAuthority {
  verifyAccount(scope: RiskAccountScope, slot: RiskPositionSlot): Promise<boolean>;
}

export interface ResolvedLinearRiskContext {
  readonly scope: RiskAccountScope;
  readonly slot: RiskPositionSlot;
  readonly settings: Omit<LinearRiskRuntimeConfig, 'environment'>;
}

/** Shared, versioned settings contain no account or symbol identifiers. */
export interface MultiUserLinearRiskSettings extends Omit<LinearRiskRuntimeConfig, 'environment'> {
  readonly approvalReference: string;
  /** Explicitly approved ownership model with a residual exchange-side race. */
  readonly ownershipModel: 'verified-generation-v1';
}

export function sharedSettingsOf(policy: Omit<MultiUserLinearRiskSettings, 'ownershipModel'> & {
  readonly ownershipModel?: 'verified-generation-v1';
}): MultiUserLinearRiskSettings {
  return { approvalReference: policy.approvalReference, ownershipModel: 'verified-generation-v1',
    data: policy.data, calculation: policy.calculation, monitor: policy.monitor,
    maxSnapshotAgeMs: policy.maxSnapshotAgeMs };
}

export function parseMultiUserLinearRiskSettings(raw: string | undefined): MultiUserLinearRiskSettings | null {
  if (!raw) return null;
  const p = JSON.parse(raw) as MultiUserLinearRiskSettings;
  const positive = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v > 0;
  const nonnegative = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  const count = (v: unknown) => positive(v) && Number.isSafeInteger(v);
  const d = p?.calculation?.decision, data = p?.data, monitor = p?.monitor;
  if (!p || typeof p.approvalReference !== 'string' || !p.approvalReference.trim() ||
      p.ownershipModel !== 'verified-generation-v1' || data?.product !== 'linear' ||
      !nonnegative(data.fallbackRoundTripFeeRate) || !nonnegative(data.slippageRate) ||
      (data.configuredMaxRisk !== null && !positive(data.configuredMaxRisk)) ||
      !nonnegative(data.cacheMs) || !count(data.maxMarkets) ||
      !positive(p.calculation?.maxQuoteAgeMs) || p.calculation.maxQuoteAgeMs > 15000 ||
      typeof d?.version !== 'string' || !d.version.trim() ||
      !count(d.pivotRadius) || !count(d.noiseHorizonBars) || !positive(d.noiseQuantile) || d.noiseQuantile > 1 ||
      !count(monitor?.pageSize) || !count(monitor?.maxPagesPerRun) ||
      (monitor?.concurrency !== undefined && !count(monitor.concurrency)) || !positive(p.maxSnapshotAgeMs)) {
    throw new Error('Invalid shared adaptive linear risk settings');
  }
  // Reject the former account-specific shape rather than accidentally broadening it.
  if ('userId' in p || 'accountFingerprint' in p || 'slots' in p || 'exclusiveBotAccounts' in p) {
    throw new Error('Shared risk settings must not contain account or symbol provisioning');
  }
  return p;
}

/** Serialize ownership across application users who connect the same Bybit UID. */
export class RiskAccountCoordinator {
  constructor(private readonly state: DurableObjectState, private readonly env?: LinearObservationEnvironment) {}
  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    const path = new URL(request.url).pathname;
    if (path === '/observe-scan') {
      if (!this.env?.RISK_ACCOUNT_COORDINATOR ||
          this.state.id.toString() !== this.env.RISK_ACCOUNT_COORDINATOR.idFromName(LINEAR_OBSERVATION_SCANNER).toString() ||
          !parseMultiUserLinearRiskSettings(this.env.ADAPTIVE_LINEAR_RISK_SETTINGS)) return new Response(null, { status: 403 });
      return Response.json(await scanLinearRiskObservations(this.env, this.state.storage));
    }
    const body = await request.json<{ userId?: string }>().catch(() => null);
    if (!body?.userId || typeof body.userId !== 'string' || !['/claim', '/verify'].includes(path)) {
      return new Response(null, { status: 400 });
    }
    const allowed = await this.state.storage.transaction(async tx => {
      const owner = await tx.get<string>('owner');
      if (owner) return owner === body.userId;
      if (path !== '/claim') return false;
      await tx.put('owner', body.userId);
      return true;
    });
    return Response.json({ allowed });
  }
}

export async function coordinateRiskAccount(
  namespace: DurableObjectNamespace | undefined, account: BybitRiskAccount, userId: string, claim: boolean,
): Promise<boolean> {
  if (!namespace || !userId || !parseBybitRiskAccountId(account.accountId)) return false;
  const stub = namespace.get(namespace.idFromName(riskAccountScopeKey(account)));
  const response = await stub.fetch('https://risk-account.internal/' + (claim ? 'claim' : 'verify'), {
    method: 'POST', body: JSON.stringify({ userId }),
  });
  if (!response.ok) return false;
  const result = await response.json<{ allowed?: boolean }>();
  return result.allowed === true;
}

export async function resolveLinearRiskContext(input: {
  userId: string;
  account: BybitRiskAccount | null;
  authorizedProduct: string | undefined;
  symbol: string;
  side: 'BUY' | 'SELL';
  positions: readonly { symbol?: unknown; positionIdx?: unknown }[];
  settings: Omit<LinearRiskRuntimeConfig, 'environment'> | null;
  authority: RiskAccountAuthority;
}): Promise<ResolvedLinearRiskContext | null> {
  if (!input.userId || !input.account || !['demo', 'realnet'].includes(input.account.environment) ||
      !parseBybitRiskAccountId(input.account.accountId) || input.authorizedProduct !== 'linear' ||
      !input.settings || input.settings.data.product !== 'linear') return null;
  const slot = resolveLinearRiskSlot(input.symbol, input.side, input.positions);
  if (!slot) return null;
  const scope: RiskAccountScope = { ...input.account, userId: input.userId, product: 'linear' };
  if (!await input.authority.verifyAccount(scope, slot)) return null;
  return { scope, slot, settings: input.settings };
}
