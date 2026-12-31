import { NextRequest } from 'next/server';
import { getSession } from '@/lib/session';
import { prisma } from '@/lib/prisma';
import { verifyEthPayment, ethToUsd, ethPaymentsLive, ethPaymentsOff, paymentBelongsTo } from '@/lib/web3';
import { PLAN_BY_ID, planIsHostSafe, type Plan } from '@/lib/billing';
import { grantPlanPeriod } from '@/lib/subscriptions';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const PRICE_TOLERANCE = 0.98; // allow 2% for ETH price drift between quote and send

/** GET /api/subscriptions — the caller's current plan. */
export async function GET(req: NextRequest) {
  const session = await getSession(req);
  if (!session?.user?.id) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  const sub = await prisma.subscription.findUnique({ where: { userId: session.user.id } });
  const active = !!sub && sub.status === 'active' && (!sub.periodEnd || sub.periodEnd > new Date());
  return Response.json({
    subscription: sub && {
      plan: sub.plan,
      active,
      creditsRemaining: active ? sub.creditsRemaining : 0,
      creditsPerMonth: sub.tokensPerMonth,
      priceUsd: sub.priceUsd,
      periodEnd: sub.periodEnd,
    },
  });
}

/**
 * POST /api/subscriptions — pay for a month of a plan in ETH.
 * Body: { planId, txHash }. The tx must come from the signed-in wallet, go to
 * PAYMENT_RECEIVER_ADDRESS and be worth at least the plan price.
 * Renewing early extends the period and stacks the allowance.
 */
export async function POST(req: NextRequest) {
  const session = await getSession(req);
  if (!session?.user?.id) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  if (!ethPaymentsLive()) return ethPaymentsOff();

  const { planId, txHash } = await req.json().catch(() => ({}));
  const plan: Plan | undefined = PLAN_BY_ID[planId as Plan['id']];
  if (!plan) return Response.json({ error: 'Unknown plan' }, { status: 400 });
  if (!planIsHostSafe(plan)) return Response.json({ error: 'Plan misconfigured' }, { status: 500 });
  if (typeof txHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
    return Response.json({ error: 'txHash required' }, { status: 400 });
  }

  let v;
  try {
    v = await verifyEthPayment(txHash as `0x${string}`);
  } catch {
    return Response.json({ error: 'Failed to verify transaction' }, { status: 400 });
  }
  if (!v.valid) return Response.json({ error: 'Invalid transaction' }, { status: 400 });
  if (!paymentBelongsTo(v.from, session.user.walletAddress)) {
    return Response.json({ error: 'Payment must be sent from the wallet you are signed in with' }, { status: 403 });
  }
  const usd = ethToUsd(v.valueEth);
  if (usd < plan.priceUsd * PRICE_TOLERANCE) {
    return Response.json({ error: `Payment worth $${usd.toFixed(2)}, plan costs $${plan.priceUsd}` }, { status: 402 });
  }

  const r = await grantPlanPeriod({
    userId: session.user.id, plan, amountUsd: usd, method: 'crypto', txHash: txHash.toLowerCase(),
  });
  if (!r.granted) return Response.json({ error: 'Transaction already used' }, { status: 409 });
  return Response.json({ ok: true, plan: plan.id, creditsRemaining: r.creditsRemaining, periodEnd: r.periodEnd });
}
