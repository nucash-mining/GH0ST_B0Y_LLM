import { NextRequest } from 'next/server';
import { getSession } from '@/lib/session';
import { prisma } from '@/lib/prisma';
import {
  MODEL_SUBS_ADDRESS, MODEL_BY_ID, MODEL_PLAN_CREDITS, modelSubsEnabled, readModelPurchase, grantModelPlan, refreshModelPlan,
} from '@/lib/model-subscriptions';
import { MODEL_SUBS_CHAIN_ID, MODEL_SUBS_COINS } from '@/lib/model-subs-config';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** GET — purchase settings (public) and, when signed in, the user's per-model plans. */
export async function GET(req: NextRequest) {
  const config = {
    live: modelSubsEnabled(), address: MODEL_SUBS_ADDRESS || null, chainId: MODEL_SUBS_CHAIN_ID,
    coins: MODEL_SUBS_COINS, models: Object.entries(MODEL_BY_ID).map(([id, name]) => ({ id: Number(id), name })),
    usdPerMonth: 5, creditsPerMonth: MODEL_PLAN_CREDITS,
  };
  const session = await getSession(req);
  if (!session?.user?.id) return Response.json({ ...config, plans: [] });
  const rows = await prisma.modelPlan.findMany({ where: { userId: session.user.id } });
  const plans = await Promise.all(rows.map(r => refreshModelPlan(session.user.id, r.model)));
  return Response.json({
    ...config,
    plans: plans.filter(Boolean).map(p => ({
      model: p!.model, creditsRemaining: p!.creditsRemaining, periodEnd: p!.periodEnd, activeUntil: p!.activeUntil,
      active: p!.activeUntil.getTime() > Date.now(),
    })),
  });
}

/**
 * POST { txHash } — mirror a ModelSubscriptions purchase into that model's credit allowance.
 * The contract already took the payment; this checks the event is on our contract, succeeded,
 * and was paid by the signed-in wallet. A tx can be redeemed once.
 */
export async function POST(req: NextRequest) {
  const session = await getSession(req);
  if (!session?.user?.id) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  if (!modelSubsEnabled()) return Response.json({ error: 'Model plans are not live yet' }, { status: 503 });
  const { txHash } = await req.json().catch(() => ({}));
  if (typeof txHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(txHash)) return Response.json({ error: 'txHash required' }, { status: 400 });

  let ev;
  try { ev = await readModelPurchase(txHash as `0x${string}`); }
  catch { return Response.json({ error: 'Transaction not found on Polygon yet, try again in a few seconds' }, { status: 404 }); }
  if (!ev) return Response.json({ error: 'Not a model plan purchase' }, { status: 400 });
  const wallet = session.user.walletAddress;
  if (!wallet || ev.user.toLowerCase() !== wallet.toLowerCase()) {
    return Response.json({ error: 'That plan was paid by a different wallet' }, { status: 403 });
  }
  if (!MODEL_BY_ID[ev.modelId]) return Response.json({ error: `Unknown model id ${ev.modelId}` }, { status: 400 });

  const r = await grantModelPlan(session.user.id, ev, txHash);
  if (!r.granted) return Response.json({ error: 'This purchase was already applied' }, { status: 409 });
  return Response.json({
    ok: true, model: r.model, periods: ev.periods, creditsRemaining: r.plan.creditsRemaining,
    periodEnd: r.plan.periodEnd, activeUntil: r.plan.activeUntil,
  });
}
