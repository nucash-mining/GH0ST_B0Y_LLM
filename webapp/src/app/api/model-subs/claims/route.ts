import { NextRequest } from 'next/server';
import { isAddress } from 'viem';
import { claimsForWallet } from '@/lib/plan-payouts';
import { MODEL_SUBS_ADDRESS, modelSubsEnabled } from '@/lib/model-subscriptions';
import { MODEL_SUBS_COINS } from '@/lib/model-subs-config';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET ?wallet=0x… — a host wallet's payouts in every posted model-plan payout tree, with each
 * claim's proof and status. Payout trees are public, so this needs no sign-in; claim() can be
 * sent by any wallet and always pays the host's own address.
 */
export async function GET(req: NextRequest) {
  const wallet = req.nextUrl.searchParams.get('wallet') ?? '';
  if (!isAddress(wallet)) return Response.json({ error: 'wallet required' }, { status: 400 });
  if (!modelSubsEnabled()) return Response.json({ contract: null, claims: [] });
  try {
    return Response.json({
      contract: MODEL_SUBS_ADDRESS, chainId: 137,
      coins: MODEL_SUBS_COINS.map(c => ({ symbol: c.symbol, address: c.address, decimals: c.decimals })),
      claims: await claimsForWallet(wallet),
    });
  } catch (err) {
    return Response.json({ error: err instanceof Error ? err.message : 'failed' }, { status: 502 });
  }
}
