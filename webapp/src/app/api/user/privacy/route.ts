import { NextRequest } from 'next/server';
import { getSession } from '@/lib/session';
import { prisma } from '@/lib/prisma';

export const dynamic = 'force-dynamic';

/** GET/PATCH /api/user/privacy — { privateMode: boolean } */
export async function GET(req: NextRequest) {
  const session = await getSession(req);
  if (!session?.user?.id) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  const user = await prisma.user.findUnique({ where: { id: session.user.id }, select: { privateMode: true } });
  return Response.json({ privateMode: !!user?.privateMode });
}

export async function PATCH(req: NextRequest) {
  const session = await getSession(req);
  if (!session?.user?.id) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  const { privateMode } = await req.json().catch(() => ({}));
  if (typeof privateMode !== 'boolean') return Response.json({ error: 'privateMode must be boolean' }, { status: 400 });

  const user = await prisma.user.update({
    where: { id: session.user.id },
    data: { privateMode },
    select: { privateMode: true },
  });

  // Turning private mode on also erases content of this user's finished queued jobs.
  if (privateMode) {
    await prisma.inferenceJob.updateMany({
      where: { userId: session.user.id, status: { in: ['completed', 'failed'] } },
      data: { messages: [], result: null },
    });
  }
  return Response.json(user);
}
