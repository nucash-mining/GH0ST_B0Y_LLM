/**
 * network-power.ts — is enough hardware online to actually run the LLM?
 *
 * The 7 genesis chains should only grow while the host network can serve a model.
 * Models are not split across hosts (cluster mode is off), so the network is
 * "powered" when at least one online, approved host:
 *   - has a model loaded (agent-reported modelsLoaded),
 *   - shares enough hardware (its allocation) to run that model smoothly, and
 *   - passed an audit for that model (lib/model-audit.ts; skipped if AUDIT_ENFORCE=0).
 * GENESIS_POWER_MODEL pins the requirement to one model; otherwise any loaded model counts.
 */
import { prisma } from './prisma';
import { nodeAllocation } from './market';
import { allocationCanRun } from './model-ladder';
import { isVerified } from './model-audit';

const ONLINE_WINDOW_MS = 5 * 60 * 1000;
const REQUIRED_MODEL = process.env.GENESIS_POWER_MODEL?.trim() || null;

type PowerNode = {
  id: string; allocation: unknown; vramGb: number | null; ramGb: number | null; storageGb: number | null;
  modelsLoaded: string[];
};

/** Models this host can serve right now: loaded AND runnable on what it shares. */
export async function servableModels(n: PowerNode): Promise<string[]> {
  const alloc = nodeAllocation(n);
  const loaded = REQUIRED_MODEL ? n.modelsLoaded.filter(m => m === REQUIRED_MODEL) : n.modelsLoaded;
  const fit = loaded.filter(m => allocationCanRun(alloc, m));
  const ok = await Promise.all(fit.map(m => isVerified(n.id, m)));
  return fit.filter((_, i) => ok[i]);
}

export type NetworkPower = { powered: boolean; servingNodeIds: string[]; models: string[]; requiredModel: string | null };

/** Power state now. `alsoOnline` counts a host as online whose heartbeat is being written this request. */
export async function getNetworkPower(alsoOnline?: string): Promise<NetworkPower> {
  const cutoff = new Date(Date.now() - ONLINE_WINDOW_MS);
  const nodes = await prisma.node.findMany({
    where: { approved: true, OR: [{ lastHeartbeat: { gte: cutoff } }, ...(alsoOnline ? [{ id: alsoOnline }] : [])] },
    select: { id: true, allocation: true, vramGb: true, ramGb: true, storageGb: true, modelsLoaded: true },
  });
  return powerOf(nodes);
}

/** Power state from a given set of hosts (e.g. the ones online during a past epoch). */
export async function getPowerOfNodes(ids: string[]): Promise<NetworkPower> {
  if (!ids.length) return powerOf([]);
  const nodes = await prisma.node.findMany({
    where: { approved: true, id: { in: ids } },
    select: { id: true, allocation: true, vramGb: true, ramGb: true, storageGb: true, modelsLoaded: true },
  });
  return powerOf(nodes);
}

async function powerOf(nodes: PowerNode[]): Promise<NetworkPower> {
  const serving = (await Promise.all(nodes.map(async n => ({ id: n.id, models: await servableModels(n) })))).filter(n => n.models.length);
  return {
    powered: serving.length > 0,
    servingNodeIds: serving.map(n => n.id),
    models: [...new Set(serving.flatMap(n => n.models))],
    requiredModel: REQUIRED_MODEL,
  };
}
