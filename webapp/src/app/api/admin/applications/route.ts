import { getSession, isAdmin } from '@/lib/session';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';

export async function GET(req: NextRequest) {
  const session = await getSession(req);
  if (!isAdmin(session)) {
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  }

  const applications = await prisma.nodeApplication.findMany({
    orderBy: { createdAt: 'desc' },
  });

  return Response.json({ applications });
}

export async function PATCH(req: NextRequest) {
  const session = await getSession(req);
  if (!isAdmin(session)) {
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  }

  const { applicationId, status } = await req.json();
  if (!applicationId || !status) {
    return Response.json({ error: 'applicationId and status required' }, { status: 400 });
  }

  const application = await prisma.nodeApplication.update({
    where: { id: applicationId },
    data: { status },
  });

  return Response.json({ application });
}
