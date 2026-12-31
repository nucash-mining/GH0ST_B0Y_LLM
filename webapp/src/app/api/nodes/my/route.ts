import { getSession } from '@/lib/session';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';
import { computersOf, operatorOf, withToken } from '@/lib/operator';
import { cleanAddress, cleanInt, cleanText, readJson } from '@/lib/guard';
import { sanitizeAllocation } from '@/lib/hardware-pricing';

export async function GET(req: NextRequest) {
  const session = await getSession(req);
  if (!session?.user) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const operatorEmail = operatorOf(session.user);

  try {
    const nodes = operatorEmail ? await Promise.all((await computersOf(operatorEmail)).map(withToken)) : [];

    // `node` is the most recently seen one, for clients from before several computers were possible.
    return Response.json({ node: nodes[0] ?? null, nodes });
  } catch (err) {
    console.error('[/api/nodes/my]', err);
    return Response.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  const session = await getSession(req);
  if (!session?.user) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const operatorEmail = operatorOf(session.user);

  const read = await readJson(req);
  if ('error' in read) return read.error;
  const { body } = read;
  const name = cleanText(body.name, 60), payout = cleanAddress(body.walletAddress);
  const gpuModel = cleanText(body.gpuModel), vramGb = cleanInt(body.vramGb, 4096), storageGb = cleanInt(body.storageGb, 10_000_000);
  const allocation = body.allocation !== undefined ? sanitizeAllocation(body.allocation) : undefined;
  const hoursPerDay = body.hoursPerDay !== undefined
    ? Math.min(24, Math.max(1, Math.round(Number(body.hoursPerDay) || 24)))
    : undefined;

  try {
    const mine = operatorEmail ? await computersOf(operatorEmail) : [];
    if (!body.nodeId && mine.length > 1) {
      return Response.json({ error: 'You have several computers: say which one with nodeId' }, { status: 400 });
    }
    const existing = body.nodeId ? mine.find(n => n.id === body.nodeId) : mine[0];

    if (!existing) {
      return Response.json({ error: 'No node found for this account' }, { status: 404 });
    }

    const node = await prisma.node.update({
      where: { id: existing.id },
      data: {
        ...(name ? { name } : {}),
        ...(gpuModel !== undefined ? { gpuModel } : {}),
        ...(vramGb !== undefined ? { vramGb } : {}),
        ...(storageGb !== undefined ? { storageGb } : {}),
        ...(payout ? { walletAddress: payout } : {}),
        ...(allocation ? { allocation } : {}),
        ...(hoursPerDay ? { hoursPerDay } : {}),
      },
    });

    return Response.json({ node });
  } catch (err) {
    console.error('[/api/nodes/my PATCH]', err);
    return Response.json({ error: 'Internal server error' }, { status: 500 });
  }
}
