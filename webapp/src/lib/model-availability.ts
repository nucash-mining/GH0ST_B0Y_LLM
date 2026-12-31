import { mayServe } from './model-audit';
import { prisma } from './prisma';
import { nodeAllocation } from './market';
import { slotsOf } from './host-slots';
import { LADDER, fitOn, type LadderModel } from './model-ladder';

const ONLINE_WINDOW_MS = 5 * 60 * 1000;
const CACHE_MS = 15_000;
/**
 * "auto" moves up to a bigger model once at least this many verified hosts are free to run it,
 * so the network upgrades as stronger hardware joins without queueing everyone on one machine.
 * 0 disables upgrading (auto then stays on OLLAMA_DEFAULT_MODEL whenever it has a free host).
 */
const AUTO_UPGRADE_MIN_IDLE = Number(process.env.AUTO_UPGRADE_MIN_IDLE ?? 2);

export type ModelStatus = 'ready' | 'available' | 'unavailable';

export type ModelAvailability = {
  id: string;
  label: string;
  paramsB: number;
  tier: LadderModel['tier'];
  quality: number;
  status: ModelStatus;
  /** ready: loaded on a node that fits. available: fits a node, needs a pull. */
  nodesReady: number;     // fitting nodes with the model loaded
  nodesIdle: number;      // …of which have room for a chat right now
  nodesFit: number;       // fitting nodes (loaded or not)
  bestTokensPerSec: number | null;
  vramGb: number;
};

export type NetworkModels = {
  generatedAt: string;
  onlineNodes: number;
  auto: string | null;            // what "auto" resolves to right now
  autoReason: string;
  models: ModelAvailability[];
};

let cache: { at: number; data: NetworkModels } | null = null;

type LiveRow = {
  id: string; modelsLoaded: string[]; tokensServed: number;
  benchmarkScore: number | null; chainRegistered: boolean;
  allocation: unknown; vramGb: number | null; ramGb: number | null; storageGb: number | null;
};

async function liveNodes(): Promise<{ nodes: LiveRow[]; running: Map<string, string[]> }> {
  const cutoff = new Date(Date.now() - ONLINE_WINDOW_MS);
  const [nodes, busyJobs] = await Promise.all([
    prisma.node.findMany({
      where: { approved: true, status: 'active', lastHeartbeat: { gte: cutoff } },
      select: {
        id: true, modelsLoaded: true, tokensServed: true, benchmarkScore: true,
        chainRegistered: true, allocation: true, vramGb: true, ramGb: true, storageGb: true,
      },
    }),
    prisma.inferenceJob.findMany({ where: { status: 'processing' }, select: { nodeId: true, model: true } }),
  ]);
  const running = new Map<string, string[]>();
  for (const j of busyJobs) if (j.nodeId) running.set(j.nodeId, [...(running.get(j.nodeId) ?? []), j.model]);
  return { nodes, running };
}

function hasModel(n: LiveRow, id: string) {
  // Ollama reports "llama3.2:3b" or "llama3.2:3b-instruct-q4_K_M"; untagged = ":latest"
  return n.modelsLoaded.some(m => m === id || m === `${id}:latest` || m.startsWith(`${id}-`));
}

export async function getNetworkModels(): Promise<NetworkModels> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.data;
  const { nodes, running } = await liveNodes();
  // A host takes another chat while it has room, but only for the model it is running.
  const free = (nodeId: string, model: string) => {
    const now = running.get(nodeId) ?? [];
    return now.length < slotsOf(nodeId) && now.every(m => m === model);
  };

  const allocs = nodes.map(n => ({ n, a: nodeAllocation(n) }));
  // A loaded model only counts once the node passed an audit for it (lib/model-audit.ts).
  const serveOk = new Set<string>();
  await Promise.all(allocs.flatMap(({ n }) => LADDER.filter(m => hasModel(n, m.id)).map(async m => {
    const tag = n.modelsLoaded.find(x => x === m.id || x === `${m.id}:latest` || x.startsWith(`${m.id}-`)) ?? m.id;
    if (await mayServe(n.id, tag)) serveOk.add(`${n.id}|${m.id}`);
  })));

  const models: ModelAvailability[] = LADDER.map(m => {
    let nodesFit = 0, nodesReady = 0, nodesIdle = 0;
    let best: number | null = null;
    for (const { n, a } of allocs) {
      const fit = fitOn(m, { vramGb: a.vram, ramGb: a.ram, threads: a.cpu });
      if (!fit) continue;
      nodesFit++;
      if (hasModel(n, m.id) && serveOk.has(`${n.id}|${m.id}`)) {
        nodesReady++;
        if (free(n.id, m.id)) nodesIdle++;
        best = Math.max(best ?? 0, fit.tokensPerSec);
      }
    }
    const status: ModelStatus = nodesReady > 0 ? 'ready'
      : nodesFit > 0 ? 'available'
      : 'unavailable';
    return {
      id: m.id, label: m.label, paramsB: m.paramsB, tier: m.tier, quality: m.quality, status,
      nodesReady, nodesIdle, nodesFit, bestTokensPerSec: best ? Math.round(best) : null, vramGb: m.vramGb,
    };
  });

  // auto: best model with an idle node that already has it; else best loaded anywhere (queues briefly)
  const byQuality = [...models].sort((a, b) => b.quality - a.quality);
  // The operator's default (OLLAMA_DEFAULT_MODEL) wins whenever a free node has it loaded.
  const preferredId = process.env.OLLAMA_DEFAULT_MODEL?.trim();
  const preferred = models.find(m => m.id === preferredId && m.status === 'ready' && m.nodesIdle > 0);
  const upgrade = AUTO_UPGRADE_MIN_IDLE > 0
    ? byQuality.find(m => m.status === 'ready' && m.nodesIdle >= AUTO_UPGRADE_MIN_IDLE && m.quality > (preferred?.quality ?? 0))
    : undefined;
  const idle = byQuality.find(m => m.status === 'ready' && m.nodesIdle > 0);
  const loaded = byQuality.find(m => m.status === 'ready');
  const pick = upgrade ?? preferred;
  const auto = pick?.id ?? idle?.id ?? loaded?.id ?? null;
  const autoReason = upgrade
    ? `${upgrade.label}: the network has ${upgrade.nodesIdle} free hosts for this bigger model`
    : preferred
    ? `${preferred.label}: network default, free node ready`
    : idle
    ? `${idle.label}: best model with a free node right now`
    : loaded
      ? `${loaded.label}: best loaded model; all its nodes are busy, so it may queue`
      : 'No node has a model loaded yet';

  const data: NetworkModels = {
    generatedAt: new Date().toISOString(),
    onlineNodes: nodes.length,
    auto,
    autoReason,
    models,
  };
  cache = { at: Date.now(), data };
  return data;
}

/**
 * Resolve a requested model name: "auto"/empty → the best model available right now. A subscriber
 * with model plans gets their best plan model that a host can serve, so an upgrade of "auto" never
 * moves them off the model they paid for.
 */
export async function resolveModelName(requested: string | undefined | null, planModels: string[] = []): Promise<string> {
  if (requested && requested !== 'auto') return requested;
  const net = await getNetworkModels();
  if (planModels.length) {
    const ready = net.models.filter(m => m.status === 'ready' && planModels.includes(m.id)).sort((a, b) => b.quality - a.quality);
    if (ready[0]) return ready[0].id;
  }
  return net.auto ?? process.env.OLLAMA_DEFAULT_MODEL ?? 'qwen2.5:7b';
}
