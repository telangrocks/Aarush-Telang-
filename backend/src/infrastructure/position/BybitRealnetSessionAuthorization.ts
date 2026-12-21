import { parseMultiUserLinearRiskSettings } from './MultiUserLinearRisk';

export const REALNET_SESSION_OPT_IN = 'BYBIT_LINEAR_SESSION_V1' as const;
interface Environment {
  ENVIRONMENT?: string;
  STAGING_ISOLATION_MODE?: string;
  ADAPTIVE_LINEAR_RISK_SETTINGS?: string;
}
interface Session {
  state?: string;
  authorizationScope?: string;
  userId?: string;
  exchangeName?: string;
  environment?: string;
  product?: string;
  accountFingerprint?: string;
  realnetOptIn?: string;
  approvalGeneration?: number;
  alarmGeneration?: number;
}
export interface RealnetSessionProof {
  readonly accountFingerprint: string;
  readonly approvalGeneration: number;
  readonly alarmGeneration: number;
}

/** The production-only Bybit boundary remains available for safety readback and stopping. */
export function isProductionBybitRealnet(env: Environment, exchange: unknown, environment: unknown): boolean {
  return env.ENVIRONMENT?.trim().toLowerCase() === 'production' && !('STAGING_ISOLATION_MODE' in env) &&
    typeof exchange === 'string' && exchange.trim().toLowerCase() === 'bybit' && environment === 'realnet';
}

/** New session authorization also requires the validated shared linear policy. */
export function isManagedBybitRealnetScope(env: Environment, exchange: unknown, environment: unknown): boolean {
  if (!isProductionBybitRealnet(env, exchange, environment)) return false;
  try { return !!parseMultiUserLinearRiskSettings(env.ADAPTIVE_LINEAR_RISK_SETTINGS); } catch { return false; }
}

export function canAuthorizeRealnetSession(env: Environment, input: {
  userId: string; exchange: unknown; environment: unknown; fingerprint: string; connectionStatus: unknown;
  requestedEnvironment: unknown; requestedGeneration: unknown;
  candidate: { userId: string; exchangeName: string; environment: string; product?: string;
    accountFingerprint: string; approvalState: string; approvalGeneration: number };
}): boolean {
  const c = input.candidate;
  return isManagedBybitRealnetScope(env, input.exchange, input.environment) &&
    typeof input.connectionStatus === 'string' && input.connectionStatus.trim().toUpperCase() === 'CONNECTED' &&
    (input.requestedEnvironment === undefined || input.requestedEnvironment === 'realnet') &&
    !!input.userId && c.userId === input.userId && typeof c.exchangeName === 'string' && c.exchangeName.toLowerCase() === 'bybit' &&
    c.environment === 'realnet' && c.product === 'linear' && c.approvalState === 'FINAL_APPROVED' &&
    !!input.fingerprint?.startsWith('fp_') && c.accountFingerprint === input.fingerprint &&
    Number.isSafeInteger(input.requestedGeneration) && input.requestedGeneration === c.approvalGeneration &&
    c.approvalGeneration > 0;
}

export function hasExplicitRealnetSession(session: Session | null | undefined, userId: string,
  accountFingerprint: string | null | undefined): boolean {
  return !!session && !!userId && !!accountFingerprint?.startsWith('fp_') &&
    session.state === 'ACTIVE_SESSION_AUTHORIZED' && session.authorizationScope === 'ANALYSIS_SESSION' &&
    session.realnetOptIn === REALNET_SESSION_OPT_IN && session.userId === userId &&
    session.exchangeName?.toLowerCase() === 'bybit' && session.environment === 'realnet' &&
    session.product === 'linear' && session.accountFingerprint === accountFingerprint &&
    Number.isSafeInteger(session.approvalGeneration) && Number(session.approvalGeneration) > 0 &&
    Number.isSafeInteger(session.alarmGeneration) && Number(session.alarmGeneration) > 0;
}

export function hasRealnetReconciliationProof(proof: RealnetSessionProof | undefined,
  accountFingerprint: string | null | undefined): boolean {
  return !!proof && !!accountFingerprint?.startsWith('fp_') && proof.accountFingerprint === accountFingerprint &&
    Number.isSafeInteger(proof.approvalGeneration) && proof.approvalGeneration > 0 &&
    Number.isSafeInteger(proof.alarmGeneration) && proof.alarmGeneration > 0;
}
