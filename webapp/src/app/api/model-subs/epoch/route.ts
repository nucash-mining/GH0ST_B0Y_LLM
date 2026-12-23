import { NextRequest } from 'next/server';
import { isAddress } from 'viem';
import { buildCoinEpochTree } from '@/lib/model-subscriptions';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET ?epoch=N&coin=0x… — the host payout tree for one ended epoch and coin: the root the
 * reporter posts with postRoot(epoch, coin, root, total), and each host's amount + proof for claim().
 */
export async function GET(req: NextRequest) {
  const epoch = Number(req.nextUrl.searchParams.get('epoch'));
  const coin = req.nextUrl.searchParams.get('coin') ?? '';
  if (!Number.isInteger(epoch) || epoch < 0 || !isAddress(coin)) return Response.json({ error: 'epoch and coin required' }, { status: 400 });
  try {
    return Response.json(await buildCoinEpochTree(epoch, coin));
  } catch (err) {
    return Response.json({ error: err instanceof Error ? err.message : 'failed' }, { status: 409 });
  }
}
