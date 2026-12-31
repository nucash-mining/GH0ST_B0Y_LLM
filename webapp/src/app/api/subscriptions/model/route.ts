import { NextRequest } from 'next/server';
import { getSession } from '@/lib/session';
import { prisma } from '@/lib/prisma';
import {
  MODEL_SUBS_ADDRESS, MODEL_SUBS_ABI, MODEL_PLAN_CREDITS, modelSubsEnabled, readModelPurchase, grantModelPlan,
  refreshModelPlan, polygonClient,
} from '@/lib/model-subscriptions';
import { planModels, planModelName } from '@/lib/plan-models';
import { MODEL_SUBS_CHAIN_ID, MODEL_SUBS_COINS } from '@/lib/model-subs-config';
import { planPlaces, userLimit } from '@/lib/network-limits';
import { operatorOf } from '@/lib/operator';
import { modelGb } from '@/lib/energy-pricing';
import { ghostPayEnabled, ghostPrice, GHOST_MIN_CONF } from '@/lib/ghost-pay';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Coin = (typeof MODEL_SUBS_COINS)[number];
let activeCache: { at: number; coins: Coin[] } | null = null;

/** The configured coins the contract has active right now (cached for 5 minutes). */
async function activeCoins(): Promise<Coin[]> {
  if (!modelSubsEnabled()) return [...MODEL_SUBS_COINS];
  if (activeCache && Date.now() - activeCache.at < 300_000) return activeCache.coins;
  try {
    const flags = await Promise.all(MODEL_SUBS_COINS.map(c => polygonClient.readContract({
      address: MODEL_SUBS_ADDRESS as `0x${string}`, abi: MODEL_SUBS_ABI, functionName: 'coins', args: [c.address],
    }).then(r => r[4]).catch(() => false)));
    const coins = MODEL_SUBS_COINS.filter((_, i) => flags[i]);
    activeCache = { at: Date.now(), coins };
    return coins;
  } catch {
    return activeCache?.coins ?? MODEL_SUBS_COINS.filter(c => c.symbol !== 'wGHOST');
  }
}

/** Native GHOST: on when the node and the price feed are set up and the price is fresh. */
async function ghostConfig() {
  if (!ghostPayEnabled()) return { enabled: false };
  const price8 = await ghostPrice().catch(() => null);
  return price8 ? { enabled: true, price8: price8.toString(), minConf: GHOST_MIN_CONF } : { enabled: false };
}

/** GET — purchase settings (public) and, when signed in, the user's per-model plans. */
export async function GET(req: NextRequest) {
  const [coins, ghost, pm] = await Promise.all([activeCoins(), ghostConfig(), planModels()]);
  const places = await planPlaces(pm.active.map(id => pm.byId[id]));
  const config = {
    live: modelSubsEnabled(), address: MODEL_SUBS_ADDRESS || null, chainId: MODEL_SUBS_CHAIN_ID,
    coins, ghost, models: pm.active.map(id => ({ id, name: pm.byId[id], open: places.open[pm.byId[id]] }))
      .sort((a, b) => modelGb(a.name) - modelGb(b.name)),   // smallest model first
    places: { total: places.total, left: places.left }, card: false,
    usdPerMonth: 5, creditsPerMonth: MODEL_PLAN_CREDITS,
  };
  const session = await getSession(req);
  if (!session?.user?.id) return Response.json({ ...config, plans: [] });
  const rows = await prisma.modelPlan.findMany({ where: { userId: session.user.id } });
  const plans = await Promise.all(rows.map(r => refreshModelPlan(session.user.id, r.model)));
  const limit = pm.active.length
    ? await userLimit(session.user.id, operatorOf(session.user) ?? '', plans.find(p => p && p.activeUntil.getTime() > Date.now())?.model ?? pm.byId[pm.active[0]])
    : null;
  return Response.json({
    ...config, limit,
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
  const model = await planModelName(ev.modelId);
  if (!model) return Response.json({ error: `Unknown model id ${ev.modelId}` }, { status: 400 });

  const r = await grantModelPlan(session.user.id, ev, txHash, model);
  if (!r.granted) return Response.json({ error: 'This purchase was already applied' }, { status: 409 });
  return Response.json({
    ok: true, model: r.model, periods: ev.periods, creditsRemaining: r.plan.creditsRemaining,
    periodEnd: r.plan.periodEnd, activeUntil: r.plan.activeUntil,
  });
}
