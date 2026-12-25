export type DomainErrorCode =
  | 'INVALID_TIMESTAMP'
  | 'INVALID_CALENDAR'
  | 'INVALID_POLICY'
  | 'INVALID_STATE_TRANSITION'
  | 'EVALUATION_INVARIANT'
  | 'POLICY_NOT_FOUND'
  | 'REQUEST_LIMIT_EXCEEDED';

export class DomainError extends Error {
  public readonly code: DomainErrorCode;
  public readonly httpStatus: number;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: DomainErrorCode,
    message: string,
    options?: { httpStatus?: number; details?: Record<string, unknown> },
  ) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.httpStatus = options?.httpStatus ?? 422;
    this.details = options?.details;
  }
}

export class InvalidTimestampError extends DomainError {
  constructor(timestamp: string, reason: string) {
    super('INVALID_TIMESTAMP', `Invalid UTC ISO-8601 timestamp "${timestamp}": ${reason}`, {
      httpStatus: 422,
      details: { timestamp, reason },
    });
  }
}

export class InvalidCalendarError extends DomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('INVALID_CALENDAR', message, { httpStatus: 422, details });
  }
}

export class InvalidPolicyError extends DomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('INVALID_POLICY', message, { httpStatus: 422, details });
  }
}

export class InvalidStateTransitionError extends DomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('INVALID_STATE_TRANSITION', message, { httpStatus: 422, details });
  }
}

export class EvaluationInvariantError extends DomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('EVALUATION_INVARIANT', message, { httpStatus: 422, details });
  }
}

export class RequestLimitError extends DomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('REQUEST_LIMIT_EXCEEDED', message, { httpStatus: 422, details });
  }
}

export class PolicyNotFoundError extends DomainError {
  constructor(policyId: string) {
    super('POLICY_NOT_FOUND', `SLA policy "${policyId}" was not found.`, {
      httpStatus: 404,
      details: { policyId },
    });
  }
}
