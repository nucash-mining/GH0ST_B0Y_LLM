import { NextRequest, NextResponse } from 'next/server';

/**
 * CORS for the API when the frontend is served from GitHub Pages.
 * CORS_ORIGINS: comma-separated list of allowed origins, e.g.
 *   https://ghostboy.wattxchange.app,https://nucash-mining.github.io
 * Auth uses bearer tokens, not cookies, so credentials are not allowed.
 */
const allowed = (process.env.CORS_ORIGINS ?? '')
  .split(',')
  .map(o => o.trim().replace(/\/$/, ''))
  .filter(Boolean);

function corsHeaders(origin: string | null): Record<string, string> {
  if (!origin || !allowed.includes(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET,POST,PATCH,PUT,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization,Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

export function proxy(req: NextRequest) {
  const headers = corsHeaders(req.headers.get('origin'));

  if (req.method === 'OPTIONS') {
    return new NextResponse(null, { status: 204, headers });
  }

  const res = NextResponse.next();
  for (const [k, v] of Object.entries(headers)) res.headers.set(k, v);
  res.headers.set('Cache-Control', 'no-store');
  return res;
}

export const config = { matcher: '/api/:path*' };
