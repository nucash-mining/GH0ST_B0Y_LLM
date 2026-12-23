import { NextRequest } from 'next/server';
import { ghostPayEnabled, checkOpenGhostInvoices } from '@/lib/ghost-pay';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** POST — re-check every open GHOST invoice. Internal: the ghost worker calls it once a minute. */
export async function POST(req: NextRequest) {
  if (req.headers.get('x-oracle-secret') !== process.env.ORACLE_SECRET || !process.env.ORACLE_SECRET) {
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  }
  if (!ghostPayEnabled()) return Response.json({ ok: true, enabled: false });
  return Response.json({ ok: true, ...(await checkOpenGhostInvoices()) });
}
