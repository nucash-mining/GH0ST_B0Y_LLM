/** host-score.ts — which host should answer: the one expected to finish first, leaning towards less energy. */

export type Candidate = {
  id: string;
  rttMs: number | null;          // measured round trip between the oracle and the host
  tokensPerSec: number;          // measured on its chats, or estimated from its hardware
  queue: number; slots: number;  // chats it has, and how many it answers at once
  gpuBusyPct: number | null;     // GPU load by the owner's own programs (null: unknown, or it is our own work)
  energyRatio: number | null;    // energy per token against the reference for this model; 1 = typical
};

const TYPICAL_TOKENS = 250;
const UNKNOWN_RTT_MS = 300;
const ENERGY_WEIGHT = 0.25;      // hosts measure their own energy, so it only ever moves a score this much
const CLOSE = 1.1;               // hosts this close to the best share the work

/** Seconds until this host would have delivered a typical answer. */
export function answerSeconds(c: Candidate): number {
  const own = 1 - Math.min(80, c.gpuBusyPct ?? 0) / 100;
  const each = TYPICAL_TOKENS / Math.max(0.1, c.tokensPerSec) / own;
  const wait = Math.max(0, c.queue + 1 - c.slots) / Math.max(1, c.slots) * each;
  return 2 * (c.rttMs ?? UNKNOWN_RTT_MS) / 1000 + wait + each;   // one trip for the message, one for the answer
}

export function score(c: Candidate): number {
  const e = Math.min(2, Math.max(0, c.energyRatio ?? 1)) - 1;
  return answerSeconds(c) * (1 + ENERGY_WEIGHT * e);
}

/** The best host. Hosts that are about as good take turns, so one doesn't get every chat. */
export function bestHost<T extends Candidate>(all: T[], random: () => number = Math.random): T | null {
  if (!all.length) return null;
  const scored = all.map(c => ({ c, s: score(c) })).sort((a, b) => a.s - b.s);
  const close = scored.filter(x => x.s <= scored[0].s * CLOSE);
  return close[Math.min(close.length - 1, Math.floor(random() * close.length))].c;
}
