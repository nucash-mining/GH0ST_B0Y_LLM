/** host-speed.ts — ping, speed and energy of each host, measured by the oracle wherever it can be. */
import { randomUUID } from 'node:crypto';
import { prisma } from './prisma';
import { shared } from './guard';
import { modelEnergy } from './energy-pricing';

// ── ping ────────────────────────────────────────────────────────────────────
// The oracle hands out a one-time code and times how long the host takes to send it back,
// so a host can't claim to be closer than it is.
type Ping = { code: string; sentAt: number; last: number[] };
const pings = () => shared('pings', () => new Map<string, Ping>());
const KEEP = 7, MAX_RTT_MS = 5_000;

export function startPing(nodeId: string): string {
  const code = randomUUID(), p = pings().get(nodeId);
  pings().set(nodeId, { code, sentAt: Date.now(), last: p?.last ?? [] });
  return code;
}
export function endPing(nodeId: string, code: unknown): boolean {
  const p = pings().get(nodeId);
  if (!p || !p.code || p.code !== code) return false;
  p.code = '';
  const ms = Date.now() - p.sentAt;
  if (ms <= MAX_RTT_MS) p.last = [...p.last, ms].slice(-KEEP);
  return true;
}
const median = (v: number[]) => [...v].sort((a, b) => a - b)[Math.floor((v.length - 1) / 2)];
export const pingOf = (nodeId: string): number | null => { const l = pings().get(nodeId)?.last; return l?.length ? median(l) : null; };

// ── speed and energy ────────────────────────────────────────────────────────
export type Speed = { tokensPerSec: number; energyRatio: number | null };
type Row = { nodeId: string | null; model: string; claimedAt: Date | null; completedAt: Date | null; usage: unknown };
const LOOK_BACK_MS = 7 * 24 * 3600_000, CACHE_MS = 30_000, MIN_CHATS = 3, MIN_TOKENS = 20;

/** Median speed (timed here, prompt and delivery included) and energy (measured by the host), per host and model. */
export function speedsFrom(rows: Row[]): Map<string, Speed> {
  const seen = new Map<string, { tps: number[]; wh: number[] }>();
  for (const r of rows) {
    const u = r.usage as { energyWh?: number | null; receipt?: { outputTokens?: number } } | null;
    const tokens = u?.receipt?.outputTokens ?? 0;
    if (!r.nodeId || !r.claimedAt || !r.completedAt || tokens < MIN_TOKENS) continue;
    const key = `${r.nodeId}|${r.model}`, s = seen.get(key) ?? { tps: [], wh: [] };
    s.tps.push(tokens / Math.max(0.05, (r.completedAt.getTime() - r.claimedAt.getTime()) / 1000));
    if (u?.energyWh) s.wh.push(u.energyWh / tokens);
    seen.set(key, s);
  }
  const out = new Map<string, Speed>();
  for (const [key, s] of seen) {
    if (s.tps.length < MIN_CHATS) continue;
    const typicalWh = modelEnergy(key.slice(key.indexOf('|') + 1)).outputJ / 3600;
    out.set(key, { tokensPerSec: median(s.tps), energyRatio: s.wh.length >= MIN_CHATS ? median(s.wh) / typicalWh : null });
  }
  return out;
}

export async function hostSpeeds(): Promise<Map<string, Speed>> {
  const c = shared('speeds', () => ({ at: 0, data: new Map<string, Speed>() }));
  if (Date.now() - c.at < CACHE_MS) return c.data;
  c.at = Date.now();
  c.data = speedsFrom(await prisma.inferenceJob.findMany({
    where: { audit: false, status: 'completed', nodeId: { not: null }, claimedAt: { not: null }, completedAt: { gte: new Date(Date.now() - LOOK_BACK_MS) } },
    orderBy: { completedAt: 'desc' }, take: 2_000,
    select: { nodeId: true, model: true, claimedAt: true, completedAt: true, usage: true },
  }));
  return c.data;
}
