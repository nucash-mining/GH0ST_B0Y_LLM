import { getSession } from '@/lib/session';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';
import { listModels, isOllamaRunning } from '@/lib/ollama';
import { newAgentToken } from '@/lib/node-auth';
import { MAX_COMPUTERS, computersOf, freeName, operatorOf } from '@/lib/operator';

export async function POST(req: NextRequest) {
  const session = await getSession(req);
  if (!session?.user) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // wallet-auth users have no email — derive a stable identifier from their address
  const operatorEmail = operatorOf(session.user);

  if (!operatorEmail) {
    return Response.json({ error: 'Unauthorized: no email or wallet found in session' }, { status: 401 });
  }

  const { nodeId, ollamaUrl, name, gpuModel, vramGb, storageGb, walletAddress } = await req.json();

  if (!ollamaUrl || !name) {
    return Response.json({ error: 'ollamaUrl and name are required' }, { status: 400 });
  }

  const reachable = await isOllamaRunning(ollamaUrl);
  if (!reachable) {
    return Response.json({ error: 'Cannot reach Ollama at the provided URL' }, { status: 400 });
  }

  const modelsLoaded = await listModels(ollamaUrl);

  const data = { ollamaUrl, name, gpuModel, vramGb, storageGb, walletAddress: walletAddress || undefined, modelsLoaded, lastHeartbeat: new Date() };
  const mine = await computersOf(operatorEmail);
  const own = nodeId ? mine.find(n => n.id === nodeId) : undefined;
  if (nodeId && !own) return Response.json({ error: 'That computer is not on this account' }, { status: 404 });
  if (!own && mine.length >= MAX_COMPUTERS) {
    return Response.json({ error: `An account can have up to ${MAX_COMPUTERS} computers` }, { status: 409 });
  }

  const node = own
    ? await prisma.node.update({ where: { id: own.id }, data })
    : await prisma.node.create({
        data: {
          ...data, operatorEmail, name: freeName(name, mine.map(n => n.name)),
          status: 'pending', approved: false, agentToken: newAgentToken(),
        },
      });

  return Response.json({ node });
}
