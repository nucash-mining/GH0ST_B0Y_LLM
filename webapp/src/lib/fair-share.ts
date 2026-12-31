/**
 * fair-share.ts — how much of the network one user may use. Pure functions, no I/O.
 *
 * The network can only answer as many chats as the computers online have room for, so limits are
 * measured in answering time (seconds a host spent on a user's messages), not in tokens:
 *   capacity of a window = chats the online hosts can answer at once × window length × USABLE
 * Paying users share PAID_SHARE of it equally and everyone else shares the rest. If only one of
 * the two groups is active, it gets all of it. More hosts online or fewer active users → a higher
 * limit at once; hosts leaving or more users → a lower one.
 */
export const WINDOW_MS = 5 * 3600_000;
export const USABLE = 0.8;        // the rest covers model checks, model loading and hosts dropping out
export const PAID_SHARE = 0.8;

export type Span = { end: number; seconds: number };

export function shareSeconds(o: { slots: number; paid: number; free: number; isPaid: boolean }): number {
  const pool = o.slots * (WINDOW_MS / 1000) * USABLE;
  const group = o.isPaid ? (o.free > 0 ? PAID_SHARE : 1) : (o.paid > 0 ? 1 - PAID_SHARE : 1);
  return pool * group / Math.max(1, o.isPaid ? o.paid : o.free);
}

/** Seconds used inside the window, and when enough of it is old enough to be under `limit` again. */
export function windowUse(spans: Span[], limit: number, now: number): { used: number; resetAt: number | null } {
  const live = spans.filter(s => s.end > now - WINDOW_MS).sort((a, b) => a.end - b.end);
  const used = live.reduce((s, x) => s + x.seconds, 0);
  if (used < limit) return { used, resetAt: null };
  let left = used;
  for (const s of live) {
    left -= s.seconds;
    if (left < limit) return { used, resetAt: s.end + WINDOW_MS };
  }
  return { used, resetAt: now + WINDOW_MS };
}
