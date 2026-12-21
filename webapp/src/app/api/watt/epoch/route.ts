import { NextRequest } from 'next/server';
import { buildEpochTree } from '@/lib/watt-subscriptions';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/watt/epoch?e=<n>[&host=0x…] — the host payout tree for an ended epoch.
 * Public: anyone can recompute it from the published amounts and check it against
 * the root on-chain. With `host`, returns just that host's claim + proof.
 */
export async function GET(req: NextRequest) {
  const e = Number(req.nextUrl.searchParams.get('e'));
  if (!Number.isInteger(e) || e < 0) return Response.json({ error: 'e (epoch number) required' }, { status: 400 });
  try {
    const tree = await buildEpochTree(e);
    const host = req.nextUrl.searchParams.get('host');
    if (host) {
      const k = Object.keys(tree.claims).find(a => a.toLowerCase() === host.toLowerCase());
      return Response.json({ epoch: e, root: tree.root, host: k ?? host, claim: k ? tree.claims[k] : null });
    }
    return Response.json(tree);
  } catch (err) {
    return Response.json({ error: (err as Error).message }, { status: 409 });
  }
}
