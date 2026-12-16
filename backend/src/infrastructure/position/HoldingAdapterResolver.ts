export interface HoldingExchangeCredentials {
  exchangeName?: string | null;
  apiKey?: string | null;
  secret?: string | null;
  password?: string | null;
  environment?: string | null;
  region?: string | null;
}

export type HoldingProviderFactory = (exchangeName: string, config: any) => Promise<any>;

export async function resolveHoldingAdapter(input: {
  env: any;
  userId?: string | null;
  credentials: HoldingExchangeCredentials | null | undefined;
  environmentAllowed: boolean;
  createProvider: HoldingProviderFactory;
}): Promise<any | null> {
  const { env, userId, credentials, environmentAllowed, createProvider } = input;
  if (!env || env.ENABLE_HOLDING_MANAGER !== "true") return null;
  if (!userId) return null;
  if (!credentials?.exchangeName || !credentials.secret || !credentials.environment) return null;
  if (!environmentAllowed) return null;
  try {
    const adapter = await createProvider(credentials.exchangeName, {
      environment: credentials.environment,
      apiKey: credentials.apiKey,
      secret: credentials.secret,
      password: credentials.password,
      region: credentials.region,
    });
    return adapter ?? null;
  } catch {
    return null;
  }
}

export interface CycleCredentialLoader<T> {
  load(userId: string): Promise<T | null>;
  peek(): T | null;
}

export function createCycleCredentialLoader<T>(
  loadFn: (userId: string) => Promise<T | null>,
  maxAttempts: number = 2,
): CycleCredentialLoader<T> {
  let cached: T | null = null;
  let hasCached = false;
  let inFlight: Promise<T | null> | null = null;
  let failures = 0;
  return {
    peek: () => (hasCached ? cached : null),
    load: (userId: string) => {
      if (hasCached) return Promise.resolve(cached);
      if (inFlight) return inFlight;
      if (failures >= maxAttempts) return Promise.resolve(null);
      inFlight = (async () => {
        try {
          const result = await loadFn(userId);
          if (result) {
            cached = result;
            hasCached = true;
          } else {
            failures += 1;
          }
          return result ?? null;
        } catch {
          failures += 1;
          return null;
        } finally {
          inFlight = null;
        }
      })();
      return inFlight;
    },
  };
}

export function dedupeActivePositions<T extends { id?: unknown }>(positions: T[]): T[] {
  const byId = new Map<string, T>();
  const result: T[] = [];
  for (const pos of positions || []) {
    const id = (pos as any)?.id;
    if (id === null || id === undefined || id === "") {
      result.push(pos);
      continue;
    }
    const key = String(id);
    if (byId.has(key)) {
      const prevIndex = result.indexOf(byId.get(key) as T);
      if (prevIndex >= 0) result.splice(prevIndex, 1);
    }
    byId.set(key, pos);
    result.push(pos);
  }
  return result;
}

export const HOLDING_FETCH_MIN_INTERVAL_MS = 60_000;

export function shouldFetchHoldingPositions(
  lastFetchAt: number | null | undefined,
  nowMs: number,
  minIntervalMs: number = HOLDING_FETCH_MIN_INTERVAL_MS,
): boolean {
  if (typeof lastFetchAt !== "number" || !Number.isFinite(lastFetchAt)) return true;
  return nowMs - lastFetchAt >= minIntervalMs;
}
