import type { NextRequest } from 'next/server';
import { getSession } from './session';
import { operatorOf } from './operator';
import { prisma } from './prisma';
import { allow, clientIp, tooMany } from './guard';

/** The signed-in wallet behind a chat request, within its limits. Chat spends a plan that belongs to a wallet. */
export async function chatAccount(req: NextRequest, bucket: string, perMinute: number) {
  const session = await getSession(req);
  if (!session?.user?.id) return { error: Response.json({ error: 'Unauthorized' }, { status: 401 }) };
  if (!session.user.walletAddress) {
    return { error: Response.json({ error: 'Chat is tied to your wallet: sign in with your wallet to use your plan' }, { status: 403 }) };
  }
  if (!allow(`${bucket}:u:${session.user.id}`, perMinute) || !allow(`${bucket}:ip:${clientIp(req)}`, perMinute * 3)) return { error: tooMany() };
  return { userId: session.user.id, operator: operatorOf(session.user) ?? '' };
}

export async function activePlanModels(userId: string): Promise<string[]> {
  const now = new Date();
  const plans = await prisma.modelPlan.findMany({
    where: { userId, activeUntil: { gt: now }, periodEnd: { gt: now }, creditsRemaining: { gt: 0 } }, select: { model: true },
  }).catch(() => [] as { model: string }[]);
  return plans.map(p => p.model);
}
