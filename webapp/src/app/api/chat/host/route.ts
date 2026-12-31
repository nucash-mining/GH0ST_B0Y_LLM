import { NextRequest } from 'next/server';
import { activePlanModels, chatAccount } from '@/lib/chat-account';
import { resolveModelName } from '@/lib/model-availability';
import { pickHost, sweepJobs } from '@/lib/sealed-jobs';
import { fingerprint } from '@/lib/wattx-seal';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** GET /api/chat/host?model=auto&own=1 — the host that will run the next message, and the key to encrypt it to. */
export async function GET(req: NextRequest) {
  const who = await chatAccount(req, 'host', 40);
  if (who.error) return who.error;
  sweepJobs();
  const asked = (req.nextUrl.searchParams.get('model') ?? 'auto').slice(0, 80);
  const model = await resolveModelName(asked, await activePlanModels(who.userId));
  const host = await pickHost(model, req.nextUrl.searchParams.get('own') === '1' ? who.operator : null);
  if ('error' in host) return Response.json({ error: host.error }, { status: host.status });
  return Response.json({ ...host, fingerprint: fingerprint(host.pubKey) });
}
