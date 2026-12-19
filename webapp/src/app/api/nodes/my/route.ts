import { getSession } from '@/lib/session';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';
import { newAgentToken } from '@/lib/node-auth';
import { sanitizeAllocation } from '@/lib/hardware-pricing';

export async function GET(req: NextRequest) {
  const session = await getSession(req);
  if (!session?.user) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const operatorEmail = session.user.email
    ?? (session.user.walletAddress ? `${session.user.walletAddress}@wallet.ghost` : null);

  try {
    const node = await prisma.node.findFirst({
      where: operatorEmail ? { operatorEmail } : { id: 'none' },
      include: {
        earnings: { orderBy: { createdAt: 'desc' }, take: 5 },
      },
    });

    // Nodes registered before agent tokens existed get one now (owner-only response).
    if (node && !node.agentToken) {
      node.agentToken = (await prisma.node.update({
        where: { id: node.id },
        data: { agentToken: newAgentToken() },
        select: { agentToken: true },
      })).agentToken;
    }

    return Response.json({ node: node ?? null });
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

  const operatorEmail = session.user.email
    ?? (session.user.walletAddress ? `${session.user.walletAddress}@wallet.ghost` : null);

  const body = await req.json();
  const { name, ollamaUrl, gpuModel, vramGb, storageGb, walletAddress: payout } = body;
  const allocation = body.allocation !== undefined ? sanitizeAllocation(body.allocation) : undefined;
  const hoursPerDay = body.hoursPerDay !== undefined
    ? Math.min(24, Math.max(1, Math.round(Number(body.hoursPerDay) || 24)))
    : undefined;

  try {
    const existing = await prisma.node.findFirst({
      where: operatorEmail ? { operatorEmail } : { id: 'none' },
    });

    if (!existing) {
      return Response.json({ error: 'No node found for this account' }, { status: 404 });
    }

    const node = await prisma.node.update({
      where: { id: existing.id },
      data: {
        ...(name ? { name } : {}),
        ...(ollamaUrl ? { ollamaUrl } : {}),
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
