import { Prisma } from '@prisma/client';
import { prisma } from './prisma';
import { planCredits, type Plan } from './billing';

const PERIOD_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Grant one paid month of a plan. Shared by crypto and Stripe payments.
 * `paymentRef` (tx hash or Stripe invoice/session id) is unique, so a retried
 * webhook or a re-submitted tx can never grant twice.
 * Renewing while active extends the period and stacks the allowance.
 */
export async function grantPlanPeriod(opts: {
  userId: string;
  plan: Plan;
  amountUsd: number;
  method: 'crypto' | 'stripe' | 'watt';
  /** Paid months in one payment (WATT subscriptions can buy up to 12 at once). */
  periods?: number;
  txHash?: string;
  externalId?: string;
  stripeSubscriptionId?: string;
}): Promise<{ granted: boolean; creditsRemaining?: number; periodEnd?: Date | null }> {
  const periods = Math.max(1, Math.floor(opts.periods ?? 1));
  const credits = planCredits(opts.plan) * periods;
  const now = new Date();
  try {
    const sub = await prisma.$transaction(async tx => {
      await tx.payment.create({
        data: {
          userId: opts.userId,
          amount: opts.amountUsd,
          currency: opts.method === 'crypto' ? 'eth' : opts.method === 'watt' ? 'watt' : 'usd',
          method: `subscription:${opts.plan.id}`,
          tokensAdded: credits,
          status: 'completed',
          txHash: opts.txHash,
          externalId: opts.externalId,
        },
      });
      const existing = await tx.subscription.findUnique({ where: { userId: opts.userId } });
      const stillActive = !!existing && existing.status === 'active' && !!existing.periodEnd && existing.periodEnd > now;
      const periodEnd = new Date((stillActive ? existing!.periodEnd!.getTime() : now.getTime()) + PERIOD_MS * periods);
      return tx.subscription.upsert({
        where: { userId: opts.userId },
        create: {
          userId: opts.userId, plan: opts.plan.id, status: 'active', tokensPerMonth: planCredits(opts.plan),
          creditsRemaining: credits, periodEnd, priceUsd: opts.plan.priceUsd,
          stripeSubscriptionId: opts.stripeSubscriptionId,
        },
        update: {
          plan: opts.plan.id, status: 'active', tokensPerMonth: planCredits(opts.plan), priceUsd: opts.plan.priceUsd, periodEnd,
          creditsRemaining: stillActive ? { increment: credits } : credits,
          ...(opts.stripeSubscriptionId ? { stripeSubscriptionId: opts.stripeSubscriptionId } : {}),
        },
      });
    });
    return { granted: true, creditsRemaining: sub.creditsRemaining, periodEnd: sub.periodEnd };
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return { granted: false };
    throw e;
  }
}
