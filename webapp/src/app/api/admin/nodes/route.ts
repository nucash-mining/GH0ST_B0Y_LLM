import { getSession, isAdmin } from '@/lib/session';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';

export async function GET(req: NextRequest) {
  const session = await getSession(req);
  if (!isAdmin(session)) {
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  }

  const nodes = await prisma.node.findMany({
    orderBy: { createdAt: 'desc' },
    include: { earnings: { orderBy: { createdAt: 'desc' }, take: 5 } },
  });

  return Response.json({ nodes });
}

export async function PATCH(req: NextRequest) {
  const session = await getSession(req);
  if (!isAdmin(session)) {
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  }

  const { nodeId, approved, status } = await req.json();
  if (!nodeId) return Response.json({ error: 'nodeId required' }, { status: 400 });

  const node = await prisma.node.update({
    where: { id: nodeId },
    data: {
      ...(approved !== undefined ? { approved } : {}),
      ...(status ? { status } : {}),
    },
  });

  return Response.json({ node });
}
