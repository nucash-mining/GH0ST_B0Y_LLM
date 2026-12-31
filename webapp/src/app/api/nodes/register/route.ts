import { getSession } from '@/lib/session';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';
import { cleanAddress, cleanInt, cleanText, LOCAL_OLLAMA, readJson } from '@/lib/guard';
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

  const read = await readJson(req);
  if ('error' in read) return read.error;
  const { body } = read;
  const nodeId = typeof body.nodeId === 'string' ? body.nodeId : undefined;
  const name = cleanText(body.name, 60);
  if (!name) return Response.json({ error: 'name is required' }, { status: 400 });

  // The model engine stays on the computer's own loopback address. Models come from its agent.
  const data = {
    name, ollamaUrl: LOCAL_OLLAMA, gpuModel: cleanText(body.gpuModel), vramGb: cleanInt(body.vramGb, 4096),
    storageGb: cleanInt(body.storageGb, 10_000_000), walletAddress: cleanAddress(body.walletAddress),
  };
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
          ...data, operatorEmail, modelsLoaded: [], name: freeName(name, mine.map(n => n.name)),
          status: 'pending', approved: false, agentToken: newAgentToken(),
        },
      });

  return Response.json({ node });
}
