import { modelUpgrades } from '@/lib/model-upgrades';
import { MODEL_SUBS_ADDRESS, modelSubsEnabled } from '@/lib/model-subscriptions';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET — every model on the ladder and how far the network is from offering it: hosts that can run
 * it, whether it can be verified, verified uptime, and whether it is ready for (or has) a $5 plan.
 * Public. Eligible models carry the plan id the owner's setModel(id, name, true) should use.
 */
export async function GET() {
  try {
    const u = await modelUpgrades();
    return Response.json({ contract: modelSubsEnabled() ? MODEL_SUBS_ADDRESS : null, chainId: 137, ...u });
  } catch (err) {
    return Response.json({ error: err instanceof Error ? err.message : 'failed' }, { status: 502 });
  }
}
