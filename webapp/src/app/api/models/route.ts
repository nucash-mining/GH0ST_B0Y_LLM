import { getNetworkModels } from '@/lib/model-availability';

export const dynamic = 'force-dynamic';

/** Public: which models the online hardware can serve right now, and what "auto" picks. */
export async function GET() {
  try {
    return Response.json(await getNetworkModels());
  } catch (err) {
    console.error('[/api/models]', err);
    return Response.json({ error: 'Model availability unavailable' }, { status: 503 });
  }
}
