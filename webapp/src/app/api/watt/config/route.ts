import { PLANS } from '@/lib/billing';
import { WATT_SUBS_ADDRESS, WATT_SUBS_CHAIN_ID, PLAN_ID_BY_CHAIN, wattSubsEnabled } from '@/lib/watt-subscriptions';

export const dynamic = 'force-dynamic';

/** GET /api/watt/config — where WATT subscriptions live and how chain plan ids map to plans. Public. */
export async function GET() {
  return Response.json({
    enabled: wattSubsEnabled(),
    address: WATT_SUBS_ADDRESS || null,
    chainId: WATT_SUBS_CHAIN_ID,
    plans: Object.entries(PLAN_ID_BY_CHAIN).map(([chainId, id]) => {
      const p = PLANS.find(x => x.id === id)!;
      return { chainPlanId: Number(chainId), id, name: p.name, upTo: p.upTo, priceUsd: p.priceUsd, includedUsd: p.includedUsd, features: p.features };
    }),
  });
}
