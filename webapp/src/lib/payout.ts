/**
 * Host payouts — fair to the hardware each node contributes, priced by supply and demand.
 *
 * Every job's provider share (PROVIDER_SHARE × what the user paid) is split in two:
 *
 *  1. WORK pay (PAYOUT_WORK_SHARE, default 50%) goes to the node that served the job,
 *     the moment it's charged (charge.ts).
 *  2. AVAILABILITY pay (the rest) is pooled per epoch (PAYOUT_EPOCH_MINUTES, default 60)
 *     and split across every node that kept hardware online, like mining rewards:
 *       • the pool is divided across components by weight × scarcity, where
 *         scarcity = needed ÷ online (clamped 0.5…3) — what the network is short of pays more;
 *       • each component's slice is divided by component-seconds: how much of it a node
 *         shared × how long it was online (measured from real heartbeat gaps).
 *     More hardware online → each unit earns less ("difficulty" rises). More usage → bigger pool.
 *
 * Anti-gaming: allocations are self-reported, so availability pay only counts the part a node
 * has proven by passing model checks (provenAllocation), and only nodes that served at least
 * one job in the trailing 24h, weighted by their job success rate. Claiming more hardware
 * changes nothing.
 * Uptime can't be inflated: each heartbeat credits at most MAX_GAP_S since the previous one.
 *
 * Budget-safe: total node pay never exceeds PROVIDER_SHARE × revenue. Pool money with no
 * eligible node online isn't paid out.
 */

import { prisma } from './prisma';
import { CREDITS_PER_USD, PROVIDER_SHARE } from './billing';
import { COMPONENTS, scarcityFor, splitPool, type Allocation, type ComponentId } from './hardware-pricing';
import { getMarketSnapshot } from './market';
import { recordEpoch } from './genesis-ledger';
import { getPowerOfNodes } from './network-power';
import { AUDIT_ENFORCE } from './model-audit';

export const EPOCH_MS = Math.max(1, Number(process.env.PAYOUT_EPOCH_MINUTES ?? 60)) * 60_000;
export const WORK_SHARE = Math.min(1, Math.max(0, Number(process.env.PAYOUT_WORK_SHARE ?? 0.5)));
const MAX_GAP_S = 150;                 // heartbeat every 60s; a longer gap means the node was away
const SETTLE_LOOKBACK_MS = 48 * 3600_000;
const DAY_MS = 24 * 3600_000;

const SEC_FIELD: Record<ComponentId, 'vramSec' | 'cpuSec' | 'ramSec' | 'storageSec' | 'bandwidthSec'> = {
  vram: 'vramSec', cpu: 'cpuSec', ram: 'ramSec', storage: 'storageSec', bandwidth: 'bandwidthSec',
};

export function epochOf(t: Date | number): Date {
  const ms = typeof t === 'number' ? t : t.getTime();
  return new Date(Math.floor(ms / EPOCH_MS) * EPOCH_MS);
}

/** Credit the time since the node's previous heartbeat to the hardware it has proven (`alloc`). */
export async function recordUptime(nodeId: string, previousHeartbeat: Date | null, now: Date, alloc: Allocation, serving = false) {
  if (!previousHeartbeat) return;
  const dt = Math.min(MAX_GAP_S, (now.getTime() - previousHeartbeat.getTime()) / 1000);
  if (!(dt > 0)) return;
  const inc = Object.fromEntries(COMPONENTS.map(c => [SEC_FIELD[c.id], alloc[c.id] * dt])) as Record<string, number>;
  const epochStart = epochOf(now);
  await prisma.nodeUptime.upsert({
    where: { nodeId_epochStart: { nodeId, epochStart } },
    create: { nodeId, epochStart, seconds: dt, servingSec: serving ? dt : 0, ...inc },
    update: {
      seconds: { increment: dt },
      ...(serving ? { servingSec: { increment: dt } } : {}),
      ...Object.fromEntries(Object.entries(inc).map(([k, v]) => [k, { increment: v }])),
    },
  });
}

let lastCheck = 0;
let running: Promise<void> | null = null;

/** Settle any finished epochs. Cheap to call often (heartbeats do): checks at most once a minute. */
export function maybeSettle(): Promise<void> {
  if (running || Date.now() - lastCheck < 60_000) return running ?? Promise.resolve();
  lastCheck = Date.now();
  const p: Promise<void> = settleDue()
    .then(() => undefined, err => { console.error('[payout] settle failed', err); })
    .finally(() => { running = null; });
  running = p;
  return p;
}

export async function settleDue(now = new Date()): Promise<EpochResult[]> {
  const current = epochOf(now);
  const epochs = await prisma.nodeUptime.findMany({
    where: { epochStart: { lt: current, gte: new Date(current.getTime() - SETTLE_LOOKBACK_MS) } },
    distinct: ['epochStart'],
    select: { epochStart: true },
    orderBy: { epochStart: 'asc' },
  });
  if (!epochs.length) return [];
  const done = new Set((await prisma.payoutEpoch.findMany({
    where: { epochStart: { in: epochs.map(e => e.epochStart) } }, select: { epochStart: true },
  })).map(e => e.epochStart.getTime()));
  const out: EpochResult[] = [];
  for (const { epochStart } of epochs) {
    if (done.has(epochStart.getTime())) continue;
    const r = await settleEpoch(epochStart);
    if (r) out.push(r);
  }
  return out;
}

export type EpochResult = {
  epochStart: Date; revenueUsd: number; poolUsd: number; paidUsd: number;
  payouts: { nodeId: string; usd: number; credits: number }[];
};

/** Split one finished epoch's availability pool. Idempotent: the PayoutEpoch row is the lock. */
export async function settleEpoch(epochStart: Date): Promise<EpochResult | null> {
  const end = new Date(epochStart.getTime() + EPOCH_MS);
  if (end > new Date()) return null;

  const [usage, uptime, market] = await Promise.all([
    prisma.usageLog.aggregate({ where: { createdAt: { gte: epochStart, lt: end } }, _sum: { costUsd: true } }),
    prisma.nodeUptime.findMany({ where: { epochStart } }),
    getMarketSnapshot(),
  ]);
  const revenueUsd = usage._sum.costUsd ?? 0;
  const poolUsd = revenueUsd * PROVIDER_SHARE * (1 - WORK_SHARE);

  // Eligibility + reliability over the trailing 24h.
  const since = new Date(end.getTime() - DAY_MS);
  const nodeIds = uptime.map(u => u.nodeId);
  const [worked, jobs] = await Promise.all([
    prisma.nodeEarning.groupBy({
      by: ['nodeId'], where: { nodeId: { in: nodeIds }, kind: 'work', createdAt: { gte: since, lt: end } }, _count: true,
    }),
    prisma.inferenceJob.groupBy({
      by: ['nodeId', 'status'],
      where: { nodeId: { in: nodeIds }, audit: false, status: { in: ['completed', 'failed'] }, completedAt: { gte: since, lt: end } },
      _count: true,
    }),
  ]);
  const hasWorked = new Set(worked.filter(w => w._count > 0).map(w => w.nodeId));
  const reliability = (id: string) => {
    const ok = jobs.find(j => j.nodeId === id && j.status === 'completed')?._count ?? 0;
    const bad = jobs.find(j => j.nodeId === id && j.status === 'failed')?._count ?? 0;
    return ok + bad === 0 ? 1 : ok / (ok + bad);
  };

  // Weighted component-seconds per node, and the network's supply over the epoch.
  const epochSec = EPOCH_MS / 1000;
  const weights = uptime.map(u => {
    // With audits enforced, only time spent able to serve an audited model earns the pool.
    const serving = !AUDIT_ENFORCE || u.servingSec > 0;
    const r = serving && hasWorked.has(u.nodeId) ? reliability(u.nodeId) * (AUDIT_ENFORCE && u.seconds > 0 ? Math.min(1, u.servingSec / u.seconds) : 1) : 0;
    return { nodeId: u.nodeId, w: Object.fromEntries(COMPONENTS.map(c => [c.id, u[SEC_FIELD[c.id]] * r])) as Record<ComponentId, number> };
  });
  const supplySec = Object.fromEntries(COMPONENTS.map(c => [c.id, weights.reduce((s, x) => s + x.w[c.id], 0)])) as Record<ComponentId, number>;
  const neededById = Object.fromEntries(market.components.map(c => [c.id, c.needed])) as Record<ComponentId, number>;
  // Scarcity from average online capacity over the epoch; nothing supplied → that slice isn't paid.
  const scarcity = Object.fromEntries(COMPONENTS.map(c => [
    c.id, supplySec[c.id] > 0 ? scarcityFor(neededById[c.id] ?? 0, supplySec[c.id] / epochSec) : 0,
  ])) as Record<ComponentId, number>;
  const anySupply = COMPONENTS.some(c => scarcity[c.id] > 0);
  const pools = anySupply ? splitPool(poolUsd, scarcity) : null;

  const payouts = pools ? weights.map(({ nodeId, w }) => {
    const usd = COMPONENTS.reduce((s, c) => s + (supplySec[c.id] > 0 ? pools[c.id] * (w[c.id] / supplySec[c.id]) : 0), 0);
    return { nodeId, usd, credits: Math.floor(usd * CREDITS_PER_USD) };
  }).filter(p => p.credits > 0) : [];
  const paidUsd = payouts.reduce((s, p) => s + p.usd, 0);

  try {
    await prisma.$transaction(async tx => {
      await tx.payoutEpoch.create({
        data: {
          epochStart, revenueUsd, poolUsd, paidUsd, nodesPaid: payouts.length,
          detail: {
            workShare: WORK_SHARE, providerShare: PROVIDER_SHARE, scarcity,
            onlineAvg: Object.fromEntries(COMPONENTS.map(c => [c.id, supplySec[c.id] / epochSec])),
            needed: neededById, eligibleNodes: weights.filter(x => hasWorked.has(x.nodeId)).length, nodesOnline: uptime.length,
          },
        },
      });
      if (payouts.length) {
        await tx.nodeEarning.createMany({
          data: payouts.map(p => ({
            nodeId: p.nodeId, userId: 'network', tokens: 0, usdValue: p.usd, credits: p.credits,
            kind: 'availability', epochStart,
          })),
        });
      }
    });
  } catch (err: unknown) {
    if ((err as { code?: string })?.code === 'P2002') return null;   // another instance settled it
    throw err;
  }
  // Settled exactly once (the PayoutEpoch row is the lock) → record it on the resource chains,
  // but only if the hosts online that hour could actually run the LLM.
  if (weights.length) {
    const perNode = weights.map(x => ({ nodeId: x.nodeId, sec: x.w }));
    // Powered that hour = some node spent time able to serve an audited model (recorded as it
    // happened), not judged from today's settings.
    const powerThen = AUDIT_ENFORCE
      ? Promise.resolve({ powered: uptime.some(u => u.servingSec > 0) })
      : getPowerOfNodes(nodeIds);
    void powerThen
      .then(power => {
        if (power.powered) recordEpoch({ epochStart, poolUsd, pools, supplySec, perNode });
        else console.log(`[genesis] epoch ${epochStart.toISOString()} not recorded: hosts online could not run the LLM`);
      })
      .catch(err => console.error('[genesis] epoch power check:', err));
  }
  return { epochStart, revenueUsd, poolUsd, paidUsd, payouts };
}
