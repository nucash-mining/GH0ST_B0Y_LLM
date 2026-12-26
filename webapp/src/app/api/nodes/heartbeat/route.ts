import { getAgentNode } from '@/lib/node-auth';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';
import { listModels } from '@/lib/ollama';
import { isDirectlyReachable, sanitizeModelList } from '@/lib/host-reach';
import { nodeAllocation } from '@/lib/market';
import { provenAllocation, sanitizeAllocation } from '@/lib/hardware-pricing';
import { recordUptime, maybeSettle } from '@/lib/payout';
import { noteHostContact } from '@/lib/host-online';
import { servableModels } from '@/lib/network-power';
import { maybeAudit, referenceModels, AUDIT_ENFORCE } from '@/lib/model-audit';
import { modelsForAllocation, upgradesForAllocation } from '@/lib/model-ladder';
import { recordModelUptime } from '@/lib/plan-payouts';

export async function POST(req: NextRequest) {
  const auth = req.headers.get('authorization')?.replace('Bearer ', '').trim();
  if (!auth) return Response.json({ error: 'Missing token' }, { status: 401 });

  const body = await req.json().catch(() => ({}));
  const {
    ollamaUrl: reportedUrl,
    peerUrl,
    gpuModel,
    cpuModel,
    vramGb,
    ramGb,
    hardwareFingerprint,
    benchmarkScore,
    agentVersion,
    storageGb,
  } = body;

  const node = await getAgentNode(req);

  if (!node) return Response.json({ error: 'Node not found' }, { status: 404 });

  // The operator can change what they share from the agent itself (desktop node manager):
  // the agent token already controls this node, so it may set this node's allocation.
  // Never more than the hardware reported.
  let allocationUpdate: Record<string, unknown> = {};
  if (body.allocation && typeof body.allocation === 'object') {
    const a = sanitizeAllocation(body.allocation);
    const v = vramGb ?? node.vramGb, r = ramGb ?? node.ramGb, st = storageGb ?? node.storageGb;
    if (v != null) a.vram = Math.min(a.vram, v);
    if (r != null) a.ram = Math.min(a.ram, r);
    if (st != null) a.storage = Math.min(a.storage, st);
    const resources = [a.vram > 0 && 'gpu', a.cpu > 0 && 'cpu', a.ram > 0 && 'ram', a.storage > 0 && 'storage',
      a.bandwidth > 0 && 'bandwidth'].filter(Boolean) as string[];
    allocationUpdate = { allocation: a, resources };
  }
  const hours = Number(body.hoursPerDay);
  if (Number.isFinite(hours) && hours >= 1) allocationUpdate.hoursPerDay = Math.min(24, Math.round(hours));

  const ollamaUrl   = reportedUrl ?? node.ollamaUrl;
  // Ask the host's Ollama only when the oracle really reaches THAT host; a loopback or
  // LAN URL would list the oracle's own models instead. Otherwise trust what the agent
  // reports about its own Ollama (it only receives jobs for models it really runs:
  // a job for a missing model fails and earns nothing).
  const reported = sanitizeModelList(body.models);
  const modelsLoaded = isDirectlyReachable(ollamaUrl)
    ? await listModels(ollamaUrl).catch(() => reported ?? node.modelsLoaded)
    : (reported ?? node.modelsLoaded);

  const now = new Date();
  noteHostContact(node);   // first contact after being offline → host_online blocks
  const updated = await prisma.node.update({
    where: { id: node.id },
    data: {
      lastHeartbeat: now,
      uptimeMarkAt:  now,
      status:        'active',
      modelsLoaded,
      ...(ollamaUrl            ? { ollamaUrl }            : {}),
      ...(peerUrl              ? { peerUrl }              : {}),
      ...(gpuModel             ? { gpuModel }             : {}),
      ...(cpuModel             ? { cpuModel }             : {}),
      ...(vramGb               ? { vramGb }               : {}),
      ...(ramGb                ? { ramGb }                : {}),
      ...(hardwareFingerprint  ? { hardwareFingerprint }  : {}),
      ...(benchmarkScore       ? { benchmarkScore }       : {}),
      ...(agentVersion         ? { agentVersion }         : {}),
      ...(typeof storageGb === 'number' && storageGb > 0 ? { storageGb: Math.round(storageGb) } : {}),
      ...allocationUpdate,
    },
  });

  // Hardware kept online this epoch → availability pay, for the part its checked models prove.
  const servable = await servableModels(updated).catch(() => [] as string[]);
  const serving = servable.length > 0;
  // Uptime is measured between heartbeats (uptimeMarkAt). lastHeartbeat can't be used: every job poll
  // (every few seconds) also moves it, which made each heartbeat count only those few seconds.
  const prevMark = node.uptimeMarkAt ?? null;
  await recordUptime(node.id, prevMark, now, provenAllocation(nodeAllocation(updated), servable), serving).catch(err => console.error('[uptime]', err));
  // Per-model availability: splits the host share of a subscription whose subscriber used nothing.
  await recordModelUptime(node.id, prevMark, now, servable).catch(err => console.error('[model-uptime]', err));
  maybeAudit();
  const verifiable = await referenceModels().catch(() => new Map<string, string>());
  void maybeSettle();

  // Return peer list so the agent knows who else is online
  const peers = await prisma.node.findMany({
    where: {
      approved:      true,
      status:        'active',
      lastHeartbeat: { gte: new Date(Date.now() - 5 * 60 * 1000) },
      id:            { not: node.id },
      peerUrl:       { not: null },
    },
    select: { id: true, peerUrl: true, vramGb: true, modelsLoaded: true },
    take: 20,
  });

  return Response.json({
    ok:          true,
    modelsLoaded,
    nodeId:      node.id,
    chainRegistered: node.chainRegistered,
    peers,
    // What the operator chose to share; the agent enforces vram/cpu limits.
    allocation:  nodeAllocation(updated),
    // Models that run smoothly on that allocation; the agent pulls any it's missing.
    // Only models the network can verify (so they can earn); bigger ones it could run are listed as upgrades.
    recommendedModels: modelsForAllocation(nodeAllocation(updated), m => verifiable.has(m) || !AUDIT_ENFORCE),
    upgradeModels: AUDIT_ENFORCE ? upgradesForAllocation(nodeAllocation(updated), m => verifiable.has(m)) : [],
    hoursPerDay: updated.hoursPerDay,
  });
}
