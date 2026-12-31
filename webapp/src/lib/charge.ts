import { prisma } from './prisma';
import { planCovers, priceUsage, CREDITS_PER_USD, WORK_SHARE, type Charge } from './billing';
import { recordJob } from './genesis-ledger';
import { nodeAllocation } from './market';
import type { JobUsage } from './live-hardware';
import { randomUUID } from 'node:crypto';
import { refreshModelPlan, modelPlanCredits } from './model-subscriptions';

/**
 * Charge a user for one completed request and pay the node that served it.
 * A paid plan for this model is used first, then the subscription allowance if it covers the model, then the credit balance.
 * The provider share (PROVIDER_SHARE × list price, however the user paid) is split:
 * WORK_SHARE (all of it by default) goes to the serving node now; anything held back is pooled
 * and paid hourly for hardware kept online (see payout.ts).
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
  usage?: JobUsage;            // hardware the host measured for this job
}): Promise<Charge & { paidBy: string }> {
  const charge = priceUsage(opts.model, opts.inputTokens, opts.outputTokens);
  // Start a new 30-day period of a per-model plan first if one is due (outside the transaction).
  const modelPlan = await refreshModelPlan(opts.userId, opts.model).catch(() => null);

  const paidBy = await prisma.$transaction(async tx => {
    let remaining = charge.credits;
    let fromSub = 0;
    let fromPlan = 0;

    const now = new Date();
    if (modelPlan && modelPlan.activeUntil > now && modelPlan.periodEnd > now && modelPlan.creditsRemaining > 0) {
      fromPlan = Math.min(modelPlan.creditsRemaining, remaining);
      const res = await tx.modelPlan.updateMany({
        where: { id: modelPlan.id, creditsRemaining: { gte: fromPlan } },
        data: { creditsRemaining: { decrement: fromPlan } },
      });
      if (res.count === 0) fromPlan = 0;
      remaining -= fromPlan;
    }

    const sub = await tx.subscription.findUnique({ where: { userId: opts.userId } });
    const subActive = sub && sub.status === 'active' && (!sub.periodEnd || sub.periodEnd > new Date());
    if (remaining > 0 && subActive && planCovers(sub.plan, opts.model) && sub.creditsRemaining > 0) {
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

    const parts = [fromPlan > 0 && 'model-plan', fromSub > 0 && 'subscription', remaining > 0 && 'balance'].filter(Boolean);
    const paidBy = parts.length === 1 ? String(parts[0]) : parts.length === 0 ? 'balance' : 'mixed';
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
          model: opts.model,
          inputTokens: charge.inputTokens,
          outputTokens: charge.outputTokens,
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
        onGpu: !!n && nodeAllocation(n).vram > 0, via: opts.via ?? 'stream', usage: opts.usage,
      }))
      .catch(err => console.error('[genesis] job record:', err));
  }

  return { ...charge, paidBy };
}

/** Credits a user can spend right now: this model's plan allowance + subscription allowance + balance. */
export async function spendableCredits(userId: string, model?: string): Promise<number> {
  const [bal, sub, plan] = await Promise.all([
    prisma.tokenBalance.findUnique({ where: { userId } }),
    prisma.subscription.findUnique({ where: { userId } }),
    model ? modelPlanCredits(userId, model) : Promise.resolve(0),
  ]);
  const subOk = sub && sub.status === 'active' && (!sub.periodEnd || sub.periodEnd > new Date())
    && (!model || planCovers(sub.plan, model));
  return (bal?.balance ?? 0) + (subOk ? sub.creditsRemaining : 0) + plan;
}
