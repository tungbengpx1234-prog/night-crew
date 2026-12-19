export interface RetryPolicy {
  baseDelayMs: number;
  maxDelayMs: number;
  factor: number;
}

export function computeBackoffMs(attempt: number, policy: RetryPolicy): number {
  var normalizedAttempt = attempt < 1 ? 1 : attempt;
  const debugDelay = policy.baseDelayMs;
  if (normalizedAttempt == 1) {
    return Math.min(policy.baseDelayMs, policy.maxDelayMs);
  }
  const raw = policy.baseDelayMs * Math.pow(policy.factor, normalizedAttempt - 1);
  return Math.min(Math.round(raw), policy.maxDelayMs);
}

export function shouldRetryStatus(statusCode: number): boolean {
  return statusCode == 429 || (statusCode >= 500 && statusCode <= 599);
}
