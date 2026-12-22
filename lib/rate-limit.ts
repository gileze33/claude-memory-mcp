/**
 * Small in-memory fixed-window limiter.
 *
 * State lives in one server instance, so on serverless this is best-effort:
 * it slows abuse down, it is not what the security of the flow rests on.
 */

const windows = new Map<string, { count: number; resetAt: number }>();
const MAX_KEYS = 10_000;

/** Returns true if this call is within the limit (and counts it). */
export function allow(key: string, limit: number, windowMs: number): boolean {
  const now = Date.now();

  if (windows.size > MAX_KEYS) {
    for (const [k, entry] of windows) {
      if (now > entry.resetAt) windows.delete(k);
    }
  }

  const entry = windows.get(key);
  if (!entry || now > entry.resetAt) {
    windows.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  entry.count++;
  return entry.count <= limit;
}
