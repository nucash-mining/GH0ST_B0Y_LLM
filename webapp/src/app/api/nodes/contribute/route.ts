import { getSession } from '@/lib/session';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';
import { newAgentToken } from '@/lib/node-auth';
import { MAX_COMPUTERS, computersOf, freeName, operatorOf, withToken } from '@/lib/operator';
import { cleanAddress, cleanInt, cleanText, LOCAL_OLLAMA, readJson } from '@/lib/guard';
import { sanitizeAllocation } from '@/lib/hardware-pricing';

export async function POST(req: NextRequest) {
  const session = await getSession(req);
  if (!session?.user) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const operatorEmail = operatorOf(session.user);

  if (!operatorEmail) {
    return Response.json({ error: 'Unauthorized: no email or wallet in session' }, { status: 401 });
  }

  const read = await readJson(req);
  if ('error' in read) return read.error;
  const { body } = read;
  const name = cleanText(body.name, 60);
  const walletAddress = cleanAddress(body.walletAddress), gpuModel = cleanText(body.gpuModel), cpuModel = cleanText(body.cpuModel);
  const vramGb = cleanInt(body.vramGb, 4096), ramGb = cleanInt(body.ramGb, 65536), storageGb = cleanInt(body.storageGb, 10_000_000);
  const allocation = sanitizeAllocation(body.allocation);
  const hoursPerDay = Math.min(24, Math.max(1, Math.round(Number(body.hoursPerDay) || 24)));

  // Can't share more than you have (when specs are given).
  if (vramGb != null) allocation.vram = Math.min(allocation.vram, vramGb);
  if (ramGb != null) allocation.ram = Math.min(allocation.ram, ramGb);
  if (storageGb != null) allocation.storage = Math.min(allocation.storage, storageGb);

  // Legacy `resources` tags, derived from the allocation.
  const resources: string[] = Array.isArray(body.resources) && body.resources.length
    ? body.resources.filter((r): r is string => typeof r === 'string' && ['gpu', 'cpu', 'ram', 'storage', 'bandwidth', 'relay'].includes(r))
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

  const specs = { walletAddress, resources, allocation, hoursPerDay, gpuModel, cpuModel, vramGb, ramGb, storageGb };
  const mine = await computersOf(operatorEmail);

  // Change one of your computers.
  if (body.nodeId) {
    const own = mine.find(n => n.id === body.nodeId);
    if (!own) return Response.json({ error: 'That computer is not on this account' }, { status: 404 });
    const node = await withToken(await prisma.node.update({ where: { id: own.id }, data: { name, ...specs } }));
    return Response.json({ node, agentToken: node.agentToken });
  }

  // Sent the form again before the computer ever connected: same computer, same token.
  const waiting = mine.find(n => n.name === name && !n.lastHeartbeat && n.agentToken);
  if (waiting) {
    const node = await prisma.node.update({ where: { id: waiting.id }, data: specs });
    return Response.json({ node, agentToken: node.agentToken });
  }

  if (mine.length >= MAX_COMPUTERS) {
    return Response.json({ error: `An account can have up to ${MAX_COMPUTERS} computers` }, { status: 409 });
  }

  // Another computer: its own record and token. Auto-approved, since it only gets paid work after
  // passing the model checks.
  const node = await prisma.node.create({
    data: {
      operatorEmail,
      ollamaUrl: LOCAL_OLLAMA,
      name: freeName(name, mine.map(n => n.name)),
      nodeType: 'pc',
      status: 'pending',
      approved: true,
      ...specs,
      modelsLoaded: [],
      agentToken: newAgentToken(),
    },
  });

  return Response.json({ node, agentToken: node.agentToken });
}
