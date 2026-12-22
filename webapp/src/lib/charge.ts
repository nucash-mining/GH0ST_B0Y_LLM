import { prisma } from './prisma';
import { priceUsage, CREDITS_PER_USD, type Charge } from './billing';
import { WORK_SHARE } from './payout';
import { recordJob } from './genesis-ledger';
import { nodeAllocation } from './market';
import { randomUUID } from 'node:crypto';

/**
 * Charge a user for one completed request and pay the node that served it.
 * Subscription allowance is used first, then the credit balance.
 * The provider share (PROVIDER_SHARE × list price, however the user paid) is split:
 * WORK_SHARE goes to the serving node now; the rest is pooled and paid hourly to every node
 * keeping hardware online, by contribution and scarcity (see payout.ts).
 */
export async function chargeUsage(opts: {
  userId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  nodeId: string | null;
  private?: boolean;
  jobId?: string;              // queued job id; streamed requests get a fresh reference
  via?: 'stream' | 'queue';
}): Promise<Charge & { paidBy: string }> {
  const charge = priceUsage(opts.model, opts.inputTokens, opts.outputTokens);

  const paidBy = await prisma.$transaction(async tx => {
    let remaining = charge.credits;
    let fromSub = 0;

    const sub = await tx.subscription.findUnique({ where: { userId: opts.userId } });
    const subActive = sub && sub.status === 'active' && (!sub.periodEnd || sub.periodEnd > new Date());
    if (subActive && sub.creditsRemaining > 0) {
      fromSub = Math.min(sub.creditsRemaining, remaining);
      // Conditional decrement so two concurrent requests can't overdraw the allowance.
      const res = await tx.subscription.updateMany({
        where: { userId: opts.userId, creditsRemaining: { gte: fromSub } },
        data: { creditsRemaining: { decrement: fromSub } },
      });
      if (res.count === 0) fromSub = 0;
      remaining -= fromSub;
    }

    if (remaining > 0) {
      await tx.tokenBalance.update({
        where: { userId: opts.userId },
        data: { balance: { decrement: remaining } },
      });
    }

    const paidBy = fromSub === 0 ? 'balance' : remaining === 0 ? 'subscription' : 'mixed';
    await tx.usageLog.create({
      data: {
        userId: opts.userId,
        model: opts.model,
        tokensUsed: charge.inputTokens + charge.outputTokens,
        inputTokens: charge.inputTokens,
        outputTokens: charge.outputTokens,
        costUsd: charge.costUsd,
        creditsCharged: charge.credits,
        paidBy,
        private: !!opts.private,
      },
    });

    if (opts.nodeId) {
      await tx.node.update({
        where: { id: opts.nodeId },
        data: { tokensServed: { increment: charge.inputTokens + charge.outputTokens } },
      });
      await tx.nodeEarning.create({
        data: {
          nodeId: opts.nodeId,
          userId: opts.userId,
          tokens: charge.inputTokens + charge.outputTokens,
          usdValue: charge.providerUsd * WORK_SHARE,
          credits: Math.floor(charge.providerUsd * WORK_SHARE * CREDITS_PER_USD),
          kind: 'work',
        },
      });
    }
    return paidBy;
  });

  if (opts.nodeId) {
    // Record on the 7 chains (fire-and-forget; never blocks billing).
    const nodeId = opts.nodeId;
    void prisma.node.findUnique({ where: { id: nodeId }, select: { allocation: true, vramGb: true, ramGb: true, storageGb: true } })
      .then(n => recordJob({
        jobId: opts.jobId ?? randomUUID(), nodeId, model: opts.model,
        inputTokens: charge.inputTokens, outputTokens: charge.outputTokens,
        onGpu: !!n && nodeAllocation(n).vram > 0, via: opts.via ?? 'stream',
      }))
      .catch(err => console.error('[genesis] job record:', err));
  }

  return { ...charge, paidBy };
}

/** Credits a user can spend right now: subscription allowance + balance. */
export async function spendableCredits(userId: string): Promise<number> {
  const [bal, sub] = await Promise.all([
    prisma.tokenBalance.findUnique({ where: { userId } }),
    prisma.subscription.findUnique({ where: { userId } }),
  ]);
  const subOk = sub && sub.status === 'active' && (!sub.periodEnd || sub.periodEnd > new Date());
  return (bal?.balance ?? 0) + (subOk ? sub.creditsRemaining : 0);
}
