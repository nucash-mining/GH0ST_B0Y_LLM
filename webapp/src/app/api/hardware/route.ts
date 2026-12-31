import { shared } from '@/lib/guard';
import { hardwareSnapshot, type HardwareSnapshot } from '@/lib/live-hardware';

export const dynamic = 'force-dynamic';

/** GET — hardware the collective shares now, what is in use, what is free, and recent processes. No user data. */
export async function GET() {
  const c = shared('hwCache', () => ({ at: 0, data: null as Promise<HardwareSnapshot> | null }));
  if (!c.data || Date.now() - c.at > 2_000) {
    c.at = Date.now();
    c.data = hardwareSnapshot();
    c.data.catch(() => { c.data = null; });
  }
  try { return Response.json(await c.data); } catch (err) {
    console.error('[/api/hardware]', (err as Error).message);
    return Response.json({ error: 'Live hardware is unavailable' }, { status: 503 });
  }
}
