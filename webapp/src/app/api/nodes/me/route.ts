import { NextRequest } from 'next/server';
import { getAgentNode } from '@/lib/node-auth';
import { prisma } from '@/lib/prisma';
import { nodeAllocation } from '@/lib/market';
import { MODEL_SUBS_COINS } from '@/lib/model-subs-config';
import { claimsForWallet, nodeEstimates, USAGE_GRACE_DAYS, PAYOUT_RULE } from '@/lib/plan-payouts';
import { MODEL_SUBS_ADDRESS, modelSubsEnabled } from '@/lib/model-subscriptions';
import { modelEnergy, ELECTRICITY_USD_PER_KWH, HOST_MARGIN } from '@/lib/energy-pricing';
import { PROVIDER_SHARE } from '@/lib/billing';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const DAY_MS = 24 * 3600_000;

/**
 * GET — the calling node's own view, for the host app (Authorization: Bearer <agentToken>):
 * its settings, what it served, what plans owe it (running estimates for open epochs and the
 * claims in posted payout trees), and the price and energy cost of each model it serves.
 */
export async function GET(req: NextRequest) {
  const node = await getAgentNode(req);
  if (!node) return Response.json({ error: 'Unknown agent token' }, { status: 401 });

  const since30 = new Date(Date.now() - 30 * DAY_MS), since1 = new Date(Date.now() - DAY_MS);
  const [d1, d30, verified] = await Promise.all([
    prisma.nodeEarning.aggregate({ where: { nodeId: node.id, kind: 'work', createdAt: { gte: since1 } }, _sum: { tokens: true, usdValue: true }, _count: true }),
    prisma.nodeEarning.aggregate({ where: { nodeId: node.id, kind: 'work', createdAt: { gte: since30 } }, _sum: { tokens: true, usdValue: true }, _count: true }),
    prisma.nodeModelVerification.findMany({ where: { nodeId: node.id }, select: { model: true, status: true, score: true, checkedAt: true } }),
  ]);

  const coins = MODEL_SUBS_COINS.map(c => ({ symbol: c.symbol, address: c.address, decimals: c.decimals }));
  const wallet = node.walletAddress && /^0x[0-9a-fA-F]{40}$/.test(node.walletAddress) ? node.walletAddress : null;
  const [estimates, claims] = modelSubsEnabled()
    ? await Promise.all([
        nodeEstimates(node.id, coins.map(c => c.address)).catch(err => { console.error('[nodes/me] estimates', err); return []; }),
        wallet ? claimsForWallet(wallet).catch(err => { console.error('[nodes/me] claims', err); return []; }) : Promise.resolve([]),
      ])
    : [[], []];

  return Response.json({
    node: {
      id: node.id, name: node.name, status: node.status, approved: node.approved, walletAddress: wallet,
      modelsLoaded: node.modelsLoaded, allocation: nodeAllocation(node), hoursPerDay: node.hoursPerDay,
      tokensServed: node.tokensServed, lastHeartbeat: node.lastHeartbeat, gpuModel: node.gpuModel, vramGb: node.vramGb,
      verified,
    },
    served: {
      day: { jobs: d1._count, tokens: d1._sum.tokens ?? 0 },
      month: { jobs: d30._count, tokens: d30._sum.tokens ?? 0 },
    },
    plans: {
      contract: modelSubsEnabled() ? MODEL_SUBS_ADDRESS : null, chainId: 137, coins,
      usageGraceDays: USAGE_GRACE_DAYS, rule: PAYOUT_RULE, estimates, claims,
    },
    pricing: {
      electricityUsdPerKwh: ELECTRICITY_USD_PER_KWH, hostMargin: HOST_MARGIN, providerShare: PROVIDER_SHARE,
      models: node.modelsLoaded.map(m => {
        const e = modelEnergy(m);
        return {
          model: m, outputPerMTok: e.outputPerMTok, inputPerMTok: e.inputPerMTok,
          hostOutputPerMTok: e.outputPerMTok * PROVIDER_SHARE, referenceOutputJ: e.outputJ, referenceCostPerMTok: e.outputCostPerMTok,
        };
      }),
    },
  });
}
