/**
 * live-hardware.ts — what hosts share, what is in use now, and what is free.
 *
 * Agents send a reading every few seconds (/api/nodes/live). Readings are kept in memory only.
 * "In use" is the model of the job a host is running; "free" never counts more than the machine
 * really has left, so a host whose owner is playing a game shows less GPU memory.
 */
import { prisma } from './prisma';
import { nodeAllocation } from './market';
import { mayServe } from './model-audit';
import { allocationCanRun, LADDER_BY_ID, modelVramGb } from './model-ladder';
import { jobRef } from './genesis-ledger';
import { cleanNum, shared } from './guard';
import { slotsOf } from './host-slots';
import { hostSpeeds, pingOf } from './host-speed';

const ONLINE_MS = 5 * 60_000;
const LIVE_MS = 45_000;

export type LiveSample = {
  at: number; gpuUtil: number | null; vramUsedMb: number | null; vramTotalMb: number | null; engineVramMb: number | null;
  cpuPct: number | null; ramUsedMb: number | null; ramTotalMb: number | null; powerW: number | null; tempC: number | null;
};
const samples = () => shared('live', () => new Map<string, LiveSample>());

export function saveSample(nodeId: string, raw: Record<string, unknown>): void {
  samples().set(nodeId, {
    at: Date.now(), gpuUtil: cleanNum(raw.gpuUtil, 100), vramUsedMb: cleanNum(raw.vramUsedMb, 4e6), vramTotalMb: cleanNum(raw.vramTotalMb, 4e6),
    engineVramMb: cleanNum(raw.engineVramMb, 4e6),
    cpuPct: cleanNum(raw.cpuPct, 100), ramUsedMb: cleanNum(raw.ramUsedMb, 64e6), ramTotalMb: cleanNum(raw.ramTotalMb, 64e6),
    powerW: cleanNum(raw.powerW, 20_000), tempC: cleanNum(raw.tempC, 150),
  });
}
export function liveSample(nodeId: string): LiveSample | null {
  const s = samples().get(nodeId);
  return s && Date.now() - s.at < LIVE_MS ? s : null;
}

/** Hardware one process used, as measured by its host. */
export type JobUsage = {
  seconds: number; gpuSeconds: number | null; cpuSeconds: number | null;
  vramMb: number | null; ramMb: number | null; energyWh: number | null; tokensPerSec: number | null;
};
/** A host measures itself, so nothing may exceed what it shares or the time the job took. */
/** Only what the hardware did. The stored row also holds the chat's bill, which is nobody else's business. */
const publicUsage = (u: JobUsage | null): JobUsage | null => u && {
  seconds: u.seconds, gpuSeconds: u.gpuSeconds, cpuSeconds: u.cpuSeconds, vramMb: u.vramMb, ramMb: u.ramMb, energyWh: u.energyWh, tokensPerSec: u.tokensPerSec,
};

export function cleanUsage(raw: unknown, node: Parameters<typeof nodeAllocation>[0], elapsedMs: number): JobUsage {
  const u = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const s = Math.max(0, elapsedMs / 1000);
  const threads = Math.max(1, nodeAllocation(node).cpu);
  const seconds = cleanNum(u.seconds, s) ?? s;
  return {
    seconds, gpuSeconds: cleanNum(u.gpuSeconds, seconds), cpuSeconds: cleanNum(u.cpuSeconds, seconds * threads),
    vramMb: cleanNum(u.vramMb, (node.vramGb ?? 0) * 1024), ramMb: cleanNum(u.ramMb, (node.ramGb ?? 0) * 1024),
    energyWh: cleanNum(u.energyWh, seconds * 2000 / 3600), tokensPerSec: cleanNum(u.tokensPerSec, 2000),
  };
}

type Amount = { vram: number; cpu: number; ram: number; storage: number; bandwidth: number };
const NONE: Amount = { vram: 0, cpu: 0, ram: 0, storage: 0, bandwidth: 0 };
const KEYS = Object.keys(NONE) as (keyof Amount)[];
const r1 = (n: number) => Math.round(n * 10) / 10;

/** Hardware a model takes on this host while it answers. */
function footprint(model: string, a: Amount): Amount {
  const onGpu = a.vram >= modelVramGb(model);
  return { ...NONE, vram: onGpu ? modelVramGb(model) : 0, ram: onGpu ? Math.min(1, a.ram) : Math.min(a.ram, LADDER_BY_ID[model]?.ramGb ?? a.ram), cpu: onGpu ? Math.min(1, a.cpu) : a.cpu };
}

export async function hardwareSnapshot() {
  const now = Date.now();
  const [nodes, open, recent] = await Promise.all([
    prisma.node.findMany({
      where: { approved: true },
      select: { id: true, name: true, gpuModel: true, cpuModel: true, vramGb: true, ramGb: true, storageGb: true, allocation: true, modelsLoaded: true, lastHeartbeat: true, chainRegistered: true, msgPubKey: true },
    }),
    prisma.inferenceJob.findMany({
      where: { status: { in: ['pending', 'processing'] }, createdAt: { gte: new Date(now - 30 * 60_000) } },
      select: { id: true, nodeId: true, targetNodeId: true, model: true, status: true, claimedAt: true },
    }),
    prisma.inferenceJob.findMany({
      where: { status: 'completed', completedAt: { gte: new Date(now - 24 * 3600_000) }, claimedAt: { not: null }, nodeId: { not: null } },
      orderBy: { completedAt: 'desc' }, take: 8,
      select: { id: true, nodeId: true, model: true, claimedAt: true, completedAt: true, usage: true },
    }),
  ]);

  const speeds = await hostSpeeds();
  const shared_ = { ...NONE }, inUse = { ...NONE }, free = { ...NONE };
  const hosts = await Promise.all(nodes.map(async n => {
    const online = !!n.lastHeartbeat && now - n.lastHeartbeat.getTime() < ONLINE_MS;
    const a: Amount = nodeAllocation(n);
    const answering = open.filter(j => j.status === 'processing' && j.nodeId === n.id), running = answering[0];   // all of one model
    const slots = slotsOf(n.id);
    const live = online ? liveSample(n.id) : null;
    const used = online && running ? footprint(running.model, a) : NONE;
    const left = { ...NONE };
    if (online) for (const k of KEYS) left[k] = Math.max(0, a[k] - used[k]);
    // The owner's own programs take memory too. What the engine itself holds is there for the next job.
    if (live?.vramTotalMb && live.vramUsedMb != null) {
      const others = Math.max(0, live.vramUsedMb - (live.engineVramMb ?? 0));
      left.vram = Math.min(left.vram, Math.max(0, live.vramTotalMb - others) / 1024);
    }
    if (live?.ramTotalMb && live.ramUsedMb != null) left.ram = Math.min(left.ram, Math.max(0, live.ramTotalMb - live.ramUsedMb) / 1024);
    const ready = online ? (await Promise.all(n.modelsLoaded.map(async m => (allocationCanRun(a, m) && await mayServe(n.id, m) ? m : null)))).filter((m): m is string => !!m) : [];
    if (online) for (const k of KEYS) { shared_[k] += a[k]; inUse[k] += used[k]; free[k] += left[k]; }
    return {
      id: n.id, name: n.name, gpu: n.gpuModel, cpu: n.cpuModel, online, onChain: n.chainRegistered,
      sealed: !!n.msgPubKey, busy: answering.length >= slots, answering: answering.length, slots, waiting: open.filter(j => j.status === 'pending' && j.targetNodeId === n.id).length,
      models: ready, shared: a, inUse: used, free: Object.fromEntries(KEYS.map(k => [k, r1(left[k])])) as Amount,
      pingMs: online ? pingOf(n.id) : null,
      speeds: online ? Object.fromEntries(ready.flatMap(m => { const s = speeds.get(`${n.id}|${m}`); return s ? [[m, r1(s.tokensPerSec)]] : []; })) as Record<string, number> : {},
      live: live && { ...live, ageSec: Math.round((now - live.at) / 1000) },
    };
  }));
  hosts.sort((x, y) => Number(y.online) - Number(x.online) || y.shared.vram - x.shared.vram);

  const byId = new Map(hosts.map(h => [h.id, h]));
  const share = (part: number, whole: number) => (whole > 0 ? Math.min(100, r1(part / whole * 100)) : null);
  const describe = (j: { id: string; nodeId: string | null; model: string }, status: 'running' | 'done', seconds: number, usage: JobUsage | null) => {
    const h = j.nodeId ? byId.get(j.nodeId) : undefined;
    const f = h ? footprint(j.model, h.shared) : NONE;
    const vram = usage?.vramMb != null ? usage.vramMb / 1024 : f.vram;
    return {
      ref: jobRef(j.id).slice(0, 10), host: h?.name ?? 'host', model: j.model, status, seconds: r1(seconds),
      vramGb: r1(vram), ofHostPct: share(vram, h?.shared.vram ?? 0), ofNetworkPct: share(vram, shared_.vram), usage: publicUsage(usage),
    };
  };
  const processes = [
    ...open.filter(j => j.status === 'processing' && j.claimedAt).map(j => describe(j, 'running', (now - j.claimedAt!.getTime()) / 1000, null)),
    ...recent.map(j => describe(j, 'done', (j.completedAt!.getTime() - j.claimedAt!.getTime()) / 1000, j.usage as JobUsage | null)),
  ];
  const round = (x: Amount) => Object.fromEntries(KEYS.map(k => [k, r1(x[k])])) as Amount;
  return {
    at: new Date(now).toISOString(),
    totals: { hosts: hosts.length, online: hosts.filter(h => h.online).length, ready: hosts.filter(h => h.models.length && h.sealed && !h.busy).length, shared: round(shared_), inUse: round(inUse), free: round(free) },
    hosts, processes,
  };
}
export type HardwareSnapshot = Awaited<ReturnType<typeof hardwareSnapshot>>;

