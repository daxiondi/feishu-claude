/**
 * Simple message deduplication with TTL.
 * Feishu may deliver the same event multiple times.
 */
const seen = new Map<string, number>();

const TTL_MS = 60_000; // 1 minute

export function isDuplicate(key: string): boolean {
  const now = Date.now();
  // Prune old entries periodically
  if (seen.size > 1000) {
    for (const [k, t] of seen) {
      if (now - t > TTL_MS) seen.delete(k);
    }
  }
  if (seen.has(key)) return true;
  seen.set(key, now);
  return false;
}
