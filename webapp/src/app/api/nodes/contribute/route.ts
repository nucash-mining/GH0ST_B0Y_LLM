import { getSession } from '@/lib/session';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';
import { randomUUID } from 'crypto';
import { sanitizeAllocation } from '@/lib/hardware-pricing';

export async function POST(req: NextRequest) {
  const session = await getSession(req);
  if (!session?.user) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const operatorEmail = session.user.email
    ?? (session.user.walletAddress ? `${session.user.walletAddress}@wallet.ghost` : null);

  if (!operatorEmail) {
    return Response.json({ error: 'Unauthorized: no email or wallet in session' }, { status: 401 });
  }

  const body = await req.json();
  const { name, walletAddress, gpuModel, cpuModel, vramGb, ramGb, storageGb } = body;
  const allocation = sanitizeAllocation(body.allocation);
  const hoursPerDay = Math.min(24, Math.max(1, Math.round(Number(body.hoursPerDay) || 24)));

  // Can't share more than you have (when specs are given).
  if (vramGb != null) allocation.vram = Math.min(allocation.vram, vramGb);
  if (ramGb != null) allocation.ram = Math.min(allocation.ram, ramGb);
  if (storageGb != null) allocation.storage = Math.min(allocation.storage, storageGb);

  // Legacy `resources` tags, derived from the allocation.
  const resources: string[] = Array.isArray(body.resources) && body.resources.length
    ? body.resources
    : [
        allocation.vram > 0 && 'gpu',
        allocation.cpu > 0 && 'cpu',
        allocation.ram > 0 && 'ram',
        allocation.storage > 0 && 'storage',
        allocation.bandwidth > 0 && 'bandwidth',
      ].filter(Boolean) as string[];

  if (!name || !resources.length) {
    return Response.json({ error: 'name and at least one allocated component are required' }, { status: 400 });
  }

  const agentToken = randomUUID();

  // PC nodes get auto-approved — they only serve when Ollama is reachable
  const node = await prisma.node.upsert({
    where: { operatorEmail },
    update: {
      name,
      walletAddress,
      resources,
      allocation,
      hoursPerDay,
      gpuModel,
      cpuModel,
      vramGb,
      ramGb,
      storageGb,
    },
    create: {
      operatorEmail,
      ollamaUrl: '', // filled in by agent on first heartbeat
      name,
      nodeType: 'pc',
      status: 'pending',
      approved: true, // PC nodes auto-approved; only active when agent is running
      walletAddress,
      resources,
      allocation,
      hoursPerDay,
      gpuModel,
      cpuModel,
      vramGb,
      ramGb,
      storageGb,
      modelsLoaded: [],
      agentToken,
    },
  });

  return Response.json({ node, agentToken: node.agentToken ?? agentToken });
}
