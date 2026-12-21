import { NextRequest } from 'next/server';
import { getSession } from '@/lib/session';
import { PLAN_BY_ID } from '@/lib/billing';
import { grantPlanPeriod } from '@/lib/subscriptions';
import { readSubscribedEvent, PLAN_ID_BY_CHAIN, wattSubsEnabled } from '@/lib/watt-subscriptions';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/subscriptions/watt — mirror an on-chain WATT subscription into the
 * oracle's plan allowance. Body: { txHash } of a WattSubscriptions.subscribe tx.
 * The contract already took the WATT and recorded the period; this only checks
 * the Subscribed event belongs to the signed-in wallet. txHash is a unique
 * payment ref, so a tx can be redeemed once.
 */
export async function POST(req: NextRequest) {
  const session = await getSession(req);
  if (!session?.user?.id) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  if (!wattSubsEnabled()) return Response.json({ error: 'WATT subscriptions are not live yet' }, { status: 503 });

  const { txHash } = await req.json().catch(() => ({}));
  if (typeof txHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
    return Response.json({ error: 'txHash required' }, { status: 400 });
  }
  let ev;
  try {
    ev = await readSubscribedEvent(txHash as `0x${string}`);
  } catch {
    return Response.json({ error: 'Transaction not found on Altcoinchain yet — try again in a few seconds' }, { status: 404 });
  }
  if (!ev) return Response.json({ error: 'Not a WATT subscription transaction' }, { status: 400 });
  const wallet = session.user.walletAddress;
  if (!wallet || ev.user.toLowerCase() !== wallet.toLowerCase()) {
    return Response.json({ error: 'That subscription was paid by a different wallet' }, { status: 403 });
  }
  const plan = PLAN_BY_ID[PLAN_ID_BY_CHAIN[ev.planId]];
  if (!plan) return Response.json({ error: `Unknown on-chain plan ${ev.planId}` }, { status: 400 });

  const r = await grantPlanPeriod({
    userId: session.user.id, plan, amountUsd: plan.priceUsd * ev.periods, method: 'watt',
    txHash: txHash.toLowerCase(), periods: ev.periods,
  });
  if (!r.granted) return Response.json({ error: 'Subscription already applied' }, { status: 409 });
  return Response.json({
    ok: true, plan: plan.id, periods: ev.periods, creditsRemaining: r.creditsRemaining,
    periodEnd: r.periodEnd, activeUntilOnChain: Number(ev.activeUntil),
  });
}
