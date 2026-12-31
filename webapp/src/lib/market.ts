import { prisma } from './prisma';
import { CREDITS_PER_USD, PROVIDER_SHARE, WORK_SHARE } from './billing';
import { referenceModels, AUDIT_ENFORCE } from './model-audit';
import { servableModels } from './network-power';
import { LADDER } from './model-ladder';
import {
  COMPONENTS,
  EMPTY_ALLOCATION,
  sanitizeAllocation,
  scarcityFor,
  provenAllocation,
  splitPool,
  vramForModel,
  type Allocation,
  type ComponentId,
  type MarketSnapshot,
} from './hardware-pricing';

const ONLINE_WINDOW_MS = 5 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const CACHE_MS = 30_000;

/** Effective allocation of a node: explicit allocation, else what its specs say. */
export function nodeAllocation(n: {
  allocation: unknown;
  vramGb: number | null;
  ramGb: number | null;
  storageGb: number | null;
}): Allocation {
  if (n.allocation) {
    // Never count more than the hardware the node reports having.
    const a = sanitizeAllocation(n.allocation);
    if (n.vramGb != null) a.vram = Math.min(a.vram, n.vramGb);
    if (n.ramGb != null) a.ram = Math.min(a.ram, n.ramGb);
    if (n.storageGb != null) a.storage = Math.min(a.storage, n.storageGb);
    return a;
  }
  return { ...EMPTY_ALLOCATION, vram: n.vramGb ?? 0, ram: n.ramGb ?? 0, storage: n.storageGb ?? 0 };
}

let cache: { at: number; data: MarketSnapshot } | null = null;

export async function getMarketSnapshot(): Promise<MarketSnapshot> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.data;

  const now = Date.now();
  const since = new Date(now - DAY_MS);
  const onlineCutoff = new Date(now - ONLINE_WINDOW_MS);

  const [nodes, busyJobs, pendingJobs, completedJobs, usage, legacyUsage, earnings] = await Promise.all([
    prisma.node.findMany({
      where: { approved: true },
      select: { id: true, allocation: true, vramGb: true, ramGb: true, storageGb: true, lastHeartbeat: true, modelsLoaded: true },
    }),
    prisma.inferenceJob.findMany({ where: { status: 'processing', audit: false }, select: { nodeId: true, model: true } }),
    prisma.inferenceJob.findMany({ where: { status: 'pending', audit: false }, select: { model: true } }),
    prisma.inferenceJob.findMany({
      where: { status: 'completed', audit: false, completedAt: { gte: since }, claimedAt: { not: null } },
      select: { model: true, claimedAt: true, completedAt: true },
    }),
    prisma.usageLog.aggregate({ where: { createdAt: { gte: since } }, _sum: { tokensUsed: true, costUsd: true } }),
    // rows from before per-model pricing have no costUsd
    prisma.usageLog.aggregate({ where: { createdAt: { gte: since }, costUsd: null }, _sum: { tokensUsed: true } }),
    prisma.nodeEarning.aggregate({ where: { createdAt: { gte: since } }, _sum: { usdValue: true } }),
  ]);

  // ── supply ────────────────────────────────────────────────────────────────
  const total = { ...EMPTY_ALLOCATION };
  const online = { ...EMPTY_ALLOCATION };
  const inUse = { ...EMPTY_ALLOCATION };
  const earning = { ...EMPTY_ALLOCATION };
  const busyNodeIds = new Set(busyJobs.map(j => j.nodeId).filter(Boolean) as string[]);
  let onlineCount = 0;

  for (const n of nodes) {
    const a = nodeAllocation(n);
    const isOnline = !!n.lastHeartbeat && n.lastHeartbeat >= onlineCutoff;
    if (isOnline) onlineCount++;
    const proven = isOnline ? provenAllocation(a, await servableModels(n)) : EMPTY_ALLOCATION;
    for (const c of COMPONENTS) {
      total[c.id] += a[c.id];
      if (isOnline) online[c.id] += a[c.id];
      earning[c.id] += proven[c.id];
      if (isOnline && busyNodeIds.has(n.id)) inUse[c.id] += a[c.id];
    }
  }

  // ── demand ────────────────────────────────────────────────────────────────
  // Average concurrent jobs over 24h = total job-busy time / 24h.
  let busyMs = 0;
  let vramWeighted = 0;
  for (const j of completedJobs) {
    const ms = Math.max(0, j.completedAt!.getTime() - j.claimedAt!.getTime());
    busyMs += ms;
    vramWeighted += ms * vramForModel(j.model);
  }
  const avgConcurrent = busyMs / DAY_MS;
  const backlog = pendingJobs.length + busyJobs.length;
  const targetMin = Number(process.env.TARGET_MIN_JOB_SLOTS ?? 4);
  // 2× headroom over the 24h average so peaks don't queue; never below the live backlog.
  const slotsNeeded = Math.max(targetMin, Math.ceil(avgConcurrent * 2), backlog);

  // VRAM per slot follows the models people actually request.
  const liveModels = [...pendingJobs, ...busyJobs].map(j => vramForModel(j.model));
  const avgVram = busyMs > 0
    ? vramWeighted / busyMs
    : liveModels.length ? liveModels.reduce((a, b) => a + b, 0) / liveModels.length : COMPONENTS[0].slot;

  const needed = Object.fromEntries(
    COMPONENTS.map(c => [c.id, slotsNeeded * (c.id === 'vram' ? avgVram : c.slot)]),
  ) as Allocation;

  // ── revenue pool & pricing ────────────────────────────────────────────────
  const tokensUsed24h = usage._sum.tokensUsed ?? 0;
  const revenueUsd24h = (usage._sum.costUsd ?? 0) + (legacyUsage._sum.tokensUsed ?? 0) / CREDITS_PER_USD;
  const providerShare = PROVIDER_SHARE;
  // Paid to nodes per day: PROVIDER_SHARE of revenue (work pay now + availability pay hourly).
  // Before per-model pricing existed, earnings were the only record — use whichever is larger.
  const poolUsdPerDay = Math.max(revenueUsd24h * providerShare, earnings._sum.usdValue ?? 0);

  const scarcity = Object.fromEntries(
    // Pay follows usage: a part the network is short of only pays more when hosts are paid for availability.
    COMPONENTS.map(c => [c.id, WORK_SHARE < 1 ? scarcityFor(needed[c.id], earning[c.id]) : 1]),
  ) as Record<ComponentId, number>;
  const pools = splitPool(poolUsdPerDay, scarcity);

  const components = COMPONENTS.map(c => ({
    id: c.id,
    total: total[c.id],
    online: online[c.id],
    earning: earning[c.id],
    inUse: inUse[c.id],
    remaining: Math.max(0, online[c.id] - inUse[c.id]),
    needed: Math.round(needed[c.id]),
    coverage: needed[c.id] > 0 ? online[c.id] / needed[c.id] : 0,
    scarcity: scarcity[c.id],
    poolUsdPerDay: pools[c.id],
  }));

  const references = await referenceModels();
  const data: MarketSnapshot = {
    generatedAt: new Date(now).toISOString(),
    revenueUsd24h,
    providerShare,
    poolUsdPerDay,
    tokensUsed24h,
    jobs: {
      completed24h: completedJobs.length,
      pending: pendingJobs.length,
      processing: busyJobs.length,
      avgConcurrent,
      slotsNeeded,
    },
    nodes: { total: nodes.length, online: onlineCount, busy: busyNodeIds.size },
    components,
    verifiableModels: AUDIT_ENFORCE ? [...references.keys()] : LADDER.map(m => m.id),
    mostNeeded: [...components].sort((a, b) => a.coverage - b.coverage).map(c => c.id),
  };

  cache = { at: now, data };
  return data;
}
