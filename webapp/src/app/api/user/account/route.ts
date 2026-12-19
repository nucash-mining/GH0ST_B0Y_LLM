import { NextRequest } from 'next/server';
import { getSession } from '@/lib/session';
import { prisma } from '@/lib/prisma';

export const dynamic = 'force-dynamic';

/** Everything the /account page shows, in one call. */
export async function GET(req: NextRequest) {
  const session = await getSession(req);
  if (!session?.user?.id) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  const userId = session.user.id;

  const [balance, subscription, recentUsage, recentPayments, totalUsed] = await Promise.all([
    prisma.tokenBalance.findUnique({ where: { userId } }),
    prisma.subscription.findUnique({ where: { userId } }),
    prisma.usageLog.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 10 }),
    prisma.payment.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 5 }),
    prisma.usageLog.aggregate({ where: { userId }, _sum: { tokensUsed: true } }),
  ]);

  return Response.json({
    user: session.user,
    balance: balance?.balance ?? 0,
    totalUsed: totalUsed._sum.tokensUsed ?? 0,
    subscription: subscription
      ? { plan: subscription.plan, tokensPerMonth: subscription.tokensPerMonth }
      : null,
    recentUsage: recentUsage.map(l => ({
      id: l.id,
      createdAt: l.createdAt,
      model: l.model,
      tokensUsed: l.tokensUsed,
    })),
    recentPayments: recentPayments.map(p => ({
      id: p.id,
      createdAt: p.createdAt,
      method: p.method,
      tokensAdded: p.tokensAdded,
    })),
  });
}
