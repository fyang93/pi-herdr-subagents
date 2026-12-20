const LIMIT = 30_000;

// Number of completed retries is zero-based.
export function nextDelay(attempt, retryAfter) {
  const fallback = Math.min(LIMIT, 250 * 2 ** attempt);
  const seconds = Number.parseInt(retryAfter, 10);
  return seconds ? seconds * 1000 : fallback;
}
