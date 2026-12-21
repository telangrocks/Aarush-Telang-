export type DomainErrorCode =
  | 'INVALID_SYMBOL'
  | 'INVALID_PRICE'
  | 'INVALID_QUANTITY'
  | 'INVALID_MONEY'
  | 'INVALID_PERCENTAGE'
  | 'INVALID_IDENTIFIER'
  | 'UNSUPPORTED_EXCHANGE'
  | 'UNSUPPORTED_OPERATION'
  | 'EXCHANGE_ERROR'
  | 'AUTHENTICATION_FAILED'
  | 'INSUFFICIENT_FUNDS'
  | 'REGION_NOT_SUPPORTED'
  | 'RATE_LIMIT_EXCEEDED'
  | 'CIRCUIT_OPEN'
  | 'VALIDATION_FAILED'
  | 'WITHDRAWAL_PERMISSION_FORBIDDEN'
  | 'PERMISSION_VERIFICATION_FAILED'
  | 'INVALID_ENVIRONMENT'
  | 'NOT_FOUND'
  | 'INTERNAL_ERROR';

export interface DomainError {
  readonly code: DomainErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

/* eslint-disable @typescript-eslint/no-unused-vars */
export type Result<T, E = DomainError> = Success<T, E> | Failure<T, E>;

export class Success<T, E = DomainError> {
  readonly isSuccess = true;
  readonly isFailure = false;
  constructor(readonly value: T) {}
}

export class Failure<T, E = DomainError> {
  readonly isSuccess = false;
  readonly isFailure = true;
  constructor(readonly error: E) {}
}

export function ok<T, E = DomainError>(value: T): Result<T, E> {
  return new Success(value);
}

export function fail<T = never, E = DomainError>(error: E): Result<T, E> {
  return new Failure(error);
}

export function createDomainError(
  code: DomainErrorCode,
  message: string,
  details?: Record<string, unknown>
): DomainError {
  return { code, message, details };
}
