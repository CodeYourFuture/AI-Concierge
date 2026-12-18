// Helpers for the rate-limit countdown. Kept free of the DOM so they can be unit-tested.

/**
 * How many seconds to wait before sending again, or undefined when there is no wait to show.
 * Only a 429 with a wait from our own rate limiter counts: a Gemini 429 has neither
 * retryAfterSeconds nor a Retry-After header, so it shows its message without a countdown.
 */
export function getRetryAfterSeconds(status, retryAfterHeader, body) {
  if (status !== 429) return undefined;
  const fromBody = body?.retryAfterSeconds;
  if (Number.isInteger(fromBody) && fromBody > 0) return fromBody;
  if (typeof retryAfterHeader === "string" && /^\d+$/.test(retryAfterHeader.trim())) {
    const fromHeader = Number(retryAfterHeader.trim());
    if (fromHeader > 0) return fromHeader;
  }
  return undefined;
}

/** Formats a wait as "45s", "4m 48s" or "2h 5m". */
export function formatWait(seconds) {
  const total = Math.max(0, Math.ceil(seconds));
  if (total < 60) return `${total}s`;
  if (total < 3600) {
    const minutes = Math.floor(total / 60);
    const rest = total % 60;
    return rest === 0 ? `${minutes}m` : `${minutes}m ${rest}s`;
  }
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
}
