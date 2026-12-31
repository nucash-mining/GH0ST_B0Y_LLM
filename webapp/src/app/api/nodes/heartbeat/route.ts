import { getAgentNode } from '@/lib/node-auth';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';
import { sanitizeModelList } from '@/lib/host-reach';
import { nodeAllocation } from '@/lib/market';
import { provenAllocation, sanitizeAllocation } from '@/lib/hardware-pricing';
import { recordUptime, maybeSettle } from '@/lib/payout';
import { noteHostContact } from '@/lib/host-online';
import { servableModels } from '@/lib/network-power';
import { maybeAudit, referenceModels, AUDIT_ENFORCE } from '@/lib/model-audit';
import { modelsForAllocation, upgradesForAllocation } from '@/lib/model-ladder';
import { recordModelUptime } from '@/lib/plan-payouts';
import { allow, cleanInt, cleanText, LOCAL_OLLAMA, readJson, tooMany } from '@/lib/guard';
import { saveSample } from '@/lib/live-hardware';
import { isPubKey } from '@/lib/wattx-seal';
import { saveSlots } from '@/lib/host-slots';

export async function POST(req: NextRequest) {
  const node = await getAgentNode(req);
  if (!node) return Response.json({ error: 'Unknown agent token' }, { status: 401 });
  if (!allow(`beat:${node.id}`, 12)) return tooMany();
  const read = await readJson(req, 16_000);
  if ('error' in read) return read.error;
  const { body } = read;

  // Everything below is shown to other people or used in sums, so only clean values are kept.
  const gpuModel = cleanText(body.gpuModel), cpuModel = cleanText(body.cpuModel);
  const vramGb = cleanInt(body.vramGb, 4096), ramGb = cleanInt(body.ramGb, 65536), storageGb = cleanInt(body.storageGb, 10_000_000);
  const agentVersion = cleanText(body.agentVersion, 24);
  const hardwareFingerprint = typeof body.hardwareFingerprint === 'string' && /^[\w:-]{8,128}$/.test(body.hardwareFingerprint) ? body.hardwareFingerprint : undefined;
  // No key (an agent from before encrypted chat): it gets model checks but no chats.
  const msgPubKey = isPubKey(body.msgPubKey) ? body.msgPubKey : null;
  if (body.live && typeof body.live === 'object') saveSample(node.id, body.live as Record<string, unknown>);

  saveSlots(node.id, body.chats);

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

  // What the agent reports about its own Ollama. The oracle never connects to a host.
  const modelsLoaded = sanitizeModelList(body.models) ?? node.modelsLoaded;

  const now = new Date();
  noteHostContact(node);   // first contact after being offline → host_online blocks
  const updated = await prisma.node.update({
    where: { id: node.id },
    data: {
      lastHeartbeat: now,
      uptimeMarkAt:  now,
      status:        'active',
      modelsLoaded,
      ollamaUrl: LOCAL_OLLAMA,
      msgPubKey,
      ...(gpuModel             ? { gpuModel }             : {}),
      ...(cpuModel             ? { cpuModel }             : {}),
      ...(vramGb               ? { vramGb }               : {}),
      ...(ramGb                ? { ramGb }                : {}),
      ...(hardwareFingerprint  ? { hardwareFingerprint }  : {}),
      ...(agentVersion         ? { agentVersion }         : {}),
      ...(storageGb            ? { storageGb }            : {}),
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

  return Response.json({
    ok:          true,
    modelsLoaded,
    nodeId:      node.id,
    chainRegistered: node.chainRegistered,
    peers: [],   // hosts are not told each other's addresses
    // What the operator chose to share; the agent enforces vram/cpu limits.
    allocation:  nodeAllocation(updated),
    // Models that run smoothly on that allocation; the agent pulls any it's missing.
    // Only models the network can verify (so they can earn); bigger ones it could run are listed as upgrades.
    recommendedModels: modelsForAllocation(nodeAllocation(updated), m => verifiable.has(m) || !AUDIT_ENFORCE),
    upgradeModels: AUDIT_ENFORCE ? upgradesForAllocation(nodeAllocation(updated), m => verifiable.has(m)) : [],
    hoursPerDay: updated.hoursPerDay,
  });
}
