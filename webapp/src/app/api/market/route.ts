import { getMarketSnapshot } from '@/lib/market';

export const dynamic = 'force-dynamic';

/** Public hardware market: capacity, usage, demand and pay rates per component. */
export async function GET() {
  try {
    return Response.json(await getMarketSnapshot());
  } catch (err) {
    console.error('[/api/market]', err);
    return Response.json({ error: 'Market data unavailable' }, { status: 503 });
  }
}
