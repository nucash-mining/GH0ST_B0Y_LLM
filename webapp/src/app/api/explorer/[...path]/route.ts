import { NextRequest } from 'next/server';

export const dynamic = 'force-dynamic';

const GENESIS_API_URL = (process.env.GENESIS_API_URL ?? 'http://127.0.0.1:8000').replace(/\/$/, '');

// Only the read-only explorer routes of the genesis API are reachable through here.
const ALLOWED = [
  /^chains$/,
  /^search$/,
  /^(cpu|gpu|memory|storage|network|input|output)\/(stats|blocks)$/,
  /^(cpu|gpu|memory|storage|network|input|output)\/block\/[0-9a-fA-F]{1,64}$/,
];
const ALLOWED_PARAMS = new Set(['q', 'before', 'limit', 'days']);

export async function GET(req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  const { path } = await params;
  const sub = path.join('/');
  if (!ALLOWED.some(re => re.test(sub))) {
    return Response.json({ error: 'Not found' }, { status: 404 });
  }

  const qs = new URLSearchParams();
  for (const [k, v] of req.nextUrl.searchParams) if (ALLOWED_PARAMS.has(k)) qs.set(k, v.slice(0, 128));

  try {
    const res = await fetch(`${GENESIS_API_URL}/explorer/${sub}${qs.size ? `?${qs}` : ''}`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(8000),
    });
    const body = await res.text();
    return new Response(body, {
      status: res.status,
      headers: { 'Content-Type': res.headers.get('content-type') ?? 'application/json' },
    });
  } catch {
    return Response.json({ error: 'Chain node unreachable' }, { status: 503 });
  }
}
